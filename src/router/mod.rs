use crate::classifier::{self, Intent};
use crate::collector::{self, Message};
use crate::reply;
use rusqlite::{Connection, Result, params};

pub(crate) fn receive(db: &mut Connection, msg: &Message<'_>) -> Result<Option<i64>> {
    let tx = db.transaction()?;
    let Some(event) = collector::collect(&tx, msg)? else {
        return Ok(None);
    };
    let mode: String = tx.query_row("SELECT mode FROM chat WHERE id=?1", [msg.chat], |r| {
        r.get(0)
    })?;
    tx.execute(
        "UPDATE ticket SET state='cancelled' WHERE state='queued' AND event IN
               (SELECT id FROM event WHERE chat=?1 AND msg=?2 AND rev<?3)",
        params![msg.chat, msg.id, msg.rev],
    )?;
    let route = match classifier::classify(msg.body) {
        Intent::Ignore => "ignore",
        _ if mode == "observe" => "observe",
        Intent::AskOwner => "review",
        Intent::Answer(topic) => reply::compose(&tx, event, topic)?,
        Intent::CheckRecords => {
            let count = tx.execute(
                "INSERT INTO ticket(event,audience_rev,policy_rev,state,capability)
                 SELECT ?1,audience_rev,policy_rev,'queued','fixture.checklist.read'
                 FROM chat WHERE id=?2 AND can_check AND mode='draft'",
                params![event, msg.chat],
            )?;
            if count == 1 { "queued" } else { "review" }
        }
    };
    tx.execute(
        "UPDATE event SET route=?1 WHERE id=?2",
        params![route, event],
    )?;
    tx.commit()?;
    Ok(Some(event))
}
