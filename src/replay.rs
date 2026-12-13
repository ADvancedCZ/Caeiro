use crate::{collector::Message, reply, router, worker};
use rusqlite::{Connection, Result};
use serde_json::{Value, json};

pub(crate) fn setup() -> Result<Connection> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(include_str!("../replay/schema.sql"))?;
    db.execute_batch(include_str!("../replay/seed.sql"))?;
    Ok(db)
}

pub(crate) fn run() -> Result<Value> {
    let mut db = setup()?;
    let inputs = [
        ("project", "m1", "09:12", "周可", "收到，谢谢！"),
        ("design", "m2", "09:28", "林晓", "下一版的草图出来了吗？"),
        (
            "dev",
            "m3",
            "09:36",
            "陈远",
            "请帮忙核对一下验收记录，有几项没通过？",
        ),
        ("client", "m4", "09:41", "沈然", "这周能交付吗？"),
        (
            "project",
            "m5",
            "09:45",
            "许言",
            "评审几点开始？在哪个会议室？",
        ),
        (
            "project",
            "m5",
            "09:45",
            "许言",
            "评审几点开始？在哪个会议室？",
        ),
    ];
    for (chat, id, time, author, body) in inputs {
        router::receive(
            &mut db,
            &Message {
                chat,
                id,
                time,
                author,
                body,
                rev: 1,
                from_self: false,
            },
        )?;
    }
    while worker::run_next(&mut db)?.is_some() {}
    let mut chats =
        db.prepare("SELECT id,name,audience,mode,clearance FROM chat ORDER BY rowid")?;
    let chats = chats
        .query_map([], |r| {
            Ok(json!({
                "id":r.get::<_,String>(0)?, "name":r.get::<_,String>(1)?,
                "audience":r.get::<_,String>(2)?, "mode":r.get::<_,String>(3)?,
                "level":r.get::<_,i64>(4)?
            }))
        })?
        .collect::<Result<Vec<_>>>()?;

    let mut events = db.prepare(
        "SELECT e.id,e.chat,at,author,e.body,e.route,t.id
         FROM event e LEFT JOIN ticket t ON t.event=e.id ORDER BY e.id DESC",
    )?;
    let events = events
        .query_map([], |r| {
            let id = r.get::<_, i64>(0)?;
            Ok(json!({
                "id":id, "chat":r.get::<_,String>(1)?, "time":r.get::<_,String>(2)?,
                "author":r.get::<_,String>(3)?, "body":r.get::<_,String>(4)?,
                "route":r.get::<_,String>(5)?, "ticket":r.get::<_,Option<i64>>(6)?,
                "draft":reply::preview(&db,id)?
            }))
        })?
        .collect::<Result<Vec<_>>>()?;
    Ok(json!({"chats":chats,"events":events,"inputs":inputs.len()}))
}

pub(crate) fn script(data: &Value) -> String {
    format!(
        "// Synthetic replay. Regenerate with cargo run --locked -- --dashboard.\nwindow.REPLAY = {data:#};\n"
    )
}
