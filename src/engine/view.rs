use super::*;
fn rows(
    db: &Connection,
    sql: &str,
    read: impl FnMut(&rusqlite::Row<'_>) -> rusqlite::Result<V>,
) -> Result<Vec<V>> {
    Ok(db
        .prepare(sql)?
        .query_map([], read)?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}
pub(super) fn config(db: &Connection) -> Result<V> {
    Ok(V::Array(rows(
        db,
        "SELECT id,version,enabled_at,watermark,internal,healthy,audience FROM chats WHERE mode!='off'",
        |r| {
            Ok(
                json!({"id":r.get::<_,String>(0)?,"version":r.get::<_,i64>(1)?,"enabledAt":r.get::<_,i64>(2)?,"watermark":r.get::<_,i64>(3)?,
            "internal":r.get::<_,bool>(4)?,"healthy":r.get::<_,bool>(5)?,"audience":r.get::<_,String>(6)?}),
            )
        },
    )?))
}
pub(super) fn state(db: &Connection, now: i64) -> Result<V> {
    delivery::expire(db, now)?;
    let mut chats = rows(
        db,
        "SELECT id,name,project,internal,mode,level,learn,work,quiet_start,quiet_end,version,healthy FROM chats ORDER BY rowid",
        |r| {
            Ok(
                json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"project":r.get::<_,String>(2)?,
            "internal":r.get::<_,bool>(3)?,"mode":r.get::<_,String>(4)?,"level":r.get::<_,i64>(5)?,
            "learn":r.get::<_,bool>(6)?,"work":r.get::<_,bool>(7)?,"quietStart":r.get::<_,i64>(8)?,"quietEnd":r.get::<_,i64>(9)?,
            "version":r.get::<_,i64>(10)?,"healthy":r.get::<_,bool>(11)?}),
            )
        },
    )?;
    for c in &mut chats {
        let mut best = (0, false);
        for topic in ["评审", "例会", "办公地点", "office hours"] {
            let score = delivery::samples(db, string(c, "id")?, topic, now)?;
            best = best.max(score);
        }
        c["samples"] = json!(best.0);
        c["autoReady"] = json!(best.1);
    }
    let events=rows(db,"SELECT e.id,e.chat,e.author,
         CASE WHEN e.route NOT IN ('deleted','ignore') THEN (SELECT group_concat(z.body,char(10) ORDER BY z.id) FROM events z WHERE z.episode=e.episode AND z.current=1) ELSE e.body END,
         e.created,CASE WHEN e.route='buffer' THEN 'observe' ELSE e.route END,e.intent,e.reason,e.draft,e.version,t.id,
         (SELECT json_group_array(f.topic||' · v'||f.rev) FROM dependencies d JOIN facts f ON d.fact=f.id AND d.rev=f.rev WHERE d.event=e.id AND f.status='active')
         FROM events e LEFT JOIN tickets t ON e.id=t.event WHERE (e.current=1 AND e.reason!='已并入后续消息') OR e.route IN ('unknown','sending')
         ORDER BY e.route='unknown' DESC,e.created DESC,e.id DESC LIMIT 500",|r|{
         let mut evidence:Vec<String>=serde_json::from_str(&r.get::<_,String>(11)?).unwrap_or_default();
         if let Some(id)=r.get::<_,Option<i64>>(10)?{evidence.push(format!("工单 #{id}"));}
         Ok(json!({"id":r.get::<_,i64>(0)?,"chat":r.get::<_,String>(1)?,"author":r.get::<_,String>(2)?,
            "body":r.get::<_,Option<String>>(3)?.unwrap_or_default(),"time":r.get::<_,i64>(4)?,"route":r.get::<_,String>(5)?,
            "intent":r.get::<_,String>(6)?,"reason":r.get::<_,String>(7)?,"draft":r.get::<_,Option<String>>(8)?,
            "version":r.get::<_,i64>(9)?,"ticket":r.get::<_,Option<i64>>(10)?,"evidence":evidence}))
         })?;
    let facts=rows(db,"SELECT id,rev,project,topic,value,level,kind,source,status,valid_from,valid_until,
        (SELECT json_group_array(g.chat) FROM grants g JOIN chats c ON g.chat=c.id AND g.audience_rev=c.audience_rev
         WHERE g.fact=f.id AND g.rev=f.rev) FROM facts f WHERE status IN ('candidate','active') ORDER BY recorded DESC,id DESC",|r|
        Ok(json!({"id":r.get::<_,i64>(0)?,"rev":r.get::<_,i64>(1)?,"project":r.get::<_,String>(2)?,"topic":r.get::<_,String>(3)?,
            "value":r.get::<_,String>(4)?,"level":r.get::<_,i64>(5)?,"kind":r.get::<_,String>(6)?,
            "source":r.get::<_,Option<i64>>(7)?,"status":r.get::<_,String>(8)?,"validFrom":r.get::<_,i64>(9)?,
            "validUntil":r.get::<_,Option<i64>>(10)?,"chats":serde_json::from_str::<V>(&r.get::<_,String>(11)?).unwrap_or(json!([]))})))?;
    let tickets = rows(
        db,
        "SELECT t.id,e.chat,t.event,t.state,t.kind,t.reason,t.digest FROM tickets t JOIN events e ON e.id=t.event ORDER BY t.id DESC LIMIT 500",
        |r| {
            Ok(
                json!({"id":r.get::<_,i64>(0)?,"chat":r.get::<_,String>(1)?,"event":r.get::<_,i64>(2)?,
            "state":r.get::<_,String>(3)?,"kind":r.get::<_,String>(4)?,"reason":r.get::<_,String>(5)?,
            "digest":r.get::<_,Option<String>>(6)?}),
            )
        },
    )?;
    let audit = rows(
        db,
        "SELECT at,action,detail FROM audit ORDER BY id DESC LIMIT 100",
        |r| {
            Ok(json!({
        "at":r.get::<_,i64>(0)?,"action":r.get::<_,String>(1)?,"detail":r.get::<_,String>(2)?}))
        },
    )?;
    Ok(
        json!({"chats":chats,"events":events,"facts":facts,"tickets":tickets,"audit":audit,
        "mode":if demo(db)?{"demo"}else{"live"},"paused":paused(db)?}),
    )
}
pub(super) fn seed(db: &Connection, now: i64) -> Result<()> {
    for (id, name, mode, level, internal, project) in [
        ("project", "北辰 · 项目协作", "draft", 1, true, "北辰"),
        ("client", "北辰 · 客户沟通", "draft", 0, false, "北辰"),
        ("dev", "北辰 · 研发小组", "draft", 2, true, "北辰"),
        ("design", "设计周会", "observe", 1, true, "设计"),
        ("private", "个人聊天", "off", 0, true, "个人"),
    ] {
        inbox::configure(
            db,
            &json!({"id":id,"name":name,"mode":mode,"project":project,"level":level,
            "internal":internal,"learn":id=="dev","work":id=="dev","quietStart":0,"quietEnd":0,"version":0}),
            now - 600_000,
        )?;
    }
    for (topic, value, level, chats) in [
        (
            "评审",
            "评审安排在周四 14:00，地点是 3 号会议室。",
            1,
            json!(["project", "dev"]),
        ),
        (
            "内部排期",
            "项目已调整至周一，暂不对外公布。",
            2,
            json!(["dev"]),
        ),
        ("验收", "共 8 项，7 项通过，1 项待复测。", 1, json!(["dev"])),
    ] {
        memory::save(
            db,
            &json!({"project":"北辰","kind":"fact","topic":topic,"value":value,"level":level,"chats":chats}),
            now - 500_000,
            false,
        )?;
    }
    for (i, (chat, author, body)) in [
        ("project", "周可", "收到，谢谢！"),
        ("design", "林晓", "下一版草图出来了吗？"),
        ("dev", "陈远", "请核对一下验收记录，有几项没通过？"),
        ("client", "沈然", "这周能交付吗？"),
        ("project", "许言", "评审几点开始？在哪个会议室？"),
    ]
    .into_iter()
    .enumerate()
    {
        inbox::inject(
            db,
            &json!({"chat":chat,"author":author,"body":body}),
            now - (5 - i as i64) * 60_000,
        )?;
    }
    Ok(())
}
