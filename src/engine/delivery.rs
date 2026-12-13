use super::*;

pub(super) fn freeze(db: &Connection, reason: &str) -> Result<()> {
    db.execute("UPDATE events SET route='stale',draft=NULL,version=version+1,reason=? WHERE route='queued'",[reason])?;
    db.execute("UPDATE outbox SET state='stale' WHERE state='queued'", [])?;
    Ok(())
}
pub(super) fn expire(db: &Connection, now: i64) -> Result<()> {
    let lost_auto: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM outbox o JOIN approvals a
        ON a.event=o.event AND a.revision=o.revision WHERE a.automatic AND o.state='sending'
        AND o.lease_until<=?)",
        [now],
        |r| r.get(0),
    )?;
    if lost_auto {
        db.execute("UPDATE settings SET paused=1,last_stop=?", [now])?;
        freeze(db, "自动发件中断，保护性暂停")?;
    }
    db.execute(
        "UPDATE outbox SET state='unknown' WHERE state='sending' AND lease_until<=?",
        [now],
    )?;
    db.execute(
        "UPDATE events SET route='unknown',reason='中断后回执未知，禁止重发',version=version+1
        WHERE route='sending' AND id IN (SELECT event FROM outbox WHERE state='unknown')",
        [],
    )?;
    db.execute(
        "UPDATE events SET route='stale',draft=NULL,reason='审批过期，需重新核实',version=version+1
        WHERE route='queued' AND id IN(SELECT event FROM approvals WHERE approved<?)",
        [now - 600_000],
    )?;
    db.execute("UPDATE tickets SET state='blocked',reason='任务租约已过期' WHERE state='running' AND lease_until<=?",[now])?;
    db.execute("UPDATE tickets SET state='cancelled',reason='任务授权失效' WHERE state IN ('running','queued','blocked')
        AND (mandate_until<=? OR event NOT IN(SELECT id FROM events WHERE route='work'))",[now])?;
    db.execute(
        "UPDATE events SET route='stale',reason='任务授权失效',version=version+1 WHERE route='work'
        AND id IN (SELECT event FROM tickets WHERE state='cancelled')",
        [],
    )?;
    let mut stmt = db.prepare("SELECT id FROM events WHERE route IN ('draft','queued','work')")?;
    let events = stmt
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for id in events {
        if !memory::valid(db, id, now)? {
            stale(db, id, "记忆已过期或冲突")?;
        }
    }
    db.execute("UPDATE outbox SET state='stale' WHERE state='queued' AND event NOT IN(SELECT id FROM events WHERE route='queued')",[])?;
    Ok(())
}
fn stale(db: &Connection, id: i64, reason: &str) -> Result<()> {
    db.execute("UPDATE events SET route='stale',reason=?,draft=NULL,version=version+1 WHERE id=? AND route IN ('queued','draft','work')",params![reason,id])?;
    db.execute(
        "UPDATE outbox SET state='stale' WHERE event=? AND state='queued'",
        [id],
    )?;
    Ok(())
}
pub(super) fn samples(
    db: &Connection,
    chat: &str,
    scenario: &str,
    now: i64,
) -> Result<(i64, bool)> {
    // A reviewer approved a specific answer. A replacement fact must earn
    // its own history, even when the topic name and audience did not change.
    let (n, correct): (i64, i64) = db.query_row(
        "SELECT COUNT(*),COALESCE(SUM(ok),0) FROM
      (SELECT s.ok FROM samples s JOIN chats c ON c.id=s.chat JOIN settings x
       JOIN dependencies d ON d.event=s.event
       JOIN visible f ON f.chat=s.chat AND d.fact=f.id AND d.rev=f.rev
       WHERE s.chat=?1 AND s.scenario=?2 AND s.version=c.audience_rev AND s.at>x.last_stop
       AND f.kind='fact' AND f.level<=1 AND f.source IS NULL AND f.topic=s.scenario
       AND f.valid_from<=?3 AND (f.valid_until IS NULL OR f.valid_until>?3)
       ORDER BY s.at DESC,s.event DESC LIMIT 100)",
        params![chat, scenario, now],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok((n, n >= 100 && correct >= 95))
}
fn sample(db: &Connection, id: i64, accepted: bool, now: i64) -> Result<()> {
    db.execute(
        "INSERT OR IGNORE INTO samples(event,chat,scenario,version,ok,at)
        SELECT e.id,e.chat,f.topic,e.audience_rev,(?1 AND e.edited=0),?2 FROM events e
        JOIN dependencies d ON d.event=e.id JOIN facts f ON f.id=d.fact AND f.rev=d.rev
        WHERE e.id=?3 AND e.risk=0",
        params![accepted, now, id],
    )?;
    Ok(())
}
fn eligible(db: &Connection, id: i64, v: &V, now: i64) -> Result<bool> {
    if v["auto"].as_bool() != Some(true) || paused(db)? {
        return Ok(false);
    }
    let (chat,scenario,begin,end):(String,String,i64,i64)=match db.query_row(
        "SELECT e.chat,f.topic,c.quiet_start,c.quiet_end FROM events e JOIN chats c ON e.chat=c.id
          JOIN dependencies d ON d.event=e.id JOIN facts f ON f.id=d.fact AND f.rev=d.rev
          WHERE e.id=? AND e.risk=0 AND c.mode='auto' AND c.internal=1 AND c.healthy=1 AND e.edited=0
          AND e.created>=? AND f.source IS NULL AND f.level<=1 AND f.kind='fact'",
        params![id,now-300_000],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional()?{Some(x)=>x,None=>return Ok(false)};
    let hour = int(v, "hour")?;
    let quiet = if begin <= end {
        begin <= hour && hour < end
    } else {
        hour >= begin || hour < end
    };
    if quiet || !samples(db, &chat, &scenario, now)?.1 {
        return Ok(false);
    }
    let recent: i64 = db.query_row(
        "SELECT count(*) FROM approvals a JOIN events e ON a.event=e.id
        WHERE e.chat=? AND a.automatic=1 AND a.approved>? AND e.id<>?",
        params![chat, now - 3_600_000, id],
        |r| r.get(0),
    )?;
    let blocked: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM events WHERE chat=? AND route IN ('unknown','sending'))",
        [chat],
        |r| r.get(0),
    )?;
    Ok(recent < 3 && !blocked)
}
pub(super) fn auto(db: &Connection, id: i64, opts: &V, now: i64) -> Result<()> {
    if eligible(db, id, opts, now)? && memory::valid(db, id, now)? {
        approve(db, id, true, now)?;
    }
    Ok(())
}
fn approve(db: &Connection, id: i64, automatic: bool, now: i64) -> Result<()> {
    ensure!(
        !paused(db)? && memory::valid(db, id, now)?,
        "暂停中或证据已失效"
    );
    let (revision,text):(i64,String)=db.query_row("SELECT e.version,e.draft FROM events e JOIN chats c ON c.id=e.chat
        WHERE e.id=? AND route='draft' AND e.current=1 AND c.mode IN ('draft','auto') AND c.healthy=1
        AND c.version=e.policy AND c.audience_rev=e.audience_rev AND draft IS NOT NULL",[id],|r|Ok((r.get(0)?,r.get(1)?))).optional()?.context("草稿或授权已变化")?;
    db.execute(
        "INSERT INTO approvals VALUES(?,?,?,?,?)",
        params![id, revision, hash(&text), now, automatic],
    )?;
    db.execute(
        "INSERT INTO outbox(event,revision,state,due) VALUES(?,?,'queued',?)",
        params![id, revision, now],
    )?;
    db.execute(
        "UPDATE events SET route='queued',reason=?,version=version+1 WHERE id=?",
        params![
            if automatic {
                "符合低风险自动策略"
            } else {
                "本人已批准，等待发件复核"
            },
            id
        ],
    )?;
    log(
        db,
        now,
        if automatic {
            "自动入箱"
        } else {
            "本人批准"
        },
        &format!("#{id}"),
    )
}
pub(super) fn action(db: &Connection, v: &V, now: i64) -> Result<()> {
    let id = int(v, "id")?;
    let op = string(v, "op")?;
    let route: String = db
        .query_row(
            "SELECT route FROM events WHERE id=? AND version=?",
            params![id, int(v, "version")?],
            |r| r.get(0),
        )
        .optional()?
        .context("此项已处理或版本变化")?;
    match op {
        "approve" => {
            ensure!(
                v["canSend"].as_bool() == Some(true),
                "尚未启用发送或未获得委托发送权限"
            );
            approve(db, id, false, now)?;
        }
        "edit" => {
            ensure!(
                route == "draft" && memory::valid(db, id, now)?,
                "当前不可改稿"
            );
            let body = checked(v, "body", 2000)?;
            ensure!(!body.trim_end_matches(SIGN).trim().is_empty(), "空白回复");
            db.execute("UPDATE events SET draft=?,edited=1,reason='本人改稿，需重新批准',version=version+1 WHERE id=?",params![sign(body),id])?;
        }
        "resolve" => {
            ensure!(route == "unknown", "仅允许对未知回执进行对账");
            let next = if boolean(v, "delivered")? {
                "sent"
            } else {
                "failed"
            };
            db.execute(
                "UPDATE outbox SET state=? WHERE event=? AND state='unknown'",
                params![next, id],
            )?;
            db.execute("UPDATE events SET route=?,reason='本人已核对，不自动重发',version=version+1 WHERE id=?",params![next,id])?;
        }
        "reject" | "takeover" => {
            ensure!(
                matches!(
                    route.as_str(),
                    "work" | "review" | "draft" | "queued" | "failed"
                ),
                "无法撤销已提交的请求"
            );
            sample(db, id, false, now)?;
            db.execute(
                "UPDATE outbox SET state='cancelled' WHERE event=? AND state='queued'",
                [id],
            )?;
            db.execute("UPDATE tickets SET state='cancelled',reason='本人终止' WHERE event=? AND state!='done'",[id])?;
            db.execute("UPDATE events SET route=?,draft=NULL,version=version+1,reason='本人已处理' WHERE id=?",params![if op=="reject"{"rejected"}else{"takeover"},id])?;
        }
        _ => bail!("无效动作"),
    }
    log(db, now, op, &format!("#{id}"))
}
pub(super) fn pending(db: &Connection, now: i64) -> Result<V> {
    let mut stmt=db.prepare("SELECT e.id,e.chat,c.project,t.id,t.digest,e.episode FROM outbox o JOIN events e ON e.id=o.event
       JOIN chats c ON c.id=e.chat LEFT JOIN tickets t ON t.event=e.id
       WHERE o.state='queued' AND e.route='queued' AND o.due<=? AND (SELECT paused FROM settings)=0
       AND NOT EXISTS(SELECT 1 FROM outbox p JOIN events x ON x.id=p.event
          WHERE x.chat=e.chat AND p.event<e.id AND p.state IN ('queued','sending','unknown'))
       ORDER BY e.id LIMIT 10")?;
    let rows = stmt
        .query_map([now], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<i64>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, i64>(5)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut list = vec![];
    for (id, chat, project, ticket, digest, episode) in rows {
        // A fact can cite a multi-message episode. Every part of the episode
        // must be refreshed, even when the citation points at its last row.
        let mut refs = db.prepare(
            "SELECT DISTINCT msg FROM events WHERE current=1 AND
         (episode=? OR episode IN(SELECT s.episode FROM events s JOIN facts f ON f.source=s.id
             JOIN dependencies d ON f.id=d.fact AND f.rev=d.rev WHERE d.event=? AND s.chat=?))",
        )?;
        let sources = refs
            .query_map(params![episode, id, chat], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?;
        let mut cross = db.prepare(
            "SELECT DISTINCT s.chat,part.msg FROM events s JOIN facts f ON f.source=s.id
           JOIN dependencies d ON f.id=d.fact AND f.rev=d.rev
           JOIN events part ON part.episode=s.episode AND part.current=1
           WHERE d.event=? AND s.chat<>? ORDER BY s.chat,part.msg",
        )?;
        let upstream = cross
            .query_map(params![id, chat], |r| {
                Ok(json!({"chat":r.get::<_,String>(0)?,"msg":r.get::<_,String>(1)?}))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        list.push(json!({"id":id,"chat":chat,"project":project,"ticket":ticket,"digest":digest,"sources":sources,"upstream":upstream}));
    }
    Ok(json!(list))
}

pub(super) fn claim(db: &Connection, v: &V, now: i64) -> Result<V> {
    let id = int(v, "id")?;
    if paused(db)? {
        return Ok(V::Null);
    }
    let row=db.query_row("SELECT e.chat,e.draft,a.digest,a.automatic,a.approved,c.healthy FROM events e JOIN chats c ON c.id=e.chat
        JOIN outbox o ON e.id=o.event JOIN approvals a ON a.event=o.event AND a.revision=o.revision
        WHERE e.id=? AND o.state='queued' AND e.route='queued' AND o.due<=? AND e.current=1
        AND e.policy=c.version AND c.mode IN ('draft','auto') AND e.audience_rev=c.audience_rev
        AND c.audience!='' AND e.version=o.revision+1
        AND NOT EXISTS(SELECT 1 FROM outbox p JOIN events x ON x.id=p.event
          WHERE x.chat=e.chat AND p.event<>e.id AND
          (p.state IN ('sending','unknown') OR (p.state='queued' AND p.event<e.id)))",
        params![id,now],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,bool>(3)?,r.get::<_,i64>(4)?,r.get::<_,bool>(5)?))).optional()?;
    let Some((chat, text, digest, automatic, approved, healthy)) = row else {
        return Ok(V::Null);
    };
    if !healthy
        || now - approved > 600_000
        || hash(&text) != digest
        || !memory::valid(db, id, now)?
        || !boolean(v, "verified")?
        || (automatic && !eligible(db, id, v, now)?)
    {
        stale(db, id, "发件前复核未通过")?;
        return Ok(V::Null);
    }
    db.execute(
        "UPDATE outbox SET state='sending',lease_until=?,attempts=attempts+1 WHERE event=?",
        params![now + 90_000, id],
    )?;
    db.execute("UPDATE events SET route='sending',version=version+1,reason='正在提交，禁止重复发送' WHERE id=?",[id])?;
    Ok(json!({"id":id,"chat":chat,"text":text}))
}
pub(super) fn settle(db: &Connection, v: &V, now: i64) -> Result<()> {
    let id = int(v, "id")?;
    let (attempts, automatic): (i64, bool) = db
        .query_row(
            "SELECT o.attempts,a.automatic FROM outbox o JOIN approvals a ON a.event=o.event
         WHERE o.event=? AND o.state='sending'",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .context("没有待收回执")?;
    let status = string(v, "status")?;
    let receipt = v["receipt"].as_str().filter(|s| !s.is_empty());
    let (state, reason) = match status {
        "sent" if receipt.is_some() => ("sent", "已记录发送回执"),
        "retry" if attempts < 3 && !paused(db)? => ("queued", "服务限流，等待重试"),
        "retry" | "failed" => ("failed", "提交失败，请本人确认"),
        _ => ("unknown", "回执未知，需对账，禁止重发"),
    };
    let next = now + 1000 * v["retryAfter"].as_i64().unwrap_or(30).clamp(1, 3600);
    db.execute(
        "UPDATE outbox SET state=?,receipt=?,due=? WHERE event=?",
        params![state, receipt, next, id],
    )?;
    db.execute(
        "UPDATE events SET route=?,reason=?,version=CASE WHEN ?='queued' THEN
      (SELECT revision+1 FROM outbox WHERE event=?) ELSE version+1 END WHERE id=?",
        params![state, reason, state, id, id],
    )?;
    if state == "sent" && !automatic {
        sample(db, id, true, now)?;
    }
    if automatic && matches!(state, "unknown" | "failed") {
        db.execute("UPDATE settings SET paused=1,last_stop=?", [now])?;
        freeze(db, "自动发件异常，保护性暂停")?;
    }
    log(db, now, reason, &format!("#{id}"))
}
