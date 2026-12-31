//! System, health, storage breakdown, cache cleaning, app settings,
//! backup/restore, and tracker configuration routes.

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use http::{Method, Request, Response, StatusCode};
use hyper::body::Incoming;
use serde::Deserialize;
use zip::ZipArchive;

use crate::extra_db::{AppSettings, TrackerMapping, TrackerProviderConfig, TrackersConfig};
use crate::http_util::{
    MAX_UPLOAD_BODY_BYTES, ServerBody, dir_size_bytes, disk_free_bytes, error_response, now_millis,
    ok_json, read_body_limited, read_json_body, read_optional_json_body,
};
use crate::state::AppState;

/// `GET /api/health`
///
/// Unauthenticated callers receive a redacted basic probe (no local filesystem paths).
/// Authenticated callers receive full diagnostic metadata.
pub async fn handle_health(state: Arc<AppState>, authorized: bool) -> Response<ServerBody> {
    let book_count = state
        .library
        .list_books("")
        .map(|v| v.len())
        .unwrap_or(0);
    let source_count = state.sources.list_sources().len();
    let translator_ready = state.translator.is_ready();
    let free_bytes = disk_free_bytes(&state.data_dir);
    let data_dir_str = if authorized {
        state.data_dir.to_string_lossy().into_owned()
    } else {
        String::new()
    };

    ok_json(&serde_json::json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "data_dir": data_dir_str,
        "lan_mode": state.lan_mode,
        "disk_free_bytes": free_bytes,
        "book_count": book_count,
        "source_count": source_count,
        "translator_ready": translator_ready,
        "sse_clients": state.sse.subscriber_count(),
        "incognito": state.incognito.load(std::sync::atomic::Ordering::Relaxed),
        "safe_recovery_ok": true,
    }))
}

#[derive(Debug, Deserialize)]
struct IncognitoPayload {
    #[serde(default)]
    incognito: Option<bool>,
    #[serde(default)]
    enabled: Option<bool>,
}

/// `GET / POST / PUT /api/system/incognito`
///
/// Global incognito mode: when active, reading progress, history timestamps,
/// and chapter read-state mutations are skipped server-side without affecting
/// existing progress or bookmarks.
pub async fn handle_incognito(
    state: Arc<AppState>,
    method: &Method,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    use std::sync::atomic::Ordering;

    if *method == Method::GET {
        return ok_json(&serde_json::json!({
            "incognito": state.incognito.load(Ordering::Relaxed),
        }));
    }
    if *method != Method::POST && *method != Method::PUT {
        return error_response(
            StatusCode::METHOD_NOT_ALLOWED,
            "method_not_allowed",
            "expected GET, POST, or PUT",
        );
    }

    let payload: IncognitoPayload = match read_optional_json_body(req).await {
        Ok(Some(v)) => v,
        Ok(None) => IncognitoPayload {
            incognito: Some(!state.incognito.load(Ordering::Relaxed)),
            enabled: None,
        },
        Err(resp) => return resp,
    };

    let next = payload
        .incognito
        .or(payload.enabled)
        .unwrap_or_else(|| !state.incognito.load(Ordering::Relaxed));
    state.incognito.store(next, Ordering::Relaxed);
    state.sse.emit(
        "incognito_changed",
        serde_json::json!({ "incognito": next }),
    );

    ok_json(&serde_json::json!({
        "ok": true,
        "incognito": next,
    }))
}

/// `GET /api/storage/breakdown`
///
/// Strictly separates original archives, covers, offline downloads, cleanable caches,
/// and the translation SQLite database (prevents E14 ambiguous storage accounting).
pub async fn handle_storage_breakdown(state: Arc<AppState>) -> Response<ServerBody> {
    let data_dir = state.data_dir.clone();
    let trans_db = state.translator.db_path();

    let result = tokio::task::spawn_blocking(move || {
        let archives_bytes = dir_size_bytes(&data_dir.join("archives"));
        let covers_bytes = dir_size_bytes(&data_dir.join("covers"));
        let downloads_bytes = dir_size_bytes(&data_dir.join("downloads"));
        let cache_bytes = dir_size_bytes(&data_dir.join("cache"));
        let translation_db_bytes = sqlite_family_bytes(&trans_db);
        let metadata_db_bytes = sqlite_family_bytes(&data_dir.join("library.sqlite3"))
            .saturating_add(sqlite_family_bytes(&data_dir.join("yejian_v6.sqlite3")));
        let total_bytes = archives_bytes
            .saturating_add(covers_bytes)
            .saturating_add(downloads_bytes)
            .saturating_add(cache_bytes)
            .saturating_add(translation_db_bytes);

        serde_json::json!({
            "archives_bytes": archives_bytes,
            "covers_bytes": covers_bytes,
            "downloads_bytes": downloads_bytes,
            "cache_bytes": cache_bytes,
            "translation_db_bytes": translation_db_bytes,
            "metadata_db_bytes": metadata_db_bytes,
            "total_bytes": total_bytes,
            "disk_free_bytes": disk_free_bytes(&data_dir),
        })
    })
    .await;

    match result {
        Ok(val) => ok_json(&val),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "storage_error",
            format!("failed to inspect storage breakdown: {err}"),
        ),
    }
}

/// `POST /api/storage/clean-cache`
///
/// Safely removes only ephemeral files under `data_dir/cache/` (thumbnails, temp uploads,
/// preview scratch). Never touches `archives/`, `covers/`, `downloads/`, or SQLite DBs.
pub async fn handle_clean_cache(state: Arc<AppState>) -> Response<ServerBody> {
    let cache_dir = state.data_dir.join("cache");
    let res = tokio::task::spawn_blocking(move || clean_directory_contents(&cache_dir)).await;
    match res {
        Ok(Ok((freed_bytes, cleaned_items))) => ok_json(&serde_json::json!({
            "freed_bytes": freed_bytes,
            "cleaned_items": cleaned_items,
        })),
        Ok(Err(err)) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "clean_cache_failed",
            format!("failed to clean cache: {err}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "clean_cache_failed",
            format!("cache cleaner panicked: {err}"),
        ),
    }
}

/// `GET / PUT /api/settings/app`
pub async fn handle_app_settings(
    state: Arc<AppState>,
    method: &Method,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    if *method == Method::GET {
        return match state.extra_db.get_app_settings() {
            Ok(settings) => ok_json(&settings),
            Err(err) => error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "settings_read_error",
                format!("{err}"),
            ),
        };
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

    let mut current = state.extra_db.get_app_settings().unwrap_or_default();
    if let Some(obj) = patch.as_object() {
        if let Some(theme) = obj.get("theme").and_then(|v| v.as_str()) {
            if matches!(theme, "pure_white" | "warm_paper" | "soft_gray" | "oled_black") {
                current.theme = theme.to_string();
            } else {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_theme",
                    format!("unsupported theme: {theme}"),
                );
            }
        }
        if let Some(night) = obj.get("night_mode_override").and_then(|v| v.as_bool()) {
            current.night_mode_override = night;
        }
        if let Some(hours) = obj.get("auto_update_interval_hours").and_then(|v| v.as_u64()) {
            current.auto_update_interval_hours = (hours as u32).min(168);
        }
        if let Some(mode) = obj.get("default_translate_mode").and_then(|v| v.as_str()) {
            if matches!(mode, "original" | "translated" | "bilingual") {
                current.default_translate_mode = mode.to_string();
            }
        }
        if let Some(v) = obj.get("keep_screen_awake").and_then(|v| v.as_bool()) {
            current.keep_screen_awake = v;
        }
        if let Some(v) = obj.get("show_page_number").and_then(|v| v.as_bool()) {
            current.show_page_number = v;
        }
        if let Some(v) = obj.get("wifi_only_download").and_then(|v| v.as_bool()) {
            current.wifi_only_download = v;
        }
        if let Some(v) = obj.get("max_concurrent_downloads").and_then(|v| v.as_u64()) {
            current.max_concurrent_downloads = (v as usize).clamp(1, 6);
        }
        if let Some(v) = obj.get("library_view").and_then(|v| v.as_str()) {
            if matches!(v, "grid" | "list") {
                current.library_view = v.to_string();
            }
        }
        if let Some(v) = obj.get("library_sort").and_then(|v| v.as_str()) {
            if matches!(v, "recent" | "updated" | "title" | "unread" | "favorite") {
                current.library_sort = v.to_string();
            }
        }
    } else if let Ok(full) = serde_json::from_value::<AppSettings>(patch) {
        current = full;
    }

    if let Err(err) = state.extra_db.save_app_settings(&current) {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "settings_save_error",
            format!("{err}"),
        );
    }
    ok_json(&current)
}

#[derive(Debug, Default, Deserialize)]
struct BackupExportRequest {
    path: Option<String>,
    #[serde(default)]
    include_reading: bool,
    #[serde(default)]
    excluded_book_ids: Vec<String>,
}

/// `POST /api/backup/export`
pub async fn handle_backup_export(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: BackupExportRequest = match read_optional_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    let target_path = match body
        .path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(custom) => PathBuf::from(custom),
        None => {
            let backups_dir = state.data_dir.join("backups");
            let ts = chrono::Utc::now().format("%Y%m%d-%H%M%S");
            let nonce = rand::random::<u16>();
            backups_dir.join(format!("yejian-backup-{ts}-{nonce:04x}.zip"))
        }
    };

    let lib = Arc::clone(&state.library);
    let out_path = target_path.clone();
    let extra = Arc::clone(&state.extra_db);
    let res = tokio::task::spawn_blocking(move || {
        crate::portable::export(&lib, &extra, &out_path, body.include_reading, body.excluded_book_ids)
    }).await;

    match res {
        Ok(Ok((report, reading))) => {
            let size_bytes = std::fs::metadata(&report.path).map(|m| m.len()).unwrap_or(0);
            let file_name = report
                .path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            ok_json(&serde_json::json!({
                "path": report.path,
                "file_name": file_name,
                "size_bytes": size_bytes,
                "books_exported": report.books_exported,
                "skipped": report.skipped,
                "is_complete": report.is_complete() && reading.as_ref().is_none_or(|r| r.skipped == 0),
                "reading": reading,
            }))
        }
        Ok(Err(err)) => error_response(
            StatusCode::BAD_REQUEST,
            "backup_export_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "backup_export_failed",
            format!("{err}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct BackupPathRequest {
    path: String,
}

/// `POST /api/backup/preview`
///
/// Accepts either JSON `{ "path": "..." }` or raw binary backup file upload.
pub async fn handle_backup_preview(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let (backup_path, temp_file) = match extract_backup_input(&state, req).await {
        Ok(pair) => pair,
        Err(resp) => return resp,
    };

    let inspect_path = backup_path.clone();
    let extra = Arc::clone(&state.extra_db);
    let res = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        let reading = crate::portable::load(&inspect_path)?;
        let mut preview = inspect_backup_file(&inspect_path)?;
        preview["reading"] = serde_json::to_value(reading.map(|r| r.merge(&extra, false)).transpose()?)?;
        Ok(preview)
    }).await;

    let response = match res {
        Ok(Ok(mut val)) => {
            if let Some(tmp) = &temp_file {
                if let Some(obj) = val.as_object_mut() {
                    obj.insert(
                        "staged_path".to_string(),
                        serde_json::Value::String(tmp.to_string_lossy().into_owned()),
                    );
                }
            }
            ok_json(&val)
        }
        Ok(Err(err)) => {
            if let Some(tmp) = &temp_file {
                let _ = std::fs::remove_file(tmp);
            }
            error_response(
                StatusCode::BAD_REQUEST,
                "backup_preview_failed",
                format!("{err:#}"),
            )
        }
        Err(err) => {
            if let Some(tmp) = &temp_file {
                let _ = std::fs::remove_file(tmp);
            }
            error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "backup_preview_failed",
                format!("{err}"),
            )
        }
    };
    response
}

/// `POST /api/backup/restore`
///
/// Accepts either JSON `{ "path": "..." }` (including a `staged_path` from preview)
/// or raw binary backup file upload.
pub async fn handle_backup_restore(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let (backup_path, temp_file) = match extract_backup_input(&state, req).await {
        Ok(pair) => pair,
        Err(resp) => return resp,
    };

    let lib = Arc::clone(&state.library);
    let restore_path = backup_path.clone();
    let extra = Arc::clone(&state.extra_db);
    let res = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        // Validate the entire extension before the first core write. The native
        // importer has its own partial-success report, independent of this tx.
        let reading = crate::portable::load(&restore_path)?;
        let summary = lib.restore(&restore_path)?;
        let mut response = serde_json::to_value(&summary)?;
        match reading.map(|r| r.merge(&extra, true)).transpose() {
            Ok(counts) => response["reading"] = serde_json::to_value(counts)?,
            Err(_) => {
                response["reading"] = serde_json::Value::Null;
                response["reading_error"] = serde_json::json!("阅读记录事务未写入，请检查存储空间后重试。");
            }
        }
        Ok((summary, response))
    }).await;

    if let Some(tmp) = temp_file {
        let _ = std::fs::remove_file(tmp);
    }

    match res {
        Ok(Ok((summary, response))) => {
            state.sse.emit(
                "library_changed",
                serde_json::json!({
                    "reason": "backup_restored",
                    "imported": summary.imported_count(),
                    "updated": summary.updated_count(),
                }),
            );
            ok_json(&response)
        }
        Ok(Err(err)) => error_response(
            StatusCode::BAD_REQUEST,
            "backup_restore_failed",
            format!("{err:#}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "backup_restore_failed",
            format!("{err}"),
        ),
    }
}

/// `GET / PUT /api/trackers`
pub async fn handle_trackers(
    state: Arc<AppState>,
    method: &Method,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    if *method == Method::GET {
        return match state.extra_db.get_trackers_config() {
            Ok(cfg) => ok_json(&cfg.to_sanitized_json()),
            Err(err) => error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "trackers_read_error",
                format!("{err}"),
            ),
        };
    }

    if *method != Method::PUT && *method != Method::PATCH {
        return error_response(
            StatusCode::METHOD_NOT_ALLOWED,
            "method_not_allowed",
            "expected GET or PUT",
        );
    }

    let payload: serde_json::Value = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    let mut cfg: TrackersConfig = state.extra_db.get_trackers_config().unwrap_or_default();
    if let Some(obj) = payload.as_object() {
        if let Some(ani) = obj.get("anilist") {
            merge_tracker_provider(&mut cfg.anilist, ani);
        }
        if let Some(kit) = obj.get("kitsu") {
            merge_tracker_provider(&mut cfg.kitsu, kit);
        }
        if let Some(mappings_val) = obj.get("mappings") {
            if let Ok(mappings) = serde_json::from_value::<Vec<TrackerMapping>>(mappings_val.clone())
            {
                cfg.mappings = mappings;
            }
        }
    }

    if let Err(err) = state.extra_db.save_trackers_config(&cfg) {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "trackers_save_error",
            format!("{err}"),
        );
    }

    ok_json(&cfg.to_sanitized_json())
}

fn merge_tracker_provider(dst: &mut TrackerProviderConfig, patch: &serde_json::Value) {
    let Some(obj) = patch.as_object() else {
        return;
    };
    if let Some(v) = obj.get("enabled").and_then(|v| v.as_bool()) {
        dst.enabled = v;
    }
    if let Some(v) = obj.get("username").and_then(|v| v.as_str()) {
        dst.username = v.trim().to_string();
    }
    if let Some(v) = obj.get("access_token").and_then(|v| v.as_str()) {
        let trimmed = v.trim();
        // Preserve existing token if caller sends empty or masked placeholder (E06).
        if !trimmed.is_empty() && !trimmed.contains('•') {
            dst.access_token = trimmed.to_string();
        }
    }
    if obj
        .get("clear_token")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        dst.access_token.clear();
    }
    if let Some(v) = obj.get("auto_sync").and_then(|v| v.as_bool()) {
        dst.auto_sync = v;
    }
    if let Some(v) = obj.get("skip_decimal_extras").and_then(|v| v.as_bool()) {
        dst.skip_decimal_extras = v;
    }
}

async fn extract_backup_input(
    state: &AppState,
    req: Request<Incoming>,
) -> Result<(PathBuf, Option<PathBuf>), Response<ServerBody>> {
    let content_type = req
        .headers()
        .get(http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    if content_type.starts_with("application/json") {
        let body: BackupPathRequest = read_json_body(req).await?;
        let trimmed = body.path.trim();
        if trimmed.is_empty() {
            return Err(error_response(
                StatusCode::BAD_REQUEST,
                "invalid_path",
                "backup path is required",
            ));
        }
        return Ok((PathBuf::from(trimmed), None));
    }

    let bytes = read_body_limited(req, MAX_UPLOAD_BODY_BYTES).await?;
    if bytes.is_empty() {
        return Err(error_response(
            StatusCode::BAD_REQUEST,
            "empty_body",
            "backup file body is empty",
        ));
    }
    let stage_dir = state.data_dir.join("cache").join("backup-stage");
    std::fs::create_dir_all(&stage_dir).map_err(|err| {
        error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "stage_dir_error",
            format!("failed to create backup staging dir: {err}"),
        )
    })?;
    let ext = if bytes.len() >= 2 && bytes[0] == b'P' && bytes[1] == b'K' {
        "zip"
    } else {
        "json"
    };
    let tmp = stage_dir.join(format!("upload-{}-{:08x}.{ext}", now_millis(), rand::random::<u32>()));
    std::fs::write(&tmp, &bytes).map_err(|err| {
        error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "stage_write_error",
            format!("failed to store uploaded backup: {err}"),
        )
    })?;
    Ok((tmp.clone(), Some(tmp)))
}

fn inspect_backup_file(path: &Path) -> anyhow::Result<serde_json::Value> {
    let mut file = File::open(path)?;
    let mut magic = [0u8; 4];
    let n = file.read(&mut magic)?;
    drop(file);

    if n >= 2 && magic[0] == b'P' && magic[1] == b'K' {
        let file = File::open(path)?;
        let mut archive = ZipArchive::new(file)?;
        if archive.index_for_name("manifest.json").is_some() {
            let raw = crate::portable::read_limited(archive.by_name("manifest.json")?, 64 * 1024 * 1024)?;
            let manifest: serde_json::Value = serde_json::from_slice(&raw)?;
            anyhow::ensure!(manifest["format"] == "yejian-library-backup" && manifest["version"] == 1
                && manifest["books"].is_array(), "不支持的书库备份格式或版本");
            let books = manifest
                .get("books")
                .and_then(|v| v.as_array())
                .map(Vec::as_slice)
                .unwrap_or_default();
            let sample_book_details: Vec<serde_json::Value> = books
                .iter()
                .take(50)
                .map(|b| {
                    serde_json::json!({
                        "id": b.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                        "title": b.get("title").and_then(|v| v.as_str()).unwrap_or(""),
                        "page_count": b.get("page_count").and_then(|v| v.as_u64()).unwrap_or(0),
                        "current_page": b.get("current_page").and_then(|v| v.as_u64()).unwrap_or(0),
                        "category": b.get("category").and_then(|v| v.as_str()).unwrap_or(""),
                    })
                })
                .collect();
            let sample_books: Vec<String> = books
                .iter()
                .take(50)
                .filter_map(|b| {
                    let title = b
                        .get("title")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    let id = b
                        .get("id")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    title.or(id).map(str::to_string)
                })
                .collect();
            let settings_count = manifest
                .get("settings")
                .and_then(|v| v.as_object())
                .map(|o| o.len())
                .unwrap_or(0);
            let links_count: usize = ["links", "chapter_aliases"].iter()
                .filter_map(|name| manifest.get(*name)?.as_array().map(Vec::len)).sum();
            return Ok(serde_json::json!({
                "valid": true,
                "source": "native",
                "format": manifest.get("format").and_then(|v| v.as_str()).unwrap_or("unknown"),
                "version": manifest.get("version").and_then(|v| v.as_u64()).unwrap_or(0),
                "created_at": manifest.get("created_at").and_then(|v| v.as_i64()),
                "book_count": books.len(),
                "settings_count": settings_count,
                "links_count": links_count,
                "sample_books": sample_books,
                "sample_book_details": sample_book_details,
                "warnings": [],
            }));
        }

        let names: Vec<String> = archive.file_names().map(str::to_string).collect();
        let has_legacy = names
            .iter()
            .any(|name| name.to_ascii_lowercase().ends_with(".backup.db") || name.to_ascii_lowercase().ends_with(".json"));
        if has_legacy {
            return Ok(serde_json::json!({
                "valid": true,
                "source": "legacy_mangayomi",
                "book_count": 0,
                "settings_count": 0,
                "links_count": 0,
                "sample_books": [],
                "sample_book_details": [],
                "warnings": ["检测到旧版 Mangayomi ZIP 备份：本机缺失的本地文件会自动跳过并保留原始记录。"],
            }));
        }
        anyhow::bail!("unsupported ZIP backup: missing manifest.json");
    }

    let raw = crate::portable::read_limited(File::open(path)?, 64 * 1024 * 1024)?;
    let parsed: serde_json::Value = serde_json::from_slice(&raw)?;
    let manga_arr = parsed.get("manga").and_then(|v| v.as_array());
    let manga_count = manga_arr.map(|a| a.len()).unwrap_or(0);
    let legacy_samples: Vec<String> = manga_arr
        .map(|arr| {
            arr.iter()
                .take(50)
                .filter_map(|m| {
                    m.get("name")
                        .or_else(|| m.get("title"))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(serde_json::json!({
        "valid": true,
        "source": "legacy_mangayomi",
        "book_count": manga_count,
        "settings_count": 0,
        "links_count": 0,
        "sample_books": legacy_samples,
        "sample_book_details": [],
        "warnings": ["旧版 Mangayomi JSON 备份不包含原图文件，仅迁移可访问的本地卷与阅读记录。"],
    }))
}

fn sqlite_family_bytes(db_path: &Path) -> u64 {
    let mut total = dir_size_bytes(db_path);
    let base = db_path.to_string_lossy();
    for suffix in ["-wal", "-shm"] {
        let sidecar = PathBuf::from(format!("{base}{suffix}"));
        total = total.saturating_add(dir_size_bytes(&sidecar));
    }
    total
}

fn clean_directory_contents(dir: &Path) -> anyhow::Result<(u64, usize)> {
    if !dir.exists() {
        return Ok((0, 0));
    }
    let mut freed = 0u64;
    let mut items = 0usize;
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let size = dir_size_bytes(&path);
        let removed = if path.is_dir() {
            std::fs::remove_dir_all(&path).is_ok()
        } else {
            std::fs::remove_file(&path).is_ok()
        };
        if removed {
            freed = freed.saturating_add(size);
            items += 1;
        }
    }
    Ok((freed, items))
}
