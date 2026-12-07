//! End-to-end integration tests for `yejian-server` (HTTP + SSE + C-ABI).
//!
//! Spins up real temporary data/UI directories on ephemeral loopback ports and exercises
//! authentication, static WebUI hosting, library import/trash/backup, reader streams &
//! 4-tier prefs, storage breakdown, SSE streaming, multimodal VLM translation (via mock
//! OpenAI server), download queue operations, and the iOS C-ABI entrypoint.

use std::convert::Infallible;
use std::ffi::{CStr, CString};
use std::fs::File;
use std::io::{Cursor, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::time::Duration;

use bytes::Bytes;
use http::{Response, StatusCode, header};
use http_body_util::{BodyExt, Full};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use image::{ImageFormat, ImageReader, Rgb, RgbImage};
use reqwest::Client;
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use yejian_server::{
    RunningServer, ServerConfig, start_server, yejian_v6_free_string, yejian_v6_start_server,
    yejian_v6_stop_server,
};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

fn http_client() -> Client {
    Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(15))
        .build()
        .expect("build reqwest client")
}

async fn start_test_server(
    data_dir: PathBuf,
    ui_dir: PathBuf,
    seed_demo: bool,
) -> RunningServer {
    start_server(ServerConfig {
        data_dir,
        ui_dir,
        host: IpAddr::V4(Ipv4Addr::LOCALHOST),
        port: 0,
        token_override: None,
        seed_demo,
    })
    .await
    .expect("start yejian-server")
}

fn make_png_bytes(width: u32, height: u32, color: [u8; 3]) -> Vec<u8> {
    let img = RgbImage::from_pixel(width, height, Rgb(color));
    let mut cur = Cursor::new(Vec::new());
    img.write_to(&mut cur, ImageFormat::Png)
        .expect("encode png");
    cur.into_inner()
}

fn create_test_cbz(path: &Path, page_count: usize) {
    let file = File::create(path).expect("create test cbz");
    let mut writer = ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    for idx in 0..page_count {
        let png = make_png_bytes(
            640,
            900,
            [
                (40 + idx * 35) as u8,
                (120 + idx * 20) as u8,
                (200u8).saturating_sub((idx * 25) as u8),
            ],
        );
        writer
            .start_file(format!("{:03}.png", idx + 1), opts)
            .expect("start cbz entry");
        writer.write_all(&png).expect("write cbz entry");
    }
    writer.finish().expect("finish cbz");
}

async fn json_of(resp: reqwest::Response) -> Value {
    let status = resp.status();
    let bytes = resp.bytes().await.expect("read response body");
    serde_json::from_slice(&bytes).unwrap_or_else(|err| {
        panic!(
            "expected JSON body (status {status}): {err}; raw={}",
            String::from_utf8_lossy(&bytes)
        )
    })
}

async fn get_json(client: &Client, url: &str, token: &str) -> (StatusCode, Value) {
    let resp = client
        .get(url)
        .header("X-Yejian-Token", token)
        .send()
        .await
        .expect("GET request");
    let status = resp.status();
    let val = json_of(resp).await;
    (status, val)
}

async fn send_json(
    client: &Client,
    method: reqwest::Method,
    url: &str,
    token: &str,
    payload: &Value,
) -> (StatusCode, Value) {
    let body = serde_json::to_vec(payload).expect("serialize json payload");
    let resp = client
        .request(method, url)
        .header("X-Yejian-Token", token)
        .header("Content-Type", "application/json")
        .body(body)
        .send()
        .await
        .expect("JSON request");
    let status = resp.status();
    let val = json_of(resp).await;
    (status, val)
}

// =============================================================================
// 1. Auth Middleware & Static WebUI Security
// =============================================================================

#[tokio::test]
async fn auth_and_static_serving() {
    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let ui_dir = tmp.path().join("web-ui");
    std::fs::create_dir_all(&ui_dir).expect("mkdir ui");
    std::fs::write(ui_dir.join("index.html"), "<!doctype html><html><body>Yejian UI</body></html>")
        .expect("write index.html");
    std::fs::write(ui_dir.join("app.js"), "console.log('yejian');").expect("write app.js");
    std::fs::write(tmp.path().join("secret.txt"), "TOP_SECRET_DO_NOT_LEAK")
        .expect("write outside secret");

    let server = start_test_server(data_dir, ui_dir, false).await;
    let client = http_client();
    let base = server.base_url();

    // Public redacted health probe works without token and hides data_dir.
    let resp = client
        .get(format!("{base}/api/health"))
        .send()
        .await
        .expect("public health");
    assert_eq!(resp.status(), StatusCode::OK);
    let pub_health = json_of(resp).await;
    assert_eq!(pub_health["ok"], true);
    assert_eq!(pub_health["data_dir"], "");

    // Authenticated health probe reveals data_dir.
    let (st, auth_health) = get_json(&client, &format!("{base}/api/health"), &server.token).await;
    assert_eq!(st, StatusCode::OK);
    assert!(!auth_health["data_dir"].as_str().unwrap_or("").is_empty());

    // Unauthenticated API call is strictly rejected with 401.
    let unauth = client
        .get(format!("{base}/api/library"))
        .send()
        .await
        .expect("unauth library");
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    // Bearer auth succeeds.
    let bearer_resp = client
        .get(format!("{base}/api/library"))
        .header("Authorization", format!("Bearer {}", server.token))
        .send()
        .await
        .expect("bearer auth");
    assert_eq!(bearer_resp.status(), StatusCode::OK);

    // Query token auth succeeds.
    let query_resp = client
        .get(format!("{base}/api/library?token={}", server.token))
        .send()
        .await
        .expect("query auth");
    assert_eq!(query_resp.status(), StatusCode::OK);

    // Visiting `/` with `?token=` issues HttpOnly; SameSite=Strict cookie.
    let entry = client
        .get(format!("{base}/?token={}", server.token))
        .send()
        .await
        .expect("entry with token");
    assert_eq!(entry.status(), StatusCode::OK);
    let set_cookie = entry
        .headers()
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .expect("Set-Cookie header present");
    assert!(set_cookie.contains(&format!("yejian_token={}", server.token)));
    assert!(set_cookie.contains("HttpOnly"));
    assert!(set_cookie.contains("SameSite=Strict"));

    // Cookie alone authenticates API calls.
    let cookie_resp = client
        .get(format!("{base}/api/library"))
        .header(header::COOKIE, format!("yejian_token={}", server.token))
        .send()
        .await
        .expect("cookie auth");
    assert_eq!(cookie_resp.status(), StatusCode::OK);

    // Static asset serves correct MIME + ETag + 304 Not Modified.
    let js_resp = client
        .get(format!("{base}/app.js"))
        .send()
        .await
        .expect("get app.js");
    assert_eq!(js_resp.status(), StatusCode::OK);
    assert!(
        js_resp
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .contains("javascript")
    );
    let etag = js_resp
        .headers()
        .get(header::ETAG)
        .and_then(|v| v.to_str().ok())
        .expect("ETag header")
        .to_string();

    let js_304 = client
        .get(format!("{base}/app.js"))
        .header(header::IF_NONE_MATCH, etag)
        .send()
        .await
        .expect("get app.js 304");
    assert_eq!(js_304.status(), StatusCode::NOT_MODIFIED);

    // SPA fallback returns index.html for client-side routes.
    let spa_resp = client
        .get(format!("{base}/reader/demo-book"))
        .send()
        .await
        .expect("spa fallback");
    assert_eq!(spa_resp.status(), StatusCode::OK);
    let spa_text = spa_resp.text().await.expect("spa body");
    assert!(spa_text.contains("Yejian UI"));

    // Directory traversal attempts via raw async TCP (bypassing reqwest/url client-side
    // dot-segment normalization) must be actively blocked with 403/400 and never leak files.
    for raw_target in ["/%2e%2e/secret.txt", "/../secret.txt", "/..%5csecret.txt"] {
        let mut stream = TcpStream::connect(server.addr)
            .await
            .expect("connect raw traversal");
        let req_raw = format!(
            "GET {raw_target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
        );
        stream
            .write_all(req_raw.as_bytes())
            .await
            .expect("write raw traversal");
        let mut resp_bytes = Vec::new();
        tokio::time::timeout(Duration::from_secs(3), stream.read_to_end(&mut resp_bytes))
            .await
            .expect("raw traversal read timeout")
            .expect("read raw traversal");
        let resp_text = String::from_utf8_lossy(&resp_bytes);
        assert!(
            resp_text.starts_with("HTTP/1.1 403") || resp_text.starts_with("HTTP/1.1 400"),
            "unexpected traversal response for {raw_target}: {resp_text}"
        );
        assert!(!resp_text.contains("TOP_SECRET_DO_NOT_LEAK"));
    }

    server.shutdown().await;
}

// =============================================================================
// 2. Library Batch Import (E02 Isolation), Binary Upload, Trash/Restore & Backup
// =============================================================================

#[tokio::test]
async fn library_import_crud_trash_and_backup() {
    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let ui_dir = tmp.path().join("ui");
    let staging = tmp.path().join("staging");
    std::fs::create_dir_all(&staging).expect("mkdir staging");

    let good_cbz = staging.join("GoodVolume.cbz");
    create_test_cbz(&good_cbz, 4);
    let bad_cbz = staging.join("CorruptVolume.cbz");
    std::fs::write(&bad_cbz, b"not a valid zip archive at all").expect("write corrupt cbz");

    let server = start_test_server(data_dir, ui_dir, false).await;
    let client = http_client();
    let base = server.base_url();

    // JSON batch import: one broken file must NOT block valid file (E02).
    let (st, import_res) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/library/import"),
        &server.token,
        &json!({
            "paths": [
                good_cbz.to_string_lossy(),
                bad_cbz.to_string_lossy()
            ],
            "category": "测试书架"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(import_res["imported"].as_array().unwrap().len(), 1);
    assert_eq!(import_res["failed"].as_array().unwrap().len(), 1);
    let book_id = import_res["imported"][0]["id"]
        .as_str()
        .expect("imported book id")
        .to_string();
    assert_eq!(import_res["imported"][0]["category"], "测试书架");

    // Raw binary CBZ upload import (distinct archive content so SHA-256 dedup creates a 2nd book).
    let upload_cbz = staging.join("UploadedVol.cbz");
    create_test_cbz(&upload_cbz, 3);
    let raw_bytes = std::fs::read(&upload_cbz).expect("read upload cbz bytes");
    let upload_resp = client
        .post(format!(
            "{base}/api/library/import?filename=UploadedVol.cbz&category=%E6%8B%96%E6%8B%BD"
        ))
        .header("X-Yejian-Token", &server.token)
        .header("Content-Type", "application/octet-stream")
        .body(raw_bytes)
        .send()
        .await
        .expect("binary upload");
    assert_eq!(upload_resp.status(), StatusCode::OK);
    let upload_json = json_of(upload_resp).await;
    assert_eq!(upload_json["imported"].as_array().unwrap().len(), 1);
    let uploaded_book_id = upload_json["imported"][0]["id"]
        .as_str()
        .expect("uploaded book id")
        .to_string();
    assert_ne!(uploaded_book_id, book_id);

    // Patch book metadata & verify independent read/unread flags (E04/E07).
    let (st, patched) = send_json(
        &client,
        reqwest::Method::PATCH,
        &format!("{base}/api/library/{book_id}"),
        &server.token,
        &json!({
            "title": "重命名后的漫画",
            "favorite": true,
            "mark_read": true
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(patched["book"]["title"], "重命名后的漫画");
    assert_eq!(patched["book"]["favorite"], true);
    assert_eq!(patched["book"]["completed"], true);
    assert_eq!(patched["book"]["explicitly_unread"], false);

    let (st, unread_patched) = send_json(
        &client,
        reqwest::Method::PATCH,
        &format!("{base}/api/library/{book_id}"),
        &server.token,
        &json!({ "mark_unread": true }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(unread_patched["book"]["completed"], false);
    assert_eq!(unread_patched["book"]["explicitly_unread"], true);

    // Soft delete -> appears only in trash -> restore -> visible again.
    let del_resp = client
        .delete(format!("{base}/api/library/{book_id}"))
        .header("X-Yejian-Token", &server.token)
        .send()
        .await
        .expect("soft delete");
    assert_eq!(del_resp.status(), StatusCode::OK);

    let (_, shelf_after_del) = get_json(&client, &format!("{base}/api/library"), &server.token).await;
    assert_eq!(shelf_after_del["trash_count"], 1);
    assert!(
        !shelf_after_del["books"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["id"] == book_id)
    );

    let (_, trash_list) = get_json(
        &client,
        &format!("{base}/api/library?trash_only=1"),
        &server.token,
    )
    .await;
    assert_eq!(trash_list["books"].as_array().unwrap().len(), 1);
    assert_eq!(trash_list["books"][0]["id"], book_id);
    assert_eq!(trash_list["books"][0]["removed"], true);

    let restore_resp = client
        .post(format!("{base}/api/library/{book_id}/restore"))
        .header("X-Yejian-Token", &server.token)
        .send()
        .await
        .expect("restore book");
    assert_eq!(restore_resp.status(), StatusCode::OK);

    let (_, shelf_restored) = get_json(&client, &format!("{base}/api/library"), &server.token).await;
    assert_eq!(shelf_restored["trash_count"], 0);
    assert!(
        shelf_restored["books"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["id"] == book_id)
    );

    // Export backup, preview it, and restore into a brand new server instance.
    let (st, export_res) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/backup/export"),
        &server.token,
        &json!({}),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let backup_path = export_res["path"].as_str().expect("backup path").to_string();
    assert!(Path::new(&backup_path).exists());
    assert!(export_res["books_exported"].as_u64().unwrap() >= 2);

    let (st, preview_res) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/backup/preview"),
        &server.token,
        &json!({ "path": backup_path }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(preview_res["valid"], true);
    assert_eq!(preview_res["source"], "native");
    assert!(preview_res["book_count"].as_u64().unwrap() >= 2);
    let sample_books = preview_res["sample_books"]
        .as_array()
        .expect("sample_books array");
    assert!(!sample_books.is_empty());
    assert!(
        sample_books.iter().all(|v| v.is_string()),
        "sample_books entries must be title strings, got: {sample_books:?}"
    );
    assert!(
        preview_res["sample_book_details"]
            .as_array()
            .is_some_and(|arr| !arr.is_empty()),
        "sample_book_details should preserve structured metadata"
    );

    // Restore into fresh second server.
    let second_tmp = TempDir::new().expect("second tempdir");
    let server2 = start_test_server(
        second_tmp.path().join("data"),
        second_tmp.path().join("ui"),
        false,
    )
    .await;
    let base2 = server2.base_url();
    let (st, restore_summary) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base2}/api/backup/restore"),
        &server2.token,
        &json!({ "path": backup_path }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(restore_summary["imported"].as_array().unwrap().len() >= 2);

    // Permanent delete removes book completely.
    let perm_resp = client
        .delete(format!("{base}/api/library/{book_id}/permanent"))
        .header("X-Yejian-Token", &server.token)
        .send()
        .await
        .expect("permanent delete");
    assert_eq!(perm_resp.status(), StatusCode::OK);

    let (st_gone, _) = get_json(
        &client,
        &format!("{base}/api/library/{book_id}"),
        &server.token,
    )
    .await;
    assert_eq!(st_gone, StatusCode::NOT_FOUND);

    server2.shutdown().await;
    server.shutdown().await;
}

// =============================================================================
// 3. Reader Pages, ETag 304, Thumbnail `max_w`, Progress, 4-Tier Prefs & Bookmarks
// =============================================================================

#[tokio::test]
async fn reader_pages_etag_progress_prefs_and_bookmarks() {
    let tmp = TempDir::new().expect("tempdir");
    let server = start_test_server(
        tmp.path().join("data"),
        tmp.path().join("ui"),
        true, // Exercises `--seed-demo` procedural 3-book generation
    )
    .await;
    let client = http_client();
    let base = server.base_url();

    let (st, lib) = get_json(&client, &format!("{base}/api/library"), &server.token).await;
    assert_eq!(st, StatusCode::OK);
    let books = lib["books"].as_array().expect("books array");
    assert_eq!(books.len(), 3, "seed_demo should generate 3 demo books");
    let book_id = books[0]["id"].as_str().expect("book_id").to_string();

    // Pages list.
    let (st, pages) = get_json(
        &client,
        &format!("{base}/api/reader/{book_id}/pages"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let page_count = pages["page_count"].as_u64().unwrap();
    assert!(page_count >= 4);

    // Binary page stream + ETag + 304.
    let page_resp = client
        .get(format!("{base}/api/reader/page/{book_id}/0"))
        .header("X-Yejian-Token", &server.token)
        .send()
        .await
        .expect("get page 0");
    assert_eq!(page_resp.status(), StatusCode::OK);
    assert_eq!(
        page_resp
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("image/png")
    );
    let etag = page_resp
        .headers()
        .get(header::ETAG)
        .and_then(|v| v.to_str().ok())
        .expect("page ETag")
        .to_string();
    let raw_page = page_resp.bytes().await.expect("page bytes");
    assert!(raw_page.len() > 100);

    let page_304 = client
        .get(format!("{base}/api/reader/page/{book_id}/0"))
        .header("X-Yejian-Token", &server.token)
        .header(header::IF_NONE_MATCH, etag)
        .send()
        .await
        .expect("get page 0 with ETag");
    assert_eq!(page_304.status(), StatusCode::NOT_MODIFIED);

    // Thumbnail `?max_w=240` resizes cleanly to JPEG width <= 240.
    let thumb_resp = client
        .get(format!("{base}/api/reader/page/{book_id}/0?max_w=240"))
        .header("X-Yejian-Token", &server.token)
        .send()
        .await
        .expect("get thumbnail");
    assert_eq!(thumb_resp.status(), StatusCode::OK);
    assert_eq!(
        thumb_resp
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("image/jpeg")
    );
    let thumb_bytes = thumb_resp.bytes().await.expect("thumb bytes");
    let thumb_img = ImageReader::new(Cursor::new(&thumb_bytes))
        .with_guessed_format()
        .expect("guess format")
        .decode()
        .expect("decode thumb");
    assert!(thumb_img.width() <= 240);

    // Cover endpoint works.
    let cover_resp = client
        .get(format!("{base}/api/reader/cover/{book_id}"))
        .header("X-Yejian-Token", &server.token)
        .send()
        .await
        .expect("get cover");
    assert_eq!(cover_resp.status(), StatusCode::OK);

    // Save progress (normal vs private/incognito).
    let (st, prog) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/reader/{book_id}/progress"),
        &server.token,
        &json!({
            "page": 2,
            "page_fraction": 0.45,
            "private": false
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(prog["current_page"], 2);
    assert_eq!(prog["completed"], false);

    // Incognito save must NOT mutate persisted page.
    let (st, priv_prog) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/reader/{book_id}/progress"),
        &server.token,
        &json!({
            "page": 4,
            "private": true
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(priv_prog["private"], true);

    let (_, book_detail) = get_json(
        &client,
        &format!("{base}/api/library/{book_id}"),
        &server.token,
    )
    .await;
    assert_eq!(book_detail["book"]["current_page"], 2);
    let first_chapter = &book_detail["chapters"][0];
    assert_eq!(first_chapter["id"], book_id);
    assert_eq!(first_chapter["local"], true);
    assert!(first_chapter["updated_at"].is_i64());

    // 4-tier reader preference inheritance (preset -> user_default -> source -> book).
    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/reader/prefs"),
        &server.token,
        &json!({
            "scope": "user_default",
            "patch": { "webtoon_padding_px": 16 }
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/reader/prefs"),
        &server.token,
        &json!({
            "scope": "source",
            "scope_id": "src_demo",
            "patch": { "reading_mode": "paged_ltr" }
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/reader/prefs"),
        &server.token,
        &json!({
            "scope": "book",
            "scope_id": book_id,
            "patch": { "fit_mode": "width" }
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, resolved) = get_json(
        &client,
        &format!("{base}/api/reader/prefs?book_id={book_id}&source_id=src_demo"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(resolved["effective"]["webtoon_padding_px"], 16);
    assert_eq!(resolved["effective"]["reading_mode"], "paged_ltr");
    assert_eq!(resolved["effective"]["fit_mode"], "width");
    assert_eq!(
        resolved["explanations"]["webtoon_padding_px"]["source_layer"],
        "user_default"
    );
    assert_eq!(
        resolved["explanations"]["reading_mode"]["source_layer"],
        "source"
    );
    assert_eq!(resolved["explanations"]["fit_mode"]["source_layer"], "book");
    assert_eq!(
        resolved["explanations"]["background"]["source_layer"],
        "preset"
    );

    // Reset book override -> `fit_mode` reverts to preset.
    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/reader/prefs"),
        &server.token,
        &json!({
            "scope": "book",
            "scope_id": book_id,
            "reset": true
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (_, resolved_after_reset) = get_json(
        &client,
        &format!("{base}/api/reader/prefs?book_id={book_id}&source_id=src_demo"),
        &server.token,
    )
    .await;
    assert_eq!(
        resolved_after_reset["explanations"]["fit_mode"]["source_layer"],
        "preset"
    );

    // Bookmarks CRUD.
    let (st, bm_created) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/reader/bookmarks"),
        &server.token,
        &json!({
            "book_id": book_id,
            "page": 2,
            "note": "名场面分镜"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let bm_id = bm_created["bookmark"]["id"]
        .as_str()
        .expect("bookmark id")
        .to_string();

    let (_, bm_list) = get_json(
        &client,
        &format!("{base}/api/reader/bookmarks?book_id={book_id}"),
        &server.token,
    )
    .await;
    assert_eq!(bm_list["bookmarks"].as_array().unwrap().len(), 1);
    assert_eq!(bm_list["bookmarks"][0]["note"], "名场面分镜");

    let bm_del = client
        .delete(format!("{base}/api/reader/bookmarks/{bm_id}"))
        .header("X-Yejian-Token", &server.token)
        .send()
        .await
        .expect("delete bookmark");
    assert_eq!(bm_del.status(), StatusCode::OK);

    let (_, bm_after) = get_json(
        &client,
        &format!("{base}/api/reader/bookmarks?book_id={book_id}"),
        &server.token,
    )
    .await;
    assert_eq!(bm_after["bookmarks"].as_array().unwrap().len(), 0);

    server.shutdown().await;
}

// =============================================================================
// 4. Storage Breakdown (E14), Clean Cache, App Settings (E22), Trackers & Live SSE
// =============================================================================

#[tokio::test]
async fn system_storage_settings_trackers_and_sse() {
    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let server = start_test_server(data_dir.clone(), tmp.path().join("ui"), true).await;
    let client = http_client();
    let base = server.base_url();

    // Create an ephemeral cache file and verify storage breakdown separates it from archives.
    let cache_dir = data_dir.join("cache");
    std::fs::create_dir_all(&cache_dir).expect("mkdir cache");
    std::fs::write(cache_dir.join("ephemeral_thumb.tmp"), vec![0xAB; 4096]).expect("write cache");

    let (st, before) = get_json(
        &client,
        &format!("{base}/api/storage/breakdown"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let archives_before = before["archives_bytes"].as_u64().unwrap();
    assert!(archives_before > 0);
    assert!(before["cache_bytes"].as_u64().unwrap() >= 4096);

    let (st, cleaned) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/storage/clean-cache"),
        &server.token,
        &json!({}),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(cleaned["freed_bytes"].as_u64().unwrap() >= 4096);

    let (_, after) = get_json(
        &client,
        &format!("{base}/api/storage/breakdown"),
        &server.token,
    )
    .await;
    assert_eq!(after["archives_bytes"].as_u64().unwrap(), archives_before);
    assert_eq!(after["cache_bytes"].as_u64().unwrap(), 0);

    // App settings: day theme and temporary night_mode_override are cleanly separated (E22).
    let (st, settings) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/settings/app"),
        &server.token,
        &json!({
            "theme": "warm_paper",
            "night_mode_override": true
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(settings["theme"], "warm_paper");
    assert_eq!(settings["night_mode_override"], true);

    // Trackers mask secrets on GET and preserve saved secrets when masked placeholders return.
    let (st, trackers_saved) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/trackers"),
        &server.token,
        &json!({
            "anilist": {
                "enabled": true,
                "username": "reader_a",
                "access_token": "anilist-super-secret-token-98765"
            }
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(trackers_saved["anilist"]["has_token"], true);
    let masked = trackers_saved["anilist"]["access_token_masked"]
        .as_str()
        .expect("masked token")
        .to_string();
    assert!(!masked.contains("super-secret"));

    // Sending back the masked token must NOT corrupt or wipe the stored token.
    let (st, trackers_re) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/trackers"),
        &server.token,
        &json!({
            "anilist": {
                "enabled": true,
                "username": "reader_b",
                "access_token": masked
            }
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(trackers_re["anilist"]["username"], "reader_b");
    assert_eq!(trackers_re["anilist"]["has_token"], true);

    // Live SSE event stream: receives initial `connected` frame + emitted live event.
    let mut sse_resp = client
        .get(format!("{base}/api/events"))
        .header("X-Yejian-Token", &server.token)
        .send()
        .await
        .expect("open SSE stream");
    assert_eq!(sse_resp.status(), StatusCode::OK);
    assert!(
        sse_resp
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .contains("text/event-stream")
    );

    let first_chunk = tokio::time::timeout(Duration::from_secs(3), sse_resp.chunk())
        .await
        .expect("SSE connected timeout")
        .expect("SSE chunk error")
        .expect("SSE chunk present");
    let first_str = String::from_utf8_lossy(&first_chunk);
    assert!(
        first_str.contains("event: connected"),
        "expected connected SSE frame, got: {first_str}"
    );

    server.state.sse.emit(
        "library_changed",
        json!({ "reason": "integration_test", "count": 1 }),
    );
    let second_chunk = tokio::time::timeout(Duration::from_secs(3), sse_resp.chunk())
        .await
        .expect("SSE live event timeout")
        .expect("SSE live chunk error")
        .expect("SSE live chunk present");
    let second_str = String::from_utf8_lossy(&second_chunk);
    assert!(
        second_str.contains("event: library_changed") && second_str.contains("integration_test"),
        "expected library_changed SSE frame, got: {second_str}"
    );

    drop(sse_resp);
    server.shutdown().await;
}

// =============================================================================
// 5. Translator Routes End-to-End with Local Mock OpenAI VLM Server
// =============================================================================

async fn start_mock_openai_server() -> (SocketAddr, oneshot::Sender<()>) {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock VLM");
    let addr = listener.local_addr().expect("mock VLM addr");
    let (stop_tx, mut stop_rx) = oneshot::channel::<()>();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut stop_rx => break,
                accepted = listener.accept() => {
                    let Ok((stream, _)) = accepted else { break };
                    tokio::spawn(async move {
                        let io = TokioIo::new(stream);
                        let svc = service_fn(|req: http::Request<hyper::body::Incoming>| async move {
                            let body_bytes = req
                                .into_body()
                                .collect()
                                .await
                                .map(|c| c.to_bytes())
                                .unwrap_or_default();
                            let body_str = String::from_utf8_lossy(&body_bytes);
                            let content = if body_str.contains("Reply with OK") {
                                "OK".to_string()
                            } else {
                                json!({
                                    "page_summary": "少年在天台抬头望向星空。",
                                    "bubbles": [
                                        {
                                            "id": "b1",
                                            "box_2d": [100, 120, 260, 420],
                                            "kind": "dialogue",
                                            "direction": "vertical",
                                            "original": "行こう！",
                                            "translated": "我们出发吧！",
                                            "bg_color": "#FFFFFF",
                                            "text_color": "#111111",
                                            "confidence": 0.96
                                        }
                                    ],
                                    "new_glossary": [
                                        {
                                            "source": "アキラ",
                                            "target": "明",
                                            "note": "主角名"
                                        }
                                    ]
                                })
                                .to_string()
                            };
                            let resp_json = json!({
                                "id": "chatcmpl-mock-1",
                                "choices": [
                                    {
                                        "index": 0,
                                        "message": {
                                            "role": "assistant",
                                            "content": content
                                        }
                                    }
                                ],
                                "usage": {
                                    "prompt_tokens": 120,
                                    "completion_tokens": 60
                                }
                            });
                            let bytes = serde_json::to_vec(&resp_json).unwrap();
                            Ok::<_, Infallible>(
                                Response::builder()
                                    .status(StatusCode::OK)
                                    .header(header::CONTENT_TYPE, "application/json")
                                    .body(Full::new(Bytes::from(bytes)))
                                    .unwrap(),
                            )
                        });
                        let _ = http1::Builder::new().serve_connection(io, svc).await;
                    });
                }
            }
        }
    });

    (addr, stop_tx)
}

#[tokio::test]
async fn translate_routes_end_to_end_with_mock_vlm() {
    let (mock_addr, mock_stop) = start_mock_openai_server().await;
    let tmp = TempDir::new().expect("tempdir");
    let server = start_test_server(tmp.path().join("data"), tmp.path().join("ui"), true).await;
    let client = http_client();
    let base = server.base_url();

    let (_, lib) = get_json(&client, &format!("{base}/api/library"), &server.token).await;
    let book_id = lib["books"][0]["id"].as_str().expect("book_id").to_string();

    // Save OpenAI-compatible translator config pointing to local mock server.
    let (st, cfg_saved) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/config"),
        &server.token,
        &json!({
            "enabled": true,
            "provider": "open_ai_compatible",
            "base_url": format!("http://{mock_addr}/v1"),
            "api_key": "sk-mock-secret-key-998877",
            "model": "gpt-4o-mini",
            "target_lang": "zh-CN"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cfg_saved["ready"], true);
    assert_eq!(cfg_saved["has_api_key"], true);
    assert_eq!(cfg_saved["api_key"], "");
    assert!(!cfg_saved["api_key_masked"].as_str().unwrap().contains("mock-secret"));

    // Probe connection against mock server.
    let (st, probe) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/test"),
        &server.token,
        &json!({}),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(probe["ok"], true);

    // Translate page 0 -> fresh call, then repeat -> cache hit.
    let (st, tr1) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/page"),
        &server.token,
        &json!({
            "work_id": book_id,
            "book_id": book_id,
            "page_index": 0
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(tr1["from_cache"], false);
    assert_eq!(tr1["bubbles"].as_array().unwrap().len(), 1);
    assert_eq!(tr1["bubbles"][0]["translated"], "我们出发吧！");
    let page_hash = tr1["page_hash"].as_str().expect("page_hash").to_string();

    let (st, tr2) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/page"),
        &server.token,
        &json!({
            "work_id": book_id,
            "book_id": book_id,
            "page_index": 0
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(tr2["from_cache"], true);

    // Cache GET route.
    let (st, cached) = get_json(
        &client,
        &format!("{base}/api/translate/cache/{page_hash}"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cached["page_hash"], page_hash);

    // Manual bubble edit sets `user_edited = true`.
    let (st, edited) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/bubble/{page_hash}/b1"),
        &server.token,
        &json!({
            "translated": "咱们走吧！",
            "notes": "人工润色"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(edited["bubbles"][0]["translated"], "咱们走吧！");
    assert_eq!(edited["bubbles"][0]["user_edited"], true);

    // Glossary GET/PUT round-trip.
    let (st, gloss_saved) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/glossary/{book_id}"),
        &server.token,
        &json!({
            "entries": [
                { "source": "アキラ", "target": "阿明", "note": "锁定译名", "locked": true }
            ]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(gloss_saved["entries"].as_array().unwrap().len(), 1);

    let (st, gloss_got) = get_json(
        &client,
        &format!("{base}/api/translate/glossary/{book_id}"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(gloss_got["entries"][0]["target"], "阿明");
    assert_eq!(gloss_got["entries"][0]["locked"], true);

    // Stats & cache clear.
    let (st, stats) = get_json(
        &client,
        &format!("{base}/api/translate/stats"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(stats["cached_pages"].as_u64().unwrap() >= 1);
    assert!(stats["edited_bubbles"].as_u64().unwrap() >= 1);

    let (st, cleared) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/cache/clear"),
        &server.token,
        &json!({}),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(cleared["cleared_pages"].as_u64().unwrap() >= 1);

    let _ = mock_stop.send(());
    server.shutdown().await;
}

// =============================================================================
// 6. Sources, Downloads Queue & Updates Smoke Tests
// =============================================================================

#[tokio::test]
async fn sources_downloads_and_updates_routes() {
    let tmp = TempDir::new().expect("tempdir");
    let server = start_test_server(tmp.path().join("data"), tmp.path().join("ui"), false).await;
    let client = http_client();
    let base = server.base_url();

    let (st, srcs) = get_json(&client, &format!("{base}/api/sources"), &server.token).await;
    assert_eq!(st, StatusCode::OK);
    assert!(srcs["sources"].is_array());

    let (st, repos) = get_json(
        &client,
        &format!("{base}/api/sources/aidoku/repos"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(repos["repos"].is_array());

    let (st, suw) = get_json(
        &client,
        &format!("{base}/api/sources/suwayomi/servers"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(suw["servers"].is_array());

    let (st, js_repos) = get_json(
        &client,
        &format!("{base}/api/sources/js/repos"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(js_repos["repos"].is_array());

    let (st, search) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/sources/search/global"),
        &server.token,
        &json!({ "query": "naruto" }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(search["results"].is_array());

    // Grouped updates route works cleanly when empty.
    let (st, upd) = get_json(
        &client,
        &format!("{base}/api/library/updates"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(upd["groups"].is_array());

    // Enqueue a download task, pause it, prioritize it, then delete it.
    let (st, enq) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/downloads/enqueue"),
        &server.token,
        &json!({
            "source_id": "nonexistent_source",
            "manga_key": "m1",
            "manga_title": "测试作品",
            "chapter_key": "ch1",
            "chapter_title": "第1话",
            "priority_read": true
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let task_id = enq["task"]["id"].as_str().expect("download task id").to_string();

    let (st, _) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/downloads/{task_id}/action"),
        &server.token,
        &json!({ "action": "pause" }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/downloads/{task_id}/prioritize"),
        &server.token,
        &json!({}),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let del_dl = client
        .delete(format!("{base}/api/downloads/{task_id}"))
        .header("X-Yejian-Token", &server.token)
        .send()
        .await
        .expect("delete download");
    assert_eq!(del_dl.status(), StatusCode::OK);

    // Local `{ path }` import for JS sources (used by iOS UIDocumentPickerViewController).
    let js_file = tmp.path().join("ios_path_demo.js");
    std::fs::write(
        &js_file,
        r#"
        registerSource({
          id: "ios.path.demo",
          name: "iOS Path Demo",
          lang: "zh",
          version: "1.0.0",
          baseUrl: "https://example.test",
          search() { return { entries: [], has_next_page: false }; }
        });
        "#,
    )
    .expect("write local js source");
    let (st, js_imp) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/sources/js/import"),
        &server.token,
        &json!({ "path": js_file.to_string_lossy() }),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "js path import failed: {js_imp}");
    assert_eq!(js_imp["ok"], true);
    assert!(
        js_imp["source"]["id"]
            .as_str()
            .unwrap_or("")
            .contains("ios.path.demo"),
        "unexpected imported js source id: {js_imp}"
    );

    // Local `{ path }` install for Aidoku `.aix` validates file existence & forwards bytes.
    let missing_aix = tmp.path().join("does_not_exist.aix");
    let (st, miss_resp) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/sources/aidoku/install"),
        &server.token,
        &json!({ "path": missing_aix.to_string_lossy() }),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(miss_resp["code"], "aix_file_not_found");

    let bad_aix = tmp.path().join("bad.aix");
    std::fs::write(&bad_aix, b"not-a-valid-aix-zip").expect("write bad aix");
    let (st, bad_resp) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/sources/aidoku/install"),
        &server.token,
        &json!({ "path": bad_aix.to_string_lossy() }),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(bad_resp["code"], "aidoku_install_failed");

    server.shutdown().await;
}

// =============================================================================
// 7. C-ABI Entrypoint Smoke Test (Runs outside Tokio runtime)
// =============================================================================

#[test]
fn c_abi_start_health_and_stop() {
    let tmp = TempDir::new().expect("tempdir");
    let data_c = CString::new(tmp.path().join("ffi_data").to_string_lossy().as_ref())
        .expect("data CString");
    let ui_c =
        CString::new(tmp.path().join("ffi_ui").to_string_lossy().as_ref()).expect("ui CString");

    // SAFETY: Valid NUL-terminated C strings passed to `yejian_v6_start_server`.
    let raw_ptr = unsafe { yejian_v6_start_server(data_c.as_ptr(), ui_c.as_ptr(), 0) };
    assert!(!raw_ptr.is_null());

    // SAFETY: Returned pointer is a valid NUL-terminated UTF-8 JSON C string.
    let json_text = unsafe { CStr::from_ptr(raw_ptr) }
        .to_string_lossy()
        .into_owned();
    // SAFETY: Frees pointer allocated by `yejian_v6_start_server`.
    unsafe { yejian_v6_free_string(raw_ptr) };

    let parsed: Value = serde_json::from_str(&json_text).expect("parse C-ABI JSON");
    assert_eq!(parsed["ok"], true, "C-ABI start failed: {parsed}");
    let port = parsed["port"].as_u64().expect("port") as u16;
    assert!(port > 0);
    assert!(!parsed["token"].as_str().unwrap_or("").is_empty());

    // Raw TCP HTTP/1.1 probe to `/api/health` without needing an outer Tokio runtime.
    let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).expect("connect C-ABI port");
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .expect("set timeout");
    stream
        .write_all(b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .expect("write HTTP probe");
    let mut resp = String::new();
    stream.read_to_string(&mut resp).expect("read HTTP probe");
    assert!(
        resp.starts_with("HTTP/1.1 200") && resp.contains("\"ok\":true"),
        "unexpected C-ABI health response: {resp}"
    );

    yejian_v6_stop_server();
}
