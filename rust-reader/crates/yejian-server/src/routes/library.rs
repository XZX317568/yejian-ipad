//! Library, batch/binary import, metadata editing, soft-delete trash/restore,
//! and grouped updates routes.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::Arc;

use http::{Method, Request, Response, StatusCode};
use hyper::body::Incoming;
use serde::Deserialize;
use yejian_core::{Book, ChapterLink, natural_cmp};

use crate::extra_db::{BookExtra, ChapterReadState};
use crate::http_util::{
    MAX_UPLOAD_BODY_BYTES, ServerBody, error_response, now_millis, ok_json, parse_query,
    read_body_limited, read_json_body,
};
use crate::state::AppState;

/// `GET /api/library?q=&category=&sort=&include_trash=0`
pub async fn handle_list_library(
    state: Arc<AppState>,
    query: Option<&str>,
) -> Response<ServerBody> {
    let qmap = parse_query(query);
    let q = qmap.get("q").map(String::as_str).unwrap_or("");
    let category_filter = qmap
        .get("category")
        .map(String::as_str)
        .unwrap_or("")
        .trim();
    let sort = qmap.get("sort").map(String::as_str).unwrap_or("recent");
    let include_trash = matches!(
        qmap.get("include_trash").map(String::as_str),
        Some("1" | "true" | "yes")
    );
    let trash_only = matches!(
        qmap.get("trash_only").map(String::as_str),
        Some("1" | "true" | "yes")
    );

    let visible = match state.library.list_books(q) {
        Ok(b) => b,
        Err(err) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "library_list_error",
                format!("{err}"),
            );
        }
    };
    let extras = state.extra_db.list_all_book_extras().unwrap_or_default();
    let links: HashMap<String, ChapterLink> = match state.library.list_chapter_links() {
        Ok(rows) => rows.into_iter().map(|l| (l.book_id.clone(), l)).collect(),
        Err(_) => return error_response(StatusCode::INTERNAL_SERVER_ERROR,
            "chapter_inventory_error", "未能读取本地章节关联，请重试"),
    };

    let offline = match crate::offline::Inventory::load(&state.library, &state.extra_db, &links) {
        Ok(value) => value,
        Err(_) => return error_response(StatusCode::INTERNAL_SERVER_ERROR,
            "offline_inventory_error", "未能核对本地章节和私密状态，请重试"),
    };
    let mut categories_set = BTreeSet::new();
    for b in &visible {
        if !b.category.trim().is_empty() {
            categories_set.insert(b.category.clone());
        }
    }

    let trash_books = if include_trash || trash_only {
        state.extra_db.list_trashed_books().unwrap_or_default()
    } else {
        Vec::new()
    };
    let trash_count = if include_trash || trash_only {
        trash_books.len()
    } else {
        state.extra_db.count_trashed_books().unwrap_or(0)
    };

    let mut combined: Vec<(Book, bool)> = Vec::new();
    if !trash_only {
        for book in visible {
            if !category_filter.is_empty()
                && category_filter != "all"
                && category_filter != "全部"
                && book.category != category_filter
            {
                continue;
            }
            combined.push((book, false));
        }
    }
    if include_trash || trash_only {
        let q_lower = q.trim().to_ascii_lowercase();
        for book in trash_books {
            if !q_lower.is_empty()
                && !book.title.to_ascii_lowercase().contains(&q_lower)
                && !book.author.to_ascii_lowercase().contains(&q_lower)
                && !book.category.to_ascii_lowercase().contains(&q_lower)
            {
                continue;
            }
            combined.push((book, true));
        }
    }

    sort_books(&mut combined, &extras, sort);

    let candidates: Vec<Book> = combined.iter().filter(|(b,removed)|
        !*removed && !offline.blocked.contains(&b.id)
        && (links.contains_key(&b.id) || offline.aliases.contains_key(&b.id)))
        .map(|(b,_)| b.clone()).collect();
    let shared = Arc::clone(&state);
    let available = match tokio::task::spawn_blocking(move || {
        candidates.into_iter().filter(|b| shared.media.available(&shared.library,b))
            .map(|b| b.id).collect::<std::collections::HashSet<_>>()
    }).await {
        Ok(ids) => ids,
        Err(_) => return error_response(StatusCode::INTERNAL_SERVER_ERROR,
            "media_check_failed","未能核对原卷，请重试"),
    };
    let choices = if state.continuity.connected() {
        let ids: Vec<_> = combined.iter().filter(|(_,removed)| !removed)
            .map(|(book,_)| book.id.clone()).collect();
        let local = Arc::clone(&state);
        tokio::task::spawn_blocking(move || crate::continuity::listed(&local, &ids))
            .await.ok().and_then(Result::ok)
    } else { Some(BTreeMap::new()) };
    let books_json: Vec<serde_json::Value> = combined
        .iter()
        .map(|(book, removed)| {
            let extra = extras.get(&book.id);
            let link = links.get(&book.id);
            let mut entry = book_to_json(book, extra, link, *removed);
            let aliases = offline.aliases.get(&book.id).map(Vec::as_slice).unwrap_or_default();
            let blocked = offline.blocked.contains(&book.id);
            if let Some(choice) = choices.as_ref().and_then(|cs| cs.get(&book.id)) {
                entry["position_choice"] = serde_json::json!(choice);
            }
            entry["chapter_aliases"] = serde_json::json!(aliases);
            entry["offline_private"] = serde_json::json!(blocked);
            let usable = if link.is_some() || !aliases.is_empty() {
                available.contains(&book.id)
            } else {
                book.page_count > 0 && book.archive_path.exists()
            };
            entry["offline_available"] = serde_json::json!(!blocked && !*removed
                && extra.is_none_or(|v| v.deleted_at.is_none()) && usable);
            entry
        })
        .collect();

    let categories: Vec<String> = categories_set.into_iter().collect();
    ok_json(&serde_json::json!({
        "books": books_json,
        "categories": categories,
        "trash_count": trash_count,
        "positions_unavailable": choices.is_none(),
        "position_sync_issue": if state.lan_mode || state.incognito.load(std::sync::atomic::Ordering::Acquire) {
            None
        } else { state.continuity.issue() },
    }))
}

/// `GET /api/library/categories`
pub async fn handle_list_categories(state: Arc<AppState>) -> Response<ServerBody> {
    let books = match state.library.list_books("") {
        Ok(b) => b,
        Err(err) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "library_list_error",
                format!("{err}"),
            );
        }
    };
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for b in books {
        *counts.entry(b.category).or_insert(0) += 1;
    }
    let categories: Vec<serde_json::Value> = counts
        .into_iter()
        .map(|(name, count)| serde_json::json!({ "name": name, "count": count }))
        .collect();
    ok_json(&serde_json::json!({ "categories": categories }))
}

#[derive(Debug, Deserialize)]
struct ImportPathsRequest {
    paths: Vec<String>,
    #[serde(default)]
    category: Option<String>,
}

/// `POST /api/library/import`
///
/// Supports two modes:
/// 1. JSON `{ "paths": ["..."], "category?": "..." }` — imports each file independently
///    so one damaged file never rolls back valid files (E02).
/// 2. Raw binary body upload (`?filename=xxx.cbz&category=...`) for drag-and-drop / iOS picker.
pub async fn handle_import(
    state: Arc<AppState>,
    req: Request<Incoming>,
    query: Option<&str>,
) -> Response<ServerBody> {
    let content_type = req
        .headers()
        .get(http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let qmap = parse_query(query);

    if content_type.starts_with("application/json") {
        let body: ImportPathsRequest = match read_json_body(req).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
        if body.paths.is_empty() {
            return error_response(
                StatusCode::BAD_REQUEST,
                "empty_paths",
                "paths array must not be empty",
            );
        }

        let lib = Arc::clone(&state.library);
        let paths = body.paths;
        let category = body.category;
        let res = tokio::task::spawn_blocking(move || {
            let mut imported = Vec::new();
            let mut failed = Vec::new();
            for raw_path in paths {
                let trimmed = raw_path.trim();
                if trimmed.is_empty() {
                    continue;
                }
                match lib.import(std::path::Path::new(trimmed)) {
                    Ok(mut book) => {
                        if let Some(cat) = category.as_deref().map(str::trim).filter(|c| !c.is_empty())
                        {
                            if lib.set_category(&book.id, cat).is_ok() {
                                book.category = cat.to_string();
                            }
                        }
                        imported.push(book);
                    }
                    Err(err) => {
                        failed.push(serde_json::json!({
                            "path": trimmed,
                            "error": format!("{err:#}"),
                        }));
                    }
                }
            }
            (imported, failed)
        })
        .await;

        let (imported_books, failed) = match res {
            Ok(pair) => pair,
            Err(err) => {
                return error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "import_task_failed",
                    format!("{err}"),
                );
            }
        };

        let imported_json: Vec<serde_json::Value> = imported_books
            .iter()
            .map(|b| book_to_json(b, None, None, false))
            .collect();
        if !imported_json.is_empty() {
            state.sse.emit(
                "library_changed",
                serde_json::json!({
                    "reason": "imported",
                    "count": imported_json.len(),
                }),
            );
        }

        return ok_json(&serde_json::json!({
            "imported": imported_json,
            "failed": failed,
        }));
    }

    // Binary body upload path (`?filename=xxx.cbz`).
    let raw_filename = qmap
        .get("filename")
        .map(String::as_str)
        .unwrap_or("upload.cbz");
    let safe_name = sanitize_upload_filename(raw_filename);
    let category_opt = qmap
        .get("category")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let bytes = match read_body_limited(req, MAX_UPLOAD_BODY_BYTES).await {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    if bytes.is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "empty_upload",
            "uploaded file body is empty",
        );
    }

    let upload_dir = state
        .data_dir
        .join("cache")
        .join("uploads")
        .join(format!("up-{}-{:08x}", now_millis(), rand::random::<u32>()));
    let lib = Arc::clone(&state.library);
    let res = tokio::task::spawn_blocking(move || -> anyhow::Result<Book> {
        std::fs::create_dir_all(&upload_dir)?;
        let temp_file = upload_dir.join(&safe_name);
        std::fs::write(&temp_file, &bytes)?;
        let import_res = lib.import(&temp_file);
        let _ = std::fs::remove_dir_all(&upload_dir);
        let mut book = import_res?;
        if let Some(cat) = category_opt.as_deref() {
            if lib.set_category(&book.id, cat).is_ok() {
                book.category = cat.to_string();
            }
        }
        Ok(book)
    })
    .await;

    match res {
        Ok(Ok(book)) => {
            let item = book_to_json(&book, None, None, false);
            state.sse.emit(
                "library_changed",
                serde_json::json!({
                    "reason": "imported_upload",
                    "book_id": book.id,
                }),
            );
            ok_json(&serde_json::json!({
                "imported": [item],
                "failed": [],
            }))
        }
        Ok(Err(err)) => ok_json(&serde_json::json!({
            "imported": [],
            "failed": [{
                "path": raw_filename,
                "error": format!("{err:#}"),
            }],
        })),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "import_task_failed",
            format!("{err}"),
        ),
    }
}

/// `GET /api/library/:id`
pub async fn handle_get_book(state: Arc<AppState>, book_id: &str) -> Response<ServerBody> {
    let book = match state.library.get_book(book_id) {
        Ok(b) => b,
        Err(_) => {
            // Check whether it exists in trash so caller gets clear feedback.
            if let Ok(trashed) = state.extra_db.list_trashed_books() {
                if let Some(tb) = trashed.into_iter().find(|b| b.id == book_id) {
                    let extra = state.extra_db.get_book_extra(book_id).ok();
                    let bookmarks = state.extra_db.list_bookmarks(Some(book_id)).unwrap_or_default();
                    let bj = book_to_json(&tb, extra.as_ref(), None, true);
                    return ok_json(&serde_json::json!({
                        "book": bj,
                        "chapters": [],
                        "bookmarks": bookmarks,
                        "chapter_link": serde_json::Value::Null,
                        "reading_state": build_reading_state(&tb, extra.as_ref()),
                    }));
                }
            }
            return error_response(
                StatusCode::NOT_FOUND,
                "book_not_found",
                format!("book not found: {book_id}"),
            );
        }
    };

    let extra = state.extra_db.get_book_extra(book_id).ok();
    let bookmarks = state
        .extra_db
        .list_bookmarks(Some(book_id))
        .unwrap_or_default();
    let all_links = state.library.list_chapter_links().unwrap_or_default();
    let this_link = all_links.iter().find(|l| l.book_id == book_id).cloned();

    let chapters = build_book_chapters(&state, &book, this_link.as_ref(), &all_links);
    let book_json = book_to_json(&book, extra.as_ref(), this_link.as_ref(), false);

    ok_json(&serde_json::json!({
        "book": book_json,
        "chapters": chapters,
        "bookmarks": bookmarks,
        "chapter_link": this_link,
        "reading_state": build_reading_state(&book, extra.as_ref()),
    }))
}

#[derive(Debug, Deserialize)]
struct PatchBookRequest {
    category: Option<String>,
    favorite: Option<bool>,
    mark_read: Option<bool>,
    mark_unread: Option<bool>,
    title: Option<String>,
}

/// `PATCH /api/library/:id`
pub async fn handle_patch_book(
    state: Arc<AppState>,
    book_id: &str,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let patch: PatchBookRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    if state.library.get_book(book_id).is_err() {
        return error_response(
            StatusCode::NOT_FOUND,
            "book_not_found",
            format!("book not found: {book_id}"),
        );
    }

    if let Some(cat) = patch.category.as_deref() {
        if let Err(err) = state.library.set_category(book_id, cat) {
            return error_response(StatusCode::BAD_REQUEST, "set_category_failed", format!("{err}"));
        }
    }

    if let Some(title) = patch.title.as_deref() {
        if let Err(err) = state.extra_db.rename_book(book_id, title) {
            return error_response(StatusCode::BAD_REQUEST, "rename_failed", format!("{err}"));
        }
    }

    let mut extra = state.extra_db.get_book_extra(book_id).unwrap_or_else(|_| BookExtra {
        book_id: book_id.to_string(),
        ..Default::default()
    });
    let mut extra_changed = false;

    if let Some(fav) = patch.favorite {
        extra.favorite = fav;
        extra_changed = true;
    }
    if patch.mark_read == Some(true) {
        extra.completed = true;
        extra.explicitly_unread = false;
        extra_changed = true;
    }
    if patch.mark_unread == Some(true) {
        extra.completed = false;
        extra.explicitly_unread = true;
        extra_changed = true;
    }

    if extra_changed {
        if let Err(err) = state.extra_db.upsert_book_extra(&extra) {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "extra_save_failed",
                format!("{err}"),
            );
        }
        // Mirror explicit read/unread semantics into chapter_read_states if linked (E04/E07).
        if let Ok(links) = state.library.list_chapter_links() {
            if let Some(link) = links.into_iter().find(|l| l.book_id == book_id) {
                if let Ok(book) = state.library.get_book(book_id) {
                    let work_key = format!("{}::{}", link.metadata.source_id, link.metadata.manga_id);
                    let _ = state.extra_db.upsert_chapter_read_state(&ChapterReadState {
                        work_key,
                        chapter_key: link.metadata.chapter_id,
                        current_page: book.current_page,
                        page_count: book.page_count,
                        completed: extra.completed,
                        explicitly_unread: extra.explicitly_unread,
                        updated_at: now_millis(),
                    });
                }
            }
        }
    }

    state.sse.emit(
        "library_changed",
        serde_json::json!({ "reason": "book_updated", "book_id": book_id }),
    );
    handle_get_book(state, book_id).await
}

/// `DELETE /api/library/:id` — soft-delete into trash (archive copy preserved).
pub async fn handle_soft_delete_book(state: Arc<AppState>, book_id: &str) -> Response<ServerBody> {
    if state.library.get_book(book_id).is_err() {
        return error_response(
            StatusCode::NOT_FOUND,
            "book_not_found",
            format!("book not found: {book_id}"),
        );
    }

    if let Err(err) = state.library.remove_from_library(book_id) {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "delete_failed",
            format!("{err}"),
        );
    }

    let mut extra = state.extra_db.get_book_extra(book_id).unwrap_or_else(|_| BookExtra {
        book_id: book_id.to_string(),
        ..Default::default()
    });
    extra.deleted_at = Some(now_millis());
    let _ = state.extra_db.upsert_book_extra(&extra);

    state.sse.emit(
        "library_changed",
        serde_json::json!({ "reason": "soft_deleted", "book_id": book_id }),
    );

    ok_json(&serde_json::json!({
        "ok": true,
        "id": book_id,
        "removed": true,
    }))
}

/// `POST /api/library/:id/restore` — restores a soft-deleted book from trash.
pub async fn handle_restore_book(state: Arc<AppState>, book_id: &str) -> Response<ServerBody> {
    match state.extra_db.restore_trashed_book(book_id) {
        Ok(true) => {
            state.sse.emit(
                "library_changed",
                serde_json::json!({ "reason": "restored", "book_id": book_id }),
            );
            let book_val = state
                .library
                .get_book(book_id)
                .ok()
                .map(|b| book_to_json(&b, state.extra_db.get_book_extra(book_id).ok().as_ref(), None, false));
            ok_json(&serde_json::json!({
                "ok": true,
                "id": book_id,
                "restored": true,
                "book": book_val,
            }))
        }
        Ok(false) => error_response(
            StatusCode::NOT_FOUND,
            "trash_book_not_found",
            format!("no soft-deleted book found for id: {book_id}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "restore_failed",
            format!("{err}"),
        ),
    }
}

/// `DELETE /api/library/:id/permanent` — permanently purges a book and its managed files.
pub async fn handle_permanent_delete_book(
    state: Arc<AppState>,
    book_id: &str,
) -> Response<ServerBody> {
    match state.extra_db.permanently_delete_book(book_id) {
        Ok(true) => {
            state.sse.emit(
                "library_changed",
                serde_json::json!({ "reason": "permanently_deleted", "book_id": book_id }),
            );
            ok_json(&serde_json::json!({
                "ok": true,
                "id": book_id,
                "deleted": true,
            }))
        }
        Ok(false) => error_response(
            StatusCode::NOT_FOUND,
            "book_not_found",
            format!("book not found: {book_id}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "permanent_delete_failed",
            format!("{err}"),
        ),
    }
}

/// Targeted retry uses a body so a URL-shaped work key never goes in HTTP logs.
pub async fn retry_update(state: Arc<AppState>, req: Request<Incoming>) -> Response<ServerBody> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Retry { work_key: String }
    let body: Retry = match read_json_body(req).await {
        Ok(body) => body,
        Err(response) => return response,
    };
    let valid = body.work_key.split_once("::").is_some_and(|(source, manga)| {
        !source.is_empty() && !manga.is_empty() && source == source.trim()
            && manga == manga.trim() && !body.work_key.chars().any(char::is_control)
    });
    if !valid {
        return error_response(StatusCode::BAD_REQUEST, "invalid_work_key", "作品标识不完整");
    }
    check_updates(state, Some(&body.work_key)).await
}

async fn check_updates(state: Arc<AppState>, selected: Option<&str>) -> Response<ServerBody> {
    match crate::updates::check_updates(state, selected).await {
        Ok(groups) if selected.is_some_and(|key| !groups.iter().any(|g| g["work_key"] == key)) =>
            error_response(StatusCode::NOT_FOUND, "not_followed", "当前未追更此作品"),
        Ok(groups) => ok_json(&serde_json::json!({"checked_at": now_millis(), "groups": groups})),
        Err(_) => error_response(StatusCode::INTERNAL_SERVER_ERROR, "updates_check_error", "追更未能完成"),
    }
}

/// `GET /api/library/updates` & `POST /api/library/updates/check`
pub async fn handle_updates(state: Arc<AppState>, method: &Method) -> Response<ServerBody> {
    if *method == Method::GET {
        return match crate::updates::list_grouped_updates(&state) {
            Ok(groups) => ok_json(&serde_json::json!({ "groups": groups })),
            Err(err) => error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "updates_read_error",
                format!("{err}"),
            ),
        };
    }

    if *method == Method::POST {
        return check_updates(state, None).await;
    }

    error_response(
        StatusCode::METHOD_NOT_ALLOWED,
        "method_not_allowed",
        "expected GET or POST",
    )
}

pub fn book_to_json(
    book: &Book,
    extra: Option<&BookExtra>,
    link: Option<&ChapterLink>,
    removed: bool,
) -> serde_json::Value {
    let completed = extra.map(|e| e.completed).unwrap_or(false);
    let explicitly_unread = extra.map(|e| e.explicitly_unread).unwrap_or(false);
    let favorite = extra.map(|e| e.favorite).unwrap_or(false);
    let deleted_at = extra.and_then(|e| e.deleted_at);
    let progress_percent = if completed {
        100.0
    } else if explicitly_unread || book.page_count == 0 {
        0.0
    } else if book.last_read_at.is_none() && book.current_page == 0 {
        0.0
    } else {
        (((book.current_page + 1) as f64 / book.page_count as f64) * 100.0).min(100.0)
    };

    serde_json::json!({
        "id": book.id,
        "title": book.title,
        "author": book.author,
        "page_count": book.page_count,
        "current_page": book.current_page,
        "page_fraction": book.page_fraction,
        "updated_at": book.updated_at,
        "last_read_at": book.last_read_at,
        "category": book.category,
        "cover_url": format!("/api/reader/cover/{}", book.id),
        "has_cover": book.cover_path.as_ref().is_some_and(|p| p.exists()),
        "favorite": favorite,
        "completed": completed,
        "explicitly_unread": explicitly_unread,
        "removed": removed,
        "deleted_at": deleted_at,
        "progress_percent": progress_percent,
        "chapter_link": link,
    })
}

pub fn build_reading_state(book: &Book, extra: Option<&BookExtra>) -> serde_json::Value {
    let completed = extra.map(|e| e.completed).unwrap_or(false);
    let explicitly_unread = extra.map(|e| e.explicitly_unread).unwrap_or(false);
    let status = if explicitly_unread {
        "explicitly_unread"
    } else if completed {
        "completed"
    } else if book.last_read_at.is_some() || book.current_page > 0 {
        "in_progress"
    } else {
        "unread"
    };
    serde_json::json!({
        "status": status,
        "current_page": book.current_page,
        "page_fraction": book.page_fraction,
        "page_count": book.page_count,
        "last_read_at": book.last_read_at,
        "completed": completed,
        "explicitly_unread": explicitly_unread,
    })
}

pub fn build_book_chapters(
    state: &AppState,
    book: &Book,
    this_link: Option<&ChapterLink>,
    all_links: &[ChapterLink],
) -> Vec<serde_json::Value> {
    let extras = state.extra_db.list_all_book_extras().unwrap_or_default();
    if let Some(link) = this_link {
        let mut out = Vec::new();
        for item in all_links {
            if item.metadata.source_id == link.metadata.source_id
                && item.metadata.manga_id == link.metadata.manga_id
            {
                let linked_book = state.library.get_book(&item.book_id).ok();
                let ex = extras.get(&item.book_id);
                out.push(serde_json::json!({
                    "id": item.metadata.chapter_id,
                    "book_id": item.book_id,
                    "chapter_id": item.metadata.chapter_id,
                    "title": if item.metadata.chapter_title.is_empty() {
                        linked_book.as_ref().map(|b| b.title.clone()).unwrap_or_default()
                    } else {
                        item.metadata.chapter_title.clone()
                    },
                    "chapter_number": item.metadata.chapter_number,
                    "volume_number": item.metadata.volume_number,
                    "page_count": linked_book.as_ref().map(|b| b.page_count).unwrap_or(0),
                    "current_page": linked_book.as_ref().map(|b| b.current_page).unwrap_or(0),
                    "updated_at": linked_book.as_ref().map(|b| b.updated_at).unwrap_or(0),
                    "last_read_at": linked_book.as_ref().and_then(|b| b.last_read_at),
                    "completed": ex.map(|e| e.completed).unwrap_or(false),
                    "explicitly_unread": ex.map(|e| e.explicitly_unread).unwrap_or(false),
                    "local": true,
                    "downloaded": true,
                    "is_current": item.book_id == book.id,
                }));
            }
        }
        return out;
    }

    let ex = extras.get(&book.id);
    vec![serde_json::json!({
        "id": book.id,
        "book_id": book.id,
        "chapter_id": book.id,
        "title": book.title,
        "chapter_number": serde_json::Value::Null,
        "volume_number": serde_json::Value::Null,
        "page_count": book.page_count,
        "current_page": book.current_page,
        "updated_at": book.updated_at,
        "last_read_at": book.last_read_at,
        "completed": ex.map(|e| e.completed).unwrap_or(false),
        "explicitly_unread": ex.map(|e| e.explicitly_unread).unwrap_or(false),
        "local": true,
        "downloaded": true,
        "is_current": true,
    })]
}

fn sort_books(items: &mut [(Book, bool)], extras: &HashMap<String, BookExtra>, sort: &str) {
    match sort {
        "title" => {
            items.sort_by(|a, b| natural_cmp(&a.0.title, &b.0.title));
        }
        "updated" => {
            items.sort_by(|a, b| {
                b.0.updated_at
                    .cmp(&a.0.updated_at)
                    .then_with(|| natural_cmp(&a.0.title, &b.0.title))
            });
        }
        "unread" => {
            items.sort_by(|a, b| {
                let a_done = extras.get(&a.0.id).is_some_and(|e| e.completed);
                let b_done = extras.get(&b.0.id).is_some_and(|e| e.completed);
                a_done
                    .cmp(&b_done)
                    .then_with(|| b.0.updated_at.cmp(&a.0.updated_at))
            });
        }
        "favorite" => {
            items.sort_by(|a, b| {
                let a_fav = extras.get(&a.0.id).is_some_and(|e| e.favorite);
                let b_fav = extras.get(&b.0.id).is_some_and(|e| e.favorite);
                b_fav
                    .cmp(&a_fav)
                    .then_with(|| b.0.last_read_at.cmp(&a.0.last_read_at))
                    .then_with(|| b.0.updated_at.cmp(&a.0.updated_at))
            });
        }
        _ => {
            // Default `"recent"`: recently read first, then recently updated, then title.
            items.sort_by(|a, b| {
                b.0.last_read_at
                    .is_some()
                    .cmp(&a.0.last_read_at.is_some())
                    .then_with(|| b.0.last_read_at.cmp(&a.0.last_read_at))
                    .then_with(|| b.0.updated_at.cmp(&a.0.updated_at))
                    .then_with(|| natural_cmp(&a.0.title, &b.0.title))
            });
        }
    }
}

fn sanitize_upload_filename(raw: &str) -> String {
    let base = PathBuf::from(raw.replace('\\', "/"))
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "upload.cbz".to_string());
    let cleaned: String = base
        .chars()
        .filter(|c| !matches!(c, '/' | '\\' | '\0' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "upload.cbz".to_string()
    } else {
        trimmed.to_string()
    }
}
