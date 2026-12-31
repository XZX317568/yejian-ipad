//! Private shelf membership belongs to the library, not the ephemeral WebView
//! origin. Never include this KV in backups, settings sync, or event payloads.
use crate::{
    extra_db::ExtraDb,
    http_util::{ServerBody, error_response, now_millis, ok_json, read_json_body},
    state::AppState,
};
use anyhow::{Result, ensure};
use http::{Request, Response, StatusCode};
use hyper::body::Incoming;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeSet, sync::Arc};

const KEY: &str = "private_shelf.v1";

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Shelf {
    ids: BTreeSet<String>,
    revision: u64,
    review_required: bool,
    verifier: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Change {
    Load,
    Adopt {
        ids: BTreeSet<String>,
        verifier: Option<String>,
    },
    Edit {
        revision: u64,
        ids: BTreeSet<String>,
        previous: Option<String>,
    },
    Confirm {
        revision: u64,
    },
    SetLock {
        revision: u64,
        previous: Option<String>,
        verifier: String,
    },
    Check {
        verifier: String,
    },
}

fn valid_verifier(value: &str) -> bool {
    let Some((kind, data)) = value.split_once(':') else {
        return false;
    };
    matches!((kind, data.len()), ("sha256", 64) | ("fb64", 16))
        && data.bytes().all(|b| b.is_ascii_hexdigit())
}

impl Shelf {
    fn validate(&self) -> Result<()> {
        ensure!(
            self.ids.len() <= 100_000
                && self.ids.iter().all(|s| !s.trim().is_empty()
                    && s.len() <= 8192
                    && !s.chars().any(char::is_control)),
            "private inventory invalid"
        );
        ensure!(
            self.verifier.as_deref().is_none_or(valid_verifier),
            "private shelf unavailable"
        );
        Ok(())
    }
    fn read(conn: &Connection) -> Result<Self> {
        let raw: String =
            conn.query_row("SELECT value FROM kv_store WHERE key=?1", [KEY], |row| {
                row.get(0)
            })?;
        let doc: Self = serde_json::from_str(&raw)?;
        doc.validate()?;
        Ok(doc)
    }
    fn public(&self) -> Value {
        let lock = self
            .verifier
            .as_deref()
            .and_then(|s| s.split_once(':'))
            .map(|v| v.0);
        json!({"ids":self.ids, "revision":self.revision, "review_required":self.review_required,"lock":lock})
    }
}

pub(crate) fn initialize(db: &ExtraDb, existing_library: bool) -> Result<()> {
    let conn = db.lock_conn()?;
    let present = conn
        .query_row("SELECT 1 FROM kv_store WHERE key=?1", [KEY], |_| Ok(()))
        .optional()?;
    if present.is_none() {
        let doc = Shelf {
            review_required: existing_library,
            ..Default::default()
        };
        conn.execute(
            "INSERT OR IGNORE INTO kv_store(key,value,updated_at) VALUES(?1,?2,?3)",
            params![KEY, serde_json::to_string(&doc)?, now_millis()],
        )?;
    }
    Ok(())
}

pub(crate) fn revision(conn: &Connection) -> Result<u64> {
    Ok(Shelf::read(conn)?.revision)
}

pub(crate) fn local_ids(conn: &Connection) -> Result<std::collections::HashSet<String>> {
    let mut ids=std::collections::HashSet::new();
    for id in Shelf::read(conn)?.ids {
        if let Some(raw)=id.strip_prefix("online::") {ids.insert(raw.to_owned());}
        ids.insert(id);
    }
    Ok(ids)
}

pub(crate) fn protected_ids(conn: &Connection) -> Result<BTreeSet<String>> {
    let doc = Shelf::read(conn)?;
    ensure!(!doc.review_required, "请先在本机核对旧书库的私密书房清单。");
    Ok(doc.ids)
}

fn change(db: &ExtraDb, op: Change) -> Result<Value> {
    let mut conn = db.lock_conn()?;
    let tx = conn.transaction()?;
    let mut doc = Shelf::read(&tx)?;
    match op {
        Change::Load => return Ok(doc.public()),
        Change::Check { verifier } => {
            return Ok(json!({"verified":doc.verifier.as_ref()==Some(&verifier)}));
        }
        Change::Adopt { ids, verifier } => {
            // Never use an unrelated origin's storage to replace a newer shelf.
            ensure!(
                doc.revision == 0 && doc.review_required,
                "already initialized"
            );
            doc.ids = ids;
            doc.verifier = verifier;
        }
        Change::Edit {
            revision,
            ids,
            previous,
        } => {
            ensure!(revision == doc.revision, "inventory changed");
            if !ids.is_superset(&doc.ids) {
                ensure!(doc.verifier == previous, "locked");
            }
            doc.ids = ids;
        }
        Change::Confirm { revision } => {
            ensure!(
                revision == doc.revision && doc.review_required,
                "review stale"
            );
            doc.review_required = false;
        }
        Change::SetLock {
            revision,
            previous,
            verifier,
        } => {
            ensure!(
                revision == doc.revision && doc.verifier == previous,
                "locked"
            );
            doc.verifier = Some(verifier);
        }
    }
    doc.validate()?;
    doc.revision += 1;
    let raw = serde_json::to_string(&doc)?;
    ensure!(raw.len() <= 16 * 1024 * 1024, "inventory full");
    let changed = tx.execute(
        "UPDATE kv_store SET value=?1, updated_at=?2 WHERE key=?3",
        params![raw, now_millis(), KEY],
    )?;
    ensure!(changed == 1, "inventory unavailable");
    tx.commit()?;
    Ok(doc.public())
}

pub(crate) async fn handle(state: Arc<AppState>, req: Request<Incoming>) -> Response<ServerBody> {
    let op: Change = match read_json_body(req).await {
        Ok(op) => op,
        Err(response) => return response,
    };
    match tokio::task::spawn_blocking(move || change(&state.extra_db, op)).await {
        Ok(Ok(result)) => ok_json(&result),
        _ => error_response(
            StatusCode::CONFLICT,
            "private_shelf_unavailable",
            "私密书房未能核对，请重新打开应用。",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_library_requires_review_and_rejects_stale_updates() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = ExtraDb::open(dir.path())?;
        initialize(&db, true)?;
        assert!(protected_ids(&*db.lock_conn()?).is_err());
        let ids = BTreeSet::from(["local".to_owned(), "online::s::x".to_owned()]);
        let verifier = format!("fb64:{}", "a".repeat(16));
        let snapshot = change(
            &db,
            Change::Adopt {
                ids: ids.clone(),
                verifier: Some(verifier.clone()),
            },
        )?;
        assert!(snapshot.get("verifier").is_none());
        assert!(change(&db, Change::Confirm { revision: 0 }).is_err());
        change(&db, Change::Confirm { revision: 1 })?;
        drop(db);
        let db = ExtraDb::open(dir.path())?;
        initialize(&db, true)?;
        assert!(
            change(
                &db,
                Change::Edit {
                    revision: 2,
                    ids: BTreeSet::new(),
                    previous: None
                }
            )
            .is_err()
        );
        assert!(
            change(
                &db,
                Change::Edit {
                    revision: 1,
                    ids: BTreeSet::new(),
                    previous: Some(verifier.clone())
                }
            )
            .is_err()
        );
        assert_eq!(protected_ids(&*db.lock_conn()?)?, ids);
        assert_eq!(
            change(
                &db,
                Change::Check {
                    verifier: verifier.clone()
                }
            )?["verified"],
            true
        );
        change(
            &db,
            Change::Edit {
                revision: 2,
                ids: BTreeSet::new(),
                previous: Some(verifier),
            },
        )?;
        assert!(protected_ids(&*db.lock_conn()?)?.is_empty());
        Ok(())
    }

    #[test]
    fn malformed_inventory_never_becomes_empty() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = ExtraDb::open(dir.path())?;
        initialize(&db, false)?;
        db.lock_conn()?
            .execute("UPDATE kv_store SET value='{}' WHERE key=?1", [KEY])?;
        initialize(&db, true)?;
        assert!(protected_ids(&*db.lock_conn()?).is_err());
        assert!(change(&db, Change::Load).is_err());
        Ok(())
    }
}
