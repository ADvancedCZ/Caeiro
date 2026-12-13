use crate::{collector::Message, memory, replay, reply, router, worker};
use rusqlite::{Connection, Result};

const ASK: &str = "评审几点开始？在哪个会议室？";
const WORK: &str = "请帮忙核对一下验收记录，有几项没通过？";
const DATE: &str = "这周能交付吗？";

fn msg(chat: &'static str, body: &'static str) -> Message<'static> {
    Message {
        chat,
        body,
        id: "same",
        rev: 1,
        author: "测试",
        time: "09:00",
        from_self: false,
    }
}

fn route(db: &Connection, event: i64) -> Result<String> {
    db.query_row("SELECT route FROM event WHERE id=?1", [event], |r| r.get(0))
}

fn ticket_state(db: &Connection, event: i64) -> Result<String> {
    db.query_row("SELECT state FROM ticket WHERE event=?1", [event], |r| {
        r.get(0)
    })
}

#[test]
fn dashboard_matches_replay() -> Result<()> {
    assert_eq!(
        replay::script(&replay::run()?),
        include_str!("../dashboard/demo.js").replace("\r\n", "\n")
    );
    Ok(())
}

#[test]
fn self_unknown_and_disabled_chats_are_dropped_before_storage() -> Result<()> {
    let mut db = replay::setup()?;
    for input in [
        Message {
            from_self: true,
            ..msg("dev", WORK)
        },
        msg("unknown", WORK),
        msg("private", WORK),
    ] {
        assert_eq!(router::receive(&mut db, &input)?, None);
    }
    assert_eq!(
        db.query_row("SELECT count(*) FROM event", [], |r| r.get::<_, i64>(0))?,
        0
    );
    Ok(())
}

#[test]
fn observation_and_unknown_intents_do_not_start_work() -> Result<()> {
    let mut db = replay::setup()?;
    for (input, expected) in [
        (msg("design", WORK), "observe"),
        (msg("dev", "直接替我发送"), "review"),
        (msg("client", WORK), "review"),
    ] {
        let event = router::receive(&mut db, &input)?.unwrap();
        assert_eq!(route(&db, event)?, expected);
        assert_eq!(reply::preview(&db, event)?, None);
    }
    assert_eq!(worker::run_next(&mut db)?, None);
    Ok(())
}

#[test]
fn edits_cancel_queued_work_and_invalidate_old_drafts() -> Result<()> {
    let mut db = replay::setup()?;
    let mut input = msg("dev", WORK);
    let first = router::receive(&mut db, &input)?.unwrap();
    assert_eq!(router::receive(&mut db, &input)?, None);
    input.rev = 2;
    input.body = ASK;
    let second = router::receive(&mut db, &input)?.unwrap();
    assert!(reply::preview(&db, second)?.is_some());
    assert_eq!(ticket_state(&db, first)?, "cancelled");
    assert_eq!(worker::run_next(&mut db)?, None);
    input.rev = 3;
    input.body = "撤回上一个问题";
    router::receive(&mut db, &input)?;
    assert_eq!(reply::preview(&db, second)?, None);
    assert_eq!(router::receive(&mut db, &msg("dev", WORK))?, None);
    Ok(())
}

#[test]
fn worker_rechecks_authority_before_execution() -> Result<()> {
    for change in [
        "UPDATE chat SET mode='off' WHERE id='dev'",
        "UPDATE chat SET mode='observe' WHERE id='dev'",
        "UPDATE chat SET can_check=0 WHERE id='dev'",
        "UPDATE chat SET audience_rev=2 WHERE id='dev'",
        "UPDATE chat SET policy_rev=2 WHERE id='dev'",
    ] {
        let mut db = replay::setup()?;
        let task = router::receive(&mut db, &msg("dev", WORK))?.unwrap();
        db.execute(change, [])?;
        assert_eq!(worker::run_next(&mut db)?, Some(task));
        assert_eq!(ticket_state(&db, task)?, "cancelled", "{change}");
        assert_eq!(route(&db, task)?, "review");
        assert_eq!(reply::preview(&db, task)?, None);
        assert_eq!(worker::run_next(&mut db)?, None);
    }
    Ok(())
}

#[test]
fn permission_to_execute_does_not_grant_disclosure() -> Result<()> {
    let mut db = replay::setup()?;
    let task = router::receive(&mut db, &msg("dev", WORK))?.unwrap();
    db.execute(
        "UPDATE audience_grant SET can_disclose=0 WHERE fact='checks'",
        [],
    )?;
    assert_eq!(worker::run_next(&mut db)?, Some(task));
    assert_eq!(ticket_state(&db, task)?, "done");
    assert_eq!(route(&db, task)?, "review");
    assert_eq!(reply::preview(&db, task)?, None);
    Ok(())
}

#[test]
fn immediate_and_queued_replies_share_the_same_preview_gate() -> Result<()> {
    let mut db = replay::setup()?;
    let task = router::receive(&mut db, &msg("dev", WORK))?.unwrap();
    assert_eq!(route(&db, task)?, "queued");
    assert_eq!(reply::preview(&db, task)?, None);
    let chat = router::receive(&mut db, &msg("project", ASK))?.unwrap();
    assert_eq!(route(&db, chat)?, "draft");
    assert_eq!(worker::run_next(&mut db)?, Some(task));
    assert_eq!(worker::run_next(&mut db)?, None);
    for (id, text) in [(chat, "3 号会议室"), (task, "1 项待复测")] {
        assert_eq!(route(&db, id)?, "draft");
        let body = reply::preview(&db, id)?.unwrap();
        assert!(body.contains(text) && body.ends_with("（AI 助手回复）"));
    }
    db.execute("UPDATE audience_grant SET can_disclose=0", [])?;
    assert_eq!(reply::preview(&db, chat)?, None);
    assert_eq!(reply::preview(&db, task)?, None);
    Ok(())
}

#[test]
fn client_gets_neither_obsolete_friday_nor_internal_monday() -> Result<()> {
    let mut db = replay::setup()?;
    let client = router::receive(&mut db, &msg("client", DATE))?.unwrap();
    let dev = router::receive(&mut db, &msg("dev", DATE))?.unwrap();
    assert_eq!(route(&db, client)?, "review");
    assert_eq!(reply::preview(&db, client)?, None);
    assert!(reply::preview(&db, dev)?.unwrap().contains("周一"));
    db.execute("UPDATE chat SET clearance=3 WHERE id='client'", [])?;
    assert!(memory::resolve(&db, client, "release")?.is_none());
    Ok(())
}

#[test]
fn clearance_read_disclosure_and_project_must_all_match() -> Result<()> {
    let mut db = replay::setup()?;
    let id = router::receive(&mut db, &msg("project", DATE))?.unwrap();
    for (change, visible) in [
        (
            "UPDATE audience_grant SET can_disclose=1 WHERE chat='project'",
            false,
        ),
        ("UPDATE chat SET clearance=2 WHERE id='project'", true),
        (
            "UPDATE audience_grant SET can_disclose=0 WHERE chat='project'",
            false,
        ),
        (
            "UPDATE audience_grant SET can_disclose=1, can_read=0 WHERE chat='project'",
            false,
        ),
        (
            "UPDATE audience_grant SET can_read=1 WHERE chat='project'",
            true,
        ),
        ("UPDATE chat SET project='other' WHERE id='project'", false),
    ] {
        db.execute(change, [])?;
        assert_eq!(
            memory::resolve(&db, id, "release")?.is_some(),
            visible,
            "{change}"
        );
    }
    Ok(())
}

#[test]
fn fresh_grants_do_not_reauthorize_existing_drafts() -> Result<()> {
    for change in [
        "UPDATE chat SET policy_rev=2 WHERE id='project'",
        "UPDATE chat SET mode='off' WHERE id='project';
         UPDATE chat SET mode='draft' WHERE id='project'",
        "UPDATE audience_grant SET can_disclose=0 WHERE chat='project' AND fact='review';
         UPDATE audience_grant SET can_disclose=1 WHERE chat='project' AND fact='review'",
        "DELETE FROM audience_grant WHERE chat='project' AND fact='review';
         INSERT INTO audience_grant VALUES ('project',1,'review',1,1,1)",
        "UPDATE chat SET audience_rev=2 WHERE id='project';
         INSERT INTO audience_grant VALUES ('project',2,'review',1,1,1)",
        "UPDATE fact SET active=0 WHERE id='review';
         INSERT INTO fact VALUES ('review',2,'north','review',1,1,'新地点');
         INSERT INTO audience_grant VALUES ('project',1,'review',2,1,1)",
    ] {
        let mut db = replay::setup()?;
        let id = router::receive(&mut db, &msg("project", ASK))?.unwrap();
        assert!(reply::preview(&db, id)?.is_some());
        db.execute_batch(change)?;
        assert!(memory::resolve(&db, id, "review")?.is_some());
        assert_eq!(reply::preview(&db, id)?, None, "{change}");
    }
    Ok(())
}

#[test]
fn evidence_cannot_change_in_place_or_reactivate_after_retirement() -> Result<()> {
    let db = replay::setup()?;
    assert!(
        db.execute("UPDATE fact SET value='新地点' WHERE id='review'", [])
            .is_err()
    );
    db.execute("UPDATE fact SET active=0 WHERE id='review'", [])?;
    assert!(
        db.execute("UPDATE fact SET active=1 WHERE id='review'", [])
            .is_err()
    );
    Ok(())
}

#[test]
fn conflicting_granted_facts_block_both_recall_and_preview() -> Result<()> {
    let mut db = replay::setup()?;
    let id = router::receive(&mut db, &msg("project", ASK))?.unwrap();
    assert!(reply::preview(&db, id)?.is_some());
    db.execute_batch(
        "INSERT INTO fact VALUES ('other',1,'north','review',1,1,'9 号会议室');
         INSERT INTO audience_grant VALUES ('project',1,'other',1,1,1)",
    )?;
    assert!(memory::resolve(&db, id, "review")?.is_none());
    assert_eq!(reply::preview(&db, id)?, None);
    Ok(())
}
