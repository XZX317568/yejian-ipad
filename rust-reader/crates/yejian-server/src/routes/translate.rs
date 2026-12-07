//! Multimodal VLM manga translation routes backed by `yejian_translator::TranslatorService`.

use std::collections::BTreeMap;
use std::sync::Arc;

use http::{Method, Request, Response, StatusCode};
use hyper::body::Incoming;
use serde::Deserialize;
use yejian_translator::{
    GlossaryEntry, PrefetchEvent, PrefetchPageItem, ProviderKind, TranslatorConfig,
};

use crate::http_util::{
    ServerBody, error_response, ok_json, read_json_body, read_optional_json_body,
};
use crate::state::AppState;

/// `GET / PUT /api/translate/config`
pub async fn handle_config(
    state: Arc<AppState>,
    method: &Method,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    if *method == Method::GET {
        let cfg = state.translator.get_config();
        return ok_json(&config_to_sanitized_json(&cfg, state.translator.is_ready()));
    }

    if *method != Method::PUT && *method != Method::PATCH {
        return error_response(
            StatusCode::METHOD_NOT_ALLOWED,
            "method_not_allowed",
            "expected GET or PUT",
        );
    }

    let patch: serde_json::Value = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    let mut cfg = state.translator.get_config();
    if let Err(resp) = apply_config_patch(&mut cfg, &patch) {
        return resp;
    }

    if let Err(err) = state.translator.save_config(cfg) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "translate_config_save_failed",
            format!("{err:#}"),
        );
    }

    let saved = state.translator.get_config();
    ok_json(&config_to_sanitized_json(&saved, state.translator.is_ready()))
}

/// `POST /api/translate/test`
pub async fn handle_test(state: Arc<AppState>, req: Request<Incoming>) -> Response<ServerBody> {
    let patch: serde_json::Value = match read_optional_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    let test_cfg = if patch.as_object().is_some_and(|o| !o.is_empty()) {
        let mut cfg = state.translator.get_config();
        if let Err(resp) = apply_config_patch(&mut cfg, &patch) {
            return resp;
        }
        Some(cfg)
    } else {
        None
    };

    match state.translator.test_connection(test_cfg).await {
        Ok(report) => ok_json(&report),
        Err(err) => error_response(
            StatusCode::BAD_GATEWAY,
            "translate_test_failed",
            format!("{err:#}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct TranslatePageRequest {
    work_id: String,
    #[serde(default)]
    book_id: Option<String>,
    #[serde(default)]
    page_index: Option<usize>,
    #[serde(default)]
    source_id: Option<String>,
    #[serde(default)]
    image_url: Option<String>,
    #[serde(default)]
    headers: BTreeMap<String, String>,
    #[serde(default)]
    prev_summaries: Vec<String>,
    #[serde(default)]
    force: bool,
}

/// `POST /api/translate/page`
///
/// Supports both local library pages (`book_id` + `page_index`) and online source pages
/// (`source_id` + `image_url`).
pub async fn handle_translate_page(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: TranslatePageRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let work_id = body.work_id.trim().to_string();
    if work_id.is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "missing_work_id",
            "work_id is required",
        );
    }

    let page_bytes = match resolve_page_bytes(&state, &body).await {
        Ok(bytes) => bytes,
        Err(resp) => return resp,
    };

    match state
        .translator
        .translate_page(&work_id, &page_bytes, &body.prev_summaries, body.force)
        .await
    {
        Ok(result) => {
            state.sse.emit(
                "translate_done",
                serde_json::json!({
                    "work_id": work_id,
                    "book_id": body.book_id,
                    "page_index": body.page_index,
                    "page_hash": result.page_hash,
                    "bubble_count": result.bubbles.len(),
                    "from_cache": result.from_cache,
                }),
            );
            ok_json(&result)
        }
        Err(err) => {
            let msg = format!("{err:#}");
            state.sse.emit(
                "translate_failed",
                serde_json::json!({
                    "work_id": work_id,
                    "book_id": body.book_id,
                    "page_index": body.page_index,
                    "error": msg,
                }),
            );
            error_response(StatusCode::BAD_GATEWAY, "translate_failed", msg)
        }
    }
}

#[derive(Debug, Deserialize)]
struct PrefetchRequest {
    work_id: String,
    #[serde(default)]
    book_id: Option<String>,
    current_page: usize,
    #[serde(default)]
    total_pages: Option<usize>,
    #[serde(default)]
    direction: Option<String>,
    #[serde(default)]
    prev_summaries: Vec<String>,
    #[serde(default)]
    cancel_only: bool,
}

/// `POST /api/translate/prefetch`
pub async fn handle_prefetch(state: Arc<AppState>, req: Request<Incoming>) -> Response<ServerBody> {
    let body: PrefetchRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let work_id = body.work_id.trim().to_string();
    if work_id.is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "missing_work_id",
            "work_id is required",
        );
    }

    if body.cancel_only {
        state.translator.cancel_work_prefetch(&work_id);
        return ok_json(&serde_json::json!({
            "ok": true,
            "cancelled": true,
            "work_id": work_id,
        }));
    }

    let cfg = state.translator.get_config();
    if !state.translator.is_ready() || cfg.prefetch_ahead == 0 {
        return ok_json(&serde_json::json!({
            "ok": true,
            "scheduled_pages": [],
            "skipped": true,
        }));
    }

    let Some(book_id) = body.book_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        state.translator.cancel_work_prefetch(&work_id);
        return ok_json(&serde_json::json!({
            "ok": true,
            "scheduled_pages": [],
        }));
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

    let total = body.total_pages.unwrap_or(book.page_count).min(book.page_count);
    let ahead = cfg.prefetch_ahead.clamp(1, 5);
    let backward = body.direction.as_deref() == Some("backward");

    let mut target_indices = Vec::new();
    for step in 1..=ahead {
        let idx = if backward {
            body.current_page.checked_sub(step)
        } else {
            let next = body.current_page + step;
            (next < total).then_some(next)
        };
        if let Some(i) = idx {
            target_indices.push(i);
        }
    }

    let lib = Arc::clone(&state.library);
    let bid = book_id.to_string();
    let indices_for_load = target_indices.clone();
    let loaded = tokio::task::spawn_blocking(move || {
        let mut items = Vec::new();
        for idx in indices_for_load {
            if let Ok(bytes) = lib.page_bytes(&bid, idx) {
                items.push(PrefetchPageItem {
                    page_index: idx,
                    page_bytes: bytes,
                });
            }
        }
        items
    })
    .await
    .unwrap_or_default();

    let scheduled_pages: Vec<usize> = loaded.iter().map(|i| i.page_index).collect();
    let sse = state.sse.clone();
    let book_id_owned = book_id.to_string();
    let generation = state.translator.schedule_prefetch(
        work_id.clone(),
        loaded,
        body.prev_summaries,
        move |event| match event {
            PrefetchEvent::Done {
                work_id,
                page_index,
                result,
            } => {
                sse.emit(
                    "translate_done",
                    serde_json::json!({
                        "work_id": work_id,
                        "book_id": book_id_owned,
                        "page_index": page_index,
                        "page_hash": result.page_hash,
                        "bubble_count": result.bubbles.len(),
                        "from_cache": result.from_cache,
                        "prefetch": true,
                    }),
                );
            }
            PrefetchEvent::Failed {
                work_id,
                page_index,
                error,
            } => {
                sse.emit(
                    "translate_failed",
                    serde_json::json!({
                        "work_id": work_id,
                        "book_id": book_id_owned,
                        "page_index": page_index,
                        "error": error,
                        "prefetch": true,
                    }),
                );
            }
        },
    );

    ok_json(&serde_json::json!({
        "ok": true,
        "generation": generation,
        "scheduled_pages": scheduled_pages,
    }))
}

/// `GET /api/translate/cache/:page_hash`
pub async fn handle_get_cached(state: Arc<AppState>, page_hash: &str) -> Response<ServerBody> {
    match state.translator.get_cached(page_hash) {
        Ok(Some(res)) => ok_json(&res),
        Ok(None) => error_response(
            StatusCode::NOT_FOUND,
            "cache_miss",
            format!("no cached translation for {page_hash}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cache_read_error",
            format!("{err:#}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct UpdateBubbleRequest {
    translated: String,
    #[serde(default)]
    notes: Option<String>,
}

/// `PUT /api/translate/bubble/:page_hash/:bubble_id`
pub async fn handle_update_bubble(
    state: Arc<AppState>,
    page_hash: &str,
    bubble_id: &str,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: UpdateBubbleRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    match state.translator.update_bubble(
        page_hash,
        bubble_id,
        &body.translated,
        body.notes.as_deref(),
    ) {
        Ok(updated) => ok_json(&updated),
        Err(err) => error_response(
            StatusCode::BAD_REQUEST,
            "bubble_update_failed",
            format!("{err:#}"),
        ),
    }
}

/// `GET / PUT /api/translate/glossary/:work_id`
pub async fn handle_glossary(
    state: Arc<AppState>,
    method: &Method,
    work_id: &str,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    if *method == Method::GET {
        return match state.translator.get_glossary(work_id) {
            Ok(entries) => ok_json(&serde_json::json!({
                "work_id": work_id,
                "entries": entries,
            })),
            Err(err) => error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "glossary_read_error",
                format!("{err:#}"),
            ),
        };
    }

    if *method != Method::PUT && *method != Method::POST {
        return error_response(
            StatusCode::METHOD_NOT_ALLOWED,
            "method_not_allowed",
            "expected GET or PUT",
        );
    }

    let raw: serde_json::Value = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let entries_val = if raw.is_array() {
        raw
    } else if let Some(arr) = raw.get("entries") {
        arr.clone()
    } else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_glossary",
            "expected array or { entries: [...] }",
        );
    };

    let entries: Vec<GlossaryEntry> = match serde_json::from_value(entries_val) {
        Ok(e) => e,
        Err(err) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_glossary",
                format!("invalid glossary entries: {err}"),
            );
        }
    };

    if let Err(err) = state.translator.save_glossary(work_id, entries.clone()) {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "glossary_save_error",
            format!("{err:#}"),
        );
    }

    ok_json(&serde_json::json!({
        "ok": true,
        "work_id": work_id,
        "entries": entries,
    }))
}

/// `GET /api/translate/stats`
pub async fn handle_stats(state: Arc<AppState>) -> Response<ServerBody> {
    match state.translator.stats() {
        Ok(stats) => ok_json(&stats),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "stats_read_error",
            format!("{err:#}"),
        ),
    }
}

/// `POST /api/translate/cache/clear`
pub async fn handle_clear_cache(state: Arc<AppState>) -> Response<ServerBody> {
    match state.translator.clear_cache() {
        Ok(cleared_pages) => ok_json(&serde_json::json!({
            "ok": true,
            "cleared_pages": cleared_pages,
        })),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cache_clear_error",
            format!("{err:#}"),
        ),
    }
}

async fn resolve_page_bytes(
    state: &AppState,
    body: &TranslatePageRequest,
) -> Result<Vec<u8>, Response<ServerBody>> {
    if let (Some(book_id), Some(page_index)) = (
        body.book_id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        body.page_index,
    ) {
        let lib = Arc::clone(&state.library);
        let bid = book_id.to_string();
        return tokio::task::spawn_blocking(move || lib.page_bytes(&bid, page_index))
            .await
            .map_err(|err| {
                error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "page_read_error",
                    format!("{err}"),
                )
            })?
            .map_err(|err| {
                error_response(StatusCode::NOT_FOUND, "page_not_found", format!("{err:#}"))
            });
    }

    if let (Some(source_id), Some(image_url)) = (
        body.source_id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        body.image_url.as_deref().map(str::trim).filter(|s| !s.is_empty()),
    ) {
        let sources = state.sources.clone();
        let sid = source_id.to_string();
        let url = image_url.to_string();
        let headers = body.headers.clone();
        let (bytes, _mime) = tokio::task::spawn_blocking(move || {
            sources.fetch_image(&sid, &url, &headers)
        })
        .await
        .map_err(|err| {
            error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "source_image_fetch_failed",
                format!("{err}"),
            )
        })?
        .map_err(|err| {
            error_response(
                StatusCode::BAD_GATEWAY,
                "source_image_fetch_failed",
                format!("{err:#}"),
            )
        })?;
        return Ok(bytes);
    }

    Err(error_response(
        StatusCode::BAD_REQUEST,
        "missing_page_target",
        "provide either (book_id + page_index) or (source_id + image_url)",
    ))
}

fn config_to_sanitized_json(cfg: &TranslatorConfig, ready: bool) -> serde_json::Value {
    serde_json::json!({
        "enabled": cfg.enabled,
        "provider": cfg.provider,
        "base_url": cfg.base_url,
        "api_key": "",
        "api_key_masked": cfg.masked_api_key(),
        "has_api_key": cfg.has_api_key(),
        "model": cfg.model,
        "target_lang": cfg.target_lang,
        "source_lang": cfg.source_lang,
        "style_prompt": cfg.style_prompt,
        "prefetch_ahead": cfg.prefetch_ahead,
        "max_image_edge": cfg.max_image_edge,
        "strip_aspect_threshold": cfg.strip_aspect_threshold,
        "timeout_secs": cfg.timeout_secs,
        "ready": ready,
    })
}

fn apply_config_patch(
    cfg: &mut TranslatorConfig,
    patch: &serde_json::Value,
) -> Result<(), Response<ServerBody>> {
    let Some(obj) = patch.as_object() else {
        return Err(error_response(
            StatusCode::BAD_REQUEST,
            "invalid_config",
            "config body must be a JSON object",
        ));
    };

    if let Some(v) = obj.get("enabled").and_then(|v| v.as_bool()) {
        cfg.enabled = v;
    }
    if let Some(p) = obj.get("provider").and_then(|v| v.as_str()) {
        cfg.provider = ProviderKind::from_db(p).map_err(|_| {
            error_response(
                StatusCode::BAD_REQUEST,
                "invalid_provider",
                format!("unsupported translator provider: {p}"),
            )
        })?;
    }
    if let Some(v) = obj.get("base_url").and_then(|v| v.as_str()) {
        cfg.base_url = v.trim().to_string();
    }
    if let Some(v) = obj.get("api_key").and_then(|v| v.as_str()) {
        // TranslatorService::save_config preserves existing key when empty/masked,
        // and we also guard here for test_connection overrides.
        let trimmed = v.trim();
        if !trimmed.is_empty() && !TranslatorConfig::is_masked_placeholder(trimmed) {
            cfg.api_key = trimmed.to_string();
        }
    }
    if let Some(v) = obj.get("model").and_then(|v| v.as_str()) {
        cfg.model = v.trim().to_string();
    }
    if let Some(v) = obj.get("target_lang").and_then(|v| v.as_str()) {
        cfg.target_lang = v.trim().to_string();
    }
    if let Some(v) = obj.get("source_lang").and_then(|v| v.as_str()) {
        cfg.source_lang = v.trim().to_string();
    }
    if let Some(v) = obj.get("style_prompt").and_then(|v| v.as_str()) {
        cfg.style_prompt = v.to_string();
    }
    if let Some(v) = obj.get("prefetch_ahead").and_then(|v| v.as_u64()) {
        cfg.prefetch_ahead = (v as usize).min(6);
    }
    if let Some(v) = obj.get("max_image_edge").and_then(|v| v.as_u64()) {
        cfg.max_image_edge = (v as u32).clamp(640, 4096);
    }
    if let Some(v) = obj.get("strip_aspect_threshold").and_then(|v| v.as_f64()) {
        if v.is_finite() {
            cfg.strip_aspect_threshold = (v as f32).clamp(1.4, 8.0);
        }
    }
    if let Some(v) = obj.get("timeout_secs").and_then(|v| v.as_u64()) {
        cfg.timeout_secs = v.clamp(5, 300);
    }
    Ok(())
}
