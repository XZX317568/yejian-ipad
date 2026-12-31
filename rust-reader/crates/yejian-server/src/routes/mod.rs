//! Top-level HTTP/SSE router and session token authentication middleware.

mod batch_preview;
pub mod downloads;
pub mod library;
pub mod online_works;
pub(crate) mod reading_group;
mod origin_cover;
mod origin_preferences;
pub mod reader;
mod server_shelf;
pub mod sources;
pub mod system;
pub mod transfer;
pub mod translate;

use std::sync::Arc;

use http::{Method, Request, Response, StatusCode, header};
use hyper::body::Incoming;

use crate::http_util::{ServerBody, decode_segment, empty_response, error_response};
use crate::state::AppState;
use crate::static_files::serve_static;

/// Dispatches every incoming HTTP request across authentication, API routes, SSE,
/// and static WebUI hosting.
pub async fn dispatch(state: Arc<AppState>, req: Request<Incoming>) -> Response<ServerBody> {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(str::to_string);

    if method == Method::OPTIONS {
        let mut resp = empty_response(StatusCode::NO_CONTENT);
        resp.headers_mut().insert(
            header::ALLOW,
            http::HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS"),
        );
        return resp;
    }

    let authorized = state.auth.is_authorized(req.headers(), query.as_deref());

    // Public redacted health probe (returns extra fields when authorized).
    if path == "/api/health" && method == Method::GET {
        return system::handle_health(state, authorized).await;
    }

    // All other `/api/*` endpoints require a valid session token.
    if path.starts_with("/api/") || path == "/api" {
        if !authorized {
            return error_response(
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "valid session token required (X-Yejian-Token header, ?token= query, or yejian_token cookie)",
            );
        }
        return dispatch_api(state, method, &path, query.as_deref(), req).await;
    }

    // LAN Wi-Fi book transfer page (validates ?token= internally).
    if path == "/transfer" && method == Method::GET {
        return transfer::handle_transfer_page(state, req).await;
    }

    // Static WebUI resources + SPA fallback.
    if method != Method::GET && method != Method::HEAD {
        return error_response(
            StatusCode::METHOD_NOT_ALLOWED,
            "method_not_allowed",
            "static routes only support GET and HEAD",
        );
    }

    let issue_cookie = if (path == "/" || path == "/index.html")
        && state.auth.has_valid_query_token(query.as_deref())
    {
        Some(state.auth.cookie_header_value())
    } else {
        None
    };

    serve_static(
        &state.ui_dir,
        &path,
        req.headers(),
        method == Method::HEAD,
        issue_cookie.as_deref(),
    )
}

async fn dispatch_api(
    state: Arc<AppState>,
    method: Method,
    path: &str,
    query: Option<&str>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    // Decode path segments safely (preserving empty check).
    let raw_segs: Vec<&str> = path.trim_matches('/').split('/').collect();
    let segs: Vec<String> = raw_segs.iter().map(|s| decode_segment(s)).collect();
    let s: Vec<&str> = segs.iter().map(String::as_str).collect();

    match s.as_slice() {
        ["api", "migration", "library", id, "cover"] if method == Method::GET => {
            origin_cover::handle(state, id.to_string(), query.as_deref()).await
        }
        ["api", "migration", "source-preferences"] => {
            origin_preferences::handle(state, method, req).await
        }
        ["api", "migration", rest @ ..] => {
            crate::migration::handle(state, method, rest, req).await
        }
        // -----------------------------------------------------------------
        // SSE event stream
        // -----------------------------------------------------------------
        ["api", "events"] if method == Method::GET => state.sse.into_response(),

        // -----------------------------------------------------------------
        // System, storage, app settings, backup & trackers
        // -----------------------------------------------------------------
        ["api", "storage", "breakdown"] if method == Method::GET => {
            system::handle_storage_breakdown(state).await
        }
        ["api", "storage", "clean-cache"] if method == Method::POST => {
            system::handle_clean_cache(state).await
        }
        ["api", "system", "transfer-info"] if method == Method::GET => {
            transfer::handle_transfer_info(state, req).await
        }
        ["api", "system", "incognito"] => system::handle_incognito(state, &method, req).await,
        ["api", "settings", "vault"] if method == Method::POST => {
            crate::vault::handle(state, req).await
        }
        ["api", "settings", "app"] => system::handle_app_settings(state, &method, req).await,
        ["api", "backup", "export"] if method == Method::POST => {
            system::handle_backup_export(state, req).await
        }
        ["api", "backup", "preview"] if method == Method::POST => {
            system::handle_backup_preview(state, req).await
        }
        ["api", "backup", "restore"] if method == Method::POST => {
            system::handle_backup_restore(state, req).await
        }
        ["api", "trackers"] => system::handle_trackers(state, &method, req).await,

        // -----------------------------------------------------------------
        // Library, import, trash/restore & grouped updates
        // -----------------------------------------------------------------
        ["api", "library"] if method == Method::GET => {
            library::handle_list_library(state, query).await
        }
        ["api", "library", "categories"] if method == Method::GET => {
            library::handle_list_categories(state).await
        }
        ["api", "library", "import"] if method == Method::POST => {
            library::handle_import(state, req, query).await
        }
        ["api", "library", "updates"] if method == Method::GET => {
            library::handle_updates(state, &method).await
        }
        ["api", "library", "updates", "retry"] if method == Method::POST => {
            library::retry_update(state, req).await
        }
        ["api", "library", "updates", "check"] if method == Method::POST => {
            library::handle_updates(state, &Method::POST).await
        }
        ["api", "library", id] if method == Method::GET => library::handle_get_book(state, id).await,
        ["api", "library", id] if method == Method::PATCH || method == Method::PUT => {
            library::handle_patch_book(state, id, req).await
        }
        ["api", "library", id] if method == Method::DELETE => {
            library::handle_soft_delete_book(state, id).await
        }
        ["api", "library", id, "restore"] if method == Method::POST => {
            library::handle_restore_book(state, id).await
        }
        ["api", "library", id, "permanent"] if method == Method::DELETE => {
            library::handle_permanent_delete_book(state, id).await
        }

        // -----------------------------------------------------------------
        // Online manga shelf, chapter read states & reading history
        // -----------------------------------------------------------------
        ["api", "online", "works"] if method == Method::GET => {
            online_works::handle_list_online_works(state, query).await
        }
        ["api", "online", "works"] if method == Method::POST => {
            online_works::handle_upsert_online_work(state, req).await
        }
        ["api", "online", "works"] if method == Method::DELETE => {
            online_works::handle_delete_online_work(state, query).await
        }
        ["api", "online", "works", "editions"] if method == Method::POST => {
            online_works::handle_link_editions(state, req).await
        }
        ["api", "online", "works", "state"] if method == Method::GET => {
            online_works::handle_get_online_work_state(state, query).await
        }
        ["api", "online", "works", "reading-group"] if method == Method::PUT => {
            reading_group::put(state, req).await
        }
        ["api", "online", "works", "progress"]
            if method == Method::PUT || method == Method::POST =>
        {
            online_works::handle_save_online_progress(state, req).await
        }
        ["api", "online", "works", "chapters"]
            if method == Method::PATCH || method == Method::PUT =>
        {
            online_works::handle_batch_mark_online_chapters(state, req).await
        }

        // -----------------------------------------------------------------
        // Reader: chapters, pages, binary page/cover stream, progress, prefs, bookmarks
        // -----------------------------------------------------------------
        ["api", "reader", "prefs"] => reader::handle_reader_prefs(state, &method, query, req).await,
        ["api", "reader", "bookmarks"] => {
            reader::handle_bookmarks(state, &method, None, query, req).await
        }
        ["api", "reader", "bookmarks", id] => {
            reader::handle_bookmarks(state, &method, Some(id), query, req).await
        }
        ["api", "reader", "cover", book_id] if method == Method::GET => {
            reader::handle_reader_cover(state, book_id, req.headers()).await
        }
        ["api", "reader", "page", book_id, index_str] if method == Method::GET => {
            reader::handle_reader_page_image(state, book_id, index_str, query, req.headers()).await
        }
        ["api", "reader", book_id, "chapters"] if method == Method::GET => {
            reader::handle_reader_chapters(state, book_id).await
        }
        ["api", "reader", book_id, "pages"] if method == Method::GET => {
            reader::handle_reader_pages(state, book_id).await
        }
        ["api", "reader", book_id, "comicinfo"] if method == Method::GET => {
            reader::handle_reader_comicinfo(state, book_id).await
        }
        ["api", "reader", book_id, "position-choice"] if method == Method::POST => {
            crate::continuity::handle(state, book_id, req).await
        }
        ["api", "reader", book_id, "progress"]
            if method == Method::PUT || method == Method::POST =>
        {
            reader::handle_save_progress(state, book_id, req).await
        }

        // -----------------------------------------------------------------
        // Multi-ecosystem manga sources (specific static routes before `:id`)
        // -----------------------------------------------------------------
        ["api", "sources"] if method == Method::GET => {
            let batch = query.is_some_and(|query| {
                crate::http_util::parse_query(Some(query)).get("batch_preview").is_some_and(|v| v == "1")
            });
            if batch {
                sources::handle_list_sources_with_batch(state, true).await
            } else {
                sources::handle_list_sources(state).await
            }
        }
        ["api", "sources", "aidoku", "repos"] if method == Method::GET => {
            sources::handle_list_aidoku_repos(state).await
        }
        ["api", "sources", "aidoku", "repos"] if method == Method::POST => {
            sources::handle_add_aidoku_repo(state, req).await
        }
        ["api", "sources", "aidoku", "repos"] if method == Method::DELETE => {
            sources::handle_delete_aidoku_repo(state, query).await
        }
        ["api", "sources", "aidoku", "repos", "entries"] if method == Method::GET => {
            sources::handle_get_aidoku_repo_entries(state, query).await
        }
        ["api", "sources", "aidoku", "install"] if method == Method::POST => {
            sources::handle_install_aidoku(state, req).await
        }
        // Compatibility aliases from ARCHITECTURE.md
        ["api", "sources", "repos"] if method == Method::GET => {
            sources::handle_list_aidoku_repos(state).await
        }
        ["api", "sources", "repos"] if method == Method::POST => {
            sources::handle_add_aidoku_repo(state, req).await
        }
        ["api", "sources", "repos"] if method == Method::DELETE => {
            sources::handle_delete_aidoku_repo(state, query).await
        }
        ["api", "sources", "repos", "entries"] if method == Method::GET => {
            sources::handle_get_aidoku_repo_entries(state, query).await
        }
        ["api", "sources", "install"] if method == Method::POST => {
            sources::handle_install_aidoku(state, req).await
        }
        ["api", "sources", "suwayomi", "servers"] if method == Method::GET => {
            sources::handle_list_suwayomi_servers(state).await
        }
        ["api", "sources", "suwayomi", "servers"] if method == Method::POST => {
            sources::handle_upsert_suwayomi_server(state, req).await
        }
        ["api", "sources", "suwayomi", "servers", id] if method == Method::DELETE => {
            sources::handle_delete_suwayomi_server(state, id).await
        }
        ["api", "sources", "suwayomi", "servers", id, "test"] if method == Method::POST => {
            sources::handle_test_suwayomi_server(state, id).await
        }
        ["api", "sources", "suwayomi", "servers", id, "sync"] if method == Method::POST => {
            sources::handle_sync_suwayomi_server(state, id).await
        }
        ["api", "sources", "suwayomi", "servers", id, "library"] if method == Method::GET => {
            server_shelf::handle(state, id, query).await
        }
        ["api", "sources", "suwayomi", "servers", id, "extensions"] if method == Method::GET => {
            sources::handle_list_suwayomi_extensions(state, id).await
        }
        ["api", "sources", "suwayomi", "servers", id, "extensions", "install"]
            if method == Method::POST =>
        {
            sources::handle_install_suwayomi_extension(state, id, req).await
        }
        ["api", "sources", "opds", "servers"] if method == Method::GET => {
            sources::handle_list_opds_servers(state).await
        }
        ["api", "sources", "opds", "servers"] if method == Method::POST => {
            sources::handle_upsert_opds_server(state, req).await
        }
        ["api", "sources", "opds", "servers", id] if method == Method::DELETE => {
            sources::handle_delete_opds_server(state, id).await
        }
        ["api", "sources", "opds", "servers", id, "test"] if method == Method::POST => {
            sources::handle_test_opds_server(state, id).await
        }
        ["api", "sources", "js", "repos"] if method == Method::GET => {
            sources::handle_list_js_repos(state).await
        }
        ["api", "sources", "js", "repos"] if method == Method::POST => {
            sources::handle_add_js_repo(state, req).await
        }
        ["api", "sources", "js", "repos"] if method == Method::DELETE => {
            sources::handle_delete_js_repo(state, query).await
        }
        ["api", "sources", "js", "repos", "entries"] if method == Method::GET => {
            sources::handle_get_js_repo_entries(state, query).await
        }
        ["api", "sources", "js", "import"] if method == Method::POST => {
            sources::handle_import_js(state, req, query).await
        }
        ["api", "sources", "search", "global"] | ["api", "sources", "global-search"]
            if method == Method::POST =>
        {
            sources::handle_global_search(state, req).await
        }
        ["api", "sources", "network"] => {
            sources::handle_network_config(state, &method, req).await
        }
        ["api", "sources", "network", "test-proxy"] if method == Method::POST => {
            sources::handle_test_proxy(state, req).await
        }
        ["api", "sources", "network", "test-cf-solver"] if method == Method::POST => {
            sources::handle_test_cf_solver(state, req).await
        }
        ["api", "sources", "network", "clear-cache"] if method == Method::POST => {
            sources::handle_clear_network_cache(state, req).await
        }
        ["api", "sources", "network", "benchmark"] if method == Method::POST => {
            sources::handle_benchmark_sources(state, req).await
        }
        ["api", "sources", "network", "auto-check"] if method == Method::PUT => {
            sources::handle_auto_check(state, req).await
        }
        ["api", "sources", "proxy-image"] | ["api", "sources", "image"]
            if method == Method::GET =>
        {
            sources::handle_proxy_image(state, query, req.headers()).await
        }
        ["api", "sources", "cookies"] if method == Method::POST => {
            sources::handle_set_cookies(state, req).await
        }
        ["api", "sources", "migrate", "preview"] if method == Method::POST => {
            sources::handle_migrate_preview(state, req).await
        }
        ["api", "sources", "migrate", "apply"] | ["api", "sources", "migrate", "execute"]
            if method == Method::POST =>
        {
            sources::handle_migrate_apply(state, req).await
        }
        ["api", "sources", id] if method == Method::PATCH || method == Method::PUT => {
            sources::handle_patch_source(state, id, req).await
        }
        ["api", "sources", id] if method == Method::DELETE => {
            sources::handle_delete_source(state, id).await
        }
        ["api", "sources", id, "listings"] if method == Method::GET => {
            sources::handle_get_listings(state, id).await
        }
        ["api", "sources", id, "reading-options"] if method == Method::GET => {
            sources::handle_reading_options(state, id, None).await
        }
        ["api", "sources", id, "reading-options"] if method == Method::PUT => {
            sources::handle_reading_options(state, id, Some(req)).await
        }
        ["api", "sources", id, "filters"] if method == Method::GET => {
            sources::handle_get_filters(state, id).await
        }
        ["api", "sources", id, "browse"] if method == Method::POST => {
            sources::handle_browse(state, id, req).await
        }
        ["api", "sources", id, "batch-preview"] if method == Method::POST => {
            batch_preview::browse(state, id, req).await
        }
        ["api", "sources", id, "manga"] if method == Method::GET => {
            sources::handle_get_manga_details(state, id, query).await
        }
        ["api", "sources", id, "chapters"] if method == Method::GET => {
            sources::handle_get_chapters(state, id, query).await
        }
        ["api", "sources", id, "pages"] if method == Method::GET => {
            sources::handle_get_pages(state, id, query).await
        }

        // -----------------------------------------------------------------
        // Download queue
        // -----------------------------------------------------------------
        ["api", "downloads"] if method == Method::GET => {
            downloads::handle_list_downloads(state).await
        }
        ["api", "downloads"] | ["api", "downloads", "enqueue"] if method == Method::POST => {
            downloads::handle_enqueue_downloads(state, req).await
        }
        ["api", "downloads", id, "action"] if method == Method::POST => {
            downloads::handle_download_action(state, id, req).await
        }
        ["api", "downloads", id, action @ ("pause" | "resume" | "retry" | "prioritize" | "cancel")]
            if method == Method::POST =>
        {
            downloads::handle_download_named_action(state, id, action).await
        }
        ["api", "downloads", id] if method == Method::DELETE => {
            downloads::handle_delete_download(state, id).await
        }

        // -----------------------------------------------------------------
        // Multimodal VLM translation
        // -----------------------------------------------------------------
        ["api", "translate", "config"] => translate::handle_config(state, &method, req).await,
        ["api", "translate", "test"] if method == Method::POST => {
            translate::handle_test(state, req).await
        }
        ["api", "translate", "page"] if method == Method::POST => {
            translate::handle_translate_page(state, req).await
        }
        ["api", "translate", "region"] if method == Method::POST => {
            translate::handle_translate_region(state, req).await
        }
        ["api", "translate", "compact"] if method == Method::POST => {
            translate::handle_compact_bubbles(state, req).await
        }
        ["api", "translate", "explain"] if method == Method::POST => {
            translate::handle_explain_bubble(state, req).await
        }
        ["api", "translate", "recap"] if method == Method::POST => {
            translate::handle_work_recap(state, req).await
        }
        ["api", "translate", "prefetch"] if method == Method::POST => {
            translate::handle_prefetch(state, req).await
        }
        ["api", "translate", "cache", "clear"] if method == Method::POST => {
            translate::handle_clear_cache(state).await
        }
        ["api", "translate", "cache", page_hash] if method == Method::GET => {
            translate::handle_get_cached(state, page_hash, query).await
        }
        ["api", "translate", "bubble", page_hash, bubble_id]
            if method == Method::PUT || method == Method::PATCH =>
        {
            translate::handle_update_bubble(state, page_hash, bubble_id, query, req).await
        }
        ["api", "translate", "glossary", work_id] => {
            translate::handle_glossary(state, &method, work_id, req).await
        }
        ["api", "translate", "characters", work_id] => {
            translate::handle_characters(state, &method, work_id, req).await
        }
        ["api", "translate", "stats"] if method == Method::GET => {
            translate::handle_stats(state).await
        }

        // -----------------------------------------------------------------
        // Unknown API route
        // -----------------------------------------------------------------
        _ => error_response(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("no route matched {method} {path}"),
        ),
    }
}
