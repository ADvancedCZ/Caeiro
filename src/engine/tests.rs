use super::{init, run};
use rusqlite::Connection;
use serde_json::{Value, json};

// Exercise the gateway protocol, including normal transaction boundaries and
// the demo seed. Never populate audit, samples or approvals through SQL.
struct Engine {
    db: Connection,
    now: i64,
}

impl Engine {
    fn start(mode: &str) -> Self {
        let mut db = Connection::open_in_memory().unwrap();
        let now = 1_800_000_000_000;
        init(&mut db, mode, "tenant", "owner", now).unwrap();
        Self { db, now }
    }

    fn demo() -> Self {
        Self::start("demo")
    }

    fn request(&mut self, mut cmd: Value) -> anyhow::Result<Value> {
        self.now += 1;
        cmd["now"] = json!(self.now);
        run(&mut self.db, &cmd)
    }

    fn call(&mut self, cmd: Value) -> Value {
        self.request(cmd).unwrap()
    }

    fn deny(&mut self, cmd: Value) {
        let error = self.request(cmd).unwrap_err();
        assert!(error.downcast_ref::<rusqlite::Error>().is_none(), "{error}");
    }

    fn state(&mut self) -> Value {
        self.call(json!({"op":"state"}))
    }

    fn row(&mut self, table: &str, id: &Value) -> Value {
        self.state()[table]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| &v["id"] == id)
            .unwrap()
            .clone()
    }

    fn inject(&mut self, chat: &str, body: &str) -> Value {
        self.call(json!({"op":"inject","chat":chat,"body":body,"author":"小夏"}));
        self.state()["events"][0].clone()
    }

    fn approve(&mut self, event: &Value) {
        assert_eq!(event["route"], "draft");
        self.call(approval(event));
    }

    fn claim(&mut self, event: &Value) -> Value {
        self.call(json!({"op":"_claim","id":event["id"],"verified":true,"auto":true,"hour":12}))
    }

    fn sent(&mut self, event: &Value) {
        let claim = self.claim(event);
        assert_eq!(claim["id"], event["id"]);
        assert_eq!(claim["text"], event["draft"]);
        self.call(json!({"op":"_settle","id":event["id"],"status":"sent",
                         "receipt":format!("receipt-{}",event["id"])}));
    }

    fn finish_records(&mut self, lease: &Value) {
        assert_eq!(lease["kind"], "records");
        self.call(
            json!({"op":"_finish","ticket":lease["ticket"],"generation":lease["generation"]}),
        );
    }
}

fn approval(event: &Value) -> Value {
    json!({"op":"approve","id":event["id"],"version":event["version"],"canSend":true})
}

fn fact() -> Value {
    json!({"op":"fact","project":"北辰","kind":"fact","topic":"玄武窗口",
           "value":"仅限绿组。","level":1,"chats":["dev"]})
}

#[test]
fn memory_requires_explicit_grants_and_current_revision() {
    let mut e = Engine::demo();
    let existing = e.state()["facts"].clone();
    for (level, destination) in [(2, "project"), (1, "client"), (1, "design")] {
        let mut f = fact();
        f["level"] = json!(level);
        f["chats"] = json!(["dev", destination]);
        e.deny(f);
        // The first valid grant must roll back with the invalid second one.
        assert_eq!(e.state()["facts"], existing);
    }
    e.call(fact());
    let saved = e.state()["facts"][0].clone();
    let source = e.inject("dev", "玄武窗口？");
    assert!(source["draft"].as_str().unwrap().contains("绿组"));
    assert_eq!(e.inject("project", "玄武窗口？")["route"], "review");
    let mut update = fact();
    update["id"] = saved["id"].clone();
    update["rev"] = saved["rev"].clone();
    update["chats"] = json!(["dev", "project"]);
    update["value"] = json!("现为蓝组。");
    e.call(update.clone());
    e.deny(update);
    e.deny(json!({"op":"forget","id":saved["id"],"rev":saved["rev"]}));
    assert_eq!(e.row("events", &source["id"])["route"], "stale");
    let shared = e.inject("project", "玄武窗口？");
    assert!(shared["draft"].as_str().unwrap().contains("蓝组"));
    assert_eq!(shared["evidence"], json!(["玄武窗口 · v2"]));
    e.approve(&shared);
    e.call(json!({"op":"forget","id":saved["id"],"rev":2}));
    assert!(e.claim(&shared).is_null());
    assert!(e.row("events", &shared["id"])["draft"].is_null());
    assert_eq!(e.state()["facts"], existing);
    assert_eq!(e.inject("dev", "玄武窗口？")["route"], "review");
}

#[test]
fn memory_checked_at_retrieval_and_again_at_delivery() {
    let mut e = Engine::demo();
    let start = e.now + 100;
    let end = start + 100;
    let mut f = fact();
    f["validFrom"] = json!(start);
    f["validUntil"] = json!(end);
    e.call(f);
    assert_eq!(e.inject("dev", "玄武窗口？")["route"], "review");
    e.now = start - 1;
    let draft = e.inject("dev", "玄武窗口？");
    e.approve(&draft);
    e.now = end - 1;
    // No tick or state read before claiming. The final gate must catch expiry.
    assert!(e.claim(&draft).is_null());
    assert_eq!(e.row("events", &draft["id"])["route"], "stale");
    assert_eq!(e.inject("dev", "玄武窗口？")["route"], "review");
}

#[test]
fn conflicting_fact_invalidates_approved_draft_and_blocks_future_answers() {
    let mut e = Engine::demo();
    e.call(fact());
    let draft = e.inject("dev", "玄武窗口？");
    e.approve(&draft);
    let mut conflict = fact();
    conflict["value"] = json!("仅限蓝组。");
    e.call(conflict);
    assert!(e.claim(&draft).is_null());
    assert_eq!(e.row("events", &draft["id"])["route"], "stale");
    let next = e.inject("dev", "玄武窗口？");
    assert_eq!(next["route"], "review");
    assert!(next["draft"].is_null());
}

#[test]
fn learning_requires_owner_confirmation_and_preserves_source_across_chats() {
    let mut e = Engine::demo();
    let source = e.inject("dev", "请记住苍鹭编号是 K-17");
    let mut candidate = e.state()["facts"][0].clone();
    assert_eq!(candidate["source"], source["id"]);
    assert_eq!(candidate["status"], "candidate");
    assert_eq!(e.inject("dev", "苍鹭编号？")["route"], "review");
    candidate["op"] = json!("fact");
    candidate["topic"] = json!("苍鹭编号");
    candidate["value"] = json!("苍鹭编号是 K-17。");
    candidate["level"] = json!(1);
    candidate["chats"] = json!(["dev", "project"]);
    candidate["source"] = Value::Null;
    e.call(candidate);
    let confirmed = e.state()["facts"][0].clone();
    assert_eq!(confirmed["status"], "active");
    assert_eq!(confirmed["source"], source["id"]);
    let draft = e.inject("project", "苍鹭编号？");
    e.approve(&draft);
    let msg = format!("local-{}", source["id"]);
    let pending = e.call(json!({"op":"_pending"}));
    assert_eq!(pending[0]["upstream"], json!([{"chat":"dev","msg":msg}]));
    e.call(json!({"op":"_deleted","chat":"dev","msg":msg}));
    assert!(e.claim(&draft).is_null());
    assert_eq!(e.row("events", &draft["id"])["route"], "stale");
    assert!(
        e.state()["facts"]
            .as_array()
            .unwrap()
            .iter()
            .all(|f| f["id"] != confirmed["id"])
    );
}

#[test]
fn revocation_blocks_running_finished_and_already_approved_work() {
    for phase in ["running", "finished", "approved"] {
        let mut e = Engine::demo();
        let seed = e.state()["tickets"][0].clone();
        let job = e.call(json!({"op":"_lease"}));
        assert_eq!(job["ticket"], seed["id"]);
        if phase != "running" {
            e.finish_records(&job);
        }
        let event = e.row("events", &seed["event"]);
        if phase == "approved" {
            e.approve(&event);
        }
        e.call(json!({"op":"_fail","chat":"dev","revoked":true}));
        if phase == "running" {
            e.finish_records(&job);
            assert_eq!(e.row("tickets", &seed["id"])["state"], "cancelled");
        }
        e.deny(approval(&event));
        assert!(e.claim(&event).is_null());
        assert_eq!(e.call(json!({"op":"_pending"})), json!([]));
        let stale = e.row("events", &event["id"]);
        assert_eq!(stale["route"], "stale");
        assert!(stale["draft"].is_null());
        assert_eq!(e.row("chats", &json!("dev"))["mode"], "off");
    }
}

#[test]
fn expired_lease_cannot_commit_over_a_retried_generation() {
    let mut e = Engine::demo();
    let job = e.call(json!({"op":"_lease"}));
    e.now += 120_000;
    e.finish_records(&job);
    e.call(json!({"op":"_tick"}));
    let blocked = e.row("tickets", &job["ticket"]);
    assert_eq!(blocked["state"], "blocked");
    e.call(json!({"op":"retry","id":job["ticket"]}));
    let next = e.call(json!({"op":"_lease"}));
    assert_eq!(job["ticket"], next["ticket"]);
    assert_ne!(job["generation"], next["generation"]);
    e.finish_records(&job);
    assert_eq!(e.row("tickets", &job["ticket"])["state"], "running");
    e.finish_records(&next);
    assert_eq!(e.row("tickets", &job["ticket"])["state"], "done");
    assert_eq!(e.row("events", &blocked["event"])["route"], "draft");
}

#[test]
fn cancelled_ticket_cannot_be_finished_or_retried() {
    for owner_cancel in [true, false] {
        let mut e = Engine::demo();
        let ticket = e.state()["tickets"][0].clone();
        let job = e.call(json!({"op":"_lease"}));
        if owner_cancel {
            e.call(json!({"op":"cancel","id":job["ticket"]}));
        } else {
            let original = e.row("events", &ticket["event"]);
            e.call(json!({"op":"inject","chat":"dev","author":original["author"],"body":"不用了"}));
        }
        e.finish_records(&job);
        e.deny(json!({"op":"retry","id":job["ticket"]}));
        assert!(e.call(json!({"op":"_lease"})).is_null());
        assert_eq!(e.row("tickets", &ticket["id"])["state"], "cancelled");
        assert!(e.row("events", &ticket["event"])["draft"].is_null());
    }
}

#[test]
fn unknown_receipt_after_restart_blocks_only_the_affected_chat_until_reconciled() {
    let mut e = Engine::demo();
    let first = e.inject("project", "评审时间？");
    e.approve(&first);
    assert_eq!(e.claim(&first)["id"], first["id"]);
    let second = e.inject("project", "评审地点？");
    e.approve(&second);
    let other = e.inject("dev", "评审时间？");
    e.approve(&other);

    // Simulate a crash after _claim and before _settle by initializing
    // the same in-memory store again with no transport state.
    e.now += 90_000;
    init(&mut e.db, "demo", "tenant", "owner", e.now).unwrap();
    e.call(json!({"op":"_tick"}));
    let unknown = e.row("events", &first["id"]);
    assert_eq!(unknown["route"], "unknown");
    assert!(e.claim(&first).is_null());
    e.deny(approval(&unknown));
    let pending = e.call(json!({"op":"_pending"}));
    assert_eq!(pending.as_array().unwrap().len(), 1);
    assert_eq!(pending[0]["id"], other["id"]);
    e.sent(&other);
    assert_eq!(e.call(json!({"op":"_pending"})), json!([]));

    e.call(json!({"op":"resolve","id":first["id"],"version":unknown["version"],"delivered":false}));
    assert_eq!(e.row("events", &first["id"])["route"], "failed");
    assert!(e.claim(&first).is_null());
    assert_eq!(e.call(json!({"op":"_pending"}))[0]["id"], second["id"]);
    e.sent(&second);
    assert_eq!(e.call(json!({"op":"_pending"})), json!([]));
}

#[test]
fn approvals_bind_to_one_draft_revision_and_are_not_replayable() {
    let mut e = Engine::demo();
    let original = e.inject("project", "评审几点？");
    let mut without_permission = approval(&original);
    without_permission["canSend"] = json!(false);
    e.deny(without_permission);
    e.call(
        json!({"op":"edit","id":original["id"],"version":original["version"],"body":"请稍候。"}),
    );
    e.deny(approval(&original));
    let edit = e.row("events", &original["id"]);
    e.approve(&edit);
    e.deny(approval(&edit));
    let queued = e.row("events", &edit["id"]);
    e.deny(approval(&queued));
    assert_eq!(
        e.call(json!({"op":"_pending"})).as_array().unwrap().len(),
        1
    );
    let reject = json!({"op":"reject","id":queued["id"],"version":queued["version"]});
    e.call(reject.clone());
    e.deny(reject);
    assert!(e.claim(&queued).is_null());
    assert_eq!(e.row("events", &queued["id"])["route"], "rejected");
}

#[test]
fn store_identity_and_demo_messages_do_not_cross_modes() {
    let mut demo = Engine::demo();
    let original = demo.state()["events"].clone();
    for (mode, tenant, owner) in [
        ("live", "tenant", "owner"),
        ("demo", "other", "owner"),
        ("demo", "tenant", "other"),
    ] {
        demo.now += 1;
        assert!(init(&mut demo.db, mode, tenant, owner, demo.now).is_err());
    }
    assert_eq!(demo.state()["events"], original);
    let mut live = Engine::start("live");
    let empty = live.state();
    assert_eq!(empty["mode"], "live");
    for key in ["facts", "events", "chats", "tickets"] {
        assert_eq!(empty[key], json!([]));
    }
    live.deny(json!({"op":"inject","chat":"project","author":"小夏","body":"评审时间？"}));
    live.now += 1;
    assert!(init(&mut live.db, "demo", "tenant", "owner", live.now).is_err());
}

fn automatic_question(e: &mut Engine, hour: i64) -> Value {
    e.call(
        json!({"op":"inject","chat":"project","author":"小夏","body":"评审时间？",
                  "auto":true,"canSend":true,"hour":hour}),
    );
    e.state()["events"][0].clone()
}

#[test]
fn unrelated_work_and_mentions_of_stopping_do_not_dispatch_or_cancel_jobs() {
    let mut e = Engine::demo();
    for request in [
        "帮我做一张海报",
        "核对一下考勤表",
        "查询项目进度并核对验收记录",
    ] {
        let event = e.inject("dev", request);
        assert_eq!(event["route"], "review");
        assert!(event["ticket"].is_null());
    }
    let work = e.inject("dev", "请核对验收记录");
    assert_eq!(work["route"], "work");
    for text in [
        "是否需要取消？",
        "don't cancel it",
        "where is the bus stop?",
    ] {
        e.inject("dev", text);
        assert_eq!(e.row("tickets", &work["ticket"])["state"], "queued");
    }
    e.inject("dev", "Please cancel the task.");
    assert_eq!(e.row("tickets", &work["ticket"])["state"], "cancelled");
}

#[test]
fn reviewed_samples_cannot_authorise_a_revised_answer() {
    let mut e = Engine::demo();
    let event = e.inject("project", "评审时间？");
    e.approve(&event);
    e.sent(&event);
    assert_eq!(e.row("chats", &json!("project"))["samples"], 1);
    let mut f = e.row("facts", &json!(1));
    f["op"] = json!("fact");
    f["value"] = json!("评审时间变更为周二下午。");
    e.call(f);
    assert_eq!(e.row("chats", &json!("project"))["samples"], 0);
}

#[test]
fn auto_requires_human_samples_then_observes_quiet_hours_and_rolling_rate_limit() {
    let mut e = Engine::demo();
    for _ in 0..99 {
        let event = e.inject("project", "评审时间？");
        e.approve(&event);
        e.sent(&event);
    }
    let mut policy = e.row("chats", &json!("project"));
    assert_eq!(policy["samples"], 99);
    assert_eq!(policy["autoReady"], false);
    policy["op"] = json!("chat");
    policy["mode"] = json!("auto");
    policy["quietStart"] = json!(22);
    policy["quietEnd"] = json!(8);
    e.call(policy);
    let last_sample = automatic_question(&mut e, 12);
    e.approve(&last_sample);
    assert_eq!(e.row("chats", &json!("project"))["autoReady"], false);
    e.sent(&last_sample);
    let ready = e.row("chats", &json!("project"));
    assert_eq!(ready["samples"], 100);
    assert_eq!(ready["autoReady"], true);
    assert_eq!(e.row("chats", &json!("dev"))["autoReady"], false);

    for hour in [22, 0, 7] {
        assert_eq!(automatic_question(&mut e, hour)["route"], "draft");
    }
    for _ in 0..3 {
        let event = automatic_question(&mut e, 8);
        assert_eq!(event["route"], "queued");
        e.sent(&event);
    }
    assert_eq!(automatic_question(&mut e, 8)["route"], "draft");
    e.now += 3_600_000;
    let before_quiet = automatic_question(&mut e, 21);
    assert_eq!(before_quiet["route"], "queued");
    let claim = e.call(
        json!({"op":"_claim","id":before_quiet["id"],"verified":true,
                              "auto":true,"hour":22}),
    );
    assert!(claim.is_null());
    assert_eq!(e.row("events", &before_quiet["id"])["route"], "stale");
    let next = automatic_question(&mut e, 12);
    assert_eq!(e.claim(&next)["id"], next["id"]);
    e.call(json!({"op":"_settle","id":next["id"],"status":"unknown"}));
    assert_eq!(e.state()["paused"], true);
    assert_eq!(e.row("chats", &json!("project"))["samples"], 0);
}
