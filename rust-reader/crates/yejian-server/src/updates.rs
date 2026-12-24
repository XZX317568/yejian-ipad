//! Grouped per-work update tracking engine (`GET /api/library/updates` &
//! `POST /api/library/updates/check`).
//!
//! Aggregates followed works and downloaded source chapter links by work so
//! updates are presented cleanly per manga rather than spamming one flat list.
//! Individual source failures are isolated to that work's `health` and `last_error`
//! without affecting other works or local books.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use anyhow::Result;
use futures_util::future::join_all;
use tokio::sync::Semaphore;

use crate::extra_db::{ChapterReadState, FollowedWorkRecord};
use crate::http_util::now_millis;
use crate::state::AppState;

const MAX_CONCURRENT_CHECKS: usize = 4;

/// Lists all tracked works grouped by `(source_id, manga_key)`, including works
/// discovered automatically from local `chapter_links`.
pub fn list_grouped_updates(state: &AppState) -> Result<Vec<serde_json::Value>> {
    let mut by_key: BTreeMap<String, FollowedWorkRecord> = BTreeMap::new();
    for work in state.extra_db.list_followed_works()? {
        by_key.insert(work.work_key.clone(), work);
    }

    // Merge works linked to locally downloaded chapters so they appear automatically.
    let links = state.library.list_chapter_links().unwrap_or_default();
    let extras = state.extra_db.list_all_book_extras().unwrap_or_default();
    let mut linked_books_per_work: HashMap<String, Vec<(String, String, bool, Option<String>)>> =
        HashMap::new();
    let mut book_id_per_work: HashMap<String, String> = HashMap::new();

    for link in &links {
        let work_key = format!("{}::{}", link.metadata.source_id, link.metadata.manga_id);
        let completed = extras
            .get(&link.book_id)
            .map(|e| e.completed)
            .unwrap_or(false);
        let explicitly_unread = extras
            .get(&link.book_id)
            .map(|e| e.explicitly_unread)
            .unwrap_or(false);
        let is_read = completed && !explicitly_unread;
        let cover_url = Some(format!("/api/reader/cover/{}", link.book_id));
        linked_books_per_work.entry(work_key.clone()).or_default().push((
            link.metadata.chapter_id.clone(),
            if link.metadata.chapter_title.is_empty() {
                link.metadata.chapter_id.clone()
            } else {
                link.metadata.chapter_title.clone()
            },
            is_read,
            cover_url,
        ));
        if !is_read {
            book_id_per_work
                .entry(work_key.clone())
                .and_modify(|existing| {
                    let existing_read = extras
                        .get(existing)
                        .map(|e| e.completed && !e.explicitly_unread)
                        .unwrap_or(false);
                    if existing_read {
                        *existing = link.book_id.clone();
                    }
                })
                .or_insert_with(|| link.book_id.clone());
        } else {
            book_id_per_work
                .entry(work_key.clone())
                .or_insert_with(|| link.book_id.clone());
        }

        if !by_key.contains_key(&work_key) {
            let title = if link.metadata.manga_title.is_empty() {
                link.metadata.manga_id.clone()
            } else {
                link.metadata.manga_title.clone()
            };
            let cover = Some(format!("/api/reader/cover/{}", link.book_id));
            by_key.insert(
                work_key.clone(),
                FollowedWorkRecord {
                    work_key,
                    source_id: link.metadata.source_id.clone(),
                    manga_key: link.metadata.manga_id.clone(),
                    title,
                    cover_url: cover,
                    unread_count: usize::from(!is_read),
                    latest_chapter: Some(link.metadata.chapter_title.clone()),
                    latest_chapter_key: Some(link.metadata.chapter_id.clone()),
                    known_chapter_keys: vec![link.metadata.chapter_id.clone()],
                    updated_at: 0,
                    last_checked_at: None,
                    health: "healthy".to_string(),
                    last_error: None,
                },
            );
        }
    }

    let mut source_urls: HashMap<String, String> = HashMap::new();
    let mut source_names: HashMap<String, String> = HashMap::new();
    for s in state.sources.list_sources() {
        if !s.name.trim().is_empty() {
            source_names.insert(s.id.clone(), s.name);
        }
        if let Some(u) = s.base_url.map(|u| u.trim().to_string()).filter(|u| !u.is_empty()) {
            source_urls.insert(s.id, u);
        }
    }

    let mut groups: Vec<FollowedWorkRecord> = by_key.into_values().collect();
    for g in &mut groups {
        if g.cover_url.is_none() {
            if let Some(items) = linked_books_per_work.get(&g.work_key) {
                if let Some(cover) = items.iter().find_map(|(_, _, _, c)| c.clone()) {
                    g.cover_url = Some(cover);
                }
            }
        }
    }
    groups.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
    });

    Ok(groups
        .into_iter()
        .map(|g| {
            let book_id = book_id_per_work.get(&g.work_key);
            let action_url = source_urls.get(&g.source_id);
            let source_name = source_names.get(&g.source_id);
            serde_json::json!({
                "work_key": g.work_key,
                "title": g.title,
                "source_id": g.source_id,
                "source_name": source_name,
                "manga_key": g.manga_key,
                "book_id": book_id,
                "action_url": action_url,
                "cover_url": g.cover_url,
                "unread_count": g.unread_count,
                "latest_chapter": g.latest_chapter,
                "latest_chapter_key": g.latest_chapter_key,
                "updated_at": g.updated_at,
                "last_checked_at": g.last_checked_at,
                "health": g.health,
                "last_error": g.last_error,
            })
        })
        .collect())
}

/// Checks all followed / linked source works concurrently (bounded concurrency)
/// and isolates per-source failures.
pub async fn check_all_updates(state: Arc<AppState>) -> Result<Vec<serde_json::Value>> {
    // Ensure works from chapter_links are materialized in followed_works first.
    let mut targets: BTreeMap<String, FollowedWorkRecord> = BTreeMap::new();
    for work in state.extra_db.list_followed_works()? {
        targets.insert(work.work_key.clone(), work);
    }
    for link in state.library.list_chapter_links().unwrap_or_default() {
        let work_key = format!("{}::{}", link.metadata.source_id, link.metadata.manga_id);
        targets
            .entry(work_key.clone())
            .or_insert_with(|| FollowedWorkRecord {
                work_key,
                source_id: link.metadata.source_id.clone(),
                manga_key: link.metadata.manga_id.clone(),
                title: if link.metadata.manga_title.is_empty() {
                    link.metadata.manga_id.clone()
                } else {
                    link.metadata.manga_title.clone()
                },
                cover_url: Some(format!("/api/reader/cover/{}", link.book_id)),
                unread_count: 0,
                latest_chapter: Some(link.metadata.chapter_title.clone()),
                latest_chapter_key: Some(link.metadata.chapter_id.clone()),
                known_chapter_keys: vec![link.metadata.chapter_id.clone()],
                updated_at: 0,
                last_checked_at: None,
                health: "healthy".to_string(),
                last_error: None,
            });
    }

    let sem = Arc::new(Semaphore::new(MAX_CONCURRENT_CHECKS));
    let mut handles = Vec::with_capacity(targets.len());

    for (_, mut work) in targets {
        let state_ref = Arc::clone(&state);
        let permit_sem = Arc::clone(&sem);
        handles.push(tokio::spawn(async move {
            let _permit = permit_sem.acquire_owned().await.ok();
            let now = now_millis();
            let hub = state_ref.sources.clone();
            let sid = work.source_id.clone();
            let mkey = work.manga_key.clone();

            let fetch_res =
                tokio::task::spawn_blocking(move || hub.get_chapters(&sid, &mkey)).await;

            let (new_chapters, failed) = match fetch_res {
                Ok(Ok(chapters)) => {
                    let prev_known: HashSet<String> =
                        work.known_chapter_keys.iter().cloned().collect();
                    let read_states: HashMap<String, ChapterReadState> = state_ref
                        .extra_db
                        .list_chapter_read_states(&work.work_key)
                        .unwrap_or_default()
                        .into_iter()
                        .map(|s| (s.chapter_key.clone(), s))
                        .collect();

                    let mut new_count = 0usize;
                    let mut unread_count = 0usize;
                    let mut all_keys = Vec::with_capacity(chapters.len());

                    for ch in &chapters {
                        all_keys.push(ch.key.clone());
                        if !prev_known.contains(&ch.key) {
                            new_count += 1;
                        }
                        let is_completed = read_states
                            .get(&ch.key)
                            .is_some_and(|st| st.completed && !st.explicitly_unread);
                        if !is_completed {
                            unread_count += 1;
                        }
                    }

                    if let Some(latest) = chapters.first() {
                        work.latest_chapter = Some(if latest.title.trim().is_empty() {
                            latest.key.clone()
                        } else {
                            latest.title.clone()
                        });
                        work.latest_chapter_key = Some(latest.key.clone());
                    }
                    work.known_chapter_keys = all_keys;
                    work.unread_count = unread_count;
                    if new_count > 0 || work.updated_at == 0 {
                        work.updated_at = now;
                    }
                    work.last_checked_at = Some(now);
                    work.health = "healthy".to_string();
                    work.last_error = None;
                    (new_count, false)
                }
                Ok(Err(err)) => {
                    let msg = format!("{err:#}");
                    // Automatic dead-source failover for followed works: if the
                    // primary source fails and auto-failover is enabled, search
                    // other healthy sources for the same normalized title and
                    // seamlessly resume tracking on the top-ranked backup source.
                    let failover_enabled = state_ref
                        .sources
                        .get_network_config()
                        .cf_solver
                        .auto_failover_on_cf;
                    let mut recovered: Option<(String, String, String, Vec<yejian_sources::unified::UnifiedChapter>)> =
                        None;
                    if failover_enabled && !work.title.trim().is_empty() {
                        let hub_f = state_ref.sources.clone();
                        let title_f = work.title.clone();
                        let failed_sid = work.source_id.clone();
                        if let Ok(Some(found)) = tokio::task::spawn_blocking(move || {
                            try_failover_followed_work(&hub_f, &title_f, &failed_sid)
                        })
                        .await
                        {
                            recovered = Some(found);
                        }
                    }

                    if let Some((new_sid, new_sname, new_mkey, chapters)) = recovered {
                        let prev_known: HashSet<String> =
                            work.known_chapter_keys.iter().cloned().collect();
                        let read_states: HashMap<String, ChapterReadState> = state_ref
                            .extra_db
                            .list_chapter_read_states(&work.work_key)
                            .unwrap_or_default()
                            .into_iter()
                            .map(|s| (s.chapter_key.clone(), s))
                            .collect();

                        let mut new_count = 0usize;
                        let mut unread_count = 0usize;
                        let mut all_keys = Vec::with_capacity(chapters.len());
                        for ch in &chapters {
                            all_keys.push(ch.key.clone());
                            if !prev_known.contains(&ch.key) {
                                new_count += 1;
                            }
                            let is_completed = read_states
                                .get(&ch.key)
                                .is_some_and(|st| st.completed && !st.explicitly_unread);
                            if !is_completed {
                                unread_count += 1;
                            }
                        }

                        if let Some(latest) = chapters.first() {
                            work.latest_chapter = Some(if latest.title.trim().is_empty() {
                                latest.key.clone()
                            } else {
                                latest.title.clone()
                            });
                            work.latest_chapter_key = Some(latest.key.clone());
                        }
                        work.source_id = new_sid;
                        work.manga_key = new_mkey;
                        work.known_chapter_keys = all_keys;
                        work.unread_count = unread_count;
                        if new_count > 0 || work.updated_at == 0 {
                            work.updated_at = now;
                        }
                        work.last_checked_at = Some(now);
                        work.health = "healthy".to_string();
                        work.last_error = Some(format!("原源异常，已自动换源至「{new_sname}」续追"));
                        (new_count, false)
                    } else {
                        work.health = classify_error_health(&msg).to_string();
                        work.last_error = Some(msg);
                        work.last_checked_at = Some(now);
                        (0, true)
                    }
                }
                Err(join_err) => {
                    work.health = "degraded".to_string();
                    work.last_error = Some(format!("check task failed: {join_err}"));
                    work.last_checked_at = Some(now);
                    (0, true)
                }
            };

            let _ = state_ref.extra_db.upsert_followed_work(&work);
            let _ = state_ref.extra_db.sync_online_work_from_followed(&work);
            (new_chapters, failed)
        }));
    }

    let outcomes = join_all(handles).await;
    let mut new_total = 0usize;
    let mut failed_count = 0usize;
    let checked_count = outcomes.len();
    for out in outcomes {
        if let Ok((n, failed)) = out {
            new_total += n;
            if failed {
                failed_count += 1;
            }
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

/// Searches other enabled healthy sources for the same normalized manga title
/// and returns `(source_id, source_name, manga_key, chapters)` from the #1
/// ranked working backup source when the primary followed source fails.
fn try_failover_followed_work(
    hub: &yejian_sources::unified::UnifiedSourceHub,
    title: &str,
    failed_source_id: &str,
) -> Option<(
    String,
    String,
    String,
    Vec<yejian_sources::unified::UnifiedChapter>,
)> {
    let target_norm = yejian_sources::dedup::normalize_manga_title(title);
    if target_norm.is_empty() {
        return None;
    }

    let other_sources: Vec<String> = hub
        .list_sources()
        .into_iter()
        .filter(|s| s.enabled && s.id != failed_source_id)
        .map(|s| s.id)
        .collect();
    if other_sources.is_empty() {
        return None;
    }

    let search_query = yejian_sources::dedup::clean_search_query_title(title);
    let report = hub.global_search(0, &search_query, Some(other_sources), 3);
    let rank_ctx = hub.build_dedup_rank_context();
    let groups = yejian_sources::dedup::group_and_rank_global_search(&report.results, &rank_ctx);

    let matched = groups
        .into_iter()
        .find(|g| g.normalized_title == target_norm)?;

    for cand in matched.items {
        if cand.source_id == failed_source_id {
            continue;
        }
        if let Ok(chapters) = hub.get_chapters(&cand.source_id, &cand.key)
            && !chapters.is_empty()
        {
            return Some((cand.source_id, cand.source_name, cand.key, chapters));
        }
    }
    None
}
