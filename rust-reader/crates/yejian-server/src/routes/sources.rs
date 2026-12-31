//! Unified multi-ecosystem manga source routes:
//! - Ecosystem 1: Aidoku `.aix` (WASM + QuickJS)
//! - Ecosystem 2: Mihon / Tachiyomi via Suwayomi Server (GraphQL + REST)
//! - Ecosystem 3: Sandboxed QuickJS JS extensions (Yejian/Venera, Mangayomi, Paperback/Suwatte)
//! - Global concurrent search with generation guard
//! - Image proxy with source headers & shared Cookie JAR
//! - Cloudflare/WebView cookie write-back
//! - Lossless cross-source migration preview & apply (E04-safe)
//!
//! IMPORTANT: All `UnifiedSourceHub` methods are synchronous (`pub fn`) and may invoke
//! `reqwest::blocking`. Every network/script call MUST run inside `tokio::task::spawn_blocking`.

use std::collections::BTreeMap;
use std::sync::{Arc, LazyLock};
use std::sync::atomic::Ordering;

use http::{HeaderMap, HeaderValue, Request, Response, StatusCode, header};
use hyper::body::Incoming;
use serde::Deserialize;
use yejian_sources::unified::{
    MigrationChapterInput, OpdsServerConfig, SuwayomiServerConfig, UnifiedChapter,
};

use crate::extra_db::{ChapterReadState, mask_secret};
use crate::http_util::{
    MAX_UPLOAD_BODY_BYTES, ServerBody, bytes_response, compute_etag, detect_image_mime,
    empty_response, error_response, if_none_match_matches, now_millis, ok_json, parse_query,
    read_body_limited, read_json_body, read_optional_json_body,
};
use crate::state::AppState;

// A WebView may outlive a local service restart. Do not reuse the previous
// process's JS installation numbers when its in-flight requests finish.
pub(crate) fn js_instance_tag(instance: u64) -> String {
    static PROCESS: LazyLock<u64> = LazyLock::new(rand::random);
    format!("{:016x}-{instance:x}", *PROCESS)
}

/// `GET /api/sources`
pub async fn handle_list_sources(state: Arc<AppState>) -> Response<ServerBody> {
    handle_list_sources_with_batch(state, false).await
}

pub(super) async fn handle_list_sources_with_batch(
    state: Arc<AppState>,
    batch: bool,
) -> Response<ServerBody> {
    let hub = state.sources.clone();
    let res = tokio::task::spawn_blocking(move || {
        let (sources, servers, guards, instances) = if batch {
            let (sources, servers, guards) =
                hub.list_sources_with_batch_guards(super::batch_preview::GUARD_KEY.as_bytes());
            (sources, servers, Some(guards), None)
        } else {
            let (sources, instances) = hub.list_sources_with_js_instances();
            let instances = instances
                .into_iter()
                .map(|(id, n)| (id, js_instance_tag(n)))
                .collect::<BTreeMap<_, _>>();
            (sources, hub.list_suwayomi_servers(), None, Some(instances))
        };
        let aidoku_repos = hub.list_aidoku_repos();
        let js_repos = hub.list_js_repos();
        (sources, servers, aidoku_repos, js_repos, guards, instances)
    })
    .await;

    match res {
        Ok((sources, servers, aidoku_repos, js_repos, guards, instances)) => {
            let safe_servers: Vec<serde_json::Value> =
                servers.iter().map(sanitize_suwayomi_server).collect();
            let mut body = serde_json::json!({
                "sources": sources,
                "supports_create_only": true,
                "suwayomi_servers": safe_servers,
                "aidoku_repos": aidoku_repos,
                "js_repos": js_repos,
            });
            if let Some(guards) = guards {
                body["batch_preview_guards"] = serde_json::json!(guards);
            }
            if let Some(instances) = instances {
                body["js_instances"] = serde_json::json!(instances);
            }
            ok_json(&body)
        }
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "sources_list_error",
            format!("{err}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct PatchSourceRequest {
    enabled: bool,
}

/// `PATCH /api/sources/:id`
pub async fn handle_patch_source(
    state: Arc<AppState>,
    source_id: &str,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: PatchSourceRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let hub = state.sources.clone();
    let sid = source_id.to_string();
    let enabled = body.enabled;
    let res = tokio::task::spawn_blocking(move || hub.set_source_enabled(&sid, enabled)).await;
    match res {
        Ok(Ok(())) => ok_json(&serde_json::json!({
            "ok": true,
            "id": source_id,
            "enabled": enabled,
        })),
        Ok(Err(err)) => error_response(StatusCode::NOT_FOUND, "source_update_failed", format!("{err:#}")),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "source_update_failed",
            format!("{err}"),
        ),
    }
}

/// `DELETE /api/sources/:id`
pub async fn handle_delete_source(state: Arc<AppState>, source_id: &str) -> Response<ServerBody> {
    let hub = state.sources.clone();
    let sid = source_id.to_string();
    let res = tokio::task::spawn_blocking(move || hub.remove_source(&sid)).await;
    match res {
        Ok(Ok(())) => ok_json(&serde_json::json!({
            "ok": true,
            "id": source_id,
            "deleted": true,
        })),
        Ok(Err(err)) => error_response(StatusCode::NOT_FOUND, "source_delete_failed", format!("{err:#}")),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "source_delete_failed",
            format!("{err}"),
        ),
    }
}

// -----------------------------------------------------------------------------
// Aidoku (.aix) repositories & installation
// -----------------------------------------------------------------------------

/// `GET /api/sources/aidoku/repos`
pub async fn handle_list_aidoku_repos(state: Arc<AppState>) -> Response<ServerBody> {
    let hub = state.sources.clone();
    match tokio::task::spawn_blocking(move || hub.list_aidoku_repos()).await {
        Ok(repos) => ok_json(&serde_json::json!({ "repos": repos })),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "aidoku_repos_error",
            format!("{err}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct UrlRequest {
    url: String,
}

fn validate_http_repo_url(raw: &str) -> Result<String, Response<ServerBody>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(error_response(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "repository url is required",
        ));
    }
    let parsed = url::Url::parse(trimmed).map_err(|err| {
        error_response(
            StatusCode::BAD_REQUEST,
            "bad_request",
            format!("invalid repository url: {err}"),
        )
    })?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(error_response(
            StatusCode::BAD_REQUEST,
            "bad_request",
            format!(
                "repository url must use http or https scheme with a valid host: {trimmed}"
            ),
        ));
    }
    Ok(trimmed.to_string())
}

fn parse_repo_url_query(query: Option<&str>) -> Result<String, Response<ServerBody>> {
    let qmap = parse_query(query);
    let raw = qmap.get("url").map(String::as_str).unwrap_or("");
    validate_http_repo_url(raw)
}

/// `POST /api/sources/aidoku/repos`
pub async fn handle_add_aidoku_repo(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: UrlRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let url = body.url.trim().to_string();
    if url.is_empty() {
        return error_response(StatusCode::BAD_REQUEST, "missing_url", "repo url is required");
    }
    let url = match validate_http_repo_url(&url) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let hub = state.sources.clone();
    let url_for_call = url.clone();
    let res = tokio::task::spawn_blocking(move || hub.add_aidoku_repo(&url_for_call)).await;
    match res {
        Ok(Ok(index)) => ok_json(&serde_json::json!({
            "ok": true,
            "repo_url": url,
            "index": index,
        })),
        Ok(Err(err)) => error_response(
            StatusCode::BAD_GATEWAY,
            "aidoku_repo_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "aidoku_repo_failed",
            format!("{err}"),
        ),
    }
}

/// `DELETE /api/sources/aidoku/repos?url=...` (alias `DELETE /api/sources/repos?url=...`)
pub async fn handle_delete_aidoku_repo(
    state: Arc<AppState>,
    query: Option<&str>,
) -> Response<ServerBody> {
    let url = match parse_repo_url_query(query) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let hub = state.sources.clone();
    let res = tokio::task::spawn_blocking(move || {
        let removed = hub.remove_aidoku_repo(&url)?;
        let repos = hub.list_aidoku_repos();
        Ok::<_, anyhow::Error>((removed, repos))
    })
    .await;
    match res {
        Ok(Ok((removed, repos))) => ok_json(&serde_json::json!({
            "ok": true,
            "removed": removed,
            "repos": repos,
        })),
        Ok(Err(err)) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "aidoku_repo_delete_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "aidoku_repo_delete_failed",
            format!("{err}"),
        ),
    }
}

/// `GET /api/sources/aidoku/repos/entries?url=...`
pub async fn handle_get_aidoku_repo_entries(
    state: Arc<AppState>,
    query: Option<&str>,
) -> Response<ServerBody> {
    let url = match parse_repo_url_query(query) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let hub = state.sources.clone();
    let url_for_call = url.clone();
    let res = tokio::task::spawn_blocking(move || hub.fetch_aidoku_repo_index(&url_for_call)).await;
    match res {
        Ok(Ok(index)) => {
            let sources = index
                .get("sources")
                .and_then(serde_json::Value::as_array)
                .cloned()
                .unwrap_or_default();
            ok_json(&serde_json::json!({
                "url": url,
                "index": index,
                "sources": sources,
            }))
        }
        Ok(Err(err)) => error_response(
            StatusCode::BAD_GATEWAY,
            "aidoku_repo_entries_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "aidoku_repo_entries_failed",
            format!("{err}"),
        ),
    }
}

// Migration sends both fields. Reject incomplete guards instead of silently
// treating such a request as a manual upgrade.
fn create_only_target(
    expected_source_id: Option<String>,
    create_only: bool,
    prefix: &str,
) -> Result<Option<String>, Response<ServerBody>> {
    match (expected_source_id, create_only) {
        (None, false) => Ok(None),
        (Some(id), true) if id.strip_prefix(prefix).is_some_and(|s| !s.trim().is_empty()) => {
            Ok(Some(id))
        }
        _ => Err(error_response(
            StatusCode::BAD_REQUEST,
            "invalid_install_guard",
            "create_only requires a matching full expected_source_id and vice versa",
        )),
    }
}

#[derive(Debug, Deserialize)]
struct InstallAidokuRequest {
    #[serde(default)]
    expected_source_id: Option<String>,
    #[serde(default)]
    create_only: bool,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    path: Option<String>,
}

#[cfg(test)]
#[test]
fn create_only_json_requires_both_fields_and_preserves_manual_requests() {
    let manual: ImportJsRequest = serde_json::from_str(r#"{"script":"source"}"#).unwrap();
    assert!(matches!(
        create_only_target(manual.expected_source_id, manual.create_only, "js:"),
        Ok(None)
    ));
    let guarded: InstallAidokuRequest = serde_json::from_str(
        r#"{"url":"https://example.test/a.aix","create_only":true,"expected_source_id":"aidoku:a"}"#,
    ).unwrap();
    assert!(matches!(
        create_only_target(guarded.expected_source_id, guarded.create_only, "aidoku:"),
        Ok(Some(id)) if id == "aidoku:a"
    ));
    assert!(create_only_target(None, true, "js:").is_err());
    assert!(create_only_target(Some("js:a".into()), false, "js:").is_err());
    assert!(create_only_target(Some("js: ".into()), true, "js:").is_err());
    assert!(create_only_target(Some("aidoku:a".into()), true, "js:").is_err());
}

/// `POST /api/sources/aidoku/install`
///
/// Accepts JSON `{ "url": "https://.../source.aix" }`, JSON `{ "path": "/local/file.aix" }`,
/// or raw `.aix` binary upload.
pub async fn handle_install_aidoku(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let ct = req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    let hub = state.sources.clone();
    if ct.starts_with("application/json") {
        let body: InstallAidokuRequest = match read_json_body(req).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
        let target = match create_only_target(body.expected_source_id, body.create_only, "aidoku:") {
            Ok(v) => v,
            Err(resp) => return resp,
        };
        if let Some(local_path) = body
            .path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(std::path::PathBuf::from)
        {
            let meta = match std::fs::metadata(&local_path) {
                Ok(m) if m.is_file() => m,
                Ok(_) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        "invalid_aix_path",
                        format!("path is not a regular file: {}", local_path.display()),
                    );
                }
                Err(_) => {
                    return error_response(
                        StatusCode::NOT_FOUND,
                        "aix_file_not_found",
                        format!("local .aix file not found: {}", local_path.display()),
                    );
                }
            };
            if meta.len() == 0 {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "empty_upload",
                    "local .aix file is empty",
                );
            }
            if meta.len() > MAX_UPLOAD_BODY_BYTES as u64 {
                return error_response(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "aix_file_too_large",
                    "local .aix file exceeds upload limit",
                );
            }
            let res = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
                let bytes = std::fs::read(&local_path)?;
                hub.install_aidoku_bytes_checked(&bytes, target.as_deref())
            })
            .await;
            return match res {
                Ok(Ok(info)) => ok_json(&serde_json::json!({ "ok": true, "source": info })),
                Ok(Err(err)) => error_response(
                    StatusCode::BAD_REQUEST,
                    "aidoku_install_failed",
                    format!("{err:#}"),
                ),
                Err(err) => error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "aidoku_install_failed",
                    format!("{err}"),
                ),
            };
        }

        if let Some(url) = body
            .url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
        {
            let res = tokio::task::spawn_blocking(move || {
                hub.install_aidoku_from_url_checked(&url, target.as_deref())
            })
            .await;
            return match res {
                Ok(Ok(info)) => ok_json(&serde_json::json!({ "ok": true, "source": info })),
                Ok(Err(err)) => error_response(
                    StatusCode::BAD_GATEWAY,
                    "aidoku_install_failed",
                    format!("{err:#}"),
                ),
                Err(err) => error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "aidoku_install_failed",
                    format!("{err}"),
                ),
            };
        }

        return error_response(
            StatusCode::BAD_REQUEST,
            "missing_aidoku_payload",
            "provide either `url` or `path`",
        );
    }

    let bytes = match read_body_limited(req, MAX_UPLOAD_BODY_BYTES).await {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    if bytes.is_empty() {
        return error_response(StatusCode::BAD_REQUEST, "empty_upload", "empty .aix package body");
    }
    let res = tokio::task::spawn_blocking(move || hub.install_aidoku_bytes(&bytes)).await;
    match res {
        Ok(Ok(info)) => ok_json(&serde_json::json!({ "ok": true, "source": info })),
        Ok(Err(err)) => error_response(
            StatusCode::BAD_REQUEST,
            "aidoku_install_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "aidoku_install_failed",
            format!("{err}"),
        ),
    }
}

// -----------------------------------------------------------------------------
// Suwayomi (Mihon / Tachiyomi) server & extension management
// -----------------------------------------------------------------------------

/// `GET /api/sources/suwayomi/servers`
pub async fn handle_list_suwayomi_servers(state: Arc<AppState>) -> Response<ServerBody> {
    let hub = state.sources.clone();
    match tokio::task::spawn_blocking(move || hub.list_suwayomi_servers()).await {
        Ok(servers) => {
            let safe: Vec<serde_json::Value> = servers.iter().map(sanitize_suwayomi_server).collect();
            ok_json(&serde_json::json!({ "servers": safe }))
        }
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "suwayomi_list_error",
            format!("{err}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct UpsertSuwayomiRequest {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    base_url: String,
    #[serde(default = "default_auth_mode")]
    auth_mode: String,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    password: Option<String>,
    #[serde(default)]
    token: Option<String>,
    #[serde(default)]
    sync: bool,
}

fn default_auth_mode() -> String {
    "none".to_string()
}

/// `POST /api/sources/suwayomi/servers`
pub async fn handle_upsert_suwayomi_server(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: UpsertSuwayomiRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let base_url = body.base_url.trim().trim_end_matches('/').to_string();
    if base_url.is_empty() {
        return error_response(StatusCode::BAD_REQUEST, "missing_base_url", "base_url is required");
    }

    let hub = state.sources.clone();
    let res = tokio::task::spawn_blocking(move || -> anyhow::Result<(SuwayomiServerConfig, Option<usize>)> {
        let requested = body.id.trim().replace(':', "_");
        let existing = if !requested.is_empty() {
            hub.list_suwayomi_servers()
                .into_iter()
                .find(|s| s.id == requested)
        } else {
            None
        };

        let id = if body.id.trim().is_empty() {
            format!("suw_{:08x}", rand::random::<u32>())
        } else {
            requested
        };
        let name = if body.name.trim().is_empty() {
            base_url.clone()
        } else {
            body.name.trim().to_string()
        };

        let moved = existing.as_ref().is_none_or(|old| old.base_url.trim_end_matches('/') != base_url);
        let in_use = moved && super::server_shelf::in_use(&state, &id)?;
        // Preserve omitted/masked credentials on the same deployment only.
        let reusable = existing.as_ref().filter(|_| !moved);
        let password = match body.password.as_deref().map(str::trim) {
            Some(p) if !p.is_empty() && !p.contains('•') => Some(p.to_string()),
            _ => reusable.and_then(|e| e.password.clone()),
        };
        let token = match body.token.as_deref().map(str::trim) {
            Some(t) if !t.is_empty() && !t.contains('•') => Some(t.to_string()),
            _ => reusable.and_then(|e| e.token.clone()),
        };

        let cfg = SuwayomiServerConfig {
            id,
            name,
            base_url,
            auth_mode: body.auth_mode.trim().to_ascii_lowercase(),
            username: body
                .username
                .map(|u| u.trim().to_string())
                .filter(|u| !u.is_empty()),
            password,
            token,
        };
        let saved = hub.upsert_suwayomi_checked(cfg, Some((existing.as_ref(), in_use)))?;
        let synced_count = if body.sync {
            hub.sync_suwayomi_sources(&saved.id).ok().map(|v| v.len())
        } else {
            None
        };
        Ok((saved, synced_count))
    })
    .await;

    match res {
        Ok(Ok((saved, synced_count))) => ok_json(&serde_json::json!({
            "ok": true,
            "server": sanitize_suwayomi_server(&saved),
            "synced_count": synced_count,
        })),
        Ok(Err(err)) if err.is::<yejian_sources::unified::hub::RelayIdentityConflict>() =>
            error_response(StatusCode::CONFLICT, "suwayomi_identity_conflict", err.to_string()),
        Ok(Err(err)) => error_response(
            StatusCode::BAD_REQUEST,
            "suwayomi_save_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "suwayomi_save_failed",
            format!("{err}"),
        ),
    }
}

/// `DELETE /api/sources/suwayomi/servers/:id`
pub async fn handle_delete_suwayomi_server(
    state: Arc<AppState>,
    server_id: &str,
) -> Response<ServerBody> {
    let hub = state.sources.clone();
    let sid = server_id.to_string();
    let res = tokio::task::spawn_blocking(move || hub.remove_suwayomi_server(&sid)).await;
    match res {
        Ok(Ok(())) => ok_json(&serde_json::json!({ "ok": true, "id": server_id })),
        Ok(Err(err)) => error_response(
            StatusCode::NOT_FOUND,
            "suwayomi_delete_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "suwayomi_delete_failed",
            format!("{err}"),
        ),
    }
}

/// `POST /api/sources/suwayomi/servers/:id/test`
pub async fn handle_test_suwayomi_server(
    state: Arc<AppState>,
    server_id: &str,
) -> Response<ServerBody> {
    let hub = state.sources.clone();
    let sid = server_id.to_string();
    let res = tokio::task::spawn_blocking(move || hub.test_suwayomi_server(&sid)).await;
    match res {
        Ok(Ok(report)) => ok_json(&report),
        Ok(Err(err)) => error_response(
            StatusCode::BAD_GATEWAY,
            "suwayomi_test_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "suwayomi_test_failed",
            format!("{err}"),
        ),
    }
}

fn sanitize_opds_server(cfg: &OpdsServerConfig) -> serde_json::Value {
    serde_json::json!({
        "id": cfg.id,
        "name": cfg.name,
        "base_url": cfg.base_url,
        "username": cfg.username,
        "password_masked": cfg.password.as_deref().map(mask_secret).unwrap_or_default(),
        "api_key_masked": cfg.api_key.as_deref().map(mask_secret).unwrap_or_default(),
        "has_auth": cfg.password.as_deref().is_some_and(|s| !s.is_empty())
            || cfg.api_key.as_deref().is_some_and(|s| !s.is_empty()),
        "enabled": cfg.enabled,
    })
}

/// `GET /api/sources/opds/servers`
pub async fn handle_list_opds_servers(state: Arc<AppState>) -> Response<ServerBody> {
    let hub = state.sources.clone();
    match tokio::task::spawn_blocking(move || hub.list_opds_servers()).await {
        Ok(servers) => {
            let safe: Vec<serde_json::Value> = servers.iter().map(sanitize_opds_server).collect();
            ok_json(&serde_json::json!({ "servers": safe }))
        }
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "opds_list_error",
            format!("{err}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct UpsertOpdsRequest {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    base_url: String,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    password: Option<String>,
    #[serde(default)]
    api_key: Option<String>,
    #[serde(default = "default_opds_req_enabled")]
    enabled: bool,
}

fn default_opds_req_enabled() -> bool {
    true
}

/// `POST /api/sources/opds/servers`
pub async fn handle_upsert_opds_server(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: UpsertOpdsRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let base_url = body.base_url.trim().trim_end_matches('/').to_string();
    if base_url.is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "missing_base_url",
            "base_url is required",
        );
    }

    let hub = state.sources.clone();
    let res = tokio::task::spawn_blocking(move || -> anyhow::Result<OpdsServerConfig> {
        let existing = if !body.id.trim().is_empty() {
            hub.list_opds_servers()
                .into_iter()
                .find(|s| s.id == body.id.trim())
        } else {
            None
        };
        let id = if body.id.trim().is_empty() {
            format!("opds_{:08x}", rand::random::<u32>())
        } else {
            body.id.trim().to_string()
        };
        let name = if body.name.trim().is_empty() {
            base_url.clone()
        } else {
            body.name.trim().to_string()
        };
        // Preserve existing secrets if omitted or masked (E06).
        let password = match body.password.as_deref().map(str::trim) {
            Some(p) if !p.is_empty() && !p.contains('•') => Some(p.to_string()),
            _ => existing.as_ref().and_then(|e| e.password.clone()),
        };
        let api_key = match body.api_key.as_deref().map(str::trim) {
            Some(k) if !k.is_empty() && !k.contains('•') => Some(k.to_string()),
            _ => existing.as_ref().and_then(|e| e.api_key.clone()),
        };
        let cfg = OpdsServerConfig {
            id,
            name,
            base_url,
            username: body
                .username
                .map(|u| u.trim().to_string())
                .filter(|u| !u.is_empty()),
            password,
            api_key,
            enabled: body.enabled,
        };
        hub.upsert_opds_server(cfg)
    })
    .await;

    match res {
        Ok(Ok(saved)) => ok_json(&serde_json::json!({
            "ok": true,
            "server": sanitize_opds_server(&saved),
        })),
        Ok(Err(err)) => error_response(
            StatusCode::BAD_REQUEST,
            "opds_save_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "opds_save_failed",
            format!("{err}"),
        ),
    }
}

/// `DELETE /api/sources/opds/servers/:id`
pub async fn handle_delete_opds_server(
    state: Arc<AppState>,
    server_id: &str,
) -> Response<ServerBody> {
    let hub = state.sources.clone();
    let sid = server_id.to_string();
    let res = tokio::task::spawn_blocking(move || hub.remove_opds_server(&sid)).await;
    match res {
        Ok(Ok(())) => ok_json(&serde_json::json!({ "ok": true, "id": server_id })),
        Ok(Err(err)) => error_response(
            StatusCode::NOT_FOUND,
            "opds_delete_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "opds_delete_failed",
            format!("{err}"),
        ),
    }
}

/// `POST /api/sources/opds/servers/:id/test`
pub async fn handle_test_opds_server(
    state: Arc<AppState>,
    server_id: &str,
) -> Response<ServerBody> {
    let hub = state.sources.clone();
    let sid = server_id.to_string();
    let res = tokio::task::spawn_blocking(move || hub.test_opds_server(&sid)).await;
    match res {
        Ok(Ok(report)) => ok_json(&report),
        Ok(Err(err)) => error_response(
            StatusCode::BAD_GATEWAY,
            "opds_test_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "opds_test_failed",
            format!("{err}"),
        ),
    }
}

/// `POST /api/sources/suwayomi/servers/:id/sync`
pub async fn handle_sync_suwayomi_server(
    state: Arc<AppState>,
    server_id: &str,
) -> Response<ServerBody> {
    let hub = state.sources.clone();
    let sid = server_id.to_string();
    let res = tokio::task::spawn_blocking(move || hub.sync_suwayomi_sources(&sid)).await;
    match res {
        Ok(Ok(sources)) => ok_json(&serde_json::json!({
            "ok": true,
            "server_id": server_id,
            "sources": sources,
        })),
        Ok(Err(err)) => error_response(
            StatusCode::BAD_GATEWAY,
            "suwayomi_sync_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "suwayomi_sync_failed",
            format!("{err}"),
        ),
    }
}

/// `GET /api/sources/suwayomi/servers/:id/extensions`
pub async fn handle_list_suwayomi_extensions(
    state: Arc<AppState>,
    server_id: &str,
) -> Response<ServerBody> {
    let hub = state.sources.clone();
    let sid = server_id.to_string();
    let res = tokio::task::spawn_blocking(move || hub.list_suwayomi_extensions(&sid)).await;
    match res {
        Ok(Ok(extensions)) => ok_json(&serde_json::json!({
            "server_id": server_id,
            "extensions": extensions,
        })),
        Ok(Err(err)) => error_response(
            StatusCode::BAD_GATEWAY,
            "suwayomi_extensions_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "suwayomi_extensions_failed",
            format!("{err}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct InstallSuwayomiExtRequest {
    pkg_name: String,
    #[serde(default)]
    uninstall: bool,
}

/// `POST /api/sources/suwayomi/servers/:id/extensions/install`
pub async fn handle_install_suwayomi_extension(
    state: Arc<AppState>,
    server_id: &str,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: InstallSuwayomiExtRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let pkg = body.pkg_name.trim().to_string();
    if pkg.is_empty() {
        return error_response(StatusCode::BAD_REQUEST, "missing_pkg_name", "pkg_name is required");
    }
    let hub = state.sources.clone();
    let sid = server_id.to_string();
    let uninstall = body.uninstall;
    let res = tokio::task::spawn_blocking(move || {
        hub.install_suwayomi_extension(&sid, &pkg, uninstall)?;
        // Refresh source list after install/uninstall when reachable.
        let synced = hub.sync_suwayomi_sources(&sid).ok();
        Ok::<_, anyhow::Error>(synced)
    })
    .await;

    match res {
        Ok(Ok(sources)) => ok_json(&serde_json::json!({
            "ok": true,
            "server_id": server_id,
            "synced_count": sources.as_ref().map(Vec::len),
            "sources": sources.unwrap_or_default(),
        })),
        Ok(Err(err)) => error_response(
            StatusCode::BAD_GATEWAY,
            "suwayomi_extension_install_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "suwayomi_extension_install_failed",
            format!("{err}"),
        ),
    }
}

// -----------------------------------------------------------------------------
// JS extension sources (QuickJS sandbox)
// -----------------------------------------------------------------------------

/// `GET /api/sources/js/repos`
pub async fn handle_list_js_repos(state: Arc<AppState>) -> Response<ServerBody> {
    let hub = state.sources.clone();
    match tokio::task::spawn_blocking(move || hub.list_js_repos()).await {
        Ok(repos) => ok_json(&serde_json::json!({ "repos": repos })),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "js_repos_error",
            format!("{err}"),
        ),
    }
}

/// `POST /api/sources/js/repos`
pub async fn handle_add_js_repo(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: UrlRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let url = body.url.trim().to_string();
    if url.is_empty() {
        return error_response(StatusCode::BAD_REQUEST, "missing_url", "js repo url is required");
    }
    let url = match validate_http_repo_url(&url) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let hub = state.sources.clone();
    let u = url.clone();
    let res = tokio::task::spawn_blocking(move || hub.install_js_repo(&u)).await;
    match res {
        Ok(Ok(entries)) => ok_json(&serde_json::json!({
            "ok": true,
            "repo_url": url,
            "entries": entries,
        })),
        Ok(Err(err)) => error_response(
            StatusCode::BAD_GATEWAY,
            "js_repo_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "js_repo_failed",
            format!("{err}"),
        ),
    }
}

/// `DELETE /api/sources/js/repos?url=...`
pub async fn handle_delete_js_repo(
    state: Arc<AppState>,
    query: Option<&str>,
) -> Response<ServerBody> {
    let url = match parse_repo_url_query(query) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let hub = state.sources.clone();
    let res = tokio::task::spawn_blocking(move || {
        let removed = hub.remove_js_repo(&url)?;
        let repos = hub.list_js_repos();
        Ok::<_, anyhow::Error>((removed, repos))
    })
    .await;
    match res {
        Ok(Ok((removed, repos))) => ok_json(&serde_json::json!({
            "ok": true,
            "removed": removed,
            "repos": repos,
        })),
        Ok(Err(err)) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "js_repo_delete_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "js_repo_delete_failed",
            format!("{err}"),
        ),
    }
}

/// `GET /api/sources/js/repos/entries?url=...`
pub async fn handle_get_js_repo_entries(
    state: Arc<AppState>,
    query: Option<&str>,
) -> Response<ServerBody> {
    let url = match parse_repo_url_query(query) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let hub = state.sources.clone();
    let url_for_call = url.clone();
    let res = tokio::task::spawn_blocking(move || hub.fetch_js_repo_index(&url_for_call)).await;
    match res {
        Ok(Ok(index)) => {
            let entries = index
                .get("entries")
                .or_else(|| index.get("sources"))
                .and_then(serde_json::Value::as_array)
                .cloned()
                .unwrap_or_default();
            ok_json(&serde_json::json!({
                "url": url,
                "entries": entries,
                "sources": entries,
            }))
        }
        Ok(Err(err)) => error_response(
            StatusCode::BAD_GATEWAY,
            "js_repo_entries_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "js_repo_entries_failed",
            format!("{err}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct ImportJsRequest {
    #[serde(default)]
    expected_source_id: Option<String>,
    #[serde(default)]
    create_only: bool,
    #[serde(default)]
    script: Option<String>,
    #[serde(default)]
    filename: Option<String>,
    #[serde(default)]
    filename_hint: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    path: Option<String>,
}

/// `POST /api/sources/js/import`
///
/// Accepts JSON `{ script, filename? }`, `{ path, filename? }`, `{ url }`,
/// or raw JS source upload (`?filename=foo.js`).
pub async fn handle_import_js(
    state: Arc<AppState>,
    req: Request<Incoming>,
    query: Option<&str>,
) -> Response<ServerBody> {
    let ct = req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let hub = state.sources.clone();

    if ct.starts_with("application/json") {
        let body: ImportJsRequest = match read_json_body(req).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
        let target = match create_only_target(body.expected_source_id, body.create_only, "js:") {
            Ok(v) => v,
            Err(resp) => return resp,
        };
        if let Some(script) = body.script.filter(|s| !s.trim().is_empty()) {
            let hint = body.filename.or(body.filename_hint);
            let res = tokio::task::spawn_blocking(move || {
                hub.import_js_source_checked(&script, hint.as_deref(), target.as_deref())
            })
            .await;
            return match res {
                Ok(Ok(source)) => ok_json(&serde_json::json!({ "ok": true, "source": source })),
                Ok(Err(err)) => error_response(
                    StatusCode::BAD_REQUEST,
                    "js_import_failed",
                    format!("{err:#}"),
                ),
                Err(err) => error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "js_import_failed",
                    format!("{err}"),
                ),
            };
        }
        if let Some(local_path) = body
            .path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(std::path::PathBuf::from)
        {
            let meta = match std::fs::metadata(&local_path) {
                Ok(m) if m.is_file() => m,
                Ok(_) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        "invalid_js_path",
                        format!("path is not a regular file: {}", local_path.display()),
                    );
                }
                Err(_) => {
                    return error_response(
                        StatusCode::NOT_FOUND,
                        "js_file_not_found",
                        format!("local JS file not found: {}", local_path.display()),
                    );
                }
            };
            if meta.len() == 0 {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "empty_script",
                    "local JS script is empty",
                );
            }
            if meta.len() > 8 * 1024 * 1024 {
                return error_response(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "script_too_large",
                    "local JS script exceeds 8 MiB limit",
                );
            }
            let hint = body.filename.or(body.filename_hint).or_else(|| {
                local_path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
            });
            let res = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
                let raw = std::fs::read(&local_path)?;
                let script = String::from_utf8(raw)
                    .map_err(|_| anyhow::anyhow!("JS script must be valid UTF-8"))?;
                if script.trim().is_empty() {
                    anyhow::bail!("JS script is empty");
                }
                hub.import_js_source_checked(&script, hint.as_deref(), target.as_deref())
            })
            .await;
            return match res {
                Ok(Ok(source)) => ok_json(&serde_json::json!({ "ok": true, "source": source })),
                Ok(Err(err)) => error_response(
                    StatusCode::BAD_REQUEST,
                    "js_import_failed",
                    format!("{err:#}"),
                ),
                Err(err) => error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "js_import_failed",
                    format!("{err}"),
                ),
            };
        }
        if let Some(url) = body.url.map(|u| u.trim().to_string()).filter(|u| !u.is_empty()) {
            let res = tokio::task::spawn_blocking(move || {
                hub.install_js_from_url_checked(&url, target.as_deref())
            })
            .await;
            return match res {
                Ok(Ok(source)) => ok_json(&serde_json::json!({ "ok": true, "source": source })),
                Ok(Err(err)) => error_response(
                    StatusCode::BAD_GATEWAY,
                    "js_install_failed",
                    format!("{err:#}"),
                ),
                Err(err) => error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "js_install_failed",
                    format!("{err}"),
                ),
            };
        }
        return error_response(
            StatusCode::BAD_REQUEST,
            "missing_js_payload",
            "provide either `script`, `path`, or `url`",
        );
    }

    // Raw text/javascript upload
    let qmap = parse_query(query);
    let hint = qmap.get("filename").cloned();
    let bytes = match read_body_limited(req, 8 * 1024 * 1024).await {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let Ok(script) = String::from_utf8(bytes.to_vec()) else {
        return error_response(StatusCode::BAD_REQUEST, "invalid_utf8", "JS script must be UTF-8");
    };
    if script.trim().is_empty() {
        return error_response(StatusCode::BAD_REQUEST, "empty_script", "JS script is empty");
    }
    let res = tokio::task::spawn_blocking(move || hub.import_js_source(&script, hint.as_deref()))
        .await;
    match res {
        Ok(Ok(source)) => ok_json(&serde_json::json!({ "ok": true, "source": source })),
        Ok(Err(err)) => error_response(
            StatusCode::BAD_REQUEST,
            "js_import_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "js_import_failed",
            format!("{err}"),
        ),
    }
}

// -----------------------------------------------------------------------------
// Unified browse, listings, filters, details, chapters, pages & image proxy
// -----------------------------------------------------------------------------

/// `GET /api/sources/:id/listings`
pub async fn handle_get_listings(state: Arc<AppState>, source_id: &str) -> Response<ServerBody> {
    let hub = state.sources.clone();
    let sid = source_id.to_string();
    let res = tokio::task::spawn_blocking(move || hub.get_listings(&sid)).await;
    match res {
        Ok(Ok(listings)) => ok_json(&serde_json::json!({
            "source_id": source_id,
            "listings": listings,
        })),
        Ok(Err(err)) => error_response(
            StatusCode::BAD_GATEWAY,
            "listings_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "listings_failed",
            format!("{err}"),
        ),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadingUpdate {
    version: i64,
    revision: u64,
    values: BTreeMap<String, serde_json::Value>,
}

pub async fn handle_reading_options(
    state: Arc<AppState>, id: &str, request: Option<Request<Incoming>>,
) -> Response<ServerBody> {
    use yejian_sources::unified::hub::ReadingOptionsError;
    let update: Option<ReadingUpdate> = match request {
        Some(req) => match read_json_body(req).await {
            Ok(body) => Some(body),
            Err(response) => return response,
        },
        None => None,
    };
    let hub = state.sources.clone();
    let id = id.to_string();
    let result = tokio::task::spawn_blocking(move || match update {
        Some(body) => hub.save_reading_options(&id, body.version, body.revision, body.values),
        None => hub.reading_options(&id),
    }).await;
    match result {
        Ok(Ok(settings)) => ok_json(&settings),
        Ok(Err(ReadingOptionsError::Missing)) => error_response(
            StatusCode::NOT_FOUND, "reading_options_missing", "未找到已安装的 Aidoku 来源",
        ),
        Ok(Err(ReadingOptionsError::Changed)) => error_response(
            StatusCode::CONFLICT, "reading_options_changed", "来源或设置已更新，请重新打开",
        ),
        Ok(Err(ReadingOptionsError::Invalid)) => error_response(
            StatusCode::BAD_REQUEST, "reading_options_invalid", "请按当前来源的选项选择",
        ),
        _ => error_response(
            StatusCode::INTERNAL_SERVER_ERROR, "reading_options_failed", "无法读写来源偏好",
        ),
    }
}

/// `GET /api/sources/:id/filters`
pub async fn handle_get_filters(state: Arc<AppState>, source_id: &str) -> Response<ServerBody> {
    let hub = state.sources.clone();
    let sid = source_id.to_string();
    let res = tokio::task::spawn_blocking(move || hub.filter_sheet(&sid)).await;
    match res {
        Ok(Ok((filters, controls, hides))) => ok_json(&serde_json::json!({
            "source_id": source_id, "filters": filters,
            "controls": controls, "hides_while_searching": hides,
        })),
        Ok(Err(err)) => error_response(
            StatusCode::BAD_GATEWAY,
            "filters_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "filters_failed",
            format!("{err}"),
        ),
    }
}

#[derive(Debug, Default, Deserialize)]
struct BrowseRequest {
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    listing_id: Option<String>,
    #[serde(default)]
    filters: serde_json::Value,
    #[serde(default = "default_page_one")]
    page: u32,
}

fn default_page_one() -> u32 {
    1
}

/// `POST /api/sources/:id/browse`
pub async fn handle_browse(
    state: Arc<AppState>,
    source_id: &str,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: BrowseRequest = match read_optional_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let hub = state.sources.clone();
    let sid = source_id.to_string();
    let page = body.page.max(1);
    let res = tokio::task::spawn_blocking(move || {
        hub.browse(
            &sid,
            body.query.as_deref(),
            body.listing_id.as_deref(),
            body.filters,
            page,
        )
    })
    .await;

    match res {
        Ok(Ok(manga_page)) => ok_json(&manga_page),
        Ok(Err(err)) => error_response(StatusCode::BAD_GATEWAY, "browse_failed", format!("{err:#}")),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "browse_failed",
            format!("{err}"),
        ),
    }
}

/// `GET /api/sources/:id/manga?key=` (also accepts `manga_key=` alias)
pub async fn handle_get_manga_details(
    state: Arc<AppState>,
    source_id: &str,
    query: Option<&str>,
) -> Response<ServerBody> {
    let qmap = parse_query(query);
    let Some(key) = qmap
        .get("key")
        .or_else(|| qmap.get("manga_key"))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    else {
        return error_response(StatusCode::BAD_REQUEST, "missing_key", "query param `key` (or `manga_key`) is required");
    };
    let hub = state.sources.clone();
    let sid = source_id.to_string();
    let res = tokio::task::spawn_blocking(move || hub.get_manga_details(&sid, &key)).await;
    match res {
        Ok(Ok(manga)) => ok_json(&manga),
        Ok(Err(err)) if err.is::<yejian_sources::unified::suwayomi::MangaIdentityMismatch>() => {
            error_response(
                StatusCode::BAD_GATEWAY,
                "manga_identity_mismatch",
                "来源返回的作品与所选作品不符",
            )
        }
        Ok(Err(err)) => error_response(
            StatusCode::BAD_GATEWAY,
            "manga_details_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "manga_details_failed",
            format!("{err}"),
        ),
    }
}

/// `GET /api/sources/:id/chapters?key=` (also accepts `manga_key=` alias)
pub async fn handle_get_chapters(
    state: Arc<AppState>,
    source_id: &str,
    query: Option<&str>,
) -> Response<ServerBody> {
    let qmap = parse_query(query);
    let Some(key) = qmap
        .get("key")
        .or_else(|| qmap.get("manga_key"))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    else {
        return error_response(StatusCode::BAD_REQUEST, "missing_key", "query param `key` (or `manga_key`) is required");
    };
    let hub = state.sources.clone();
    let sid = source_id.to_string();
    let key_clone = key.clone();
    // Opening an update checks the saved follow snapshot; a possibly partial
    // reply must not change its own selection revision or rewrite local hints.
    let reading = if qmap.get("from_updates").is_some_and(|v| v == "1") {
        None
    } else {
        super::reading_group::before_fetch(&state, source_id, &key)
    };
    let res = tokio::task::spawn_blocking(move || hub.get_chapters(&sid, &key_clone)).await;
    match res {
        Ok(Ok(chapters)) => {
            if super::reading_group::refresh(&state, reading, &chapters).is_err() {
                log::warn!("could not refresh local reading group");
            }
            let work_key = format!("{source_id}::{key}");
            let read_states = state
                .extra_db
                .list_chapter_read_states(&work_key)
                .unwrap_or_default();
            ok_json(&serde_json::json!({
                "source_id": source_id,
                "manga_key": key,
                "chapters": chapters,
                "read_states": read_states,
            }))
        }
        Ok(Err(err)) => error_response(
            StatusCode::BAD_GATEWAY,
            "chapters_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "chapters_failed",
            format!("{err}"),
        ),
    }
}

/// `GET /api/sources/:id/pages?manga_key=&chapter_key=`
pub async fn handle_get_pages(
    state: Arc<AppState>,
    source_id: &str,
    query: Option<&str>,
) -> Response<ServerBody> {
    let qmap = parse_query(query);
    let Some(manga_key) = qmap
        .get("manga_key")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "missing_manga_key",
            "query param `manga_key` is required",
        );
    };
    let Some(chapter_key) = qmap
        .get("chapter_key")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "missing_chapter_key",
            "query param `chapter_key` is required",
        );
    };
    let hub = state.sources.clone();
    let sid = source_id.to_string();
    let mk = manga_key.clone();
    let ck = chapter_key.clone();
    let res = tokio::task::spawn_blocking(move || hub.get_pages(&sid, &mk, &ck)).await;
    match res {
        Ok(Ok(pages)) => ok_json(&serde_json::json!({
            "source_id": source_id,
            "manga_key": manga_key,
            "chapter_key": chapter_key,
            "pages": pages,
        })),
        Ok(Err(err)) => error_response(StatusCode::BAD_GATEWAY, "pages_failed", format!("{err:#}")),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "pages_failed",
            format!("{err}"),
        ),
    }
}

/// `GET /api/sources/proxy-image?source_id=&url=&referer=`
///
/// Proxies remote source images while forwarding source-specific headers and the
/// shared Cookie JAR (never leaking raw remote credentials to the browser).
pub async fn handle_proxy_image(
    state: Arc<AppState>,
    query: Option<&str>,
    req_headers: &HeaderMap,
) -> Response<ServerBody> {
    let qmap = parse_query(query);
    let source_id = qmap
        .get("source_id")
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let Some(url) = qmap
        .get("url")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    else {
        return error_response(StatusCode::BAD_REQUEST, "missing_url", "query param `url` is required");
    };

    let temporary = yejian_sources::unified::UnifiedSourceHub::is_page_reference(&url);
    let page_image = source_id.starts_with("mihon:")
        && qmap.get("page_image").is_some_and(|v| v == "1");
    let etag = compute_etag(&[b"proxy-img", source_id.as_bytes(), url.as_bytes()]);
    if !temporary && if_none_match_matches(req_headers, &etag) {
        let mut resp = empty_response(StatusCode::NOT_MODIFIED);
        if let Ok(val) = HeaderValue::from_str(&etag) {
            resp.headers_mut().insert(header::ETAG, val);
        }
        return resp;
    }

    let mut headers_map = BTreeMap::new();
    if let Some(referer) = qmap.get("referer").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        headers_map.insert("Referer".to_string(), referer.to_string());
    }
    if let Some(raw_headers) = qmap.get("headers") {
        if let Ok(extra) = serde_json::from_str::<BTreeMap<String, String>>(raw_headers) {
            for (k, v) in extra {
                headers_map.insert(k, v);
            }
        }
    }

    let hub = state.sources.clone();
    let res = tokio::task::spawn_blocking(move || {
        if page_image {
            hub.fetch_page_image(&source_id, &url, &headers_map)
        } else {
            hub.fetch_image(&source_id, &url, &headers_map)
        }
    }).await;

    match res {
        Ok(Ok((bytes, mime))) => {
            let final_mime = if mime.trim().is_empty() || mime == "application/octet-stream" {
                detect_image_mime(&bytes).to_string()
            } else {
                mime
            };
            let mut resp = bytes_response(StatusCode::OK, &final_mime, bytes);
            if temporary {
                resp.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            } else {
                if let Ok(val) = HeaderValue::from_str(&etag) {
                    resp.headers_mut().insert(header::ETAG, val);
                }
                resp.headers_mut().insert(
                    header::CACHE_CONTROL,
                    HeaderValue::from_static("private, max-age=3600"),
                );
            }
            resp
        }
        Ok(Err(err)) => {
            let mut response = error_response(
                StatusCode::BAD_GATEWAY, "proxy_image_failed", format!("{err:#}"),
            );
            if temporary || page_image {
                response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                if let Some(hint) = page_failure_metric(&err) {
                    response.headers_mut().insert("server-timing", HeaderValue::from_static(hint));
                }
            }
            response
        }
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "proxy_image_failed",
            format!("{err}"),
        ),
    }
}

// Images do not expose JSON error bodies to <img>. Use a fixed same-origin
// Resource Timing signal instead of reissuing a failed (possibly POST) request.
fn page_failure_metric(error: &anyhow::Error) -> Option<&'static str> {
    let cause = error.downcast_ref::<yejian_sources::unified::SourceDiagnosis>()?;
    if cause.kind != "network" {
        return None;
    }
    Some(match cause.message.as_str() {
        "连接图片服务器超时" => "yejian-image;desc=connect_timeout",
        "图片服务器响应超时" => "yejian-image;desc=timeout",
        "图片传输中断" => "yejian-image;desc=interrupted",
        "无法连接图片服务器" => "yejian-image;desc=connect",
        _ => return None,
    })
}

// -----------------------------------------------------------------------------
// Concurrent global search & Cookie write-back
// -----------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct GlobalSearchRequest {
    #[serde(default)]
    independent: bool,
    #[serde(default)]
    generation: u64,
    query: String,
    #[serde(default)]
    source_ids: Option<Vec<String>>,
    #[serde(default = "default_search_concurrency")]
    max_concurrency: usize,
}

fn default_search_concurrency() -> usize {
    4
}

/// `POST /api/sources/search/global`
pub async fn handle_global_search(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: GlobalSearchRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let query = body.query.trim().to_string();
    if query.is_empty() {
        return error_response(StatusCode::BAD_REQUEST, "empty_query", "search query is required");
    }

    // A progressive query fans out one request per source. These siblings must
    // not cancel one another via the legacy whole-search generation guard.
    if body.independent {
        let Some([id]) = body.source_ids.as_deref() else {
            return error_response(StatusCode::BAD_REQUEST,"single_source","expected one source");
        };
        let hub = state.sources.clone();
        let Some(info) = hub.list_sources().into_iter().find(|s| s.enabled && s.id == *id) else {
            return error_response(StatusCode::NOT_FOUND,"source_unavailable","source not enabled");
        };
        return match tokio::task::spawn_blocking(move || {
            let result = hub.search_one_isolated(&info,&query);
            let groups = yejian_sources::dedup::group_and_rank_global_search(
                std::slice::from_ref(&result), &hub.build_dedup_rank_context());
            serde_json::json!({"results":[result],"dedup_groups":groups})
        }).await {
            Ok(report) => ok_json(&report),
            Err(err) => error_response(StatusCode::INTERNAL_SERVER_ERROR,"search_failed",err.to_string()),
        };
    }

    let generation = if body.generation == 0 {
        state.search_generation.fetch_add(1, Ordering::SeqCst) + 1
    } else {
        state.search_generation.fetch_max(body.generation, Ordering::SeqCst);
        body.generation
    };

    let hub = state.sources.clone();
    let max_conc = body.max_concurrency.clamp(1, 8);
    let source_ids = body.source_ids;
    let res = tokio::task::spawn_blocking(move || {
        hub.global_search(generation, &query, source_ids, max_conc)
    })
    .await;

    match res {
        Ok(report) => {
            let rank_ctx = state.sources.build_dedup_rank_context();
            let dedup_groups =
                yejian_sources::dedup::group_and_rank_global_search(&report.results, &rank_ctx);
            let duplicate_group_count = dedup_groups.iter().filter(|g| g.is_duplicate).count();
            ok_json(&serde_json::json!({
                "generation": report.generation,
                "query": report.query,
                "results": report.results,
                "dedup_groups": dedup_groups,
                "duplicate_group_count": duplicate_group_count,
                "rank_strategy": rank_ctx.strategy,
            }))
        }
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "global_search_failed",
            format!("{err}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct SetCookiesRequest {
    url: String,
    #[serde(default)]
    cookies: serde_json::Value,
    #[serde(default)]
    user_agent: Option<String>,
}

/// `POST /api/sources/cookies`
///
/// Receives cookies captured by iOS `WKWebView` Cloudflare/auth verification
/// and persists them into the shared HTTP Cookie JAR.
pub async fn handle_set_cookies(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: SetCookiesRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let url = body.url.trim().to_string();
    if url.is_empty() {
        return error_response(StatusCode::BAD_REQUEST, "missing_url", "url is required");
    }

    let pairs = parse_cookies_value(&body.cookies);
    if pairs.is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "empty_cookies",
            "at least one valid cookie pair is required",
        );
    }
    let count = pairs.len();
    let hub = state.sources.clone();
    let ua = body.user_agent;
    let res = tokio::task::spawn_blocking(move || hub.set_cookies(&url, &pairs, ua.as_deref())).await;
    match res {
        Ok(Ok(())) => ok_json(&serde_json::json!({
            "ok": true,
            "stored_cookies": count,
        })),
        Ok(Err(err)) => error_response(
            StatusCode::BAD_REQUEST,
            "cookies_save_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cookies_save_failed",
            format!("{err}"),
        ),
    }
}

// -----------------------------------------------------------------------------
// Lossless cross-source migration (preview & apply)
// -----------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct MigrationRequest {
    from_source_id: String,
    #[serde(default)]
    from_manga_key: String,
    to_source_id: String,
    #[serde(default)]
    to_manga_key: String,
    #[serde(default)]
    to_title: Option<String>,
    #[serde(default)]
    to_cover_url: Option<String>,
    #[serde(default)]
    old_chapters: Option<Vec<MigrationChapterInput>>,
    #[serde(default)]
    new_chapters: Option<Vec<UnifiedChapter>>,
    #[serde(default)]
    remove_old_follow: bool,
}

/// `POST /api/sources/migrate/preview`
pub async fn handle_migrate_preview(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: MigrationRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (old_chapters, new_chapters) = match resolve_migration_inputs(&state, &body).await {
        Ok(pair) => pair,
        Err(resp) => return resp,
    };

    match migrate_apply::preview(&state.extra_db, &body, &old_chapters, &new_chapters) {
        Ok(preview) => ok_json(&preview),
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "migration_read_failed",
            "无法核对原作的阅读位置，请重新预览。",
        ),
    }
}

mod migrate_apply;

/// `POST /api/sources/migrate/apply` — report only committed changes.
pub async fn handle_migrate_apply(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: MigrationRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if !migrate_apply::valid_works(&body) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_migration_work",
            "请核对原作品和目标作品的来源与标识，不能迁移到同一作品。",
        );
    }
    let (old, new) = match resolve_migration_inputs(&state, &body).await {
        Ok(pair) => pair,
        Err(resp) => return resp,
    };
    if !migrate_apply::valid_chapters(&old, &new) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_migration_chapters",
            "目标目录为空，或章节标识缺失、重复。请重新获取目录。",
        );
    }

    let db = state.extra_db.clone();
    let task = tokio::task::spawn_blocking(move || migrate_apply::apply(&db, &body, &old, &new));
    let result = match task.await {
        Ok(Ok(result)) => result,
        _ => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "migration_apply_failed",
                "未能保存换源记录，请重新预览后重试。",
            );
        }
    };
    state.sse.emit(
        "library_changed",
        serde_json::json!({
            "reason": "source_migrated",
            "from_source_id": result.preview.from_source_id,
            "to_source_id": result.preview.to_source_id,
            "migrated_chapters": result.migrated_chapters,
        }),
    );
    ok_json(&result)
}

async fn resolve_migration_inputs(
    state: &AppState,
    body: &MigrationRequest,
) -> Result<(Vec<MigrationChapterInput>, Vec<UnifiedChapter>), Response<ServerBody>> {
    let old_chapters = if let Some(explicit) = &body.old_chapters {
        explicit.clone()
    } else {
        collect_local_old_chapters(state, &body.from_source_id, &body.from_manga_key)
            .map_err(|_| {
                error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "migration_read_failed",
                    "无法读取原作品的阅读记录，请重试。",
                )
            })?
    };

    let new_chapters = if let Some(explicit) = &body.new_chapters {
        explicit.clone()
    } else {
        if body.to_source_id.trim().is_empty() || body.to_manga_key.trim().is_empty() {
            return Err(error_response(
                StatusCode::BAD_REQUEST,
                "missing_migration_target",
                "provide `new_chapters` or (`to_source_id` + `to_manga_key`)",
            ));
        }
        let hub = state.sources.clone();
        let to_sid = body.to_source_id.clone();
        let to_mkey = body.to_manga_key.clone();
        tokio::task::spawn_blocking(move || hub.get_chapters(&to_sid, &to_mkey))
            .await
            .map_err(|err| {
                error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "migration_fetch_failed",
                    format!("{err}"),
                )
            })?
            .map_err(|err| {
                error_response(
                    StatusCode::BAD_GATEWAY,
                    "migration_fetch_failed",
                    format!("{err:#}"),
                )
            })?
    };

    Ok((old_chapters, new_chapters))
}

fn collect_local_old_chapters(
    state: &AppState,
    from_source_id: &str,
    from_manga_key: &str,
) -> anyhow::Result<Vec<MigrationChapterInput>> {
    let work_key = format!("{from_source_id}::{from_manga_key}");
    let read_states: BTreeMap<String, ChapterReadState> = state
        .extra_db
        .list_chapter_read_states(&work_key)?
        .into_iter()
        .map(|s| (s.chapter_key.clone(), s))
        .collect();
    let extras = state.extra_db.list_all_book_extras()?;
    // Aliases identify a chapter, not the primary CBZ's progress.
    let primary = state.library.list_chapter_links()?;
    let secondary = state.library.list_chapter_aliases()?;

    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();

    for (link, alias) in primary.into_iter().map(|l| (l,false)).chain(secondary.into_iter().map(|l| (l,true))) {
        if link.metadata.source_id == from_source_id && link.metadata.manga_id == from_manga_key {
            let book = state.library.get_book(&link.book_id)?;
            let extra = if alias {None} else {extras.get(&link.book_id)};
            let rs = read_states.get(&link.metadata.chapter_id);

            let current_page = rs.map(|r| r.current_page).unwrap_or(if alias {0} else {book.current_page});
            let page_count = rs.map(|r| r.page_count).unwrap_or(book.page_count);
            let completed = rs
                .map(|r| r.completed)
                .or_else(|| extra.map(|e| e.completed))
                .unwrap_or(false);
            let explicitly_unread = rs
                .map(|r| r.explicitly_unread)
                .or_else(|| extra.map(|e| e.explicitly_unread))
                .unwrap_or(false);

            seen.insert(link.metadata.chapter_id.clone());
            out.push(MigrationChapterInput {
                chapter_id: link.metadata.chapter_id.clone(),
                title: link.metadata.chapter_title.clone(),
                chapter_number: link.metadata.chapter_number,
                volume_number: link.metadata.volume_number,
                current_page,
                page_count,
                completed,
                explicitly_unread,
            });
        }
    }

    for (ch_key, rs) in read_states {
        if seen.contains(&ch_key) {
            continue;
        }
        out.push(MigrationChapterInput {
            chapter_id: ch_key.clone(),
            title: ch_key,
            chapter_number: None,
            volume_number: None,
            current_page: rs.current_page,
            page_count: rs.page_count,
            completed: rs.completed,
            explicitly_unread: rs.explicitly_unread,
        });
    }

    Ok(out)
}

fn sanitize_suwayomi_server(s: &SuwayomiServerConfig) -> serde_json::Value {
    serde_json::json!({
        "id": s.id,
        "name": s.name,
        "base_url": s.base_url,
        "auth_mode": s.auth_mode,
        "username": s.username,
        "has_password": s.password.as_deref().is_some_and(|p| !p.is_empty()),
        "password_masked": s.password.as_deref().map(mask_secret).unwrap_or_default(),
        "has_token": s.token.as_deref().is_some_and(|t| !t.is_empty()),
        "token_masked": s.token.as_deref().map(mask_secret).unwrap_or_default(),
    })
}

fn parse_cookies_value(val: &serde_json::Value) -> Vec<(String, String)> {
    let mut out = Vec::new();
    match val {
        serde_json::Value::String(s) => {
            for part in s.split(';') {
                if let Some((k, v)) = part.split_once('=') {
                    let k = k.trim();
                    let v = v.trim();
                    if !k.is_empty() {
                        out.push((k.to_string(), v.to_string()));
                    }
                }
            }
        }
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                if let Some(sv) = v.as_str() {
                    if !k.trim().is_empty() {
                        out.push((k.trim().to_string(), sv.trim().to_string()));
                    }
                }
            }
        }
        serde_json::Value::Array(arr) => {
            for item in arr {
                if let Some(s) = item.as_str() {
                    if let Some((k, v)) = s.split_once('=') {
                        if !k.trim().is_empty() {
                            out.push((k.trim().to_string(), v.trim().to_string()));
                        }
                    }
                } else if let Some(pair) = item.as_array() {
                    if pair.len() >= 2 {
                        if let (Some(k), Some(v)) = (pair[0].as_str(), pair[1].as_str()) {
                            if !k.trim().is_empty() {
                                out.push((k.trim().to_string(), v.trim().to_string()));
                            }
                        }
                    }
                } else if let Some(obj) = item.as_object() {
                    let name = obj
                        .get("name")
                        .or_else(|| obj.get("key"))
                        .and_then(|v| v.as_str());
                    let value = obj.get("value").and_then(|v| v.as_str());
                    if let (Some(k), Some(v)) = (name, value) {
                        if !k.trim().is_empty() {
                            out.push((k.trim().to_string(), v.trim().to_string()));
                        }
                    }
                }
            }
        }
        _ => {}
    }
    out
}

// -----------------------------------------------------------------------------
// v7.1 Split Proxy Routing, Auto-CF Solver & Source Aggregation Ranking Center
// -----------------------------------------------------------------------------

fn sanitize_network_config(cfg: &yejian_sources::network::NetworkConfig) -> serde_json::Value {
    let proxies: Vec<serde_json::Value> = cfg
        .proxies
        .iter()
        .map(|p| {
            serde_json::json!({
                "id": p.id,
                "name": p.name,
                "url": p.url,
                "username": p.username,
                "password_masked": p.password.as_deref().map(mask_secret).unwrap_or_default(),
                "has_auth": p.password.as_deref().is_some_and(|s| !s.is_empty()),
                "enabled": p.enabled,
            })
        })
        .collect();

    serde_json::json!({
        "default_mode": cfg.default_mode,
        "default_proxy_id": cfg.default_proxy_id,
        "auto_fallback_timeout_ms": cfg.auto_fallback_timeout_ms,
        "proxies": proxies,
        "source_routes": cfg.source_routes,
        "domain_rules": cfg.domain_rules,
        "cf_solver": cfg.cf_solver,
        "rank_strategy": cfg.rank_strategy,
        "source_priorities": cfg.source_priorities,
    })
}

/// `GET / PUT /api/sources/network`
pub async fn handle_network_config(
    state: Arc<AppState>,
    method: &http::Method,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    if *method == http::Method::GET {
        let cfg = state.sources.get_network_config();
        let runtime = state.sources.get_network_runtime_status();
        return ok_json(&serde_json::json!({
            "config": sanitize_network_config(&cfg),
            "runtime": runtime,
            "checks": state.sources.source_check_snapshot(),
        }));
    }

    if *method != http::Method::PUT && *method != http::Method::POST {
        return error_response(
            StatusCode::METHOD_NOT_ALLOWED,
            "method_not_allowed",
            "expected GET, PUT, or POST",
        );
    }

    let incoming: yejian_sources::network::NetworkConfig = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    let hub = state.sources.clone();
    let res = tokio::task::spawn_blocking(move || {
        let existing = hub.get_network_config();
        let mut merged = incoming;
        // Preserve existing proxy passwords if omitted or masked (E06).
        for p in &mut merged.proxies {
            let keep_old = match p.password.as_deref().map(str::trim) {
                Some(pw) if !pw.is_empty() && !pw.contains('•') => false,
                _ => true,
            };
            if keep_old {
                p.password = existing
                    .proxies
                    .iter()
                    .find(|old| old.id == p.id)
                    .and_then(|old| old.password.clone());
            }
        }
        hub.update_network_config(merged)
    })
    .await;

    match res {
        Ok(Ok(saved)) => {
            let runtime = state.sources.get_network_runtime_status();
            ok_json(&serde_json::json!({
                "ok": true,
                "config": sanitize_network_config(&saved),
                "runtime": runtime,
                "checks": state.sources.source_check_snapshot(),
            }))
        }
        Ok(Err(err)) => error_response(
            StatusCode::BAD_REQUEST,
            "network_config_save_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "network_config_save_failed",
            format!("{err}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct TestProxyRequest {
    #[serde(default)]
    proxy_id: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    password: Option<String>,
    #[serde(default)]
    probe_url: Option<String>,
}

/// `POST /api/sources/network/test-proxy`
pub async fn handle_test_proxy(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: TestProxyRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let hub = state.sources.clone();
    let res = tokio::task::spawn_blocking(move || {
        let cfg = hub.get_network_config();
        let profile = if let Some(pid) = body.proxy_id.as_deref().filter(|s| !s.trim().is_empty())
        {
            cfg.proxies
                .into_iter()
                .find(|p| p.id == pid)
                .ok_or_else(|| format!("proxy '{pid}' not found"))?
        } else {
            let url = body
                .url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "provide `proxy_id` or `url`".to_string())?;
            yejian_sources::network::ProxyProfile {
                id: "adhoc".into(),
                name: "Ad-hoc".into(),
                url: url.to_string(),
                username: body.username,
                password: body.password,
                enabled: true,
            }
        };
        Ok::<serde_json::Value, String>(yejian_sources::network::test_proxy_profile(
            &profile,
            body.probe_url.as_deref(),
        ))
    })
    .await;

    match res {
        Ok(Ok(report)) => ok_json(&report),
        Ok(Err(msg)) => error_response(StatusCode::BAD_REQUEST, "proxy_test_invalid", msg),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "proxy_test_failed",
            format!("{err}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct TestCfSolverRequest {
    #[serde(default)]
    solver_url: Option<String>,
}

/// `POST /api/sources/network/test-cf-solver`
pub async fn handle_test_cf_solver(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: TestCfSolverRequest = match read_optional_json_body(req).await {
        Ok(Some(v)) => v,
        Ok(None) => TestCfSolverRequest { solver_url: None },
        Err(resp) => return resp,
    };
    let url = body
        .solver_url
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| state.sources.get_network_config().cf_solver.solver_url);
    if url.is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "missing_solver_url",
            "provide `solver_url` (e.g. http://127.0.0.1:8191/v1)",
        );
    }
    let res = tokio::task::spawn_blocking(move || {
        yejian_sources::network::test_cf_solver_endpoint(&url)
    })
    .await;
    match res {
        Ok(report) => ok_json(&report),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cf_solver_test_failed",
            format!("{err}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct ClearNetworkCacheRequest {
    #[serde(default)]
    scope: String, // "routes" | "cf" | "all"
    #[serde(default)]
    host: Option<String>,
}

/// `POST /api/sources/network/clear-cache`
pub async fn handle_clear_network_cache(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: ClearNetworkCacheRequest = match read_optional_json_body(req).await {
        Ok(Some(v)) => v,
        Ok(None) => ClearNetworkCacheRequest {
            scope: "all".into(),
            host: None,
        },
        Err(resp) => return resp,
    };
    match body.scope.trim().to_ascii_lowercase().as_str() {
        "routes" => yejian_sources::network::clear_auto_route_cache(),
        "cf" => yejian_sources::network::clear_cf_host(body.host.as_deref()),
        _ => {
            yejian_sources::network::clear_auto_route_cache();
            yejian_sources::network::clear_cf_host(body.host.as_deref());
        }
    }
    ok_json(&serde_json::json!({
        "ok": true,
        "runtime": state.sources.get_network_runtime_status(),
    }))
}

#[derive(Default, Deserialize)]
struct CheckRequest {
    source_id: Option<String>,
    query: Option<String>,
}

#[derive(Deserialize)]
struct AutoCheckRequest { enabled: bool }

pub async fn handle_auto_check(state: Arc<AppState>, req: Request<Incoming>) -> Response<ServerBody> {
    let body = match read_json_body::<AutoCheckRequest>(req).await {
        Ok(v) => v,
        Err(response) => return response,
    };
    let hub = state.sources.clone();
    match tokio::task::spawn_blocking(move || hub.set_auto_check_sources(body.enabled)).await {
        Ok(Ok(())) => ok_json(&serde_json::json!({"enabled":body.enabled})),
        _ => error_response(StatusCode::INTERNAL_SERVER_ERROR,"auto_check_failed","未能保存定期检查设置"),
    }
}

/// Empty POST retains the existing whole-library check. A query is never persisted.
pub async fn handle_benchmark_sources(state: Arc<AppState>, req: Request<Incoming>) -> Response<ServerBody> {
    let body = match read_optional_json_body::<CheckRequest>(req).await {
        Ok(body) => body,
        Err(response) => return response,
    };
    if body.query.as_ref().is_some_and(|q| q.chars().count() > 80) || body.source_id.as_ref().is_some_and(|s| s.trim().is_empty()) {
        return error_response(StatusCode::BAD_REQUEST, "invalid_check", "来源不能为空，搜索词最多 80 个字");
    }
    let hub = state.sources.clone();
    let res = tokio::task::spawn_blocking(move || hub.check_sources(body.source_id.as_deref(),body.query.as_deref(),false)).await;
    match res {
        Ok(None) => error_response(StatusCode::CONFLICT, "check_running", "已有检查在进行，稍后可查看结果"),
        Ok(Some(results)) => ok_json(&serde_json::json!({
            "checks": state.sources.source_check_snapshot(),
            "ok": true,
            "results": results,
            "runtime": state.sources.get_network_runtime_status(),
        })),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "benchmark_failed",
            format!("{err}"),
        ),
    }
}
