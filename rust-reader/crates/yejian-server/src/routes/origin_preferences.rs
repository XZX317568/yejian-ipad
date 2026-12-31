//! Explicit source choices for a whole imported catalogue. The server origin changes
//! on Android restarts, so these choices live beside the shelf, not in Web Storage.
use std::{path::Path, sync::{Arc, atomic::Ordering}, time::Duration};

use anyhow::{Result, ensure};
use http::{Method, Request, Response, StatusCode};
use hyper::body::Incoming;
use rusqlite::{Connection, OpenFlags, params};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::http_util::{ServerBody, error_response, ok_json, read_json_body};
use crate::state::AppState;

#[derive(Deserialize, Serialize, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
struct Choice {
    format: String,
    source_id: String,
    // An empty destination explicitly resets the choice to automatic matching.
    target: String,
}

fn check(choice: &Choice, enabled: &[String]) -> Result<()> {
    let raw = choice.source_id.as_str();
    if choice.format == "Aidoku" {
        ensure!((1..=256).contains(&raw.len()) && raw != "0" && raw != "local"
            && raw.as_bytes()[0].is_ascii_alphanumeric()
            && raw.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-')),
            "invalid Aidoku origin");
    } else {
        let id = raw.parse::<i64>()?;
        ensure!(id != 0 && id.to_string() == raw, "bad original id");
        ensure!(matches!(choice.format.as_str(), "Komikku" | "VeneraNext"), "unknown origin");
    }
    ensure!(choice.target.is_empty() || (choice.target.len() <= 1024 && enabled.contains(&choice.target)), "source not enabled");
    Ok(())
}

#[test]
fn aidoku_origin_is_a_literal_id_not_a_source_url() {
    for (source, valid) in [("en.Star_1", true), ("0",false), ("local",false), ("https://star.example/",false), ("z x",false), ("",false)] {
        let item = Choice { format:"Aidoku".into(), source_id:source.into(), target:"".into() };
        assert_eq!(check(&item,&[]).is_ok(),valid);
    }
}

fn preferences(dir: &Path, change: Option<&Choice>, enabled: &[String]) -> Result<Vec<Choice>> {
    let path = dir.join("joined-shelf.sqlite3");
    if let Some(choice) = change { check(choice, enabled)?; }
    if !path.try_exists()? && change.is_none() { return Ok(vec![]); }
    let flags = if change.is_some() { OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE }
        else { OpenFlags::SQLITE_OPEN_READ_ONLY };
    let mut db = Connection::open_with_flags(path, flags)?;
    db.busy_timeout(Duration::from_secs(5))?;
    if let Some(choice) = change {
        let tx = db.transaction()?;
        tx.execute_batch("CREATE TABLE IF NOT EXISTS origin_preferences (
            format TEXT NOT NULL, source_id TEXT NOT NULL, target TEXT NOT NULL,
            PRIMARY KEY(format,source_id)) WITHOUT ROWID;")?;
        if choice.target.is_empty() {
            tx.execute("DELETE FROM origin_preferences WHERE format=?1 AND source_id=?2",
                params![choice.format,choice.source_id])?;
        } else {
            tx.execute("INSERT INTO origin_preferences(format,source_id,target) VALUES (?1,?2,?3)
                ON CONFLICT(format,source_id) DO UPDATE SET target=excluded.target",
                params![choice.format,choice.source_id,choice.target])?;
        }
        tx.commit()?;
    } else if !db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='origin_preferences')", [], |row| row.get::<_,bool>(0))? {
        return Ok(vec![]);
    }
    let mut query = db.prepare("SELECT format,source_id,target FROM origin_preferences ORDER BY format,source_id")?;
    let rows = query.query_map([], |row| Ok(Choice { format: row.get(0)?, source_id: row.get(1)?, target: row.get(2)? }))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub(super) async fn handle(state: Arc<AppState>, method: Method, req: Request<Incoming>) -> Response<ServerBody> {
    let choice = match method {
        Method::GET => None,
        Method::PUT if state.incognito.load(Ordering::Acquire) => return error_response(
            StatusCode::CONFLICT, "private_reading", "无痕模式下不保存来源选择"),
        Method::PUT => match read_json_body::<Choice>(req).await {
            Ok(choice) => Some(choice), Err(resp) => return resp,
        },
        _ => return error_response(StatusCode::METHOD_NOT_ALLOWED,"method_not_allowed","仅支持读取及修改来源选择"),
    };
    match tokio::task::spawn_blocking(move || {
        let mut enabled = Vec::new();
        if choice.is_some() {
            if state.incognito.load(Ordering::Acquire) { return Err(anyhow::anyhow!("private reading")); }
            enabled = state.sources.list_sources().into_iter().filter(|s| s.enabled).map(|s| s.id).collect();
        }
        preferences(&state.data_dir,choice.as_ref(),&enabled)
    }).await {
        Ok(Ok(rules)) => ok_json(&json!({"rules": rules})),
        _ => error_response(StatusCode::UNPROCESSABLE_ENTITY, "origin_preference_failed", "未能更新来源选择，请检查漫画源是否已启用。"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn choice(format: &str, id: &str, to: &str) -> Choice {
        Choice {format:format.into(),source_id:id.into(),target:to.into()}
    }
    #[test]
    fn origin_preferences_survive_reopen_without_touching_legacy_shelf() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let path = tmp.path().join("joined-shelf.sqlite3");
        assert!(preferences(tmp.path(),None,&[])?.is_empty());
        assert!(!path.exists());
        Connection::open(&path)?.execute_batch("CREATE TABLE works (summary TEXT); INSERT INTO works VALUES ('keep');")?;
        assert!(preferences(tmp.path(),None,&[])?.is_empty());
        let enabled = vec!["js:a".to_string(),"js:b".into()];
        let first = choice("Komikku","9193372036854775807","js:a");
        preferences(tmp.path(),Some(&first),&enabled)?;
        assert_eq!(preferences(tmp.path(),None,&[])?,vec![first]);
        for (app, target) in [("Komikku","js:a"),("VeneraNext","js:b"),("Komikku","js:b")] {
            preferences(tmp.path(),Some(&choice(app,"31",target)),&enabled)?;
        }
        assert_eq!(preferences(tmp.path(),None,&[])?.len(),3);
        let after = preferences(tmp.path(),Some(&choice("Komikku","31","")),&[])?;
        assert_eq!(after.len(),2);
        assert!(after.contains(&choice("VeneraNext","31","js:b")));
        assert_eq!(Connection::open(&path)?.query_row("SELECT summary FROM works",[],|r| r.get::<_,String>(0))?,"keep");
        Ok(())
    }
    #[test]
    fn origin_preferences_reject_unknown_disabled_or_local_sources() {
        for value in [choice("X","20",""),choice("Komikku","0","js:a"),choice("Komikku","1","js:disabled"),choice("VeneraNext","01","js:a")] {
            assert!(check(&value,&["js:a".into()]).is_err());
        }
    }
}
