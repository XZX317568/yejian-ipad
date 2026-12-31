//! Online manga shelf, chapter progress, and reading history HTTP routes:
//! - `GET /api/online/works?in_library=1&history=1&q=&category=`
//! - `GET /api/online/works/state?source_id=...&manga_key=...`
//! - `POST /api/online/works`
//! - `PUT /api/online/works/progress`
//! - `PATCH /api/online/works/chapters`
//! - `DELETE /api/online/works?source_id=...&manga_key=...&keep_history=1`

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use http::{Request, Response, StatusCode};
use hyper::body::Incoming;
use serde::Deserialize;

use crate::http_util::{ServerBody, error_response, ok_json, parse_query, read_json_body};
use crate::online_shelf::{
    ChapterMarkItem, OnlineProgressInput, OnlineWorkRecord, OnlineWorkUpsert, make_work_key,
};
use crate::state::AppState;

fn online_work_to_json(
    w: &OnlineWorkRecord,
    source_names: &HashMap<String, (String, String)>,
    health_map: &HashMap<String, (String, Option<String>)>,
) -> serde_json::Value {
    let (source_name, ecosystem) = source_names
        .get(&w.source_id)
        .cloned()
        .unwrap_or_else(|| (w.source_id.clone(), String::new()));
    let (health, last_error) = health_map
        .get(&w.work_key)
        .cloned()
        .unwrap_or_else(|| ("healthy".to_string(), None));

    serde_json::json!({
        "work_key": w.work_key,
        "source_id": w.source_id,
        "source_name": source_name,
        "ecosystem": ecosystem,
        "manga_key": w.manga_key,
        "title": w.title,
        "author": w.author,
        "cover_url": w.cover_url,
        "description": w.description,
        "tags": w.tags,
        "viewer": w.viewer,
        "category": w.category,
        "in_library": w.in_library,
        "total_chapters": w.total_chapters,
        "unread_count": w.unread_count,
        "latest_chapter": w.latest_chapter,
        "latest_chapter_key": w.latest_chapter_key,
        "last_chapter_key": w.last_chapter_key,
        "last_chapter_title": w.last_chapter_title,
        "last_chapter_number": w.last_chapter_number,
        "last_page": w.last_page,
        "last_page_count": w.last_page_count,
        "last_page_fraction": w.last_page_fraction,
        "last_read_at": w.last_read_at,
        "added_at": w.added_at,
        "updated_at": w.updated_at,
        "health": health,
        "last_error": last_error,
    })
}

pub async fn handle_link_editions(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: crate::editions::LinkRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if state.incognito.load(Ordering::Relaxed) {
        return ok_json(&serde_json::json!({"persisted":false}));
    }
    match state.extra_db.link_editions(body) {
        Ok(key) => {
            state.sse.emit("library_changed", serde_json::json!({"action":"editions","work_key":key}));
            ok_json(&serde_json::json!({"stable_key":key,"persisted":true}))
        }
        Err(err) => error_response(StatusCode::CONFLICT,"edition_conflict",format!("{err}")),
    }
}

/// `GET /api/online/works?in_library=1&history=1&q=&category=`
pub async fn handle_list_online_works(
    state: Arc<AppState>,
    query: Option<&str>,
) -> Response<ServerBody> {
    let qmap = parse_query(query);
    let only_in_library = matches!(
        qmap.get("in_library").map(String::as_str),
        Some("1" | "true" | "yes")
    );
    let only_with_history = matches!(
        qmap.get("history").map(String::as_str),
        Some("1" | "true" | "yes")
    );
    let q = qmap.get("q").map(String::as_str).unwrap_or("");
    let category = qmap.get("category").map(String::as_str).unwrap_or("");

    // Group full records before filtering: the newest edition may be history-only.
    let grouped = qmap.get("editions").is_some_and(|v| v == "1");
    let works = match if grouped {
        state.extra_db.list_online_works(false, false, "", "")
    } else {
        state.extra_db.list_online_works(only_in_library, only_with_history, q, category)
    }
    {
        Ok(list) => list,
        Err(err) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "online_works_list_error",
                format!("{err}"),
            );
        }
    };

    let source_names: HashMap<String, (String, String)> = state
        .sources
        .list_sources()
        .into_iter()
        .map(|s| (s.id, (s.name, format!("{:?}", s.ecosystem).to_lowercase())))
        .collect();
    let health_map: HashMap<String, (String, Option<String>)> = state
        .extra_db
        .list_followed_works()
        .unwrap_or_default()
        .into_iter()
        .map(|f| (f.work_key, (f.health, f.last_error)))
        .collect();

    let items: Vec<serde_json::Value> = if grouped {
        let groups = match state.extra_db.edition_groups(None) {
            Ok(groups) => groups,
            Err(e) => return error_response(StatusCode::INTERNAL_SERVER_ERROR,"edition_read",e.to_string()),
        };
        crate::editions::project(works,&groups).into_iter()
            .filter(|(w,_)| !only_in_library || w.in_library)
            .filter(|(w,_)| !only_with_history || w.last_read_at.is_some() || w.last_chapter_key.is_some())
            .filter(|(w,_)| matches!(category.trim(),""|"all"|"全部") || category.trim()==w.category)
            .filter(|(w,_)| q.trim().is_empty() || [&w.title,&w.author,&w.category].into_iter()
                .chain(w.tags.iter()).any(|v|v.to_lowercase().contains(&q.trim().to_lowercase())))
            .map(|(w,group)| {
                let mut row = online_work_to_json(&w,&source_names,&health_map);
                if let Some(group)=group {
                    row["links"]=serde_json::json!(group);
                }
                row
            }).collect()
    } else {
        works.iter().map(|w| online_work_to_json(w,&source_names,&health_map)).collect()
    };

    ok_json(&serde_json::json!({
        "works": items,
        "total": items.len(),
    }))
}

/// `GET /api/online/works/state?source_id=...&manga_key=...` (or `?work_key=...`)
pub async fn handle_get_online_work_state(
    state: Arc<AppState>,
    query: Option<&str>,
) -> Response<ServerBody> {
    let qmap = parse_query(query);
    let work_key = if let Some(wk) = qmap.get("work_key").map(String::as_str).filter(|s| !s.trim().is_empty()) {
        wk.trim().to_string()
    } else {
        let sid = qmap.get("source_id").map(String::as_str).unwrap_or("").trim();
        let mkey = qmap.get("manga_key").map(String::as_str).unwrap_or("").trim();
        if sid.is_empty() || mkey.is_empty() {
            return error_response(
                StatusCode::BAD_REQUEST,
                "missing_work_identity",
                "source_id and manga_key (or work_key) are required",
            );
        }
        make_work_key(sid, mkey)
    };

    let work = match state.extra_db.get_online_work(&work_key) {
        Ok(w) => w,
        Err(err) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "online_work_state_error",
                format!("{err}"),
            );
        }
    };
    let chapters = match state.extra_db.chapters_with_anchors(&work_key) {
        Ok(value) => value,
        Err(_) => return error_response(StatusCode::INTERNAL_SERVER_ERROR,
            "progress_unavailable", "无法读取章节进度，请重试"),
    };

    let links = if qmap.get("editions").is_some_and(|v|v=="1") {
        match state.extra_db.edition_groups(Some(&work_key)) {
            Ok(groups) => groups.into_values().next(),
            Err(e) => return error_response(StatusCode::INTERNAL_SERVER_ERROR,"edition_read",e.to_string()),
        }
    } else { None };
    let group = match (qmap.get("source_id"), qmap.get("manga_key")) {
        (Some(source), Some(manga)) if !qmap.contains_key("work_key") => {
            match super::reading_group::get(&state, source, manga) {
                Ok(value) => value,
                Err(_) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, "group_unavailable", "无法读取译组偏好"),
            }
        }
        _ => None,
    };
    let mut result = serde_json::json!({
        "work_key": work_key,
        "reading_group": group,
        "in_library": links.as_ref().is_some_and(|g|g.in_library) || work.as_ref().is_some_and(|w| w.in_library),
        "links": links,
        "work": work,
        "chapters": chapters,
    });
    if qmap.get("from_updates").is_some_and(|v| v == "1") && !qmap.contains_key("work_key") {
        if let (Some(source), Some(manga)) = (qmap.get("source_id"), qmap.get("manga_key")) {
            result["follow"] = match crate::updates::read_scope(&state, source, manga) {
                Ok(scope) => scope.unwrap_or(serde_json::Value::Null),
                Err(_) => return error_response(StatusCode::INTERNAL_SERVER_ERROR,
                    "follow_unavailable", "无法核对追更范围，请重试"),
            };
        }
    }
    ok_json(&result)
}

/// `POST /api/online/works`
pub async fn handle_upsert_online_work(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let payload: OnlineWorkUpsert = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    match state.extra_db.upsert_online_work(payload) {
        Ok(work) => {
            state.sse.emit(
                "library_changed",
                serde_json::json!({
                    "action": if work.in_library { "online_added" } else { "online_removed" },
                    "work_key": work.work_key,
                }),
            );
            state.sse.emit(
                "updates_changed",
                serde_json::json!({ "work_key": work.work_key }),
            );
            ok_json(&serde_json::json!({
                "ok": true,
                "work": work,
            }))
        }
        Err(err) => error_response(
            StatusCode::BAD_REQUEST,
            "online_work_upsert_error",
            format!("{err}"),
        ),
    }
}

#[derive(Deserialize)]
struct SavePosition {
    #[serde(flatten)]
    input: OnlineProgressInput,
    #[serde(default)]
    offline_book_id: Option<String>,
}

/// `PUT /api/online/works/progress`
pub async fn handle_save_online_progress(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let SavePosition { input: payload, offline_book_id } = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    if state.incognito.load(Ordering::Relaxed) {
        return ok_json(&serde_json::json!({
            "ok": true,
            "incognito": true,
            "persisted": false,
        }));
    }

    if let Some(id) = offline_book_id {
        let shared = Arc::clone(&state);
        let input = payload.clone();
        let valid = tokio::task::spawn_blocking(move ||
            crate::offline::check_progress(&shared, &id, &input)).await;
        if !matches!(valid, Ok(Ok(()))) {
            return error_response(StatusCode::CONFLICT, "download_unavailable",
                "原卷或章节关联不可用，已保留原进度");
        }
        if state.incognito.load(Ordering::Relaxed) {
            return ok_json(&serde_json::json!({"ok":true,"incognito":true,"persisted":false}));
        }
    }
    match state.extra_db.record_online_progress(payload) {
        Ok((work, chapter)) => {
            state.sse.emit(
                "library_changed",
                serde_json::json!({
                    "action": "online_progress",
                    "work_key": work.work_key,
                }),
            );
            ok_json(&serde_json::json!({
                "ok": true,
                "incognito": false,
                "persisted": true,
                "work": work,
                "chapter": chapter,
            }))
        }
        Err(err) => error_response(
            StatusCode::BAD_REQUEST,
            "online_progress_error",
            format!("{err}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct BatchMarkChaptersRequest {
    source_id: String,
    manga_key: String,
    chapters: Vec<ChapterMarkItem>,
    #[serde(default)]
    completed: bool,
    #[serde(default)]
    explicitly_unread: bool,
    #[serde(default)]
    known_chapter_keys: Option<Vec<String>>,
}

/// `PATCH /api/online/works/chapters`
pub async fn handle_batch_mark_online_chapters(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let payload: BatchMarkChaptersRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    if payload.source_id.trim().is_empty() || payload.manga_key.trim().is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "missing_work_identity",
            "source_id and manga_key are required",
        );
    }

    match state.extra_db.batch_mark_online_chapters(
        &payload.source_id,
        &payload.manga_key,
        &payload.chapters,
        payload.completed,
        payload.explicitly_unread,
        payload.known_chapter_keys.as_deref(),
    ) {
        Ok(unread_count) => {
            let work_key = make_work_key(&payload.source_id, &payload.manga_key);
            let chapters = state
                .extra_db
                .map_chapter_read_states(&work_key)
                .unwrap_or_default();
            state.sse.emit(
                "library_changed",
                serde_json::json!({ "action": "online_chapters_marked", "work_key": work_key }),
            );
            state.sse.emit(
                "updates_changed",
                serde_json::json!({ "work_key": work_key }),
            );
            ok_json(&serde_json::json!({
                "ok": true,
                "work_key": work_key,
                "unread_count": unread_count,
                "chapters": chapters,
            }))
        }
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "online_chapters_mark_error",
            format!("{err}"),
        ),
    }
}

/// `DELETE /api/online/works?source_id=...&manga_key=...&keep_history=1`
pub async fn handle_delete_online_work(
    state: Arc<AppState>,
    query: Option<&str>,
) -> Response<ServerBody> {
    let qmap = parse_query(query);
    let work_key = if let Some(wk) = qmap.get("work_key").map(String::as_str).filter(|s| !s.trim().is_empty()) {
        wk.trim().to_string()
    } else {
        let sid = qmap.get("source_id").map(String::as_str).unwrap_or("").trim();
        let mkey = qmap.get("manga_key").map(String::as_str).unwrap_or("").trim();
        if sid.is_empty() || mkey.is_empty() {
            return error_response(
                StatusCode::BAD_REQUEST,
                "missing_work_identity",
                "source_id and manga_key (or work_key) are required",
            );
        }
        make_work_key(sid, mkey)
    };

    let keep_history = !matches!(
        qmap.get("keep_history").map(String::as_str),
        Some("0" | "false" | "no")
    );

    let result = if keep_history && qmap.get("editions").is_some_and(|v|v=="1") {
        state.extra_db.unshelve_editions(&work_key)
    } else {
        state.extra_db.remove_online_work(&work_key,keep_history)
    };
    match result {
        Ok(changed) => {
            state.sse.emit(
                "library_changed",
                serde_json::json!({ "action": "online_removed", "work_key": work_key }),
            );
            state.sse.emit(
                "updates_changed",
                serde_json::json!({ "work_key": work_key }),
            );
            ok_json(&serde_json::json!({
                "ok": true,
                "removed": changed,
                "keep_history": keep_history,
                "work_key": work_key,
            }))
        }
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "online_work_delete_error",
            format!("{err}"),
        ),
    }
}
