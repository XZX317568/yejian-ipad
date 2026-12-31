//! Source checks are read-only outside the work being followed. A name is
//! for display/search, never an identity or permission to change editions.
mod catalog;
pub(crate) use catalog::latest_chapter;

use crate::extra_db::FollowedWorkRecord;
use crate::http_util::now_millis;
use crate::online_shelf::make_work_key;
use crate::routes::reading_group::follow;
use crate::state::AppState;
use anyhow::Result;
use futures_util::{StreamExt, stream};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

const MAX_CONCURRENT_CHECKS: usize = 4;

struct Target {
    work: FollowedWorkRecord,
    preference_revision: Option<i64>,
    persisted: bool,
    book_id: Option<String>,
}

fn targets(state: &AppState) -> Result<(u64, Vec<Target>)> {
    let links = state.library.list_all_chapter_links()?;
    let db = &state.extra_db;
    let (revision, hidden, removed) = {
        let conn = db.lock_conn()?;
        let ids = crate::vault::local_ids(&conn)?;
        let hidden = if ids.is_empty() {
            ids
        } else {
            crate::portable::exclusions(&conn, &links, ids.into_iter().collect())?
        };
        let mut stmt =
            conn.prepare("SELECT work_key FROM online_works WHERE in_library=0 AND added_at>0")?;
        let removed = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<HashSet<_>>>()?;
        (crate::vault::revision(&conn)?, hidden, removed)
    };
    let extras = db.list_all_book_extras()?;
    let mut targets = BTreeMap::new();
    for mut work in db.list_followed_works()? {
        if hidden.contains(&work.work_key)
            || work.work_key != make_work_key(&work.source_id, &work.manga_key)
        {
            continue;
        }
        // The stored local path may refer to an old, hidden, or replaced archive.
        // Resolve it again from the current work links below.
        if work
            .cover_url
            .as_deref()
            .is_some_and(|u| u.starts_with("/api/reader/cover/"))
        {
            work.cover_url = None;
        }
        targets.insert(
            work.work_key.clone(),
            Target {
                work,
                preference_revision: None,
                persisted: true,
                book_id: None,
            },
        );
    }
    let mut seen = HashSet::new();
    for link in links {
        let m = link.metadata;
        let key = make_work_key(&m.source_id, &m.manga_id);
        let extra = extras.get(&link.book_id);
        if hidden.contains(&key)
            || hidden.contains(&link.book_id)
            || extra.is_some_and(|e| e.deleted_at.is_some())
            || (removed.contains(&key) && !targets.contains_key(&key))
            || !seen.insert((key.clone(), m.chapter_id.clone()))
        {
            continue;
        }
        let target = targets.entry(key.clone()).or_insert_with(|| Target {
            preference_revision: None,
            persisted: false,
            book_id: None,
            work: FollowedWorkRecord {
                work_key: key,
                source_id: m.source_id,
                manga_key: m.manga_id.clone(),
                title: if m.manga_title.is_empty() {
                    m.manga_id
                } else {
                    m.manga_title
                },
                cover_url: None,
                unread_count: 0,
                latest_chapter: Some(m.chapter_title),
                latest_chapter_key: Some(m.chapter_id.clone()),
                known_chapter_keys: vec![],
                updated_at: 0,
                last_checked_at: None,
                health: "healthy".into(),
                last_error: None,
            },
        });
        let read = extra.is_some_and(|e| e.completed && !e.explicitly_unread);
        if !target.persisted {
            target.work.known_chapter_keys.push(m.chapter_id);
            target.work.unread_count += usize::from(!read);
        }
        if target.book_id.is_none()
            || (!read
                && target
                    .book_id
                    .as_ref()
                    .and_then(|id| extras.get(id))
                    .is_some_and(|e| e.completed && !e.explicitly_unread))
        {
            target.book_id = Some(link.book_id);
        }
    }
    Ok((revision, targets.into_values().collect()))
}

// Only return the requested work's inventory, not every key on every card.
pub(crate) fn read_scope(state: &AppState, source: &str, manga: &str) -> Result<Option<serde_json::Value>> {
    let key = make_work_key(source, manga);
    // Only walk the media graph for a non-empty vault. Don't keep the extra
    // DB locked while entering the library, and reject a racing vault edit.
    let mut conn = state.extra_db.lock_conn()?;
    let hidden = crate::vault::local_ids(&conn)?;
    if !hidden.is_empty() {
        let revision = crate::vault::revision(&conn)?;
        drop(conn);
        let links = state.library.list_all_chapter_links()?;
        conn = state.extra_db.lock_conn()?;
        if revision != crate::vault::revision(&conn)?
            || crate::portable::exclusions(&conn, &links, hidden.into_iter().collect())?.contains(&key)
        {
            return Ok(None);
        }
    }
    let Some(work) = crate::extra_db::ExtraDb::read_followed_conn(&conn, &key)? else {
        return Ok(None);
    };
    if work.source_id != source || work.manga_key != manga {
        return Ok(None);
    }
    Ok(Some(follow::read_scope(&conn, &work)?))
}

pub fn list_grouped_updates(state: &AppState) -> Result<Vec<serde_json::Value>> {
    let (_, mut groups) = targets(state)?;
    groups.sort_by(|a, b| {
        b.work.updated_at.cmp(&a.work.updated_at).then_with(|| {
            a.work
                .title
                .to_lowercase()
                .cmp(&b.work.title.to_lowercase())
        })
    });
    let sources: HashMap<_, _> = state
        .sources
        .list_sources()
        .into_iter()
        .map(|s| (s.id.clone(), s))
        .collect();
    let conn = state.extra_db.lock_conn()?;
    // A download alone also creates a follow record. Only offer the reader
    // for a real shelf work with a matching, complete chapter inventory.
    let mut shelf = conn.prepare(
        "SELECT work_key, source_id, manga_key, total_chapters FROM online_works WHERE in_library=1",
    )?;
    let on_shelf = shelf
        .query_map([], |r| {
            Ok((r.get::<_, String>(0)?, (r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?)))
        })?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;
    groups.into_iter().map(|target| {
        let g = target.work;
        let can_read = target.persisted && !g.known_chapter_keys.is_empty()
            && on_shelf.get(&g.work_key).is_some_and(|(source, manga, count)| {
                *source == g.source_id && *manga == g.manga_key && *count == g.known_chapter_keys.len() as i64
            });
        let reading_group = follow::summary(&conn, &g)?;
        let book_id = target.book_id;
        let source = sources.get(&g.source_id);
        let action_url = source.and_then(|s| s.base_url.as_deref()).filter(|u| !u.trim().is_empty());
        let source_name = source.map(|s| &s.name).filter(|n| !n.is_empty());
        let cover = g.cover_url.or_else(|| book_id.as_ref().map(|id| format!("/api/reader/cover/{id}")));
        Ok(serde_json::json!({
            "work_key": g.work_key, "title": g.title,
            "can_read": can_read,
            "reading_group": reading_group,
            "source_id": g.source_id, "source_name": source_name,
            "manga_key": g.manga_key, "book_id": book_id, "action_url": action_url, "cover_url": cover,
            "unread_count": g.unread_count, "latest_chapter": g.latest_chapter,
            "latest_chapter_key": g.latest_chapter_key, "updated_at": g.updated_at,
            "last_checked_at": g.last_checked_at, "health": g.health, "last_error": g.last_error,
        }))
    }).collect()
}

pub async fn check_all_updates(state: Arc<AppState>) -> Result<Vec<serde_json::Value>> {
    check_updates(state, None).await
}

pub(crate) async fn check_updates(
    state: Arc<AppState>,
    selected: Option<&str>,
) -> Result<Vec<serde_json::Value>> {
    let (revision, mut targets) = targets(&state)?;
    if let Some(key) = selected {
        targets.retain(|target| target.work.work_key == key);
    }
    let disabled: HashSet<_> = state
        .sources
        .list_sources()
        .into_iter()
        .filter(|s| !s.enabled)
        .map(|s| s.id)
        .collect();
    // Keep the queue bounded as well as the work: no task per shelf entry.
    let mut checks = stream::iter(targets)
        .map(|mut target| {
            let state = state.clone();
            let disabled = disabled.contains(&target.work.source_id);
            async move {
                tokio::task::spawn_blocking(move || -> Result<Option<(usize, bool)>> {
                    if crate::vault::revision(&*state.extra_db.lock_conn()?)? != revision {
                        return Ok(None);
                    }
                    target.preference_revision = follow::revision(&*state.extra_db.lock_conn()?, &target.work)?;
                    let w = &target.work;
                    let snapshot = if disabled {
                        Err("disabled")
                    } else {
                        state
                            .sources
                            .get_chapters(&w.source_id, &w.manga_key)
                            .map_err(|err| classify_error_health(&format!("{err:#}")))
                    };
                    catalog::apply(&state.extra_db, target, snapshot, revision, now_millis())
                })
                .await
            }
        })
        .buffer_unordered(MAX_CONCURRENT_CHECKS);
    let (mut checked_count, mut new_total, mut failed_count) = (0usize, 0usize, 0usize);
    while let Some(result) = checks.next().await {
        if let Some((n, failed)) = result?? {
            checked_count += 1;
            new_total += n;
            failed_count += usize::from(failed);
        }
    }

    state.sse.emit(
        "updates_checked",
        serde_json::json!({
            "checked_count": checked_count,
            "new_chapters": new_total,
            "failed_count": failed_count,
            "checked_at": now_millis(),
        }),
    );

    list_grouped_updates(&state)
}

fn classify_error_health(msg: &str) -> &'static str {
    let lower = msg.to_ascii_lowercase();
    if lower.contains("cloudflare") || lower.contains("challenge") || lower.contains("403") {
        "challenge_required"
    } else if lower.contains("401") || lower.contains("auth") || lower.contains("login") {
        "auth_required"
    } else if lower.contains("timed out")
        || lower.contains("timeout")
        || lower.contains("connection refused")
        || lower.contains("dns")
    {
        "offline"
    } else {
        "degraded"
    }
}
