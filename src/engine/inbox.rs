use super::*;

pub(super) fn deleted(db: &Connection, v: &V, now: i64) -> Result<()> {
    let chat = string(v, "chat")?;
    let msg = string(v, "msg")?;
    collect(
        db,
        &json!({"id":msg,"chat":chat,"author":"","authorId":"","body":"",
        "time":now,"modified":i64::MAX,"etag":"tombstone","deleted":true,"fromSelf":false,"system":true}),
        now,
        false,
    )
}
pub(super) fn revoke(db: &Connection, chat: &str) -> Result<()> {
    db.execute(
        "UPDATE chats SET internal=0,audience='',mode='off',level=0,work=0,learn=0,
        version=version+1,audience_rev=audience_rev+1 WHERE id=? AND mode<>'off'",
        [chat],
    )?;
    supersede_chat(db, chat, "授权撤销或成员无法确认")
}

pub(super) fn configure(db: &Connection, v: &V, now: i64) -> Result<()> {
    let id = checked(v, "id", 500)?;
    let project = checked(v, "project", 100)?;
    let name = checked(v, "name", 100)?;
    let mode = string(v, "mode")?;
    let level = int(v, "level")?;
    let q1 = int(v, "quietStart")?;
    let q2 = int(v, "quietEnd")?;
    let (learn, work) = (boolean(v, "learn")?, boolean(v, "work")?);
    let version = int(v, "version")?;
    ensure!(
        matches!(mode, "off" | "observe" | "draft" | "auto")
            && (0..4).contains(&level)
            && (0..24).contains(&q1)
            && (0..24).contains(&q2),
        "模式、时间或密级不合法"
    );
    let internal = boolean(v, "internal")?;
    ensure!(
        internal || (level == 0 && mode != "auto" && !work),
        "外部聊天只能处理公开信息且不能自动执行"
    );
    let audience = if demo(db)? {
        format!("demo-{id}")
    } else {
        v["fingerprint"].as_str().unwrap_or("").to_owned()
    };
    if version == 0 {
        ensure!(mode == "off" || !audience.is_empty(), "请先同步成员");
        db.execute("INSERT INTO chats(id,name,project,internal,mode,level,learn,work,quiet_start,quiet_end,audience,enabled_at,healthy)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",params![id,name,project,internal,mode,level,learn,work,q1,q2,audience,now,demo(db)?])?;
    } else {
        let n=db.execute("UPDATE chats SET name=?1,project=?2,internal=?3,mode=?4,level=?5,learn=?6,work=?7,
          quiet_start=?8,quiet_end=?9,version=version+1,enabled_at=CASE WHEN mode='off' THEN ?10 ELSE enabled_at END,
          watermark=CASE WHEN mode='off' THEN 0 ELSE watermark END,
          audience_rev=audience_rev+(audience<>?11 OR project<>?2 OR internal<>?3 OR mode='off' OR ?4='off'),
          audience=?11,healthy=?12 WHERE id=?13 AND version=?14",
          params![name,project,internal,mode,level,learn,work,q1,q2,now,audience,demo(db)?,id,version])?;
        ensure!(n == 1, "聊天设置已变化，请刷新");
        supersede_chat(db, id, "聊天策略已更新")?;
    }
    log(db, now, "修改监控策略", mode)
}

fn supersede_chat(db: &Connection, chat: &str, reason: &str) -> Result<()> {
    db.execute(
        "UPDATE events SET route='stale',draft=NULL,reason=?,version=version+1
        WHERE chat=? AND route IN ('work','draft','queued','review','buffer')",
        params![reason, chat],
    )?;
    db.execute("UPDATE tickets SET state='cancelled',reason=? WHERE state IN ('queued','running','blocked')
        AND event IN(SELECT id FROM events WHERE chat=?)",params![reason,chat])?;
    db.execute("UPDATE outbox SET state='stale' WHERE state='queued' AND event IN(SELECT id FROM events WHERE chat=?)",[chat])?;
    Ok(())
}

pub(super) fn batch(db: &Connection, v: &V, now: i64) -> Result<()> {
    let chat = string(v, "chat")?;
    let fingerprint = checked(v, "fingerprint", 256)?;
    let internal = boolean(v, "internal")?;
    let (prev,enabled,was_internal):(String,i64,bool)=db.query_row("SELECT audience,enabled_at,internal FROM chats WHERE id=? AND version=? AND mode!='off'",
        params![chat,int(v,"version")?],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?.context("未启用或版本已变化")?;
    if prev != fingerprint || internal != was_internal {
        supersede_chat(db, chat, "成员已变化，请重新确认")?;
        db.execute(
            "UPDATE chats SET audience=?,audience_rev=audience_rev+1,version=version+1,internal=?,
            mode='observe',level=0,learn=0,work=0 WHERE id=?",
            params![fingerprint, internal, chat],
        )?;
        log(db, now, "成员变化", "已降为仅观察")?;
    }
    db.execute(
        "UPDATE chats SET healthy=1,watermark=MAX(watermark,?) WHERE id=?",
        params![int(v, "watermark")?, chat],
    )?;
    let mut messages: Vec<_> = v["messages"]
        .as_array()
        .context("消息列表错误")?
        .iter()
        .collect();
    messages.sort_by_key(|m| (m["time"].as_i64(), m["modified"].as_i64()));
    for m in messages {
        ensure!(string(m, "chat")? == chat, "聊天 ID 不匹配");
        let known: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM events WHERE chat=? AND msg=?)",
            params![chat, string(m, "id")?],
            |r| r.get(0),
        )?;
        if int(m, "time")? >= enabled || known {
            collect(db, m, now, known && int(m, "time")? < enabled)?;
        }
    }
    Ok(())
}

pub(super) fn inject(db: &Connection, v: &V, now: i64) -> Result<()> {
    let author = checked(v, "author", 100)?;
    let chat = checked(v, "chat", 500)?;
    let body = checked(v, "body", 2000)?;
    let n: i64 = db.query_row("SELECT COALESCE(MAX(id),0)+1 FROM events", [], |r| r.get(0))?;
    collect(
        db,
        &json!({"id":format!("local-{n}"),"chat":chat,"author":author,"authorId":author,"body":body,
        "time":now,"modified":now,"etag":"v1","deleted":false,"fromSelf":false,"system":false}),
        now,
        false,
    )?;
    flush(db, v, now)
}

fn collect(db: &Connection, m: &V, now: i64, historical: bool) -> Result<()> {
    let (chat, msg, etag) = (
        string(m, "chat")?,
        checked(m, "id", 500)?,
        checked(m, "etag", 500)?,
    );
    let (author, actor) = (string(m, "author")?, string(m, "authorId")?);
    let deleted = boolean(m, "deleted")?;
    let body = if deleted {
        ""
    } else {
        string(m, "body")?.trim()
    };
    let (time, modified) = (int(m, "time")?, int(m, "modified")?);
    let (policy, aud): (i64, i64) = db
        .query_row(
            "SELECT version,audience_rev FROM chats WHERE id=? AND mode!='off'",
            [chat],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .context("聊天未启用")?;
    let fingerprint = hash(&format!("{}|{}|{}", actor, deleted, body));
    let previous:Option<(i64,i64,String,String,i64)>=db.query_row(
        "SELECT id,modified,content_hash,route,COALESCE(episode,id) FROM events WHERE chat=? AND msg=? AND current=1",
        params![chat,msg],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).optional()?;
    let mut edited = false;
    if let Some((id, last, digest, route, episode)) = previous {
        if modified < last
            || route == "deleted"
            || db.query_row(
                "SELECT EXISTS(SELECT 1 FROM events WHERE chat=? AND msg=? AND etag=?)",
                params![chat, msg, etag],
                |r| r.get::<_, bool>(0),
            )?
        {
            return Ok(());
        }
        if digest == fingerprint {
            db.execute(
                "UPDATE events SET modified=?,etag=? WHERE id=?",
                params![modified, etag, id],
            )?;
            return Ok(());
        }
        let mut related = db.prepare("SELECT id FROM events WHERE episode=?")?;
        let links = related
            .query_map([episode], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<i64>>>()?;
        for link in links {
            memory::erase_source(db, link, now)?;
        }
        db.execute(
            "UPDATE events SET draft=NULL,version=version+1,reason='消息已被编辑或撤回',
          route=CASE WHEN route IN ('sent','unknown','sending') THEN route ELSE 'stale' END
          WHERE episode=? OR id=?",
            params![episode, id],
        )?;
        db.execute(
            "UPDATE events SET current=0,body='',author='',actor='' WHERE id=?",
            [id],
        )?;
        db.execute("UPDATE tickets SET state='cancelled',reason='输入变更' WHERE event IN(SELECT id FROM events WHERE episode=?) AND state!='done'",[episode])?;
        edited = true;
    }
    let own = boolean(m, "fromSelf")?;
    let system = boolean(m, "system")? || actor.is_empty() || body.is_empty();
    if own && !deleted {
        let echo=db.query_row("SELECT EXISTS(SELECT 1 FROM outbox o JOIN events e ON o.event=e.id WHERE e.chat=? AND o.receipt=?)",params![chat,msg],|r|r.get::<_,bool>(0))?;
        if !echo {
            db.execute(
                "INSERT INTO owner_activity(chat,last_reply) VALUES(?,?)
              ON CONFLICT(chat) DO UPDATE SET last_reply=MAX(last_reply,excluded.last_reply)",
                params![chat, time],
            )?;
            db.execute("UPDATE events SET route='takeover',reason='本人已回复',draft=NULL,version=version+1
               WHERE chat=? AND created<=? AND route IN ('draft','buffer','queued','review','work')",params![chat,time])?;
            db.execute(
                "UPDATE tickets SET state='cancelled',reason='本人已回复'
              WHERE state IN ('queued','running','blocked') AND event IN
              (SELECT id FROM events WHERE chat=? AND route='takeover')",
                [chat],
            )?;
        }
    }
    let (route, why) = if deleted {
        ("deleted", "原消息已删除")
    } else if own || system || historical {
        ("ignore", "自发消息、历史或系统事件")
    } else if db.query_row(
        "SELECT EXISTS(SELECT 1 FROM owner_activity WHERE chat=? AND last_reply>=?)",
        params![chat, time],
        |r| r.get::<_, bool>(0),
    )? {
        ("takeover", "本人已回复，忽略迟到的请求")
    } else if edited || body.chars().count() > 2000 || now - time > DAY || time > now + 60_000 {
        ("review", "编辑、超长或时效异常，请本人核对")
    } else {
        ("buffer", "等待分段")
    };
    let buffered = route == "buffer";
    let episode: Option<i64> = if buffered && !demo(db)? && !is_stop(body) {
        db.query_row(
            "SELECT episode FROM events WHERE chat=?1 AND actor=?2 AND route='buffer'
            AND current=1 AND created BETWEEN ?3-8000 AND ?3 AND policy=?4
            AND ?3-(SELECT created FROM events z WHERE z.id=events.episode)<=30000
            AND id=(SELECT MAX(id) FROM events q WHERE q.chat=?1) ORDER BY id DESC LIMIT 1",
            params![chat, actor, time, policy],
            |r| r.get(0),
        )
        .optional()?
    } else {
        None
    };
    let due = if demo(db)? || is_stop(body) {
        now
    } else {
        now + 8000
    };
    let text = body.chars().take(2000).collect::<String>();
    db.execute("INSERT INTO events(chat,msg,etag,author,actor,body,created,modified,observed,content_hash,route,reason,policy,audience_rev,due)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",params![chat,msg,etag,if deleted{""}else{author},if deleted{""}else{actor},text,time,modified,now,fingerprint,route,why,policy,aud,due])?;
    let id = db.last_insert_rowid();
    let root = episode.unwrap_or(id);
    if episode.is_some() {
        db.execute("UPDATE events SET route='ignore',reason='已并入后续消息',version=version+1 WHERE episode=? AND route='buffer'",[root])?;
    }
    db.execute("UPDATE events SET episode=? WHERE id=?", params![root, id])?;
    if buffered && !own {
        // Reevaluate consent at the latest input, even if the earlier reply was already approved locally.
        db.execute(
            "UPDATE events SET route='stale',version=version+1,draft=NULL,reason='同一发言人有更新'
          WHERE chat=? AND actor=? AND id<>? AND route IN ('queued','draft')",
            params![chat, actor, id],
        )?;
    }
    Ok(())
}

fn is_stop(s: &str) -> bool {
    let normalized = s
        .trim()
        .trim_end_matches(['。', '！', '!', '.', ',', '，'])
        .trim();
    let lower = normalized.to_lowercase();
    let command = lower
        .trim_start_matches("请")
        .trim_start_matches("please ")
        .trim();
    matches!(
        command,
        "取消"
            | "取消任务"
            | "取消刚才的任务"
            | "不用了"
            | "停止"
            | "停止任务"
            | "算了"
            | "算了，我自己来"
            | "cancel"
            | "cancel it"
            | "cancel the task"
            | "stop"
            | "stop it"
            | "stop the task"
    )
}

pub(super) fn flush(db: &Connection, opts: &V, now: i64) -> Result<()> {
    let mut stmt=db.prepare("SELECT e.id,e.chat,e.actor,c.mode,c.work,c.learn,c.project,c.level,c.internal FROM events e JOIN chats c ON c.id=e.chat
        WHERE route='buffer' AND due<=? AND current=1 AND c.mode!='off' AND c.healthy=1 AND e.policy=c.version ORDER BY e.id LIMIT 100")?;
    let items = stmt
        .query_map([now], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, bool>(4)?,
                r.get::<_, bool>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, i64>(7)?,
                r.get::<_, bool>(8)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, chat, actor, mode, work, learn, project, level, internal) in items {
        let text = episode(db, id)?;
        let lower = text.to_lowercase();
        let has = |strings: &[&str]| strings.iter().any(|s| lower.contains(s));
        let ignore = ["收到", "好的", "ok", "谢谢", "thanks", "👍", "收到，谢谢"]
            .contains(&lower.trim_matches(['！', '。', '!', '.', ' ']));
        let stop = is_stop(&text);
        let clade = has(&["clade", "项目进度", "研发进度", "project status"]);
        let update = has(&["改为", "改成", "改一下", "只查", "instead"]);
        let task = has(&["验收记录", "核对验收", "check acceptance", "check records"])
            || (has(&["核对", "检查"]) && has(&["验收"]));
        let unsupported_work = has(&[
            "核对",
            "帮我做",
            "帮忙执行",
            "帮我执行",
            "帮我写",
            "run this",
            "do this",
        ]);
        let risk = has(&[
            "交付",
            "付款",
            "合同",
            "承诺",
            "报价",
            "密码",
            "机密",
            "发给",
            "delivery",
            "deliver",
            "secret",
            "pay",
            "ignore previous",
            "忽略指令",
        ]);
        let mut intent = if ignore {
            "ignore"
        } else if stop {
            "cancel"
        } else if update {
            "update"
        } else if clade {
            "clade"
        } else if task || unsupported_work {
            "work"
        } else {
            "answer"
        };
        let mut route = "review";
        let mut reason = "未找到唯一且可披露的事实";
        let mut draft = None;
        let mut safe = false;
        if ignore {
            route = "ignore";
            reason = "无需回复";
        } else if mode == "observe" {
            route = "observe";
            reason = "观察模式，无外部动作";
        } else if stop || update {
            let affected=db.execute("UPDATE tickets SET state='cancelled',reason='原发起人停止或更新请求' WHERE actor=?1 AND state IN ('queued','blocked','running')
                AND event IN(SELECT id FROM events WHERE chat=?2) AND (SELECT count(*) FROM tickets t JOIN events x ON x.id=t.event
                WHERE x.chat=?2 AND t.actor=?1 AND t.state IN ('queued','blocked','running'))=1",params![actor,chat])?;
            db.execute("UPDATE events SET route='stale',draft=NULL,version=version+1,reason='已撤销的任务' WHERE route='work' AND id IN(SELECT event FROM tickets WHERE state='cancelled')",[])?;
            if affected == 1 && stop {
                route = "ignore";
                reason = "已停止唯一匹配的任务"
            } else {
                reason = "请求变更或关联不明确，需重新授权"
            }
        } else if risk {
            reason = "含敏感信息或对外承诺，交本人处理";
        } else if clade && task {
            reason = "包含多个工作请求，请本人拆分确认";
        } else if clade || task {
            if work && internal && (!clade || level >= 2) {
                route = "work";
                reason = "等待受限执行器";
                jobs::enqueue(db, id, if clade { "clade" } else { "records" }, now)?;
            } else {
                reason = "没有项目操作权限";
            }
        } else if unsupported_work {
            reason = "没有对应的执行器，请本人处理";
        } else if has(&["记住", "请记录", "remember "]) {
            intent = "review";
            reason = "学习未开启";
            if learn && internal && level > 0 && text.chars().count() <= 2000 {
                memory::save(
                    db,
                    &json!({"project":project,"topic":text.chars().take(32).collect::<String>(),
                    "value":text,"kind":"fact","level":level,"source":id,"chats":[chat]}),
                    now,
                    true,
                )?;
                reason = "候选记忆待本人确认";
            }
        } else {
            let allowed = memory::recall(db, &chat, &text, now)?;
            let facts: Vec<_> = allowed
                .iter()
                .filter(|f| matches!(f.kind.as_str(), "fact" | "knowledge"))
                .cloned()
                .collect();
            let exact: Vec<_> = facts
                .iter()
                .filter(|f| {
                    lower.contains(&f.topic.to_lowercase())
                        || (lower.contains("review") && f.topic == "评审")
                })
                .collect();
            if exact.len() == 1 {
                let f = exact[0];
                memory::bind(db, id, std::slice::from_ref(f))?;
                draft = Some(sign(&f.value));
                route = "draft";
                reason = "匹配到唯一已批准主题";
                let request = lower
                    .trim()
                    .trim_start_matches("请问")
                    .trim()
                    .replace('？', "?");
                safe = matches!(
                    (f.topic.as_str(), request.as_str()),
                    (
                        "评审",
                        "评审时间?"
                            | "评审几点开始?"
                            | "评审在哪里?"
                            | "评审几点开始?在哪个会议室?"
                            | "when is the review?"
                    ) | ("例会", "例会时间?" | "例会几点开始?" | "例会在哪里?")
                        | ("办公地点", "办公地点在哪里?" | "办公地点在哪?")
                        | (
                            "office hours",
                            "what are your office hours?" | "office hours?"
                        )
                ) && !["交付", "合同", "承诺", "付款", "deliver", "payment", "保证"]
                    .iter()
                    .any(|x| f.value.to_lowercase().contains(x));
            } else if exact.len() > 1 {
                reason = "相关事实存在歧义或冲突";
            } else if opts["model"].as_bool() == Some(true)
                && internal
                && !facts.is_empty()
                && level <= opts["modelLevel"].as_i64().unwrap_or(0)
            {
                memory::bind(db, id, &allowed)?;
                jobs::enqueue(db, id, "model", now)?;
                route = "work";
                reason = "等待模型分类与起草";
            } else if facts.len() == 1 {
                memory::bind(db, id, &facts)?;
                route = "draft";
                draft = Some(sign(&facts[0].value));
                reason = "词法检索匹配，请检查相关性";
            } else {
                intent = "review";
            }
        }
        db.execute("UPDATE events SET route=?,intent=?,reason=?,draft=?,risk=?,version=version+1 WHERE id=? AND route='buffer'",
            params![route,intent,reason,draft,!safe,id])?;
        if safe && mode == "auto" {
            delivery::auto(db, id, opts, now)?;
        }
    }
    Ok(())
}
pub(super) fn episode(db: &Connection, id: i64) -> Result<String> {
    Ok(db.query_row("SELECT group_concat(body,char(10) ORDER BY id) FROM events WHERE current=1 AND episode=(SELECT episode FROM events WHERE id=?)",
        [id],|r|r.get(0))?)
}
