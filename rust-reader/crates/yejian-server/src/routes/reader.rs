//! Reader routes: page manifests, high-speed binary image streaming with ETag 304
//! & optional `max_w` thumbnail scaling, cover streaming, reading progress with
//! independent completed/unread semantics, four-tier prefs, and bookmarks.

use std::io::Cursor;
use std::sync::Arc;

use http::{HeaderMap, HeaderValue, Method, Request, Response, StatusCode, header};
use hyper::body::Incoming;
use image::codecs::jpeg::JpegEncoder;
use image::{DynamicImage, ImageReader};
use serde::Deserialize;

use crate::extra_db::{BookExtra, ChapterReadState};
use crate::http_util::{
    ServerBody, bytes_response, compute_etag, detect_image_mime, empty_response, error_response,
    if_none_match_matches, now_millis, ok_json, parse_query, read_json_body,
};
use crate::prefs;
use crate::routes::library::build_book_chapters;
use crate::state::AppState;

/// `GET /api/reader/:book_id/chapters`
pub async fn handle_reader_chapters(state: Arc<AppState>, book_id: &str) -> Response<ServerBody> {
    let book = match state.library.get_book(book_id) {
        Ok(b) => b,
        Err(_) => {
            return error_response(
                StatusCode::NOT_FOUND,
                "book_not_found",
                format!("book not found: {book_id}"),
            );
        }
    };
    let all_links = state.library.list_chapter_links().unwrap_or_default();
    let this_link = all_links.iter().find(|l| l.book_id == book_id).cloned();
    let chapters = build_book_chapters(&state, &book, this_link.as_ref(), &all_links);
    ok_json(&serde_json::json!({
        "book_id": book.id,
        "chapters": chapters,
    }))
}

/// `GET /api/reader/:book_id/pages`
pub async fn handle_reader_pages(state: Arc<AppState>, book_id: &str) -> Response<ServerBody> {
    let book = match state.library.get_book(book_id) {
        Ok(b) => b,
        Err(_) => {
            return error_response(
                StatusCode::NOT_FOUND,
                "book_not_found",
                format!("book not found: {book_id}"),
            );
        }
    };
    let extra = state.extra_db.get_book_extra(book_id).ok();
    let indexed = state.extra_db.list_page_entries(book_id).unwrap_or_default();

    let pages: Vec<serde_json::Value> = if !indexed.is_empty() {
        indexed
            .into_iter()
            .map(|(index, entry_name, size)| {
                serde_json::json!({
                    "index": index,
                    "entry_name": entry_name,
                    "size": size,
                    "url": format!("/api/reader/page/{}/{}", book.id, index),
                    "thumb_url": format!("/api/reader/page/{}/{}?max_w=320", book.id, index),
                })
            })
            .collect()
    } else {
        (0..book.page_count)
            .map(|index| {
                serde_json::json!({
                    "index": index,
                    "url": format!("/api/reader/page/{}/{}", book.id, index),
                    "thumb_url": format!("/api/reader/page/{}/{}?max_w=320", book.id, index),
                })
            })
            .collect()
    };

    ok_json(&serde_json::json!({
        "book_id": book.id,
        "title": book.title,
        "page_count": book.page_count,
        "current_page": book.current_page,
        "page_fraction": book.page_fraction,
        "last_read_at": book.last_read_at,
        "completed": extra.as_ref().map(|e| e.completed).unwrap_or(false),
        "explicitly_unread": extra.as_ref().map(|e| e.explicitly_unread).unwrap_or(false),
        "pages": pages,
    }))
}

/// `GET /api/reader/page/:book_id/:index?max_w=`
///
/// Streams the encoded original image directly (or a high-quality cached thumbnail when
/// `max_w` is provided), with strong `ETag` + `If-None-Match` 304 support.
pub async fn handle_reader_page_image(
    state: Arc<AppState>,
    book_id: &str,
    index_str: &str,
    query: Option<&str>,
    req_headers: &HeaderMap,
) -> Response<ServerBody> {
    let Ok(index) = index_str.parse::<usize>() else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_page_index",
            format!("invalid page index: {index_str}"),
        );
    };

    let book = match state.library.get_book(book_id) {
        Ok(b) => b,
        Err(_) => {
            return error_response(
                StatusCode::NOT_FOUND,
                "book_not_found",
                format!("book not found: {book_id}"),
            );
        }
    };
    if index >= book.page_count {
        return error_response(
            StatusCode::NOT_FOUND,
            "page_out_of_range",
            format!("page {index} out of range (page_count={})", book.page_count),
        );
    }

    let qmap = parse_query(query);
    let max_w: Option<u32> = qmap
        .get("max_w")
        .and_then(|s| s.parse::<u32>().ok())
        .map(|w| w.clamp(64, 4096));

    // `book.id` is content-addressed (SHA-256), so `(book.id, index, max_w)` yields a strong immutable ETag.
    let etag = compute_etag(&[
        b"page",
        book.id.as_bytes(),
        &index.to_le_bytes(),
        &max_w.unwrap_or(0).to_le_bytes(),
    ]);
    if if_none_match_matches(req_headers, &etag) {
        let mut resp = empty_response(StatusCode::NOT_MODIFIED);
        if let Ok(val) = HeaderValue::from_str(&etag) {
            resp.headers_mut().insert(header::ETAG, val);
        }
        resp.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, max-age=86400, immutable"),
        );
        return resp;
    }

    let lib = Arc::clone(&state.library);
    let bid = book.id.clone();
    let thumbs_dir = state.data_dir.join("cache").join("thumbs");
    let res = tokio::task::spawn_blocking(move || -> anyhow::Result<(Vec<u8>, &'static str)> {
        if let Some(target_w) = max_w {
            let cache_file = thumbs_dir.join(format!("{bid}_{index}_w{target_w}.jpg"));
            if let Ok(cached) = std::fs::read(&cache_file) {
                if !cached.is_empty() {
                    return Ok((cached, "image/jpeg"));
                }
            }
            let raw = lib.page_bytes(&bid, index)?;
            let resized = resize_to_max_width(&raw, target_w)?;
            let _ = std::fs::create_dir_all(&thumbs_dir);
            let _ = std::fs::write(&cache_file, &resized.0);
            return Ok(resized);
        }

        let raw = lib.page_bytes(&bid, index)?;
        let mime = detect_image_mime(&raw);
        Ok((raw, mime))
    })
    .await;

    match res {
        Ok(Ok((bytes, mime))) => {
            let mut resp = bytes_response(StatusCode::OK, mime, bytes);
            if let Ok(val) = HeaderValue::from_str(&etag) {
                resp.headers_mut().insert(header::ETAG, val);
            }
            resp.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, max-age=86400, immutable"),
            );
            resp
        }
        Ok(Err(err)) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "page_read_error",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "page_read_error",
            format!("{err}"),
        ),
    }
}

/// `GET /api/reader/cover/:book_id`
pub async fn handle_reader_cover(
    state: Arc<AppState>,
    book_id: &str,
    req_headers: &HeaderMap,
) -> Response<ServerBody> {
    let book = match state.library.get_book(book_id) {
        Ok(b) => b,
        Err(_) => {
            // Also allow fetching cover for trashed books displayed inside trash drawer.
            let trashed = state
                .extra_db
                .list_trashed_books()
                .ok()
                .and_then(|v| v.into_iter().find(|b| b.id == book_id));
            match trashed {
                Some(b) => b,
                None => {
                    return error_response(
                        StatusCode::NOT_FOUND,
                        "book_not_found",
                        format!("book not found: {book_id}"),
                    );
                }
            }
        }
    };

    let etag = compute_etag(&[b"cover", book.id.as_bytes()]);
    if if_none_match_matches(req_headers, &etag) {
        let mut resp = empty_response(StatusCode::NOT_MODIFIED);
        if let Ok(val) = HeaderValue::from_str(&etag) {
            resp.headers_mut().insert(header::ETAG, val);
        }
        resp.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, max-age=86400"),
        );
        return resp;
    }

    let cover_path = book.cover_path.clone();
    let lib = Arc::clone(&state.library);
    let bid = book.id.clone();
    let res = tokio::task::spawn_blocking(move || -> anyhow::Result<(Vec<u8>, &'static str)> {
        if let Some(cp) = cover_path {
            if cp.is_file() {
                let bytes = std::fs::read(&cp)?;
                let mime = detect_image_mime(&bytes);
                return Ok((bytes, mime));
            }
        }
        // Fallback: generate a thumbnail from page 0 if cover file is absent.
        let raw = lib.page_bytes(&bid, 0)?;
        resize_to_max_width(&raw, 480)
    })
    .await;

    match res {
        Ok(Ok((bytes, mime))) => {
            let mut resp = bytes_response(StatusCode::OK, mime, bytes);
            if let Ok(val) = HeaderValue::from_str(&etag) {
                resp.headers_mut().insert(header::ETAG, val);
            }
            resp.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, max-age=86400"),
            );
            resp
        }
        Ok(Err(err)) => error_response(
            StatusCode::NOT_FOUND,
            "cover_unavailable",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cover_error",
            format!("{err}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct SaveProgressRequest {
    page: usize,
    #[serde(default)]
    page_fraction: Option<f32>,
    #[serde(default)]
    passive_open: bool,
    #[serde(default)]
    opened_at: Option<i64>,
    #[serde(default)]
    private: bool,
    #[serde(default)]
    completed: Option<bool>,
    #[serde(default)]
    explicitly_unread: Option<bool>,
}

/// `PUT /api/reader/:book_id/progress`
pub async fn handle_save_progress(
    state: Arc<AppState>,
    book_id: &str,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: SaveProgressRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    let fraction = body.page_fraction.unwrap_or(0.0);

    // Global Incognito Mode: never mutate library progress, last_read_at, or chapter states.
    if state.incognito.load(std::sync::atomic::Ordering::Relaxed) {
        return ok_json(&serde_json::json!({
            "ok": true,
            "recorded": false,
            "incognito": true,
            "book_id": book_id,
            "current_page": body.page,
            "page_fraction": fraction.clamp(0.0, 1.0),
            "private": true,
        }));
    }

    let saved = if body.passive_open && !body.private {
        state.library.touch_position_if_current(book_id, body.page, fraction, body.opened_at)
    } else {
        state.library.save_position(book_id, body.page, fraction, body.private).map(|_| true)
    };
    match saved {
        Ok(true) => {}
        Ok(false) => return ok_json(&serde_json::json!({
            "ok": true, "recorded": false, "position_changed": true, "book_id": book_id,
        })),
        Err(err) => return error_response(
            StatusCode::BAD_REQUEST,
            "progress_save_failed",
            format!("{err:#}"),
        ),
    }

    let mut extra = state.extra_db.get_book_extra(book_id).unwrap_or_else(|_| BookExtra {
        book_id: book_id.to_string(),
        ..Default::default()
    });

    if !body.private {
        state.continuity.wake();
        let mut touched = false;
        if let Some(done) = body.completed {
            extra.completed = done;
            if done {
                extra.explicitly_unread = false;
            }
            touched = true;
        }
        if let Some(unread) = body.explicitly_unread {
            extra.explicitly_unread = unread;
            if unread {
                extra.completed = false;
            }
            touched = true;
        } else if body.page > 0 && extra.explicitly_unread {
            // Resuming active reading transitions out of explicitly_unread into in_progress,
            // never jumping straight to completed (E04).
            extra.explicitly_unread = false;
            touched = true;
        }

        if touched {
            let _ = state.extra_db.upsert_book_extra(&extra);
        }

        // Sync chapter_read_states if this book is linked to a source chapter.
        if let (Ok(book), Ok(links)) = (
            state.library.get_book(book_id),
            state.library.list_chapter_links(),
        ) {
            if let Some(link) = links.into_iter().find(|l| l.book_id == book_id) {
                let work_key = format!("{}::{}", link.metadata.source_id, link.metadata.manga_id);
                let _ = state.extra_db.upsert_chapter_position(&ChapterReadState {
                    work_key,
                    chapter_key: link.metadata.chapter_id,
                    current_page: book.current_page,
                    page_count: book.page_count,
                    completed: extra.completed,
                    explicitly_unread: extra.explicitly_unread,
                    updated_at: now_millis(),
                }, book.page_fraction);
            }
        }
    }

    ok_json(&serde_json::json!({
        "ok": true,
        "recorded": true,
        "incognito": false,
        "book_id": book_id,
        "current_page": body.page,
        "page_fraction": fraction.clamp(0.0, 1.0),
        "private": body.private,
        "completed": extra.completed,
        "explicitly_unread": extra.explicitly_unread,
    }))
}

/// `GET /api/reader/:book_id/comicinfo`
///
/// Extracts embedded `ComicInfo.xml` metadata (if present) from a local CBZ/ZIP/CBT/folder
/// without mutating the original archive.
pub async fn handle_reader_comicinfo(state: Arc<AppState>, book_id: &str) -> Response<ServerBody> {
    let book = match state.library.get_book(book_id) {
        Ok(b) => b,
        Err(_) => {
            return error_response(
                StatusCode::NOT_FOUND,
                "book_not_found",
                format!("book '{book_id}' not found"),
            );
        }
    };

    let archive_path = book.archive_path.clone();
    let parsed = tokio::task::spawn_blocking(move || yejian_core::read_comic_info(&archive_path))
        .await
        .ok()
        .flatten();

    match parsed {
        Some(info) => {
            let inferred_direction = info.inferred_direction();
            let is_oneshot = info.is_oneshot();
            let front_cover_index = info.front_cover_index();
            let double_page_indices = info.double_page_indices();
            let toc_bookmarks: Vec<serde_json::Value> = info
                .toc_bookmarks()
                .into_iter()
                .map(|(page, title)| serde_json::json!({ "page": page, "title": title }))
                .collect();
            ok_json(&serde_json::json!({
                "available": true,
                "book_id": book_id,
                "comic_info": info,
                "inferred_direction": inferred_direction,
                "is_oneshot": is_oneshot,
                "front_cover_index": front_cover_index,
                "double_page_indices": double_page_indices,
                "toc_bookmarks": toc_bookmarks,
            }))
        }
        None => ok_json(&serde_json::json!({
            "available": false,
            "book_id": book_id,
            "comic_info": null,
            "inferred_direction": null,
            "is_oneshot": false,
            "front_cover_index": null,
            "double_page_indices": [],
            "toc_bookmarks": [],
        })),
    }
}

#[derive(Debug, Deserialize)]
struct UpdatePrefsRequest {
    scope: String,
    #[serde(default)]
    scope_id: Option<String>,
    #[serde(default)]
    patch: serde_json::Value,
    #[serde(default)]
    reset: bool,
    #[serde(default)]
    book_id: Option<String>,
    #[serde(default)]
    source_id: Option<String>,
}

/// `GET / PUT /api/reader/prefs`
pub async fn handle_reader_prefs(
    state: Arc<AppState>,
    method: &Method,
    query: Option<&str>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    if *method == Method::GET {
        let qmap = parse_query(query);
        let book_id = qmap
            .get("book_id")
            .map(String::as_str)
            .filter(|s| !s.trim().is_empty());
        let mut source_id = qmap
            .get("source_id")
            .map(String::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string);

        // Automatically resolve source_id from chapter_links if only book_id is supplied.
        if source_id.is_none() {
            if let Some(bid) = book_id {
                if let Ok(links) = state.library.list_chapter_links() {
                    source_id = links
                        .into_iter()
                        .find(|l| l.book_id == bid)
                        .map(|l| l.metadata.source_id);
                }
            }
        }

        return match prefs::resolve_prefs(&state.extra_db, source_id.as_deref(), book_id) {
            Ok(resolved) => ok_json(&resolved),
            Err(err) => error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "prefs_resolve_error",
                format!("{err}"),
            ),
        };
    }

    if *method == Method::PUT || *method == Method::PATCH {
        let body: UpdatePrefsRequest = match read_json_body(req).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
        if let Err(err) = prefs::update_prefs_layer(
            &state.extra_db,
            &body.scope,
            body.scope_id.as_deref(),
            body.patch,
            body.reset,
        ) {
            return error_response(StatusCode::BAD_REQUEST, "prefs_update_failed", format!("{err}"));
        }

        let resolve_book = body
            .book_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                if body.scope == "book" {
                    body.scope_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                } else {
                    None
                }
            });
        let mut resolve_source = body
            .source_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                if body.scope == "source" {
                    body.scope_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                } else {
                    None
                }
            })
            .map(str::to_string);

        // Mirror GET behavior: resolve source_id from chapter_links when only book_id is given.
        if resolve_source.is_none() {
            if let Some(bid) = resolve_book {
                if let Ok(links) = state.library.list_chapter_links() {
                    resolve_source = links
                        .into_iter()
                        .find(|l| l.book_id == bid)
                        .map(|l| l.metadata.source_id);
                }
            }
        }

        return match prefs::resolve_prefs(&state.extra_db, resolve_source.as_deref(), resolve_book)
        {
            Ok(resolved) => ok_json(&resolved),
            Err(err) => error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "prefs_resolve_error",
                format!("{err}"),
            ),
        };
    }

    error_response(
        StatusCode::METHOD_NOT_ALLOWED,
        "method_not_allowed",
        "expected GET or PUT",
    )
}

#[derive(Debug, Deserialize)]
struct CreateBookmarkRequest {
    book_id: String,
    page: usize,
    #[serde(default)]
    note: String,
    #[serde(default)]
    excerpt: String,
}

/// `GET / POST / DELETE /api/reader/bookmarks[/:id]`
pub async fn handle_bookmarks(
    state: Arc<AppState>,
    method: &Method,
    id_opt: Option<&str>,
    query: Option<&str>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let qmap = parse_query(query);
    match *method {
        Method::GET => {
            let book_id = qmap
                .get("book_id")
                .map(String::as_str)
                .filter(|s| !s.trim().is_empty());
            match state.extra_db.list_bookmarks(book_id) {
                Ok(bookmarks) => ok_json(&serde_json::json!({ "bookmarks": bookmarks })),
                Err(err) => error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "bookmarks_list_error",
                    format!("{err}"),
                ),
            }
        }
        Method::POST => {
            let body: CreateBookmarkRequest = match read_json_body(req).await {
                Ok(v) => v,
                Err(resp) => return resp,
            };
            if body.book_id.trim().is_empty() {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_book_id",
                    "book_id is required",
                );
            }
            match state
                .extra_db
                .add_bookmark(&body.book_id, body.page, &body.note, &body.excerpt)
            {
                Ok(bookmark) => ok_json(&serde_json::json!({ "bookmark": bookmark })),
                Err(err) => error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "bookmark_create_error",
                    format!("{err}"),
                ),
            }
        }
        Method::DELETE => {
            let id = id_opt
                .or_else(|| qmap.get("id").map(String::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let Some(id) = id else {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "missing_bookmark_id",
                    "bookmark id is required",
                );
            };
            match state.extra_db.delete_bookmark(id) {
                Ok(true) => ok_json(&serde_json::json!({ "ok": true, "id": id })),
                Ok(false) => error_response(
                    StatusCode::NOT_FOUND,
                    "bookmark_not_found",
                    format!("bookmark not found: {id}"),
                ),
                Err(err) => error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "bookmark_delete_error",
                    format!("{err}"),
                ),
            }
        }
        _ => error_response(
            StatusCode::METHOD_NOT_ALLOWED,
            "method_not_allowed",
            "expected GET, POST, or DELETE",
        ),
    }
}

fn resize_to_max_width(raw: &[u8], max_w: u32) -> anyhow::Result<(Vec<u8>, &'static str)> {
    let img = ImageReader::new(Cursor::new(raw))
        .with_guessed_format()?
        .decode()?;
    if img.width() <= max_w {
        let mime = detect_image_mime(raw);
        return Ok((raw.to_vec(), mime));
    }
    let scale = max_w as f32 / img.width().max(1) as f32;
    let new_h = ((img.height() as f32) * scale).round().max(1.0) as u32;
    let resized = img
        .resize(max_w, new_h, image::imageops::FilterType::Triangle)
        .to_rgb8();
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, 84)
        .encode_image(&DynamicImage::ImageRgb8(resized))?;
    Ok((out, "image/jpeg"))
}
