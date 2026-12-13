use crate::memory;
use rusqlite::{Connection, Result, params};

pub(crate) fn compose(db: &Connection, event: i64, topic: &str) -> Result<&'static str> {
    let Some(fact) = memory::resolve(db, event, topic)? else {
        return Ok("review");
    };
    db.execute(
        "INSERT INTO draft(event,audience_rev,policy_rev,fact,fact_rev,body)
         VALUES (?1,?2,?3,?4,?5,?6)",
        params![
            event,
            fact.audience_rev,
            fact.policy_rev,
            fact.id,
            fact.rev,
            format!("{}\n（AI 助手回复）", fact.value)
        ],
    )?;
    Ok("draft")
}

// Replay preview only. A future sender must revalidate against live identity,
// membership, approval, evidence and message state immediately before delivery.
pub(crate) fn preview(db: &Connection, event: i64) -> Result<Option<String>> {
    use rusqlite::OptionalExtension;
    db.query_row(
        "SELECT d.body FROM draft d JOIN event e ON e.id=d.event
         JOIN reply_context x ON x.chat=e.chat AND x.fact=d.fact AND x.rev=d.fact_rev
          AND x.audience_rev=d.audience_rev AND x.policy_rev=d.policy_rev
         WHERE d.event=?1 AND NOT d.invalidated
          AND NOT EXISTS (SELECT 1 FROM event n WHERE n.chat=e.chat AND n.msg=e.msg AND n.rev>e.rev)
          AND NOT EXISTS (SELECT 1 FROM reply_context y
                          WHERE y.chat=e.chat AND y.topic=x.topic AND y.fact<>x.fact)",
        [event],
        |r| r.get(0),
    )
    .optional()
}
