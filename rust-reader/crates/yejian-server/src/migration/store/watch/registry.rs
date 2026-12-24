//! Only the small set of explicitly selected works is read on the updates tab.
//! The subscription generation is distinct from the per-request revision.
use super::super::{Binding, Work, connect, open};
use super::catalogue::Catalogue;
use crate::http_util::now_millis;
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;

const CREATE: &str = "CREATE TABLE IF NOT EXISTS migration_watches(
    id TEXT PRIMARY KEY, active INTEGER NOT NULL, generation TEXT NOT NULL,
    revision INTEGER NOT NULL, record TEXT NOT NULL
) WITHOUT ROWID";

fn exists(db: &Connection) -> Result<bool> {
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='migration_watches')", [], |r| r.get(0))?)
}

pub(in crate::migration::store) fn binding_changed(db: &Connection, id: &str) -> Result<()> {
    if exists(db)? {
        // In the same transaction as progress, including A -> B -> A switches.
        db.execute(
            "UPDATE migration_watches SET active=0 WHERE id=?1 AND active=1",
            [id],
        )?;
    }
    Ok(())
}

#[derive(Serialize, Deserialize)]
pub(super) struct Record {
    pub binding: Binding,
    pub base: String,
    pub version: String,
    pub language: String,
    pub catalogue: Catalogue,
    pub last_attempt: Option<i64>,
    pub last_success: Option<i64>,
    pub issue: Option<String>,
    pub attempt: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Ticket {
    pub generation: String,
    pub revision: i64,
}

pub(super) struct Snapshot {
    pub work: Work,
    pub ticket: Ticket,
    pub record: Record,
}

impl Snapshot {
    pub fn public(&self) -> Value {
        let record = &self.record;
        let pending: Vec<_> = record
            .catalogue
            .pending
            .iter()
            .map(|&id| {
                let ch = &record.catalogue.known[id];
                json!({"id":id,"number":ch.number,"volume":ch.volume,"title":ch.title,
                "group":ch.group,"lang":ch.lang})
            })
            .collect();
        json!({"id":self.work.id, "title":self.work.title, "source_id":record.binding.source_id,
            "generation":self.ticket.generation,"revision":self.ticket.revision,
            "last_attempt":record.last_attempt, "last_success":record.last_success,
            "issue":record.issue, "pending":pending, "held":record.catalogue.held.len(),
            "held_examples":record.catalogue.held.iter().take(3).map(|c|json!({"number":c.number,"volume":c.volume,"title":c.title})).collect::<Vec<_>>()})
    }

    pub fn stamp(&self) -> Option<i64> {
        self.work.progress.as_ref().map(|c| c.updated_ms)
    }
}

pub(super) fn work(db: &Connection, id: &str) -> Result<Work> {
    let summary: String =
        db.query_row("SELECT summary FROM works WHERE id=?1", [id], |r| r.get(0))?;
    let w: Work = serde_json::from_str(&summary)?;
    ensure!(w.id == id, "work changed");
    Ok(w)
}

fn load(db: &Connection, id: &str) -> Result<Option<Snapshot>> {
    let row = db
        .query_row(
            "SELECT generation,revision,record FROM migration_watches WHERE id=?1 AND active=1",
            [id],
            |row| {
                Ok((
                    Ticket {
                        generation: row.get(0)?,
                        revision: row.get(1)?,
                    },
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((ticket, raw)) = row else {
        return Ok(None);
    };
    let work = work(db, id)?;
    let record: Record = serde_json::from_str(&raw)?;
    ensure!(
        work.binding.as_ref() == Some(&record.binding),
        "binding changed"
    );
    ensure!(
        record
            .catalogue
            .pending
            .iter()
            .all(|i| *i < record.catalogue.known.len()),
        "invalid notice"
    );
    Ok(Some(Snapshot {
        work,
        ticket,
        record,
    }))
}

pub(super) fn list(dir: &Path) -> Result<Value> {
    let db = connect(dir, true)?;
    let tx = db.unchecked_transaction()?;
    let mut items = vec![];
    if exists(&tx)? {
        let mut stmt = tx.prepare("SELECT id FROM migration_watches WHERE active=1")?;
        for id in stmt.query_map([], |r| r.get::<_, String>(0))? {
            let id = id?;
            match load(&tx, &id) {
                Ok(Some(item)) => items.push(item.public()),
                _ => items.push(json!({"id":id,"issue":"unavailable","pending":[]})),
            }
        }
    }
    Ok(json!({"watches":items}))
}

pub(super) fn status(dir: &Path, id: &str) -> Result<Option<Snapshot>> {
    let db = connect(dir, true)?;
    let tx = db.unchecked_transaction()?;
    if !exists(&tx)? {
        return Ok(None);
    }
    load(&tx, id)
}

pub(super) fn checked(dir: &Path, id: &str, ticket: &Ticket) -> Result<Snapshot> {
    let current = status(dir, id)?.context("not selected")?;
    ensure!(current.ticket == *ticket, "stale request");
    Ok(current)
}

pub(super) fn enable(dir: &Path, id: &str, stamp: i64, record: Record) -> Result<Value> {
    let mut db = open(dir)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let work = work(&tx, id)?;
    ensure!(
        work.binding.as_ref() == Some(&record.binding)
            && work
                .progress
                .as_ref()
                .is_some_and(|p| p.updated_ms == stamp),
        "changed binding"
    );
    tx.execute_batch(CREATE)?;
    let generation = hex::encode(rand::random::<[u8; 16]>());
    ensure!(tx.execute("INSERT INTO migration_watches(id,active,generation,revision,record) VALUES(?1,1,?2,0,?3)
        ON CONFLICT(id) DO UPDATE SET active=1,generation=excluded.generation,revision=0,record=excluded.record
        WHERE migration_watches.active=0", params![id,generation,serde_json::to_string(&record)?])? == 1, "already selected");
    let result = Snapshot {
        work,
        record,
        ticket: Ticket {
            generation,
            revision: 0,
        },
    }
    .public();
    tx.commit()?;
    Ok(result)
}

pub(super) fn stop(dir: &Path, id: &str, generation: &str) -> Result<()> {
    let db = open(dir)?;
    ensure!(
        db.execute(
            "UPDATE migration_watches SET active=0 WHERE id=?1 AND generation=?2",
            params![id, generation]
        )? == 1,
        "stale subscription"
    );
    Ok(())
}

fn update(
    dir: &Path,
    id: &str,
    ticket: &Ticket,
    check_revision: bool,
    change: impl FnOnce(&mut Snapshot) -> Result<()>,
) -> Result<Snapshot> {
    let mut db = open(dir)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut current = load(&tx, id)?.context("stopped")?;
    ensure!(
        ticket.revision >= 0
            && current.ticket.generation == ticket.generation
            && (!check_revision || current.ticket.revision == ticket.revision),
        "stale request"
    );
    change(&mut current)?;
    tx.execute(
        "UPDATE migration_watches SET revision=?2,record=?3 WHERE id=?1",
        params![
            id,
            current.ticket.revision,
            serde_json::to_string(&current.record)?
        ],
    )?;
    tx.commit()?;
    Ok(current)
}

pub(super) fn claim(dir: &Path, id: &str, ticket: &Ticket, attempt: String) -> Result<Snapshot> {
    update(dir, id, ticket, true, |item| {
        item.ticket.revision += 1;
        item.record.attempt = Some(attempt);
        item.record.last_attempt = Some(now_millis());
        item.record.issue = Some("interrupted".into());
        Ok(())
    })
}

pub(super) fn cancel(dir: &Path, id: &str, ticket: &Ticket, attempt: &str) -> Result<()> {
    update(dir, id, ticket, false, |item| {
        // Cancellation may arrive before dispatch. It must not cancel a newer
        // check from another tab or roll back a result already committed.
        if item.ticket.revision == ticket.revision {
            item.ticket.revision += 1;
        } else if Some(item.ticket.revision) == ticket.revision.checked_add(1)
            && item.record.attempt.as_deref() == Some(attempt)
        {
            item.ticket.revision += 1;
            item.record.attempt = None;
            item.record.issue = Some("cancelled".into());
        }
        Ok(())
    })?;
    Ok(())
}

pub(super) fn finish(
    dir: &Path,
    id: &str,
    ticket: &Ticket,
    stamp: Option<i64>,
    result: Result<Vec<super::catalogue::Episode>, &'static str>,
) -> Result<Value> {
    let saved = update(dir, id, ticket, true, |item| {
        ensure!(item.record.attempt.is_some(), "not checking");
        let result = if item.stamp() == stamp {
            result
        } else {
            Err("stale")
        };
        item.ticket.revision += 1;
        let record = &mut item.record;
        record.attempt = None;
        match result.and_then(|chapters| record.catalogue.merge(&item.work, chapters)) {
            Ok(()) => {
                record.last_success = Some(now_millis());
                record.issue = (!record.catalogue.held.is_empty()).then(|| "short".to_owned());
            }
            Err(reason) => record.issue = Some(reason.to_owned()),
        }
        Ok(())
    })?;
    Ok(saved.public())
}

pub(super) fn ack(dir: &Path, id: &str, ticket: &Ticket, seen: &[usize]) -> Result<Value> {
    // Concurrent refresh can append notices, but can never reuse these IDs.
    Ok(update(dir, id, ticket, false, |item| {
        ensure!(
            ticket.revision <= item.ticket.revision && !seen.is_empty(),
            "invalid notice batch"
        );
        for i in seen {
            item.record.catalogue.pending.remove(i);
        }
        Ok(())
    })?
    .public())
}
