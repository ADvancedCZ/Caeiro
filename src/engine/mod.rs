mod delivery;
mod inbox;
mod jobs;
mod memory;
#[cfg(test)]
mod tests;
mod view;

use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value as V, json};
use sha2::{Digest, Sha256};
use std::io::{self, BufRead, Write};

const DAY: i64 = 86_400_000;
const SIGN: &str = "（AI 助手回复）";

fn string<'a>(v: &'a V, k: &str) -> Result<&'a str> {
    v[k].as_str().context("缺少字符串字段")
}
fn checked<'a>(v: &'a V, k: &str, max: usize) -> Result<&'a str> {
    let s = string(v, k)?.trim();
    ensure!(
        !s.is_empty() && s.chars().count() <= max && !s.contains('\0'),
        "字段为空或超长"
    );
    Ok(s)
}
fn int(v: &V, k: &str) -> Result<i64> {
    v[k].as_i64().context("缺少整数字段")
}
fn boolean(v: &V, k: &str) -> Result<bool> {
    v[k].as_bool().context("缺少布尔字段")
}
fn hash(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}
fn sign(text: &str) -> String {
    format!("{}\n{}", text.trim().trim_end_matches(SIGN).trim(), SIGN)
}
fn log(db: &Connection, now: i64, action: &str, detail: &str) -> Result<()> {
    db.execute(
        "INSERT INTO audit(at,action,detail) VALUES (?,?,?)",
        params![now, action, detail],
    )?;
    Ok(())
}
fn demo(db: &Connection) -> Result<bool> {
    Ok(db.query_row("SELECT environment='demo' FROM settings", [], |r| r.get(0))?)
}
fn paused(db: &Connection) -> Result<bool> {
    Ok(db.query_row("SELECT paused FROM settings", [], |r| r.get(0))?)
}

fn init(db: &mut Connection, mode: &str, tenant: &str, owner: &str, now: i64) -> Result<()> {
    ensure!(
        matches!(mode, "demo" | "live") && !tenant.is_empty() && !owner.is_empty(),
        "缺少身份"
    );
    let ver: i64 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
    ensure!(ver <= 1, "数据库版本过新");
    db.execute_batch(include_str!("schema.sql"))?;
    let tx = db.transaction()?;
    let fresh = tx.execute(
        "INSERT OR IGNORE INTO settings(id,tenant,owner,environment) VALUES (1,?,?,?)",
        params![tenant, owner, mode],
    )?;
    ensure!(
        tx.query_row(
            "SELECT tenant=? AND owner=? AND environment=? FROM settings",
            params![tenant, owner, mode],
            |r| r.get::<_, bool>(0)
        )?,
        "数据库身份不匹配"
    );
    if fresh == 1 && mode == "demo" {
        view::seed(&tx, now)?;
    }
    tx.commit()?;
    Ok(())
}

// Commands prefixed by '_' exist only on the local stdio link. No SQL or
// tokens cross the browser API. Every command runs in one short transaction.
fn dispatch(db: &Connection, v: &V) -> Result<V> {
    let now = int(v, "now")?;
    let op = string(v, "op")?;
    let id = v["id"].as_i64().unwrap_or_default();
    match op {
        "state" => return view::state(db, now),
        "pause" => {
            let stop = boolean(v, "paused")?;
            db.execute("UPDATE settings SET paused=?", [stop])?;
            if stop {
                delivery::freeze(db, "已暂停发送")?;
            }
            log(db, now, if stop { "暂停发送" } else { "恢复发送" }, "")?;
        }
        "chat" => inbox::configure(db, v, now)?,
        "inject" => {
            ensure!(demo(db)?, "仅限演示");
            inbox::inject(db, v, now)?;
        }
        "fact" => memory::save(db, v, now, false)?,
        "forget" => memory::forget(db, id, int(v, "rev")?, now)?,
        "approve" | "edit" | "takeover" | "reject" | "resolve" => delivery::action(db, v, now)?,
        "retry" | "cancel" => jobs::action(db, v, now)?,
        "_config" => return view::config(db),
        "_batch" => inbox::batch(db, v, now)?,
        "_deleted" => inbox::deleted(db, v, now)?,
        "_fail" => {
            let chat = string(v, "chat")?;
            db.execute("UPDATE chats SET healthy=0 WHERE id=?", [chat])?;
            if v["revoked"] == true {
                inbox::revoke(db, chat)?;
            }
            log(db, now, "同步中断", "等待重新校验")?;
        }
        "_tick" => {
            delivery::expire(db, now)?;
            inbox::flush(db, v, now)?;
        }
        "_lease" => return jobs::lease(db, now),
        "_finish" => jobs::finish(db, v, now)?,
        "_pending" => return delivery::pending(db, now),
        "_claim" => return delivery::claim(db, v, now),
        "_settle" => delivery::settle(db, v, now)?,
        "_proposal" => return jobs::proposal(db, v, now),
        "_result" => jobs::result(db, v, now)?,
        "_purge" => memory::purge(db, now, int(v, "days")?)?,
        _ => bail!("未知操作"),
    }
    Ok(json!({"ok":true}))
}

fn run(db: &mut Connection, v: &V) -> Result<V> {
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let answer = dispatch(&tx, v)?;
    tx.commit()?;
    Ok(answer)
}

pub(crate) fn serve(args: &[String]) -> Result<()> {
    ensure!(args.len() == 5, "--engine path demo|live tenant owner");
    let mut db = Connection::open(&args[1])?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis() as i64;
    init(&mut db, &args[2], &args[3], &args[4], now)?;
    let mut output = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let input: V = serde_json::from_str(&line?).unwrap_or(V::Null);
        let reply = match run(&mut db, &input) {
            Ok(data) => json!({"data":data}),
            Err(e) => {
                let message = if e.downcast_ref::<rusqlite::Error>().is_some() {
                    "数据库操作失败，请检查版本与约束".to_owned()
                } else {
                    e.to_string()
                };
                json!({"error":message})
            }
        };
        writeln!(output, "{reply}")?;
        output.flush()?;
    }
    Ok(())
}
