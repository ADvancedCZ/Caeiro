use rusqlite::{Connection, OptionalExtension, Result, params};

pub(crate) struct Message<'a> {
    pub chat: &'a str,
    pub id: &'a str,
    // Local replay ordering, not a numeric interpretation of a Graph etag.
    pub rev: i64,
    pub time: &'a str,
    pub author: &'a str,
    pub body: &'a str,
    pub from_self: bool,
}

pub(crate) fn collect(db: &Connection, msg: &Message<'_>) -> Result<Option<i64>> {
    if msg.from_self {
        return Ok(None);
    }
    db.query_row(
        "INSERT INTO event(chat,msg,rev,at,author,body)
         SELECT ?1,?2,?3,?4,?5,?6 FROM chat WHERE id=?1 AND mode!='off'
           AND NOT EXISTS (SELECT 1 FROM event WHERE chat=?1 AND msg=?2 AND rev>=?3)
         RETURNING id",
        params![msg.chat, msg.id, msg.rev, msg.time, msg.author, msg.body],
        |r| r.get(0),
    )
    .optional()
}
