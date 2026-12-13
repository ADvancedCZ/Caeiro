use super::*;
use std::collections::{HashMap, HashSet};

pub(super) fn save(db: &Connection, v: &V, now: i64, candidate: bool) -> Result<()> {
    let project = checked(v, "project", 100)?;
    let topic = checked(v, "topic", 100)?;
    let value = checked(v, "value", 2000)?;
    let level = int(v, "level")?;
    let kind = string(v, "kind")?;
    ensure!(
        (0..=3).contains(&level) && matches!(kind, "fact" | "style" | "persona" | "knowledge"),
        "无效记忆类型或密级"
    );
    let chats = v["chats"].as_array().context("请指定受众")?;
    ensure!(
        !chats.is_empty() && chats.len() <= 100,
        "必须明确指定可见聊天"
    );
    let mut source = v["source"].as_i64();
    let mut id = v["id"].as_i64().unwrap_or(0);
    let rev = if id > 0 {
        let old = int(v, "rev")?;
        let (prev,origin):(String,Option<i64>)=db.query_row(
            "SELECT project,source FROM facts WHERE id=? AND rev=? AND status IN ('active','candidate')",
            params![id,old],|r|Ok((r.get(0)?,r.get(1)?))).optional()?.context("记忆版本已变化")?;
        ensure!(prev == project, "不能改变记忆所属项目");
        if origin.is_some() {
            source = origin;
        }
        invalidate(db, id, "记忆已修订")?;
        db.execute(
            "UPDATE facts SET status='retired',ended=? WHERE id=? AND rev=?",
            params![now, id, old],
        )?;
        old + 1
    } else {
        id = db.query_row("SELECT COALESCE(MAX(id),0)+1 FROM facts", [], |r| r.get(0))?;
        1
    };
    if let Some(origin) = source {
        ensure!(
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM events e JOIN chats c ON e.chat=c.id
            WHERE e.id=? AND e.current=1 AND c.learn=1 AND c.mode!='off' AND c.project=?
            AND e.audience_rev=c.audience_rev AND e.route NOT IN ('ignore','deleted','stale'))",
                params![origin, project],
                |r| r.get::<_, bool>(0)
            )?,
            "来源未获学习授权或已失效"
        );
    }
    let until = v["validUntil"].as_i64();
    let start = v["validFrom"].as_i64().unwrap_or(now);
    ensure!(until.is_none_or(|t| t > start && t > now), "有效期错误");
    db.execute("INSERT INTO facts(id,rev,project,topic,value,kind,level,source,status,recorded,valid_from,valid_until)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",params![id,rev,project,topic,value,kind,level,source,if candidate{"candidate"}else{"active"},now,start,until])?;
    for dest in chats {
        let chat = dest.as_str().context("无效受众")?;
        let n = db.execute(
            "INSERT INTO grants(fact,rev,chat,audience_rev,can_read,disclose)
         SELECT ?1,?2,id,audience_rev,1,?3 FROM chats WHERE id=?4 AND project=?5 AND mode!='off'
         AND audience!='' AND level>=?6 AND (internal=1 OR ?6=0) AND healthy=1",
            params![id, rev, !candidate, chat, project, level],
        )?;
        ensure!(n == 1, "目标聊天未同步、密级不足或项目不匹配");
        if !candidate {
            // Even a new, separately recorded conflicting fact invalidates replies
            // that relied on the same topic for that audience.
            db.execute("UPDATE events SET route='stale',draft=NULL,version=version+1,reason='同主题依据已变更'
              WHERE chat=? AND route IN ('draft','queued','work') AND id IN
              (SELECT d.event FROM dependencies d JOIN facts f ON f.id=d.fact AND f.rev=d.rev WHERE f.topic=?)",params![chat,topic])?;
        }
    }
    log(
        db,
        now,
        if candidate {
            "提取候选"
        } else {
            "确认记忆"
        },
        &format!("#{id} v{rev}"),
    )?;
    Ok(())
}
fn invalidate(db: &Connection, id: i64, reason: &str) -> Result<()> {
    db.execute("UPDATE events SET route=CASE WHEN route IN ('sent','sending','unknown','deleted') THEN route ELSE 'stale' END,
        draft=NULL,reason=?,version=version+1 WHERE id IN (SELECT event FROM dependencies WHERE fact=?)",params![reason,id])?;
    db.execute("UPDATE outbox SET state='stale' WHERE state='queued' AND event IN(SELECT event FROM dependencies WHERE fact=?)",[id])?;
    Ok(())
}
pub(super) fn forget(db: &Connection, id: i64, rev: i64, now: i64) -> Result<()> {
    let n=db.execute("UPDATE facts SET value='',topic='',status='deleted',ended=? WHERE id=? AND rev=? AND status IN ('active','candidate')",params![now,id,rev])?;
    ensure!(n == 1, "记忆版本已变化");
    invalidate(db, id, "依据已删除")?;
    db.execute(
        "UPDATE facts SET value='',topic='',status='deleted',ended=? WHERE id=?",
        params![now, id],
    )?;
    db.execute("DELETE FROM grants WHERE fact=?", [id])?;
    log(db, now, "遗忘记忆", &format!("#{id}"))
}
pub(super) fn erase_source(db: &Connection, source: i64, now: i64) -> Result<()> {
    let mut stmt =
        db.prepare("SELECT id,rev FROM facts WHERE source=? AND status IN ('active','candidate')")?;
    let linked = stmt
        .query_map([source], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, rev) in linked {
        forget(db, id, rev, now)?;
    }
    Ok(())
}
pub(super) fn purge(db: &Connection, now: i64, days: i64) -> Result<()> {
    ensure!((1..=3650).contains(&days), "无效保留期");
    let cutoff = now - days * DAY;
    let mut stmt =
        db.prepare("SELECT id FROM events WHERE observed<? AND (body!='' OR draft IS NOT NULL)")?;
    let expired = stmt
        .query_map([cutoff], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<i64>>>()?;
    for id in expired {
        erase_source(db, id, now)?;
    }
    db.execute("UPDATE events SET body='',draft=NULL,author='',actor='',reason='已到保留期',version=version+1,
        route=CASE WHEN route IN ('unknown','sending','sent') THEN route ELSE 'deleted' END
        WHERE observed<? AND (body!='' OR draft IS NOT NULL)",[cutoff])?;
    db.execute("DELETE FROM audit WHERE at<?", [cutoff])?;
    Ok(())
}

#[derive(Debug, Clone)]
pub(super) struct Fact {
    pub id: i64,
    pub rev: i64,
    pub topic: String,
    pub value: String,
    pub kind: String,
}

fn terms(s: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut word = String::new();
    let mut last = None;
    for c in s.to_lowercase().chars().chain([' ']) {
        if c.is_ascii_alphanumeric() || c == '-' {
            word.push(c);
            last = None;
            continue;
        }
        if !word.is_empty() {
            tokens.push(std::mem::take(&mut word));
        }
        if ('\u{3400}'..='\u{9fff}').contains(&c) {
            if let Some(p) = last {
                tokens.push(format!("{p}{c}"));
            }
            last = Some(c);
        } else {
            last = None;
        }
    }
    tokens
}

// BM25 within an already authorised corpus. Keep the full topic as a separate
// exact signal for short Chinese project names and mixed-language ticket IDs.
pub(super) fn recall(db: &Connection, chat: &str, query: &str, now: i64) -> Result<Vec<Fact>> {
    let mut stmt = db.prepare(
        "SELECT id,rev,topic,value,kind FROM visible WHERE chat=?1 AND recorded<=?2
        AND valid_from<=?2 AND (valid_until IS NULL OR valid_until>?2) ORDER BY id",
    )?;
    let facts = stmt
        .query_map(params![chat, now], |r| {
            Ok(Fact {
                id: r.get(0)?,
                rev: r.get(1)?,
                topic: r.get(2)?,
                value: r.get(3)?,
                kind: r.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut styles = Vec::new();
    let mut docs = Vec::new();
    let mut freq = HashMap::<String, usize>::new();
    let query_tokens: HashSet<_> = terms(query).into_iter().collect();
    for f in facts {
        if matches!(f.kind.as_str(), "style" | "persona") {
            styles.push(f);
            continue;
        }
        let words = terms(&format!("{} {} {}", f.topic, f.topic, f.value));
        for w in words.iter().collect::<HashSet<_>>() {
            *freq.entry(w.clone()).or_default() += 1;
        }
        docs.push((f, words));
    }
    let n = docs.len().max(1) as f64;
    let avg = docs.iter().map(|(_, w)| w.len()).sum::<usize>() as f64 / n;
    let mut scored = Vec::new();
    for (f, words) in docs {
        let mut score = 0.0;
        for token in &query_tokens {
            let hits = words.iter().filter(|t| *t == token).count() as f64;
            if hits == 0.0 {
                continue;
            }
            let df = freq[token] as f64;
            score += ((n + 1.0) / (df + 0.5)).ln() * hits * 2.2
                / (hits + 1.2 * (0.25 + 0.75 * words.len() as f64 / avg.max(1.0)));
        }
        let q = query.to_lowercase();
        let topic = f.topic.to_lowercase();
        if q.contains(&topic)
            || (q.contains("review") && topic == "评审")
            || (q.contains("acceptance") && topic == "验收")
        {
            score += 10.0;
        }
        if score > 0.0 {
            scored.push((score, f));
        }
    }
    scored.sort_by(|a, b| b.0.total_cmp(&a.0));
    let mut out: Vec<_> = scored.into_iter().take(5).map(|(_, f)| f).collect();
    out.extend(styles.into_iter().take(2));
    Ok(out)
}
pub(super) fn bind(db: &Connection, event: i64, facts: &[Fact]) -> Result<()> {
    for f in facts {
        db.execute(
            "INSERT OR IGNORE INTO dependencies VALUES (?,?,?)",
            params![event, f.id, f.rev],
        )?;
    }
    Ok(())
}
pub(super) fn valid(db: &Connection, event: i64, now: i64) -> Result<bool> {
    Ok(db.query_row("SELECT NOT EXISTS(SELECT 1 FROM dependencies d JOIN events e ON e.id=d.event
        WHERE e.id=?1 AND NOT EXISTS (SELECT 1 FROM visible f WHERE f.chat=e.chat AND f.id=d.fact AND f.rev=d.rev
          AND f.valid_from<=?2 AND (f.valid_until IS NULL OR f.valid_until>?2)
          AND NOT EXISTS (SELECT 1 FROM visible g WHERE g.chat=f.chat AND g.id<>f.id AND g.topic=f.topic
            AND g.kind=f.kind AND g.valid_from<=?2 AND (g.valid_until IS NULL OR g.valid_until>?2))))",
        params![event,now], |r|r.get(0))?)
}
