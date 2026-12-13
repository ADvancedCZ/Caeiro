use crate::reply;
use rusqlite::{Connection, OptionalExtension, Result, params};

// One transaction is sufficient for this local, read-only fixture. A real
// executor needs a lease and must never hold the transaction across I/O.
pub(crate) fn run_next(db: &mut Connection) -> Result<Option<i64>> {
    let tx = db.transaction()?;
    let next = tx
        .query_row(
            "SELECT t.event, c.mode='draft' AND c.can_check
                 AND c.audience_rev=t.audience_rev AND c.policy_rev=t.policy_rev
         FROM ticket t JOIN event e ON e.id=t.event JOIN chat c ON c.id=e.chat
         WHERE state='queued' AND capability='fixture.checklist.read'
         ORDER BY t.id LIMIT 1",
            [],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, bool>(1)?)),
        )
        .optional()?;
    let Some((event, allowed)) = next else {
        return Ok(None);
    };
    // The mock executor returns a lookup key, never text for direct forwarding.
    let (state, route) = if allowed {
        ("done", reply::compose(&tx, event, "checks")?)
    } else {
        ("cancelled", "review")
    };
    tx.execute(
        "UPDATE ticket SET state=?1 WHERE event=?2",
        params![state, event],
    )?;
    tx.execute(
        "UPDATE event SET route=?1 WHERE id=?2",
        params![route, event],
    )?;
    tx.commit()?;
    Ok(Some(event))
}
