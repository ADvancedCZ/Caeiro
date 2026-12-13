use rusqlite::{Connection, Result};

pub(crate) struct Evidence {
    pub id: String,
    pub rev: i64,
    pub audience_rev: i64,
    pub policy_rev: i64,
    pub value: String,
}

// Resolve the destination from the input event. Neither a worker nor a prompt
// gets to choose a different audience. Zero or ambiguous results require review.
pub(crate) fn resolve(db: &Connection, event: i64, topic: &str) -> Result<Option<Evidence>> {
    let mut query = db.prepare(
        "SELECT x.fact,x.rev,x.audience_rev,x.policy_rev,x.value
         FROM reply_context x JOIN event e ON e.chat=x.chat
         WHERE e.id=?1 AND x.topic=?2 LIMIT 2",
    )?;
    let mut matches = query.query_map(rusqlite::params![event, topic], |r| {
        Ok(Evidence {
            id: r.get(0)?,
            rev: r.get(1)?,
            audience_rev: r.get(2)?,
            policy_rev: r.get(3)?,
            value: r.get(4)?,
        })
    })?;
    let first = matches.next().transpose()?;
    if matches.next().transpose()?.is_some() {
        return Ok(None);
    }
    Ok(first)
}
