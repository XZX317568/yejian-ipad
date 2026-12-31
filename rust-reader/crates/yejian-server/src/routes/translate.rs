//! Multimodal VLM manga translation routes backed by `yejian_translator::TranslatorService`.

use std::collections::BTreeMap;
use std::sync::Arc;

use http::{Method, Request, Response, StatusCode};
use hyper::body::Incoming;
use serde::Deserialize;
use yejian_translator::{
    BubbleExplainRequest, BubblePatch, CharacterProfile, CompactBubbleRequest, CompactError,
    DialogueTurn, GlossaryEntry, PrefetchEvent, PrefetchPageItem, ProviderKind, TranslatorConfig,
    WorkRecapRequest, compute_page_hash, extract_recent_dialogues, parse_style_preset,
    validate_region_box,
};

use crate::http_util::{
    ServerBody, error_response, ok_json, parse_query, read_json_body, read_optional_json_body,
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
    prev_dialogues: Vec<DialogueTurn>,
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
        .translate_page_with_context(
            &work_id,
            &page_bytes,
            &body.prev_summaries,
            &body.prev_dialogues,
            body.force,
        )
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
                    "prefetch": false,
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
struct TranslateRegionRequest {
    book_id: String,
    page_idx: usize,
    #[serde(default)]
    work_id: Option<String>,
    box_2d: [i32; 4],
}

/// `POST /api/translate/region`
///
/// Crops a user-selected normalized `box_2d = [ymin, xmin, ymax, xmax]` (`0..=1000`)
/// sub-region from a library page, translates missed text via the configured VLM,
/// inverse-maps coordinates back to full-page `0..=1000`, and merges into SQLite cache.
pub async fn handle_translate_region(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: TranslateRegionRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    if let Err(err) = validate_region_box(body.box_2d) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_region_box",
            format!("{err}"),
        );
    }

    let book_id = body.book_id.trim().to_string();
    if book_id.is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "missing_book_id",
            "book_id is required",
        );
    }

    let work_id = body
        .work_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| book_id.clone());

    let lib = Arc::clone(&state.library);
    let bid = book_id.clone();
    let page_idx = body.page_idx;
    let page_bytes = match tokio::task::spawn_blocking(move || lib.page_bytes(&bid, page_idx))
        .await
    {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(err)) => {
            return error_response(
                StatusCode::NOT_FOUND,
                "page_not_found",
                format!("failed to read library page {book_id}[{page_idx}]: {err:#}"),
            );
        }
        Err(err) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "page_read_error",
                format!("failed to join page read task: {err}"),
            );
        }
    };

    match state
        .translator
        .translate_region(&work_id, &page_bytes, body.box_2d)
        .await
    {
        Ok(result) => {
            state.sse.emit(
                "translate_done",
                serde_json::json!({
                    "work_id": work_id,
                    "book_id": book_id,
                    "page_index": page_idx,
                    "page_hash": result.page_hash,
                    "bubble_count": result.total_bubbles,
                    "added_count": result.added_bubbles.len(),
                    "from_cache": false,
                    "region": true,
                }),
            );
            ok_json(&result)
        }
        Err(err) => match err.downcast_ref::<CompactError>() {
            Some(CompactError::BadRequest(msg)) => {
                error_response(StatusCode::BAD_REQUEST, "invalid_region_box", msg.clone())
            }
            _ => error_response(
                StatusCode::BAD_GATEWAY,
                "region_translate_failed",
                format!("{err:#}"),
            ),
        },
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
    prev_dialogues: Vec<DialogueTurn>,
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
    let mut initial_summaries = body.prev_summaries;
    let mut initial_dialogues = body.prev_dialogues;
    let need_summaries = !backward && initial_summaries.is_empty();
    let need_dialogues = !backward && initial_dialogues.is_empty();
    let context_indices: Vec<usize> = if need_summaries || need_dialogues {
        let start = body.current_page.saturating_sub(1);
        (start..=body.current_page).filter(|&i| i < total).collect()
    } else {
        Vec::new()
    };
    let translator_for_ctx = state.translator.clone();
    let work_id_for_ctx = work_id.clone();
    let (loaded, hydrated_summaries, hydrated_dialogues) =
        tokio::task::spawn_blocking(move || {
            let mut items = Vec::new();
            for idx in indices_for_load {
                if let Ok(bytes) = lib.page_bytes(&bid, idx) {
                    items.push(PrefetchPageItem {
                        page_index: idx,
                        page_bytes: bytes,
                    });
                }
            }
            let mut summaries = Vec::new();
            let mut dialogues = Vec::new();
            for idx in context_indices {
                if let Ok(bytes) = lib.page_bytes(&bid, idx) {
                    let hash = compute_page_hash(&bytes);
                    if let Ok(Some(cached)) =
                        translator_for_ctx.get_cached_for_work(&hash, Some(&work_id_for_ctx))
                    {
                        if need_summaries && !cached.page_summary.trim().is_empty() {
                            summaries.push(cached.page_summary.clone());
                        }
                        if need_dialogues {
                            let turns: Vec<DialogueTurn> = if !cached.recent_dialogues.is_empty() {
                                cached
                                    .recent_dialogues
                                    .into_iter()
                                    .filter(|d| !d.translated.trim().is_empty())
                                    .collect()
                            } else {
                                extract_recent_dialogues(&cached.bubbles, 8)
                            };
                            dialogues.extend(turns);
                        }
                    }
                }
            }
            (items, summaries, dialogues)
        })
        .await
        .unwrap_or_default();

    if initial_summaries.is_empty() {
        initial_summaries = hydrated_summaries;
    }
    if initial_dialogues.is_empty() {
        initial_dialogues = hydrated_dialogues;
    }

    let scheduled_pages: Vec<usize> = loaded.iter().map(|i| i.page_index).collect();
    let sse = state.sse.clone();
    let book_id_owned = book_id.to_string();
    let generation = state.translator.schedule_prefetch_with_context(
        work_id.clone(),
        loaded,
        initial_summaries,
        initial_dialogues,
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

/// `GET /api/translate/cache/:page_hash?work_id=...`
pub async fn handle_get_cached(
    state: Arc<AppState>,
    page_hash: &str,
    query: Option<&str>,
) -> Response<ServerBody> {
    let q = parse_query(query);
    let work_id = q
        .get("work_id")
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match state.translator.get_cached_for_work(page_hash, work_id) {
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
    #[serde(default)]
    work_id: Option<String>,
    #[serde(default)]
    translated: Option<String>,
    #[serde(default)]
    notes: Option<String>,
    #[serde(default)]
    keep_original: Option<bool>,
    #[serde(default)]
    render_style: Option<String>,
}

/// `PUT / PATCH /api/translate/bubble/:page_hash/:bubble_id`
pub async fn handle_update_bubble(
    state: Arc<AppState>,
    page_hash: &str,
    bubble_id: &str,
    query: Option<&str>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: UpdateBubbleRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if body.translated.is_none()
        && body.notes.is_none()
        && body.keep_original.is_none()
        && body.render_style.is_none()
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "empty_bubble_patch",
            "provide at least one of translated, notes, keep_original, or render_style",
        );
    }
    let q = parse_query(query);
    let work_id = body
        .work_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            q.get("work_id")
                .map(String::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    let patch = BubblePatch {
        translated: body.translated,
        notes: body.notes,
        keep_original: body.keep_original,
        render_style: body.render_style,
        compacted: None,
    };
    match state
        .translator
        .patch_bubble_for_work(page_hash, bubble_id, patch, work_id)
    {
        Ok(updated) => ok_json(&updated),
        Err(err) => error_response(
            StatusCode::BAD_REQUEST,
            "bubble_update_failed",
            format!("{err:#}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct CompactBubblesRequest {
    #[serde(default)]
    work_id: String,
    page_hash: String,
    #[serde(default)]
    items: Vec<CompactBubbleRequest>,
}

/// `POST /api/translate/compact`
///
/// Runs image-free, text-only compact retranslation for overflowing bubbles on a cached page.
pub async fn handle_compact_bubbles(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: CompactBubblesRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let page_hash = body.page_hash.trim();
    if page_hash.is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "missing_page_hash",
            "page_hash is required",
        );
    }
    if body.items.is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "empty_compact_items",
            "items must be a non-empty array",
        );
    }
    let valid_items: Vec<CompactBubbleRequest> = body
        .items
        .into_iter()
        .filter(|it| !it.id.trim().is_empty() && it.target_max_chars > 0)
        .collect();
    if valid_items.is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_compact_items",
            "items must contain at least one entry with non-empty id and target_max_chars > 0",
        );
    }

    match state
        .translator
        .compact_bubbles(body.work_id.trim(), page_hash, valid_items)
        .await
    {
        Ok(updated) => ok_json(&updated),
        Err(err) => match err.downcast_ref::<CompactError>() {
            Some(CompactError::BadRequest(msg)) => {
                error_response(StatusCode::BAD_REQUEST, "invalid_compact_items", msg.clone())
            }
            Some(CompactError::NotFound(msg)) => {
                error_response(StatusCode::NOT_FOUND, "page_cache_not_found", msg.clone())
            }
            None => error_response(
                StatusCode::BAD_GATEWAY,
                "compact_translate_failed",
                format!("{err:#}"),
            ),
        },
    }
}

/// `POST /api/translate/explain`
///
/// Runs image-free, text-only deep explanation for a single manga speech bubble
/// (literal translation, tone/nuance, cultural notes, and tone tag).
pub async fn handle_explain_bubble(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: BubbleExplainRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if body.original.trim().is_empty() && body.translated.trim().is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "empty_explain_input",
            "at least one of original or translated is required",
        );
    }

    match state.translator.explain_bubble(&body).await {
        Ok(explanation) => ok_json(&explanation),
        Err(err) => match err.downcast_ref::<CompactError>() {
            Some(CompactError::BadRequest(msg)) => {
                error_response(StatusCode::BAD_REQUEST, "empty_explain_input", msg.clone())
            }
            _ => error_response(
                StatusCode::BAD_GATEWAY,
                "explain_failed",
                format!("{err:#}"),
            ),
        },
    }
}

/// `POST /api/translate/recap`
///
/// Generates an image-free, strictly spoiler-free story recap and character relationship
/// overview from already-read cached page summaries, saved glossary, and character profiles.
pub async fn handle_work_recap(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: WorkRecapRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if body.work_id.trim().is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "empty_work_id",
            "work_id is required",
        );
    }

    match state.translator.generate_work_recap(&body).await {
        Ok(recap) => ok_json(&recap),
        Err(err) => match err.downcast_ref::<CompactError>() {
            Some(CompactError::BadRequest(msg)) => {
                error_response(StatusCode::BAD_REQUEST, "empty_work_id", msg.clone())
            }
            _ => error_response(
                StatusCode::BAD_GATEWAY,
                "recap_failed",
                format!("{err:#}"),
            ),
        },
    }
}

/// `GET / PUT / POST /api/translate/characters/:work_id`
pub async fn handle_characters(
    state: Arc<AppState>,
    method: &Method,
    work_id: &str,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    if *method == Method::GET {
        return match state.translator.get_characters(work_id) {
            Ok(characters) => ok_json(&serde_json::json!({
                "work_id": work_id,
                "characters": characters,
            })),
            Err(err) => error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "characters_read_error",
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
    } else if let Some(arr) = raw.get("characters").or_else(|| raw.get("entries")) {
        arr.clone()
    } else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_characters",
            "expected array or { characters: [...] }",
        );
    };

    let characters: Vec<CharacterProfile> = match serde_json::from_value(entries_val) {
        Ok(c) => c,
        Err(err) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_characters",
                format!("invalid character profiles: {err}"),
            );
        }
    };

    if let Err(err) = state.translator.save_characters(work_id, characters.clone()) {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "characters_save_error",
            format!("{err:#}"),
        );
    }

    let saved = state
        .translator
        .get_characters(work_id)
        .unwrap_or(characters);
    ok_json(&serde_json::json!({
        "ok": true,
        "work_id": work_id,
        "characters": saved,
    }))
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
            sources.fetch_page_image(&sid, &url, &headers)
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
        "style_preset": cfg.effective_style_preset(),
        "prefetch_ahead": cfg.prefetch_ahead,
        "max_image_edge": cfg.max_image_edge,
        "strip_aspect_threshold": cfg.strip_aspect_threshold,
        "timeout_secs": cfg.timeout_secs,
        "auto_compact_overflow": cfg.auto_compact_overflow,
        "skip_readable_hanzi": cfg.skip_readable_hanzi,
        "smart_sfx_style": cfg.smart_sfx_style,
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
    if let Some(v) = obj.get("style_preset").and_then(|v| v.as_str()) {
        let canonical = parse_style_preset(v).map_err(|err| {
            error_response(
                StatusCode::BAD_REQUEST,
                "invalid_style_preset",
                format!("{err}"),
            )
        })?;
        cfg.style_preset = canonical.to_string();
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
    if let Some(v) = obj.get("auto_compact_overflow").and_then(|v| v.as_bool()) {
        cfg.auto_compact_overflow = v;
    }
    if let Some(v) = obj.get("skip_readable_hanzi").and_then(|v| v.as_bool()) {
        cfg.skip_readable_hanzi = v;
    }
    if let Some(v) = obj.get("smart_sfx_style").and_then(|v| v.as_bool()) {
        cfg.smart_sfx_style = v;
    }
    Ok(())
}
