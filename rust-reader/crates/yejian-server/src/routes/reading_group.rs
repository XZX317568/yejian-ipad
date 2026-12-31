//! A local reading preference, never a replacement chapter inventory.
pub(crate) mod follow;
use crate::{
    http_util::{ServerBody, error_response, now_millis, ok_json, read_json_body},
    state::AppState,
};
use anyhow::Result;
use http::{Request, Response, StatusCode};
use hyper::body::Incoming;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    sync::{Arc, atomic::Ordering},
};
use yejian_sources::unified::UnifiedChapter;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Group {
    name: String,
    chapter_keys: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Choice {
    source_id: String,
    manga_key: String,
    reading_group: serde_json::Value,
}

fn key(source: &str, manga: &str) -> String {
    format!(
        "reading-group:1:{}",
        serde_json::json!([source.trim(), manga.trim()])
    )
}
fn valid(s: &str, max: usize) -> bool {
    !s.is_empty() && s.len() <= max && s.trim() == s && !s.contains('\0')
}
impl Group {
    fn valid(&self) -> bool {
        let mut seen = HashSet::new();
        valid(&self.name, 512)
            && (1..=20000).contains(&self.chapter_keys.len())
            && self
                .chapter_keys
                .iter()
                .all(|s| valid(s, 4096) && seen.insert(s))
            && self.chapter_keys.iter().map(String::len).sum::<usize>() <= 1_048_576
    }
}

pub(super) struct Snapshot {
    key: String,
    version: i64,
    group: Group,
}

fn snapshot(state: &AppState, source: &str, manga: &str) -> Result<Option<Snapshot>> {
    let key = key(source, manga);
    let row: Option<(String, i64)> = state
        .extra_db
        .lock_conn()?
        .query_row(
            "SELECT value,updated_at FROM kv_store WHERE key=?1",
            [&key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((value, version)) = row else {
        return Ok(None);
    };
    Ok(
        serde_json::from_str::<Option<Group>>(&value)?.map(|group| Snapshot {
            key,
            version,
            group,
        }),
    )
}

pub(super) fn get(state: &AppState, source: &str, manga: &str) -> Result<Option<Group>> {
    Ok(snapshot(state, source, manga)?.map(|s| s.group))
}

pub(super) fn before_fetch(state: &AppState, source: &str, manga: &str) -> Option<Snapshot> {
    if state.incognito.load(Ordering::Acquire) {
        return None;
    }
    snapshot(state, source, manga).unwrap_or_else(|_| {
        log::warn!("could not read local reading group");
        None
    })
}

// A partial catalogue must not orphan older downloads. A key explicitly
// reassigned by the source (or returned twice) is no longer safe to follow.
pub(super) fn refresh(
    state: &AppState,
    started: Option<Snapshot>,
    chapters: &[UnifiedChapter],
) -> Result<()> {
    if state.incognito.load(Ordering::Acquire) || chapters.is_empty() {
        return Ok(());
    }
    let Some(Snapshot {
        key,
        version,
        mut group,
    }) = started
    else {
        return Ok(());
    };
    let before = serde_json::to_string(&group)?;
    let mut seen = HashSet::new();
    let mut duplicates = HashSet::new();
    for row in chapters {
        if !seen.insert(&row.key) {
            duplicates.insert(&row.key);
        }
    }
    group.chapter_keys.retain(|k| !seen.contains(k));
    for row in chapters {
        if row.scanlator.as_deref().map(str::trim) == Some(group.name.as_str())
            && !duplicates.contains(&row.key)
        {
            group.chapter_keys.push(row.key.clone());
        }
    }
    if !group.chapter_keys.is_empty() && !group.valid() {
        return Ok(());
    }
    let after = serde_json::to_string(&group)?;
    if before != after {
        let db = state.extra_db.lock_conn()?;
        if !state.incognito.load(Ordering::Acquire) {
            db.execute(
                "UPDATE kv_store SET value=?1,updated_at=max(updated_at+1,?2)
                 WHERE key=?3 AND updated_at=?4 AND value=?5",
                params![after, now_millis(), key, version, before],
            )?;
        }
    }
    Ok(())
}

fn persist(state: &AppState, name: &str, choice: &Option<Group>) -> Result<bool> {
    let value = serde_json::to_string(choice)?;
    let mut db = state.extra_db.lock_conn()?;
    if state.incognito.load(Ordering::Acquire) {
        return Ok(false);
    }
    let tx = db.transaction()?;
    tx.execute(
        "INSERT INTO kv_store(key,value,updated_at) VALUES(?1,?2,?3)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value,
         updated_at=max(kv_store.updated_at+1,excluded.updated_at)",
        params![name, value, now_millis()],
    )?;
    follow::select(&tx, name, choice.as_ref())?;
    tx.commit()?;
    Ok(true)
}

pub(super) async fn put(state: Arc<AppState>, req: Request<Incoming>) -> Response<ServerBody> {
    let body: Choice = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let choice = serde_json::from_value::<Option<Group>>(body.reading_group);
    let Ok(group) = choice else { return invalid() };
    if !valid(&body.source_id, 512)
        || !valid(&body.manga_key, 4096)
        || group.as_ref().is_some_and(|g| !g.valid())
    {
        return invalid();
    }
    let name = key(&body.source_id, &body.manga_key);
    match persist(&state, &name, &group) {
        Ok(persisted) => {
            if persisted {
                state.sse.emit("updates_changed", serde_json::json!({"action":"reading_group"}));
            }
            ok_json(&serde_json::json!({"persisted":persisted}))
        }
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "group_save_failed",
            "译组选择未保存，请重试",
        ),
    }
}
fn invalid() -> Response<ServerBody> {
    error_response(
        StatusCode::BAD_REQUEST,
        "invalid_reading_group",
        "译组或章节信息不完整，请刷新目录",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refresh_keeps_absent_keys_but_excludes_changed_and_ambiguous_rows() -> Result<()> {
        let t = tempfile::tempdir()?;
        let s = AppState::open(t.path().join("shelf"), t.path().into(), false, None, false)?;
        let choice = Some(Group {
            name: "A".into(),
            chapter_keys: vec!["old".into(), "changed".into(), "dup".into()],
        });
        persist(&s, &key("s", "m"), &choice)?;
        let rows =
            [("changed", "B"), ("dup", "A"), ("dup", "B"), ("new", " A ")].map(|(k, name)| {
                UnifiedChapter {
                    key: k.into(),
                    scanlator: Some(name.into()),
                    title: String::new(),
                    volume_number: None,
                    chapter_number: None,
                    lang: None,
                    date_uploaded: None,
                    url: None,
                }
            });
        s.incognito.store(true, Ordering::Release);
        let private = before_fetch(&s, "s", "m");
        s.incognito.store(false, Ordering::Release);
        refresh(&s, private, &rows)?;
        assert_eq!(get(&s, "s", "m")?.unwrap().chapter_keys.len(), 3);
        refresh(&s, before_fetch(&s, "s", "m"), &rows)?;
        assert_eq!(get(&s, "s", "m")?.unwrap().chapter_keys, ["old", "new"]);
        Ok(())
    }

    #[test]
    fn late_chapters_cannot_change_an_explicit_reselection() -> Result<()> {
        let t = tempfile::tempdir()?;
        let s = AppState::open(t.path().join("shelf"), t.path().into(), false, None, false)?;
        let k = key("s", "m");
        let a = Some(Group {
            name: "A".into(),
            chapter_keys: vec!["20".into()],
        });
        let b = Some(Group {
            name: "B".into(),
            chapter_keys: vec!["21".into()],
        });
        let stale = [UnifiedChapter {
            key: "21".into(),
            scanlator: Some("A".into()),
            title: String::new(),
            volume_number: None,
            chapter_number: None,
            lang: None,
            date_uploaded: None,
            url: None,
        }];
        persist(&s, &k, &a)?;
        let first = before_fetch(&s, "s", "m");
        let second = before_fetch(&s, "s", "m");
        persist(&s, &k, &b)?;
        refresh(&s, first, &stale)?;
        assert_eq!(get(&s, "s", "m")?.unwrap().chapter_keys, ["21"]);
        persist(&s, &k, &a)?;
        refresh(&s, second, &stale)?;
        assert_eq!(get(&s, "s", "m")?.unwrap().chapter_keys, ["20"]);
        Ok(())
    }

    #[test]
    fn preference_survives_restart_without_aliasing_or_writing_incognito() -> Result<()> {
        let t = tempfile::tempdir()?;
        let open = || AppState::open(t.path().join("shelf"), t.path().into(), false, None, false);
        let s = open()?;
        let group = Some(Group {
            name: "潮声".into(),
            chapter_keys: vec!["a".into(), "b".into()],
        });
        let k = key("a::b", "c");
        assert!(persist(&s, &k, &group)?);
        s.incognito.store(true, Ordering::Release);
        assert!(!persist(&s, &k, &None)?);
        drop(s);
        let s = open()?;
        assert!(get(&s, "a", "b::c")?.is_none());
        assert_eq!(get(&s, "a::b", "c")?.unwrap().name, "潮声");
        assert!(persist(&s, &k, &None)?);
        assert!(get(&s, "a::b", "c")?.is_none());
        assert!(
            !Group {
                name: "test".into(),
                chapter_keys: vec!["1".into(), "1".into()]
            }
            .valid()
        );
        Ok(())
    }
}
