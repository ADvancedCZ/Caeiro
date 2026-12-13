use super::*;

pub(super) fn enqueue(db: &Connection, event: i64, kind: &str, now: i64) -> Result<()> {
    db.execute(
        "INSERT INTO tickets(event,kind,state,reason,mandate_until,actor)
        SELECT id,?,'queued','等待执行',?,actor FROM events WHERE id=?",
        params![kind, now + DAY, event],
    )?;
    Ok(())
}
pub(super) fn lease(db: &Connection, now: i64) -> Result<V> {
    let job=db.query_row("SELECT t.id,e.id,e.chat,c.project,t.kind,t.generation,c.level
        FROM tickets t JOIN events e ON t.event=e.id JOIN chats c ON e.chat=c.id
        WHERE t.state='queued' AND t.mandate_until>? AND e.current=1 AND e.route='work'
        AND e.policy=c.version AND e.audience_rev=c.audience_rev AND c.healthy=1 AND c.internal=1
        AND c.mode IN ('draft','auto') AND (c.work=1 OR t.kind='model') AND (t.kind!='clade' OR c.level>=2)
        ORDER BY t.id LIMIT 1",[now],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,r.get::<_,String>(4)?,r.get::<_,i64>(5)?,r.get::<_,i64>(6)?))).optional()?;
    let Some((ticket, id, chat, project, kind, generation, level)) = job else {
        return Ok(V::Null);
    };
    if !memory::valid(db, id, now)? {
        db.execute(
            "UPDATE tickets SET state='cancelled',reason='依据冲突' WHERE id=?",
            [ticket],
        )?;
        db.execute(
            "UPDATE events SET route='stale',reason='依据冲突',version=version+1 WHERE id=?",
            [id],
        )?;
        return Ok(V::Null);
    }
    db.execute("UPDATE tickets SET state='running',reason='执行中',lease_until=?,generation=generation+1 WHERE id=?",params![now+120_000,ticket])?;
    let mut result = json!({"ticket":ticket,"chat":chat,"project":project,"kind":kind,"generation":generation+1,"level":level});
    if kind == "model" {
        let mut stmt=db.prepare("SELECT v.id,v.rev,v.topic,v.value,v.kind FROM visible v JOIN dependencies d ON d.fact=v.id AND d.rev=v.rev
            WHERE d.event=? AND v.chat=? ORDER BY v.id")?;
        let facts=stmt.query_map(params![id,chat],|r|Ok(json!({"id":r.get::<_,i64>(0)?,"rev":r.get::<_,i64>(1)?,"topic":r.get::<_,String>(2)?,"value":r.get::<_,String>(3)?,"kind":r.get::<_,String>(4)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
        result["facts"] = json!(facts);
        result["body"] = json!(inbox::episode(db, id)?);
    }
    Ok(result)
}
pub(super) fn finish(db: &Connection, v: &V, now: i64) -> Result<()> {
    let ticket = int(v, "ticket")?;
    let row=db.query_row("SELECT t.event,e.chat,t.kind FROM tickets t JOIN events e ON t.event=e.id JOIN chats c ON e.chat=c.id
       WHERE t.id=?1 AND t.state='running' AND generation=?2 AND lease_until>?3 AND mandate_until>?3
       AND c.mode IN ('draft','auto') AND e.current=1 AND e.route='work' AND e.policy=c.version
       AND c.audience_rev=e.audience_rev AND c.healthy=1 AND c.internal=1 AND (c.work=1 OR t.kind='model')",
       params![ticket,int(v,"generation")?,now],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?))).optional()?;
    let Some((id, chat, kind)) = row else {
        return Ok(());
    };
    if let Some(code) = v["error"].as_str() {
        let reason = if code.starts_with("CLADE_")
            && code.chars().all(|c| c.is_ascii_uppercase() || c == '_')
        {
            code
        } else {
            "执行失败，请检查服务或权限"
        };
        db.execute(
            "UPDATE tickets SET state='blocked',reason=? WHERE id=?",
            params![reason, ticket],
        )?;
        db.execute(
            "UPDATE events SET reason=?,version=version+1 WHERE id=?",
            params![reason, id],
        )?;
        return log(db, now, "任务受阻", &format!("#{ticket}"));
    }
    let mut draft = None;
    let mut digest = None;
    let mut outcome = "review";
    let mut reason = "无可核验结果，请本人确认";
    let mut intent = kind.as_str();
    match kind.as_str() {
        "clade" => {
            let proof = checked(v, "digest", 64)?;
            ensure!(
                proof.len() == 64 && proof.bytes().all(|b| b.is_ascii_hexdigit()),
                "无效项目摘要"
            );
            digest = Some(proof);
            let text = checked(v, "summary", 1800)?;
            draft = Some(sign(text));
            reason = "已核对 Clade 运行快照，需本人审批";
        }
        "records" => {
            let allowed = memory::recall(db, &chat, "验收", now)?;
            let checks: Vec<_> = allowed
                .into_iter()
                .filter(|f| f.topic.contains("验收") && f.kind == "fact")
                .collect();
            if !checks.is_empty() {
                memory::bind(db, id, &checks)?;
                let value = checks
                    .iter()
                    .map(|f| f.value.as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                if value.chars().count() <= 1800 {
                    draft = Some(sign(&format!(
                        "已核对 {} 条已确认的验收记录。\n{value}",
                        checks.len()
                    )));
                    reason = "已从项目的授权验收记录核对";
                }
            }
            intent = "work";
        }
        "model" => {
            intent = string(v, "intent")?;
            ensure!(
                matches!(intent, "answer" | "review" | "ignore" | "work"),
                "未知意图"
            );
            if intent == "answer" {
                draft = Some(sign(checked(v, "text", 1800)?));
                reason = "模型建议，必须人工审核";
            } else if intent == "ignore" {
                outcome = "ignore";
                reason = "模型判断无需回复";
            } else {
                reason = "模型建议人工处理，未自动执行";
            }
        }
        _ => bail!("无效任务"),
    }
    if !memory::valid(db, id, now)? {
        outcome = "stale";
        draft = None;
        reason = "证据变化或冲突";
    } else if draft.is_some() {
        outcome = "draft";
    }
    db.execute(
        "UPDATE tickets SET state='done',reason=?,digest=? WHERE id=?",
        params![reason, digest, ticket],
    )?;
    db.execute(
        "UPDATE events SET route=?,reason=?,intent=?,draft=?,version=version+1 WHERE id=?",
        params![outcome, reason, intent, draft, id],
    )?;
    log(db, now, "任务结果", &format!("#{ticket}"))
}
pub(super) fn action(db: &Connection, v: &V, now: i64) -> Result<()> {
    let id = int(v, "id")?;
    if string(v, "op")? == "retry" {
        ensure!(
            db.execute(
                "UPDATE tickets SET state='queued',reason='等待重试' WHERE id=? AND state='blocked'
          AND mandate_until>? AND event IN(SELECT id FROM events WHERE route='work')",
                params![id, now]
            )? == 1,
            "任务无法重试"
        );
    } else {
        ensure!(db.execute("UPDATE tickets SET state='cancelled',reason='手动终止' WHERE id=? AND state IN ('running','queued','blocked')",[id])?==1,"任务已结束");
        db.execute("UPDATE events SET route='takeover',reason='任务已停止',version=version+1 WHERE id=(SELECT event FROM tickets WHERE id=?)",[id])?;
    }
    log(db, now, "任务操作", &format!("#{id}"))
}
pub(super) fn proposal(db: &Connection, v: &V, now: i64) -> Result<V> {
    let id = int(v, "id")?;
    let text = checked(v, "text", 2000)?;
    let info=db.query_row("SELECT e.chat,c.project,t.digest FROM tickets t JOIN events e ON e.id=t.event JOIN chats c ON e.chat=c.id
        WHERE t.id=? AND t.kind='clade' AND t.state='done' AND t.mandate_until>? AND t.digest IS NOT NULL
        AND e.route IN ('draft','sent') AND e.policy=c.version AND e.current=1 AND c.audience_rev=e.audience_rev
        AND c.internal=1 AND c.level>=2 AND c.work=1 AND c.healthy=1 AND c.mode IN ('draft','auto')",
        params![id,now],|r|Ok(json!({"ticket":id,"chat":r.get::<_,String>(0)?,"project":r.get::<_,String>(1)?,"digest":r.get::<_,String>(2)?}))).optional()?.context("当前项目任务不可提议")?;
    ensure!(
        db.execute(
            "INSERT OR IGNORE INTO proposals VALUES(?,?,'pending')",
            params![id, hash(text)]
        )? == 1,
        "本任务已申请提议，请核实回执"
    );
    log(db, now, "本人批准 Clade 提议", &format!("#{id}"))?;
    Ok(info)
}
pub(super) fn result(db: &Connection, v: &V, now: i64) -> Result<()> {
    let state = checked(v, "state", 20)?;
    let id = int(v, "id")?;
    if state == "denied" {
        db.execute(
            "DELETE FROM proposals WHERE ticket=? AND state='pending'",
            [id],
        )?;
    } else {
        db.execute(
            "UPDATE proposals SET state=? WHERE ticket=? AND state='pending'",
            params![state, id],
        )?;
    }
    log(db, now, "Clade 提议结果", &format!("#{id} {state}"))
}
