//! The complete follow inventory is authoritative. Keep a distinct, local
//! subset for display; browsing a partial catalogue cannot publish updates.
use super::{Group, key};
use crate::extra_db::FollowedWorkRecord;
use crate::online_shelf::recompute_unread_count_conn;
use crate::updates::latest_chapter;
use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;
use yejian_sources::unified::UnifiedChapter;

#[derive(Deserialize, Serialize)]
struct Feed {
    name: String,
    keys: Vec<String>,
    latest: Option<(String, String)>,
    updated_at: i64,
    checked: bool,
    // Older feeds didn't bind the complete check to the local hint version.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    checked_revision: Option<i64>,
}

fn feed_key(id: &str, name: &str) -> String {
    format!("watch:1:{}", json!([id, name]))
}

fn write(conn: &Connection, id: &str, feed: &Feed) -> Result<()> {
    conn.execute(
        "INSERT INTO kv_store(key,value,updated_at) VALUES(?1,?2,?3)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
         WHERE kv_store.value IS NOT excluded.value",
        params![
            feed_key(id, &feed.name),
            serde_json::to_string(feed)?,
            crate::http_util::now_millis()
        ],
    )?;
    Ok(())
}

fn baseline(group: &Group) -> Feed {
    Feed {
        name: group.name.clone(),
        keys: group.chapter_keys.clone(),
        latest: None,
        updated_at: 0,
        checked: false,
        checked_revision: None,
    }
}

pub(super) fn select(conn: &Connection, id: &str, group: Option<&Group>) -> Result<()> {
    if let Some(selected) = group {
        conn.execute(
            "INSERT INTO kv_store(key,value,updated_at) VALUES(?1,?2,?3)
             ON CONFLICT(key) DO NOTHING",
            params![
                feed_key(id, &selected.name),
                serde_json::to_string(&baseline(selected))?,
                crate::http_util::now_millis()
            ],
        )?;
    }
    Ok(())
}

pub(crate) fn revision(conn: &Connection, w: &FollowedWorkRecord) -> Result<Option<i64>> {
    Ok(conn
        .query_row(
            "SELECT updated_at FROM kv_store WHERE key=?1",
            [key(&w.source_id, &w.manga_key)],
            |r| r.get(0),
        )
        .optional()?)
}

fn load(conn: &Connection, w: &FollowedWorkRecord) -> Result<Option<Feed>> {
    let id = key(&w.source_id, &w.manga_key);
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM kv_store WHERE key=?1 AND value <> 'null'",
            [&id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(raw) = raw else { return Ok(None) };
    let group: Group = serde_json::from_str(&raw)?;
    let stored: Option<String> = conn
        .query_row(
            "SELECT value FROM kv_store WHERE key=?1",
            [feed_key(&id, &group.name)],
            |r| r.get(0),
        )
        .optional()?;
    match stored {
        Some(value) => Ok(Some(serde_json::from_str(&value)?)),
        None => Ok(Some(baseline(&group))),
    }
}

// Browsing may update download hints without publishing a full catalogue.
// Direct reading must use the same validated subset as the badge.
fn visible_feed(conn: &Connection, w: &FollowedWorkRecord) -> Result<Option<Feed>> {
    let Some(mut feed) = load(conn, w)? else {
        return Ok(None);
    };
    let known: HashSet<_> = w.known_chapter_keys.iter().collect();
    feed.keys.retain(|k| known.contains(k));
    feed.latest = feed.latest.filter(|(k, _)| known.contains(k));
    Ok(Some(feed))
}

pub(crate) fn read_scope(conn: &Connection, w: &FollowedWorkRecord) -> Result<Value> {
    let group = visible_feed(conn, w)?;
    let revision = revision(conn, w)?;
    Ok(json!({
        "known_keys": w.known_chapter_keys,
        "latest_key": w.latest_chapter_key,
        "revision": revision,
        "group": group.map(|feed| json!({
            "name":feed.name, "keys":feed.keys,
            "current":feed.checked && revision.is_some() && feed.checked_revision == revision,
            "latest_key":feed.latest.map(|(key, _)| key)
        }))
    }))
}

pub(crate) fn summary(conn: &Connection, w: &FollowedWorkRecord) -> Result<Option<Value>> {
    let Some(feed) = visible_feed(conn, w)? else {
        return Ok(None);
    };
    let unread = recompute_unread_count_conn(conn, &w.work_key, &feed.keys, feed.keys.len())?;
    let latest = feed.latest;
    Ok(Some(json!({
        "name": feed.name, "unread_count": unread, "total": feed.keys.len(),
        "latest_chapter_key": latest.as_ref().map(|v| &v.0),
        "latest_chapter": latest.as_ref().map(|v| &v.1),
        "checked": feed.checked, "updated_at": feed.updated_at,
    })))
}

// Called only for a complete catalogue and inside its publication transaction.
pub(crate) fn publish(
    conn: &Connection,
    w: &FollowedWorkRecord,
    rows: &[UnifiedChapter],
    now: i64,
) -> Result<Option<usize>> {
    let Some(mut feed) = load(conn, w)? else {
        return Ok(None);
    };
    let selected: Vec<_> = rows
        .iter()
        .filter(|ch| ch.scanlator.as_deref().map(str::trim) == Some(feed.name.as_str()))
        .cloned()
        .collect();
    let previous: HashSet<_> = feed.keys.iter().collect();
    let added = selected
        .iter()
        .filter(|ch| !previous.contains(&ch.key))
        .count();
    if added > 0 {
        feed.updated_at = now;
    } else if !feed.checked {
        feed.updated_at = w.updated_at;
    }
    feed.latest = latest_chapter(&selected).map(|ch| {
        let label = if ch.title.trim().is_empty() {
            ch.chapter_number
                .map(|n| format!("第 {n} 话"))
                .unwrap_or_else(|| ch.key.clone())
        } else {
            ch.title.clone()
        };
        (ch.key.clone(), label)
    });
    feed.keys = selected.into_iter().map(|c| c.key).collect();
    feed.checked = true;
    feed.checked_revision = revision(conn, w)?;
    write(conn, &key(&w.source_id, &w.manga_key), &feed)?;
    Ok(Some(added))
}
