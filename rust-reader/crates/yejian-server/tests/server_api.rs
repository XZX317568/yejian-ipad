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
                            } else if body_str.contains("待精简气泡清单") {
                                assert!(
                                    !body_str.contains("image_url"),
                                    "compact retranslation must be text-only without image_url"
                                );
                                json!({
                                    "items": [
                                        { "id": "b1", "translated": "走！" },
                                        { "id": "b2", "translated": "快看星空！" }
                                    ]
                                })
                                .to_string()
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
                                        },
                                        {
                                            "id": "b2",
                                            "box_2d": [320, 140, 500, 460],
                                            "kind": "dialogue",
                                            "direction": "vertical",
                                            "original": "あの星空を見てみろよ、すごく綺麗だ！",
                                            "translated": "你快抬头看看那片满天繁星的夜空，真的超级无敌美丽呀！",
                                            "bg_color": "#FFFFFF",
                                            "text_color": "#111111",
                                            "confidence": 0.93
                                        }
                                    ],
                                    "new_glossary": [
                                        {
                                            "source": "アキラ",
                                            "target": "明",
                                            "note": "主角名"
                                        }
                                    ],
                                    "new_characters": [
                                        {
                                            "name": "明",
                                            "aliases": ["アキラ"],
                                            "first_person": "我",
                                            "speech_style": "直率热血",
                                            "relations": "主人公"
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
    assert_eq!(cfg_saved["auto_compact_overflow"], true);
    assert_eq!(cfg_saved["skip_readable_hanzi"], true);
    assert_eq!(cfg_saved["smart_sfx_style"], true);

    // Toggle smart_sfx_style off and back on via PUT /api/translate/config.
    let (st, cfg_toggled) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/config"),
        &server.token,
        &json!({ "smart_sfx_style": false }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cfg_toggled["smart_sfx_style"], false);
    assert_eq!(cfg_toggled["has_api_key"], true);

    let (st, cfg_restored) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/config"),
        &server.token,
        &json!({ "smart_sfx_style": true }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cfg_restored["smart_sfx_style"], true);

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

    // Translate page 0 with prev_dialogues -> fresh call, then repeat -> cache hit.
    let (st, tr1) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/page"),
        &server.token,
        &json!({
            "work_id": book_id,
            "book_id": book_id,
            "page_index": 0,
            "prev_dialogues": [
                { "speaker": "明", "original": "待ってろ", "translated": "等着瞧吧" }
            ]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(tr1["from_cache"], false);
    assert_eq!(tr1["bubbles"].as_array().unwrap().len(), 2);
    assert_eq!(tr1["bubbles"][0]["translated"], "我们出发吧！");
    assert_eq!(tr1["bubbles"][0]["render_style"], "soft_patch");
    assert!(tr1["bubbles"][0]["bg_uniformity"].as_f64().unwrap() >= 0.0);
    assert_eq!(tr1["suggested_characters"].as_array().unwrap().len(), 1);
    assert_eq!(tr1["suggested_characters"][0]["name"], "明");
    assert_eq!(tr1["recent_dialogues"].as_array().unwrap().len(), 2);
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

    // Image-free text-only compact retranslation: updates non-edited b2, preserves user_edited b1.
    let (st, compacted) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/compact"),
        &server.token,
        &json!({
            "work_id": book_id,
            "page_hash": page_hash,
            "items": [
                {
                    "id": "b1",
                    "original": "行こう！",
                    "translated": "咱们走吧！",
                    "direction": "vertical",
                    "target_max_chars": 4
                },
                {
                    "id": "b2",
                    "original": "あの星空を見てみろよ、すごく綺麗だ！",
                    "translated": "你快抬头看看那片满天繁星的夜空，真的超级无敌美丽呀！",
                    "direction": "vertical",
                    "target_max_chars": 8
                }
            ]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(compacted["bubbles"][0]["translated"], "咱们走吧！");
    assert_eq!(compacted["bubbles"][0]["user_edited"], true);
    assert_eq!(compacted["bubbles"][0]["compacted"], false);
    assert_eq!(compacted["bubbles"][1]["translated"], "快看星空！");
    assert_eq!(compacted["bubbles"][1]["compacted"], true);

    // Partial bubble patch: toggle keep_original without providing translated text.
    let (st, kept) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/bubble/{page_hash}/b2"),
        &server.token,
        &json!({ "keep_original": true }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(kept["bubbles"][1]["keep_original"], true);
    assert_eq!(kept["bubbles"][1]["render_style"], "keep_original");

    let (st, restored) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/bubble/{page_hash}/b2"),
        &server.token,
        &json!({ "keep_original": false, "render_style": "soft_patch" }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(restored["bubbles"][1]["keep_original"], false);
    assert_eq!(restored["bubbles"][1]["render_style"], "soft_patch");

    // Characters GET (auto-merged from new_characters) & PUT round-trip.
    let (st, chars_auto) = get_json(
        &client,
        &format!("{base}/api/translate/characters/{book_id}"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(chars_auto["characters"].as_array().unwrap().len(), 1);
    assert_eq!(chars_auto["characters"][0]["name"], "明");

    let (st, chars_saved) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/characters/{book_id}"),
        &server.token,
        &json!({
            "characters": [
                {
                    "name": "明",
                    "aliases": ["アキラ", "阿明"],
                    "first_person": "俺",
                    "speech_style": "豪爽直率",
                    "relations": "主人公",
                    "locked": true
                }
            ]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(chars_saved["characters"][0]["locked"], true);
    assert_eq!(chars_saved["characters"][0]["first_person"], "俺");

    let (st, chars_got) = get_json(
        &client,
        &format!("{base}/api/translate/characters/{book_id}"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(chars_got["characters"][0]["speech_style"], "豪爽直率");
    assert_eq!(chars_got["characters"][0]["locked"], true);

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

#[tokio::test]
async fn translate_compact_status_codes_style_restore_and_prefetch_dialogues() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    let vlm_calls = Arc::new(AtomicUsize::new(0));
    let captured_bodies = Arc::new(Mutex::new(Vec::<String>::new()));

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
    let mock_addr = listener.local_addr().expect("mock addr");
    let (mock_stop, mut stop_rx) = oneshot::channel::<()>();

    let calls_srv = Arc::clone(&vlm_calls);
    let bodies_srv = Arc::clone(&captured_bodies);
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut stop_rx => break,
                accepted = listener.accept() => {
                    let Ok((stream, _)) = accepted else { break };
                    let calls = Arc::clone(&calls_srv);
                    let bodies = Arc::clone(&bodies_srv);
                    tokio::spawn(async move {
                        let io = TokioIo::new(stream);
                        let svc = service_fn(move |req: http::Request<hyper::body::Incoming>| {
                            let calls = Arc::clone(&calls);
                            let bodies = Arc::clone(&bodies);
                            async move {
                                let body_bytes = req
                                    .into_body()
                                    .collect()
                                    .await
                                    .map(|c| c.to_bytes())
                                    .unwrap_or_default();
                                let body_str = String::from_utf8_lossy(&body_bytes).to_string();
                                calls.fetch_add(1, Ordering::SeqCst);
                                bodies.lock().unwrap().push(body_str.clone());

                                let content = if body_str.contains("待精简气泡清单") {
                                    json!({
                                        "items": [
                                            { "id": "b1", "translated": "不应被调用" }
                                        ]
                                    })
                                    .to_string()
                                } else {
                                    json!({
                                        "page_summary": "第0页天台剧情摘要。",
                                        "bubbles": [
                                            {
                                                "id": "b1",
                                                "box_2d": [80, 80, 240, 360],
                                                "kind": "dialogue",
                                                "direction": "vertical",
                                                "original": "行こう！",
                                                "translated": "初始对白译文",
                                                "bg_color": "#FFFFFF",
                                                "text_color": "#111111",
                                                "confidence": 0.96
                                            },
                                            {
                                                "id": "b_sfx",
                                                "box_2d": [520, 80, 740, 420],
                                                "kind": "sfx",
                                                "direction": "horizontal",
                                                "original": "ドゴォン",
                                                "translated": "轰隆！",
                                                "bg_color": "#FFFFFF",
                                                "text_color": "#111111",
                                                "confidence": 0.92
                                            }
                                        ],
                                        "new_glossary": [],
                                        "new_characters": []
                                    })
                                    .to_string()
                                };
                                let resp_json = json!({
                                    "id": "chatcmpl-r1-guard",
                                    "choices": [{
                                        "index": 0,
                                        "message": { "role": "assistant", "content": content }
                                    }],
                                    "usage": { "prompt_tokens": 80, "completion_tokens": 40 }
                                });
                                let bytes = serde_json::to_vec(&resp_json).unwrap();
                                Ok::<_, Infallible>(
                                    Response::builder()
                                        .status(StatusCode::OK)
                                        .header(header::CONTENT_TYPE, "application/json")
                                        .body(Full::new(Bytes::from(bytes)))
                                        .unwrap(),
                                )
                            }
                        });
                        let _ = http1::Builder::new().serve_connection(io, svc).await;
                    });
                }
            }
        }
    });

    let tmp = TempDir::new().expect("tempdir");
    // Build a 2-page CBZ where page 0 has a busy checkerboard lower half so SFX -> outlined_text.
    let cbz_path = tmp.path().join("r1_guard.cbz");
    {
        let file = File::create(&cbz_path).expect("create cbz");
        let mut writer = ZipWriter::new(file);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

        let mut p0 = RgbImage::from_pixel(640, 900, Rgb([245, 242, 236]));
        for y in 420..860 {
            for x in 20..620 {
                let v = if ((x / 6) + (y / 6)) % 2 == 0 { 242 } else { 20 };
                p0.put_pixel(x, y, Rgb([v, v, v]));
            }
        }
        let mut p0_bytes = Cursor::new(Vec::new());
        p0.write_to(&mut p0_bytes, ImageFormat::Png).unwrap();
        writer.start_file("001.png", opts).unwrap();
        writer.write_all(&p0_bytes.into_inner()).unwrap();

        let p1_bytes = make_png_bytes(640, 900, [230, 234, 240]);
        writer.start_file("002.png", opts).unwrap();
        writer.write_all(&p1_bytes).unwrap();
        writer.finish().unwrap();
    }

    let server = start_test_server(tmp.path().join("data"), tmp.path().join("ui"), false).await;
    let client = http_client();
    let base = server.base_url();

    let (st, imported) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/library/import"),
        &server.token,
        &json!({ "paths": [cbz_path.to_string_lossy()] }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let book_id = imported["imported"][0]["id"]
        .as_str()
        .expect("book_id")
        .to_string();

    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/config"),
        &server.token,
        &json!({
            "enabled": true,
            "provider": "open_ai_compatible",
            "base_url": format!("http://{mock_addr}/v1"),
            "api_key": "sk-r1-guard-secret",
            "model": "gpt-4o-mini",
            "prefetch_ahead": 1
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 1. Invalid compact items -> HTTP 400 invalid_compact_items, 0 VLM calls.
    let (st, err_400) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/compact"),
        &server.token,
        &json!({
            "work_id": book_id,
            "page_hash": "any_hash",
            "items": [{ "id": "", "original": "a", "translated": "b", "target_max_chars": 0 }]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(err_400["code"], "invalid_compact_items");
    assert_eq!(vlm_calls.load(Ordering::SeqCst), 0);

    // 2. Nonexistent page_hash -> HTTP 404 page_cache_not_found, 0 VLM calls.
    let (st, err_404) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/compact"),
        &server.token,
        &json!({
            "work_id": book_id,
            "page_hash": "nonexistent_page_hash_99999",
            "items": [{ "id": "b1", "original": "a", "translated": "b", "target_max_chars": 4 }]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(err_404["code"], "page_cache_not_found");
    assert_eq!(vlm_calls.load(Ordering::SeqCst), 0);

    // 3. Translate page 0.
    let (st, p0_res) = send_json(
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
    assert_eq!(vlm_calls.load(Ordering::SeqCst), 1);
    let page_hash = p0_res["page_hash"].as_str().unwrap().to_string();
    assert_eq!(p0_res["bubbles"][1]["render_style"], "outlined_text");

    // 4. Toggle keep_original true -> false WITHOUT render_style restores outlined_text
    //    and does NOT mark user_edited = true.
    let (st, kept) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/bubble/{page_hash}/b_sfx"),
        &server.token,
        &json!({ "keep_original": true }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(kept["bubbles"][1]["render_style"], "keep_original");
    assert_eq!(kept["bubbles"][1]["user_edited"], false);

    let (st, restored) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/bubble/{page_hash}/b_sfx"),
        &server.token,
        &json!({ "keep_original": false }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(restored["bubbles"][1]["keep_original"], false);
    assert_eq!(restored["bubbles"][1]["render_style"], "outlined_text");
    assert_eq!(restored["bubbles"][1]["user_edited"], false);

    // 5. Manually edit b1 -> recent_dialogues updates immediately, and compact on b1 burns 0 VLM calls.
    let (st, edited) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/bubble/{page_hash}/b1"),
        &server.token,
        &json!({ "translated": "人工精校首句" }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(edited["recent_dialogues"][0]["translated"], "人工精校首句");

    let (st, compact_noop) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/compact"),
        &server.token,
        &json!({
            "work_id": book_id,
            "page_hash": page_hash,
            "items": [{ "id": "b1", "original": "行こう！", "translated": "人工精校首句", "target_max_chars": 4 }]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(compact_noop["bubbles"][0]["translated"], "人工精校首句");
    assert_eq!(vlm_calls.load(Ordering::SeqCst), 1, "compact on user_edited must burn 0 VLM calls");

    // 6. POST /api/translate/prefetch without explicit prev_dialogues auto-hydrates from Page 0
    //    and sends the freshly edited dialogue ("人工精校首句") + summary to Page 1 VLM call!
    let (st, pf) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/prefetch"),
        &server.token,
        &json!({
            "work_id": book_id,
            "book_id": book_id,
            "current_page": 0,
            "total_pages": 2,
            "direction": "forward"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(pf["scheduled_pages"], json!([1]));

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while vlm_calls.load(Ordering::SeqCst) < 2 && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert_eq!(vlm_calls.load(Ordering::SeqCst), 2);
    let last_body = captured_bodies.lock().unwrap().last().cloned().unwrap_or_default();
    assert!(
        last_body.contains("第0页天台剧情摘要"),
        "prefetched page 1 must receive page 0 summary, got: {last_body}"
    );
    assert!(
        last_body.contains("近期对话滑动窗口") && last_body.contains("人工精校首句"),
        "prefetched page 1 must receive hydrated updated recent_dialogues, got: {last_body}"
    );

    let _ = mock_stop.send(());
    server.shutdown().await;
}

#[tokio::test]
async fn translate_r2_multi_context_cache_edit_and_prefetch_hydration() {
    use http::Request;
    use hyper::body::Incoming;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let vlm_calls = Arc::new(AtomicUsize::new(0));
    let vlm_calls_srv = Arc::clone(&vlm_calls);
    let captured_bodies: Arc<std::sync::Mutex<Vec<String>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let captured_srv = Arc::clone(&captured_bodies);

    let mock_listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock OpenAI server");
    let mock_addr = mock_listener.local_addr().unwrap();
    let (mock_stop, mut mock_rx) = tokio::sync::oneshot::channel::<()>();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut mock_rx => break,
                accepted = mock_listener.accept() => {
                    let Ok((stream, _)) = accepted else { break };
                    let calls = Arc::clone(&vlm_calls_srv);
                    let bodies = Arc::clone(&captured_srv);
                    tokio::spawn(async move {
                        let io = TokioIo::new(stream);
                        let svc = service_fn(move |req: Request<Incoming>| {
                            let calls = Arc::clone(&calls);
                            let bodies = Arc::clone(&bodies);
                            async move {
                                let body_bytes = req
                                    .into_body()
                                    .collect()
                                    .await
                                    .map(|c| c.to_bytes())
                                    .unwrap_or_default();
                                let body_str = String::from_utf8_lossy(&body_bytes).to_string();
                                calls.fetch_add(1, Ordering::SeqCst);
                                bodies.lock().unwrap().push(body_str);

                                let content = json!({
                                    "page_summary": "第0页多上下文摘要。",
                                    "bubbles": [
                                        {
                                            "id": "b1",
                                            "box_2d": [80, 80, 220, 320],
                                            "kind": "dialogue",
                                            "direction": "vertical",
                                            "original": "行こう！",
                                            "translated": "初始对白",
                                            "bg_color": "#FFFFFF",
                                            "text_color": "#111111",
                                            "confidence": 0.96
                                        },
                                        {
                                            "id": "b_hanzi",
                                            "box_2d": [80, 360, 200, 600],
                                            "kind": "sign",
                                            "direction": "horizontal",
                                            "original": "第13話",
                                            "translated": "第13话",
                                            "bg_color": "#FFFFFF",
                                            "text_color": "#111111",
                                            "confidence": 0.96
                                        },
                                        {
                                            "id": "b_furo",
                                            "box_2d": [240, 80, 360, 320],
                                            "kind": "sign",
                                            "direction": "horizontal",
                                            "original": "風呂",
                                            "translated": "風呂",
                                            "bg_color": "#FFFFFF",
                                            "text_color": "#111111",
                                            "confidence": 0.92
                                        },
                                        {
                                            "id": "b_sfx",
                                            "box_2d": [520, 80, 740, 420],
                                            "kind": "sfx",
                                            "direction": "horizontal",
                                            "original": "ドゴォン",
                                            "translated": "轰隆！",
                                            "bg_color": "#FFFFFF",
                                            "text_color": "#111111",
                                            "confidence": 0.92
                                        }
                                    ],
                                    "new_glossary": [],
                                    "new_characters": []
                                })
                                .to_string();
                                let resp_json = json!({
                                    "id": "chatcmpl-r2-guard",
                                    "choices": [{
                                        "index": 0,
                                        "message": { "role": "assistant", "content": content }
                                    }],
                                    "usage": { "prompt_tokens": 80, "completion_tokens": 40 }
                                });
                                let bytes = serde_json::to_vec(&resp_json).unwrap();
                                Ok::<_, Infallible>(
                                    Response::builder()
                                        .status(StatusCode::OK)
                                        .header(header::CONTENT_TYPE, "application/json")
                                        .body(Full::new(Bytes::from(bytes)))
                                        .unwrap(),
                                )
                            }
                        });
                        let _ = http1::Builder::new().serve_connection(io, svc).await;
                    });
                }
            }
        }
    });

    let tmp = TempDir::new().expect("tempdir");
    let cbz_path = tmp.path().join("r2_guard.cbz");
    {
        let file = File::create(&cbz_path).expect("create cbz");
        let mut writer = ZipWriter::new(file);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

        let mut p0 = RgbImage::from_pixel(640, 900, Rgb([245, 242, 236]));
        for y in 420..860 {
            for x in 20..620 {
                let v = if ((x / 6) + (y / 6)) % 2 == 0 { 242 } else { 20 };
                p0.put_pixel(x, y, Rgb([v, v, v]));
            }
        }
        let mut p0_bytes = Cursor::new(Vec::new());
        p0.write_to(&mut p0_bytes, ImageFormat::Png).unwrap();
        writer.start_file("001.png", opts).unwrap();
        writer.write_all(&p0_bytes.into_inner()).unwrap();

        let p1_bytes = make_png_bytes(640, 900, [225, 232, 240]);
        writer.start_file("002.png", opts).unwrap();
        writer.write_all(&p1_bytes).unwrap();
        writer.finish().unwrap();
    }

    let server = start_test_server(tmp.path().join("data"), tmp.path().join("ui"), false).await;
    let client = http_client();
    let base = server.base_url();

    let (st, imported) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/library/import"),
        &server.token,
        &json!({ "paths": [cbz_path.to_string_lossy()] }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let book_id = imported["imported"][0]["id"].as_str().unwrap().to_string();

    // 1. Configure (true, true) and translate Page 0 -> H1.
    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/config"),
        &server.token,
        &json!({
            "enabled": true,
            "provider": "open_ai_compatible",
            "base_url": format!("http://{mock_addr}/v1"),
            "api_key": "{{SECRET_r2api111}}",
            "model": "gpt-4o-mini",
            "prefetch_ahead": 1,
            "skip_readable_hanzi": true,
            "smart_sfx_style": true
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, p0_on) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/page"),
        &server.token,
        &json!({ "work_id": book_id, "book_id": book_id, "page_index": 0 }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let page_hash = p0_on["page_hash"].as_str().unwrap().to_string();
    assert_eq!(p0_on["bubbles"][1]["keep_original"], true);
    assert_eq!(p0_on["bubbles"][2]["keep_original"], false, "風呂 must not auto-skip");
    assert_eq!(p0_on["bubbles"][3]["render_style"], "outlined_text");

    // 2. Toggle to (false, false) and translate Page 0 -> H2 (newer row, soft_patch).
    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/config"),
        &server.token,
        &json!({ "skip_readable_hanzi": false, "smart_sfx_style": false }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, p0_off) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/page"),
        &server.token,
        &json!({ "work_id": book_id, "book_id": book_id, "page_index": 0 }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(p0_off["from_cache"], false);
    assert_eq!(p0_off["bubbles"][1]["keep_original"], false);
    assert_eq!(p0_off["bubbles"][3]["render_style"], "soft_patch");

    // 3. Toggle BACK to (true, true) -> active context hash is H1!
    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/config"),
        &server.token,
        &json!({ "skip_readable_hanzi": true, "smart_sfx_style": true }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Check 5.3: GET /api/translate/cache/:hash (WITHOUT and WITH ?work_id=) must return H1!
    let (st, cache_raw) = get_json(
        &client,
        &format!("{base}/api/translate/cache/{page_hash}"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cache_raw["bubbles"][1]["keep_original"], true);
    assert_eq!(cache_raw["bubbles"][3]["render_style"], "outlined_text");

    let (st, cache_scoped) = get_json(
        &client,
        &format!("{base}/api/translate/cache/{page_hash}?work_id={book_id}"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cache_scoped["bubbles"][1]["keep_original"], true);
    assert_eq!(cache_scoped["bubbles"][3]["render_style"], "outlined_text");

    // Check 5.4: PUT /api/translate/bubble/:hash/b1 (without work_id) edits H1 and persists!
    let (st, put_resp) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/bubble/{page_hash}/b1"),
        &server.token,
        &json!({ "translated": "切回智能模式后二次人工精校" }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(put_resp["bubbles"][3]["render_style"], "outlined_text");
    assert_eq!(put_resp["bubbles"][0]["translated"], "切回智能模式后二次人工精校");

    let (st, reload_resp) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/page"),
        &server.token,
        &json!({ "work_id": book_id, "book_id": book_id, "page_index": 0, "force": false }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(reload_resp["from_cache"], true);
    assert_eq!(reload_resp["bubbles"][0]["translated"], "切回智能模式后二次人工精校");
    assert_eq!(reload_resp["bubbles"][0]["user_edited"], true);
    assert_eq!(reload_resp["bubbles"][3]["render_style"], "outlined_text");

    // Prefetch auto-hydration MUST read active H1 (carrying the newly edited line) into Page 1!
    let calls_before_pf = vlm_calls.load(Ordering::SeqCst);
    let (st, pf) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/prefetch"),
        &server.token,
        &json!({
            "work_id": book_id,
            "book_id": book_id,
            "current_page": 0,
            "total_pages": 2,
            "direction": "forward"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(pf["scheduled_pages"], json!([1]));

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while vlm_calls.load(Ordering::SeqCst) <= calls_before_pf
        && tokio::time::Instant::now() < deadline
    {
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert_eq!(vlm_calls.load(Ordering::SeqCst), calls_before_pf + 1);
    let last_body = captured_bodies.lock().unwrap().last().cloned().unwrap_or_default();
    assert!(
        last_body.contains("切回智能模式后二次人工精校"),
        "prefetch hydration must read active H1 row, got: {last_body}"
    );

    let _ = mock_stop.send(());
    server.shutdown().await;
}

#[tokio::test]
async fn translate_r3_cross_work_shared_hash_isolation_over_http() {
    use http::Request;
    use hyper::body::Incoming;

    let mock_listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock OpenAI server");
    let mock_addr = mock_listener.local_addr().unwrap();
    let (mock_stop, mut mock_rx) = tokio::sync::oneshot::channel::<()>();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut mock_rx => break,
                accepted = mock_listener.accept() => {
                    let Ok((stream, _)) = accepted else { break };
                    tokio::spawn(async move {
                        let io = TokioIo::new(stream);
                        let svc = service_fn(move |req: Request<Incoming>| async move {
                            let body_bytes = req
                                .into_body()
                                .collect()
                                .await
                                .map(|c| c.to_bytes())
                                .unwrap_or_default();
                            let body_str = String::from_utf8_lossy(&body_bytes).to_string();
                            let line = if body_str.contains("剑圣A") {
                                "最强剑圣A登场！"
                            } else if body_str.contains("剑豪B") {
                                "最强剑豪B登场！"
                            } else if body_str.contains("剑客C") {
                                "最强剑客C登场！"
                            } else {
                                "默认无术语译文！"
                            };
                            let content = json!({
                                "page_summary": format!("摘要：{line}"),
                                "bubbles": [{
                                    "id": "pe_b1",
                                    "box_2d": [100, 100, 260, 420],
                                    "kind": "dialogue",
                                    "direction": "vertical",
                                    "original": "最強の剣士",
                                    "translated": line,
                                    "bg_color": "#FFFFFF",
                                    "text_color": "#111111",
                                    "confidence": 0.96
                                }],
                                "new_glossary": [],
                                "new_characters": []
                            })
                            .to_string();
                            let resp_json = json!({
                                "id": "chatcmpl-r3-isolation",
                                "choices": [{
                                    "index": 0,
                                    "message": { "role": "assistant", "content": content }
                                }],
                                "usage": { "prompt_tokens": 60, "completion_tokens": 30 }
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

    let tmp = TempDir::new().expect("tempdir");
    let shared_png = make_png_bytes(640, 900, [244, 240, 232]);

    // Build 5 distinct CBZ archives (distinct archive hashes -> distinct book_ids) sharing identical 001.png bytes.
    let mut cbz_paths = Vec::new();
    for (idx, tag) in ["workA", "workB", "workC", "workX", "workY"].iter().enumerate() {
        let p = tmp.path().join(format!("{tag}.cbz"));
        let file = File::create(&p).unwrap();
        let mut writer = ZipWriter::new(file);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        writer.start_file("001.png", opts).unwrap();
        writer.write_all(&shared_png).unwrap();
        // Distinct second page so each CBZ gets a distinct archive hash / book_id.
        let p2 = make_png_bytes(320, 400, [100 + idx as u8 * 25, 140, 200]);
        writer.start_file("002.png", opts).unwrap();
        writer.write_all(&p2).unwrap();
        writer.finish().unwrap();
        cbz_paths.push(p.to_string_lossy().to_string());
    }

    let server = start_test_server(tmp.path().join("data"), tmp.path().join("ui"), false).await;
    let client = http_client();
    let base = server.base_url();

    let (st, imported) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/library/import"),
        &server.token,
        &json!({ "paths": cbz_paths }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let ids: Vec<String> = imported["imported"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(ids.len(), 5);
    let (work_a, work_b, work_c, work_x, work_y) = (
        ids[0].clone(),
        ids[1].clone(),
        ids[2].clone(),
        ids[3].clone(),
        ids[4].clone(),
    );

    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/config"),
        &server.token,
        &json!({
            "enabled": true,
            "provider": "open_ai_compatible",
            "base_url": format!("http://{mock_addr}/v1"),
            "api_key": "{{SECRET_r3http11}}",
            "model": "gpt-4o-mini"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Configure distinct locked glossaries for workA / workB / workC.
    for (wid, tgt) in [(&work_a, "剑圣A"), (&work_b, "剑豪B"), (&work_c, "剑客C")] {
        let (st, _) = send_json(
            &client,
            reqwest::Method::PUT,
            &format!("{base}/api/translate/glossary/{wid}"),
            &server.token,
            &json!({ "entries": [{ "source": "剣士", "target": tgt, "note": "", "locked": true }] }),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }

    let (st, res_a) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/page"),
        &server.token,
        &json!({ "work_id": work_a, "book_id": work_a, "page_index": 0 }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let shared_hash = res_a["page_hash"].as_str().unwrap().to_string();

    let (st, res_b) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/page"),
        &server.token,
        &json!({ "work_id": work_b, "book_id": work_b, "page_index": 0 }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(res_b["page_hash"].as_str().unwrap(), shared_hash);

    // Edit workA bubble.
    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/bubble/{shared_hash}/pe_b1"),
        &server.token,
        &json!({ "work_id": work_a, "translated": "作品A人工精校剑圣！" }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Untranslated workC cache lookup must return 404 (not workA's row).
    let (st, _) = get_json(
        &client,
        &format!("{base}/api/translate/cache/{shared_hash}?work_id={work_c}"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // R3-E2 Check 1: workC first translate must NOT inherit workA's manual edit.
    let (st, res_c) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/page"),
        &server.token,
        &json!({ "work_id": work_c, "book_id": work_c, "page_index": 0, "force": false }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(res_c["bubbles"][0]["translated"], "最强剑客C登场！");
    assert_eq!(res_c["bubbles"][0]["user_edited"], false);

    // R3-E2 Check 2: workB updates glossary & re-translates -> must NOT inherit workA's manual edit.
    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/glossary/{work_b}"),
        &server.token,
        &json!({
            "entries": [
                { "source": "剣士", "target": "剑豪B", "note": "", "locked": true },
                { "source": "海賊", "target": "海贼B2", "note": "", "locked": true }
            ]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, res_b2) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/page"),
        &server.token,
        &json!({ "work_id": work_b, "book_id": work_b, "page_index": 0, "force": false }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(res_b2["from_cache"], false);
    assert_eq!(res_b2["bubbles"][0]["translated"], "最强剑豪B登场！");
    assert_eq!(res_b2["bubbles"][0]["user_edited"], false);

    // Empty-glossary pair workX vs workY sharing exact same page_hash and glossary_hash.
    let (st, _) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/page"),
        &server.token,
        &json!({ "work_id": work_x, "book_id": work_x, "page_index": 0 }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/bubble/{shared_hash}/pe_b1"),
        &server.token,
        &json!({ "work_id": work_x, "translated": "作品X空术语精校" }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, res_y) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/page"),
        &server.token,
        &json!({ "work_id": work_y, "book_id": work_y, "page_index": 0, "force": false }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(res_y["from_cache"], false);
    assert_eq!(res_y["bubbles"][0]["translated"], "默认无术语译文！");
    assert_eq!(res_y["bubbles"][0]["user_edited"], false);

    let (st, cache_x) = get_json(
        &client,
        &format!("{base}/api/translate/cache/{shared_hash}?work_id={work_x}"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cache_x["bubbles"][0]["translated"], "作品X空术语精校");

    let (st, cache_y) = get_json(
        &client,
        &format!("{base}/api/translate/cache/{shared_hash}?work_id={work_y}"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cache_y["bubbles"][0]["translated"], "默认无术语译文！");

    let _ = mock_stop.send(());
    server.shutdown().await;
}

#[tokio::test]
async fn translate_r4_legacy_cow_and_compact_monotonic_ordering_over_http() {
    use http::Request;
    use hyper::body::Incoming;
    use rusqlite::{Connection, params};
    use yejian_translator::{
        DEFAULT_SOURCE_LANG, DEFAULT_STYLE_PROMPT, TRANSLATIONS_DB_FILENAME, compute_context_hash_with_options,
        compute_page_hash,
    };

    let mock_listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock OpenAI server");
    let mock_addr = mock_listener.local_addr().unwrap();
    let (mock_stop, mut mock_rx) = tokio::sync::oneshot::channel::<()>();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut mock_rx => break,
                accepted = mock_listener.accept() => {
                    let Ok((stream, _)) = accepted else { break };
                    tokio::spawn(async move {
                        let io = TokioIo::new(stream);
                        let svc = service_fn(move |req: Request<Incoming>| async move {
                            let body_bytes = req
                                .into_body()
                                .collect()
                                .await
                                .map(|c| c.to_bytes())
                                .unwrap_or_default();
                            let body_str = String::from_utf8_lossy(&body_bytes);

                            let content = if body_str.contains("target_max_chars") {
                                if body_str.contains("I2b-H1初始长句") {
                                    json!({
                                        "items": [{ "id": "b1", "translated": "I2b-H1精简定稿！" }]
                                    })
                                    .to_string()
                                } else {
                                    json!({
                                        "items": [{ "id": "lb1", "translated": "旧库精简结果A！" }]
                                    })
                                    .to_string()
                                }
                            } else if body_str.contains("独立秘技B") {
                                json!({
                                    "page_summary": "diffB全新译文摘要",
                                    "bubbles": [{
                                        "id": "lb1",
                                        "box_2d": [80, 80, 260, 400],
                                        "kind": "dialogue",
                                        "direction": "vertical",
                                        "original": "おはよう",
                                        "translated": "diffB干净新鲜译文！",
                                        "bg_color": "#FFFFFF",
                                        "text_color": "#111111",
                                        "confidence": 0.96
                                    }],
                                    "new_glossary": [],
                                    "new_characters": []
                                })
                                .to_string()
                            } else if body_str.contains("I2bH2Style") {
                                json!({
                                    "page_summary": "H2摘要",
                                    "bubbles": [{
                                        "id": "b1",
                                        "box_2d": [80, 80, 260, 400],
                                        "kind": "dialogue",
                                        "direction": "vertical",
                                        "original": "長いセリフ",
                                        "translated": "I2b-H2陈旧模式译文",
                                        "bg_color": "#FFFFFF",
                                        "text_color": "#111111",
                                        "confidence": 0.95
                                    }],
                                    "new_glossary": [],
                                    "new_characters": []
                                })
                                .to_string()
                            } else {
                                json!({
                                    "page_summary": "H1摘要",
                                    "bubbles": [{
                                        "id": "b1",
                                        "box_2d": [80, 80, 260, 400],
                                        "kind": "dialogue",
                                        "direction": "vertical",
                                        "original": "長いセリフ",
                                        "translated": "I2b-H1初始长句等待精简",
                                        "bg_color": "#FFFFFF",
                                        "text_color": "#111111",
                                        "confidence": 0.95
                                    }],
                                    "new_glossary": [],
                                    "new_characters": []
                                })
                                .to_string()
                            };

                            let resp_json = json!({
                                "choices": [{ "message": { "content": content } }],
                                "usage": { "prompt_tokens": 50, "completion_tokens": 20 }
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

    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();

    // Shared PNGs for each scenario.
    let same_png = make_png_bytes(640, 900, [242, 238, 230]);
    let diff_png = make_png_bytes(640, 900, [230, 242, 236]);
    let compact_png = make_png_bytes(640, 900, [232, 234, 244]);
    let order_png = make_png_bytes(640, 900, [244, 232, 240]);

    let same_hash = compute_page_hash(&same_png);
    let diff_hash = compute_page_hash(&diff_png);
    let compact_hash = compute_page_hash(&compact_png);
    let default_ctx_hash = compute_context_hash_with_options(
        &[],
        &[],
        DEFAULT_STYLE_PROMPT,
        DEFAULT_SOURCE_LANG,
        true,
        true,
    );

    // Pre-seed a pre-R2 legacy DB (5-col UNIQUE, no `work_id` column).
    {
        let db_path = data_dir.join(TRANSLATIONS_DB_FILENAME);
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE translator_config (
                 id INTEGER PRIMARY KEY CHECK (id = 1),
                 config_json TEXT NOT NULL,
                 updated_at INTEGER NOT NULL
             );
             CREATE TABLE page_translations (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 page_hash TEXT NOT NULL,
                 provider TEXT NOT NULL,
                 model TEXT NOT NULL,
                 target_lang TEXT NOT NULL,
                 glossary_hash TEXT NOT NULL,
                 result_json TEXT NOT NULL,
                 prompt_tokens INTEGER NOT NULL DEFAULT 0,
                 completion_tokens INTEGER NOT NULL DEFAULT 0,
                 edited_count INTEGER NOT NULL DEFAULT 0,
                 created_at INTEGER NOT NULL,
                 UNIQUE(page_hash, provider, model, target_lang, glossary_hash)
             );",
        )
        .unwrap();

        let make_legacy_json = |ph: &str, text: &str, ts: i64| {
            json!({
                "page_hash": ph,
                "provider": "open_ai_compatible",
                "model": "gpt-4o-mini",
                "target_lang": "zh-CN",
                "page_summary": format!("旧库摘要:{text}"),
                "bubbles": [{
                    "id": "lb1",
                    "box_2d": [80, 80, 260, 400],
                    "kind": "dialogue",
                    "direction": "vertical",
                    "original": "おはよう",
                    "translated": text,
                    "bg_color": "#FFFFFF",
                    "text_color": "#111111",
                    "confidence": 0.95,
                    "notes": "",
                    "user_edited": false
                }],
                "suggested_glossary": [],
                "suggested_characters": [],
                "recent_dialogues": [],
                "from_cache": false,
                "prompt_tokens": 100,
                "completion_tokens": 30,
                "latency_ms": 10,
                "created_at": ts
            })
            .to_string()
        };

        for (ph, ghash, text, ts) in [
            ("legacy_hash_v6_001", "legacy_h", "早安（旧库迁移保留）", 1_730_000_000_001_i64),
            (same_hash.as_str(), default_ctx_hash.as_str(), "同上下文旧库原始译文", 1_730_000_000_005_i64),
            (diff_hash.as_str(), "old_v5_diff_ctx_hash", "异上下文v5旧缓存译文", 1_730_000_000_010_i64),
            (compact_hash.as_str(), default_ctx_hash.as_str(), "旧库超长未精简原始台词", 1_730_000_000_020_i64),
        ] {
            conn.execute(
                "INSERT INTO page_translations (
                     page_hash, provider, model, target_lang, glossary_hash,
                     result_json, prompt_tokens, completion_tokens, edited_count, created_at
                 ) VALUES (?1, 'open_ai_compatible', 'gpt-4o-mini', 'zh-CN', ?2, ?3, 100, 30, 0, ?4)",
                params![ph, ghash, make_legacy_json(ph, text, ts), ts],
            )
            .unwrap();
        }
    }

    let make_cbz = |name: &str, p1: &[u8], salt: u8| -> String {
        let p = tmp.path().join(format!("{name}.cbz"));
        let file = File::create(&p).unwrap();
        let mut writer = ZipWriter::new(file);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        writer.start_file("001.png", opts).unwrap();
        writer.write_all(p1).unwrap();
        let p2 = make_png_bytes(200, 240, [salt, 120, 180]);
        writer.start_file("002.png", opts).unwrap();
        writer.write_all(&p2).unwrap();
        writer.finish().unwrap();
        p.to_string_lossy().to_string()
    };

    let cbz_paths = vec![
        make_cbz("sameA", &same_png, 10),
        make_cbz("sameB", &same_png, 20),
        make_cbz("diffA", &diff_png, 30),
        make_cbz("diffB", &diff_png, 40),
        make_cbz("compactA", &compact_png, 50),
        make_cbz("compactB", &compact_png, 60),
        make_cbz("orderW", &order_png, 70),
    ];

    let server = start_test_server(data_dir, tmp.path().join("ui"), false).await;
    let client = http_client();
    let base = server.base_url();

    let (st, imported) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/library/import"),
        &server.token,
        &json!({ "paths": cbz_paths }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let ids: Vec<String> = imported["imported"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["id"].as_str().unwrap().to_string())
        .collect();
    let (same_a, same_b, diff_a, diff_b, compact_a, compact_b, order_w) = (
        ids[0].clone(),
        ids[1].clone(),
        ids[2].clone(),
        ids[3].clone(),
        ids[4].clone(),
        ids[5].clone(),
        ids[6].clone(),
    );

    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/config"),
        &server.token,
        &json!({
            "enabled": true,
            "provider": "open_ai_compatible",
            "base_url": format!("http://{mock_addr}/v1"),
            "api_key": "{{SECRET_r4http11}}",
            "model": "gpt-4o-mini",
            "skip_readable_hanzi": true,
            "smart_sfx_style": true
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // R4-H3a: workA edits legacy_hash_v6_001 -> workB still reads untouched legacy baseline.
    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/bubble/legacy_hash_v6_001/lb1"),
        &server.token,
        &json!({ "work_id": same_a, "translated": "作品A人工精校legacy_hash_v6_001！" }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, leg_a) = get_json(
        &client,
        &format!("{base}/api/translate/cache/legacy_hash_v6_001?work_id={same_a}"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(leg_a["bubbles"][0]["translated"], "作品A人工精校legacy_hash_v6_001！");
    let (st, leg_b) = get_json(
        &client,
        &format!("{base}/api/translate/cache/legacy_hash_v6_001?work_id={same_b}"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(leg_b["bubbles"][0]["translated"], "早安（旧库迁移保留）");
    assert_eq!(leg_b["bubbles"][0]["user_edited"], false);

    // R4-H3b: sameA edits same-context legacy row -> sameB gets untouched baseline & clones own row;
    // sameA NEVER loses its edit (still HTTP 200 with sameA's edit).
    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/bubble/{same_hash}/lb1"),
        &server.token,
        &json!({ "work_id": same_a, "translated": "sameA人工精校旧空workId行！" }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, same_b_page) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/page"),
        &server.token,
        &json!({ "work_id": same_b, "book_id": same_b, "page_index": 0, "force": false }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(same_b_page["from_cache"], true);
    assert_eq!(same_b_page["bubbles"][0]["translated"], "同上下文旧库原始译文");
    assert_eq!(same_b_page["bubbles"][0]["user_edited"], false);
    let (st, same_a_after) = get_json(
        &client,
        &format!("{base}/api/translate/cache/{same_hash}?work_id={same_a}"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(same_a_after["bubbles"][0]["translated"], "sameA人工精校旧空workId行！");
    assert_eq!(same_a_after["bubbles"][0]["user_edited"], true);

    // R4-H3c: diffA edits diff-context legacy row -> diffB (locked glossary) runs fresh VLM
    // with ZERO bleed from diffA's edit.
    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/bubble/{diff_hash}/lb1"),
        &server.token,
        &json!({ "work_id": diff_a, "translated": "diffA精校v5旧缓存绝不应泄漏给diffB！" }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/glossary/{diff_b}"),
        &server.token,
        &json!({ "entries": [{ "source": "秘技", "target": "独立秘技B", "note": "", "locked": true }] }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, diff_b_res) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/page"),
        &server.token,
        &json!({ "work_id": diff_b, "book_id": diff_b, "page_index": 0, "force": false }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(diff_b_res["from_cache"], false);
    assert_eq!(diff_b_res["bubbles"][0]["translated"], "diffB干净新鲜译文！");
    assert_eq!(diff_b_res["bubbles"][0]["user_edited"], false);

    // R4-H3d: compactA compacts legacy row -> compactB still sees uncompacted baseline.
    let (st, cmp_a_res) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/compact"),
        &server.token,
        &json!({
            "work_id": compact_a,
            "page_hash": compact_hash,
            "items": [{
                "id": "lb1",
                "original": "おはよう",
                "translated": "旧库超长未精简原始台词",
                "direction": "vertical",
                "target_max_chars": 6
            }]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cmp_a_res["bubbles"][0]["translated"], "旧库精简结果A！");
    assert_eq!(cmp_a_res["bubbles"][0]["compacted"], true);
    let (st, cmp_b_cache) = get_json(
        &client,
        &format!("{base}/api/translate/cache/{compact_hash}?work_id={compact_b}"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cmp_b_cache["bubbles"][0]["translated"], "旧库超长未精简原始台词");
    assert_eq!(cmp_b_cache["bubbles"][0]["compacted"], false);

    // R4-I2b: H1 -> H2 -> switch back to H1 & compact -> uncached H3 GET /cache must return compacted H1!
    let (st, ord_h1) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/page"),
        &server.token,
        &json!({ "work_id": order_w, "book_id": order_w, "page_index": 0, "force": false }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let order_hash = ord_h1["page_hash"].as_str().unwrap().to_string();
    assert_eq!(ord_h1["bubbles"][0]["translated"], "I2b-H1初始长句等待精简");

    // Switch to H2 (different style_prompt + switches off).
    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/config"),
        &server.token,
        &json!({
            "enabled": true,
            "provider": "open_ai_compatible",
            "base_url": format!("http://{mock_addr}/v1"),
            "api_key": "{{SECRET_r4http11}}",
            "model": "gpt-4o-mini",
            "style_prompt": "I2bH2Style",
            "skip_readable_hanzi": false,
            "smart_sfx_style": false
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, ord_h2) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/page"),
        &server.token,
        &json!({ "work_id": order_w, "book_id": order_w, "page_index": 0, "force": false }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(ord_h2["bubbles"][0]["translated"], "I2b-H2陈旧模式译文");

    // Switch back to H1 and compact H1.
    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/config"),
        &server.token,
        &json!({
            "enabled": true,
            "provider": "open_ai_compatible",
            "base_url": format!("http://{mock_addr}/v1"),
            "api_key": "{{SECRET_r4http11}}",
            "model": "gpt-4o-mini",
            "style_prompt": DEFAULT_STYLE_PROMPT,
            "skip_readable_hanzi": true,
            "smart_sfx_style": true
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, ord_h1_cmp) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/compact"),
        &server.token,
        &json!({
            "work_id": order_w,
            "page_hash": order_hash,
            "items": [{
                "id": "b1",
                "original": "長いセリフ",
                "translated": "I2b-H1初始长句等待精简",
                "direction": "vertical",
                "target_max_chars": 8
            }]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(ord_h1_cmp["bubbles"][0]["translated"], "I2b-H1精简定稿！");

    // Switch to uncached H3 via locked glossary; GET /cache tier-2 fallback MUST pick compacted H1!
    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/glossary/{order_w}"),
        &server.token,
        &json!({ "entries": [{ "source": "セリフ", "target": "台词H3", "note": "", "locked": true }] }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, ord_h3_fallback) = get_json(
        &client,
        &format!("{base}/api/translate/cache/{order_hash}?work_id={order_w}"),
        &server.token,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(ord_h3_fallback["bubbles"][0]["translated"], "I2b-H1精简定稿！");
    assert_eq!(ord_h3_fallback["bubbles"][0]["compacted"], true);

    let _ = mock_stop.send(());
    server.shutdown().await;
}

#[tokio::test]
async fn translate_r5_compact_token_accounting_and_legacy_stats_dedup_over_http() {
    use rusqlite::{Connection, params};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use yejian_translator::{
        DEFAULT_SOURCE_LANG, DEFAULT_STYLE_PROMPT, TRANSLATIONS_DB_FILENAME,
        compute_context_hash_with_options, compute_page_hash,
    };

    let vlm_calls = Arc::new(AtomicUsize::new(0));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
    let mock_addr = listener.local_addr().expect("mock addr");
    let (mock_stop, mut stop_rx) = oneshot::channel::<()>();

    let calls_srv = Arc::clone(&vlm_calls);
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut stop_rx => break,
                accepted = listener.accept() => {
                    let Ok((stream, _)) = accepted else { break };
                    let calls = Arc::clone(&calls_srv);
                    tokio::spawn(async move {
                        let io = TokioIo::new(stream);
                        let svc = service_fn(move |req: http::Request<hyper::body::Incoming>| {
                            let calls = Arc::clone(&calls);
                            async move {
                                let body_bytes = req
                                    .into_body()
                                    .collect()
                                    .await
                                    .unwrap()
                                    .to_bytes();
                                let body_str = String::from_utf8_lossy(&body_bytes).into_owned();
                                let n = calls.fetch_add(1, Ordering::SeqCst) + 1;

                                let (content, p_tok, c_tok) = if body_str.contains("target_max_chars") {
                                    (
                                        json!({
                                            "items": [{ "id": "lb1", "translated": format!("HTTP精简#{n}") }]
                                        })
                                        .to_string(),
                                        20u64,
                                        10u64,
                                    )
                                } else {
                                    (
                                        json!({
                                            "page_summary": format!("VLM页#{n}"),
                                            "bubbles": [{
                                                "id": "lb1",
                                                "box_2d": [80, 80, 260, 400],
                                                "kind": "dialogue",
                                                "direction": "vertical",
                                                "original": "おはよう",
                                                "translated": format!("VLM新译#{n}"),
                                                "bg_color": "#FFFFFF",
                                                "text_color": "#111111",
                                                "confidence": 0.95
                                            }],
                                            "new_glossary": [],
                                            "new_characters": []
                                        })
                                        .to_string(),
                                        150u64,
                                        50u64,
                                    )
                                };

                                let resp_json = json!({
                                    "choices": [{ "message": { "content": content } }],
                                    "usage": { "prompt_tokens": p_tok, "completion_tokens": c_tok }
                                });
                                let bytes = serde_json::to_vec(&resp_json).unwrap();
                                Ok::<_, Infallible>(
                                    Response::builder()
                                        .status(StatusCode::OK)
                                        .header(header::CONTENT_TYPE, "application/json")
                                        .body(Full::new(Bytes::from(bytes)))
                                        .unwrap(),
                                )
                            }
                        });
                        let _ = http1::Builder::new().serve_connection(io, svc).await;
                    });
                }
            }
        }
    });

    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();

    let png_j1 = make_png_bytes(640, 900, [241, 237, 229]);
    let png_j2 = make_png_bytes(640, 900, [229, 241, 235]);
    let hash_j1 = compute_page_hash(&png_j1);
    let hash_j2 = compute_page_hash(&png_j2);
    let default_ctx_hash = compute_context_hash_with_options(
        &[],
        &[],
        DEFAULT_STYLE_PROMPT,
        DEFAULT_SOURCE_LANG,
        true,
        true,
    );

    // Pre-seed pre-R2 legacy DB with 1 unedited row (j1) and 1 manually edited row (j2).
    {
        let db_path = data_dir.join(TRANSLATIONS_DB_FILENAME);
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE translator_config (
                 id INTEGER PRIMARY KEY CHECK (id = 1),
                 config_json TEXT NOT NULL,
                 updated_at INTEGER NOT NULL
             );
             CREATE TABLE page_translations (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 page_hash TEXT NOT NULL,
                 provider TEXT NOT NULL,
                 model TEXT NOT NULL,
                 target_lang TEXT NOT NULL,
                 glossary_hash TEXT NOT NULL,
                 result_json TEXT NOT NULL,
                 prompt_tokens INTEGER NOT NULL DEFAULT 0,
                 completion_tokens INTEGER NOT NULL DEFAULT 0,
                 edited_count INTEGER NOT NULL DEFAULT 0,
                 created_at INTEGER NOT NULL,
                 UNIQUE(page_hash, provider, model, target_lang, glossary_hash)
             );",
        )
        .unwrap();

        let seed_row = |ph: &str, text: &str, edited: bool, ts: i64| {
            let j = json!({
                "page_hash": ph,
                "provider": "open_ai_compatible",
                "model": "gpt-4o-mini",
                "target_lang": "zh-CN",
                "page_summary": format!("旧库:{text}"),
                "bubbles": [{
                    "id": "lb1",
                    "box_2d": [80, 80, 260, 400],
                    "kind": "dialogue",
                    "direction": "vertical",
                    "original": "おはよう",
                    "translated": text,
                    "bg_color": "#FFFFFF",
                    "text_color": "#111111",
                    "confidence": 0.95,
                    "notes": "",
                    "user_edited": edited
                }],
                "suggested_glossary": [],
                "suggested_characters": [],
                "recent_dialogues": [],
                "from_cache": false,
                "prompt_tokens": 100,
                "completion_tokens": 30,
                "latency_ms": 10,
                "created_at": ts
            })
            .to_string();
            conn.execute(
                "INSERT INTO page_translations (
                     page_hash, provider, model, target_lang, glossary_hash,
                     result_json, prompt_tokens, completion_tokens, edited_count, created_at
                 ) VALUES (?1, 'open_ai_compatible', 'gpt-4o-mini', 'zh-CN', ?2, ?3, 100, 30, ?4, ?5)",
                params![ph, default_ctx_hash, j, if edited { 1i64 } else { 0i64 }, ts],
            )
            .unwrap();
        };

        seed_row(&hash_j1, "待精简旧库超长原句", false, 1_730_000_000_101);
        seed_row(&hash_j2, "v5旧人工精校", true, 1_730_000_000_102);
    }

    let make_cbz = |name: &str, p1: &[u8], salt: u8| -> String {
        let p = tmp.path().join(format!("{name}.cbz"));
        let file = File::create(&p).unwrap();
        let mut writer = ZipWriter::new(file);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        writer.start_file("001.png", opts).unwrap();
        writer.write_all(p1).unwrap();
        let p2 = make_png_bytes(200, 240, [salt, 110, 170]);
        writer.start_file("002.png", opts).unwrap();
        writer.write_all(&p2).unwrap();
        writer.finish().unwrap();
        p.to_string_lossy().to_string()
    };

    let cbz_paths = vec![
        make_cbz("r5WorkC", &png_j1, 11),
        make_cbz("r5WorkY", &png_j2, 22),
    ];

    let server = start_test_server(data_dir, tmp.path().join("ui"), false).await;
    let client = http_client();
    let base = server.base_url();

    let (st, imported) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/library/import"),
        &server.token,
        &json!({ "paths": cbz_paths }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let work_c = imported["imported"][0]["id"].as_str().unwrap().to_string();
    let work_y = imported["imported"][1]["id"].as_str().unwrap().to_string();

    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/config"),
        &server.token,
        &json!({
            "enabled": true,
            "provider": "open_ai_compatible",
            "base_url": format!("http://{mock_addr}/v1"),
            "api_key": "{{SECRET_r5http11}}",
            "model": "gpt-4o-mini",
            "skip_readable_hanzi": true,
            "smart_sfx_style": true
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Baseline stats before any read/compact: 2 pages, 200/60 tokens, 1 edited bubble.
    let (st, s0) = get_json(&client, &format!("{base}/api/translate/stats"), &server.token).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(s0["cached_pages"], 2);
    assert_eq!(s0["total_prompt_tokens"], 200);
    assert_eq!(s0["total_completion_tokens"], 60);
    assert_eq!(s0["edited_bubbles"], 1);

    // R5-P2-2: work_y reads legacy edited page (`from_cache=true`, 0 VLM calls, triggers backfill).
    let (st, hit_y) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/page"),
        &server.token,
        &json!({ "work_id": work_y, "book_id": work_y, "page_index": 0, "force": false }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(hit_y["from_cache"], true);
    assert_eq!(hit_y["bubbles"][0]["translated"], "v5旧人工精校");
    assert_eq!(vlm_calls.load(Ordering::SeqCst), 0);

    let (st, s1) = get_json(&client, &format!("{base}/api/translate/stats"), &server.token).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(s1["cached_pages"], 2, "backfill must not double cached_pages");
    assert_eq!(s1["edited_bubbles"], 1, "backfill must not double edited_bubbles");
    assert_eq!(s1["total_prompt_tokens"], 200);
    assert_eq!(s1["total_completion_tokens"], 60);

    // R5-P2-1: work_c runs text-only compact on legacy j1 (CoW) -> +20 / +10 tokens recorded.
    let (st, cmp1) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/compact"),
        &server.token,
        &json!({
            "work_id": work_c,
            "page_hash": hash_j1,
            "items": [{
                "id": "lb1",
                "original": "おはよう",
                "translated": "待精简旧库超长原句",
                "direction": "vertical",
                "target_max_chars": 6
            }]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cmp1["bubbles"][0]["translated"], "HTTP精简#1");
    assert_eq!(vlm_calls.load(Ordering::SeqCst), 1);

    let (st, s2) = get_json(&client, &format!("{base}/api/translate/stats"), &server.token).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(s2["cached_pages"], 2);
    assert_eq!(s2["edited_bubbles"], 1);
    assert_eq!(s2["total_prompt_tokens"], 220);
    assert_eq!(s2["total_completion_tokens"], 70);

    // Second compact on work_c's now-owned row -> accumulates another +20 / +10 -> 240 / 80.
    let (st, cmp2) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/compact"),
        &server.token,
        &json!({
            "work_id": work_c,
            "page_hash": hash_j1,
            "items": [{
                "id": "lb1",
                "original": "おはよう",
                "translated": "HTTP精简#1",
                "direction": "vertical",
                "target_max_chars": 4
            }]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cmp2["bubbles"][0]["translated"], "HTTP精简#2");

    let (st, s3) = get_json(&client, &format!("{base}/api/translate/stats"), &server.token).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(s3["cached_pages"], 2);
    assert_eq!(s3["edited_bubbles"], 1);
    assert_eq!(s3["total_prompt_tokens"], 240);
    assert_eq!(s3["total_completion_tokens"], 80);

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

#[tokio::test]
async fn translate_style_preset_and_explain_endpoint_work() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
    let mock_addr = listener.local_addr().expect("mock addr");
    let (mock_stop, mut stop_rx) = oneshot::channel::<()>();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut stop_rx => break,
                accepted = listener.accept() => {
                    let Ok((stream, _)) = accepted else { break };
                    tokio::spawn(async move {
                        let io = TokioIo::new(stream);
                        let svc = service_fn(|req: http::Request<hyper::body::Incoming>| async move {
                            let uri = req.uri().to_string();
                            let is_gemini = uri.contains(":generateContent");
                            let body_bytes = req
                                .into_body()
                                .collect()
                                .await
                                .map(|c| c.to_bytes())
                                .unwrap_or_default();
                            let body_str = String::from_utf8_lossy(&body_bytes);
                            assert!(
                                !body_str.contains("image_url") && !body_str.contains("inline_data"),
                                "explain endpoint must send zero images"
                            );
                            let explain_json = json!({
                                "literal": "字面直译示例",
                                "nuance": "带有轻松吐槽语感",
                                "cultural_note": "常见二次元表达",
                                "tone": "轻快吐槽"
                            });
                            let resp_json = if is_gemini {
                                json!({
                                    "candidates": [{
                                        "content": { "parts": [{ "text": explain_json.to_string() }] },
                                        "finishReason": "STOP"
                                    }],
                                    "usageMetadata": {
                                        "promptTokenCount": 33,
                                        "candidatesTokenCount": 22
                                    }
                                })
                            } else {
                                json!({
                                    "choices": [{
                                        "message": { "role": "assistant", "content": explain_json.to_string() }
                                    }],
                                    "usage": {
                                        "prompt_tokens": 44,
                                        "completion_tokens": 26
                                    }
                                })
                            };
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

    let tmp = TempDir::new().expect("tempdir");
    let server = start_test_server(tmp.path().join("data"), tmp.path().join("ui"), false).await;
    let client = http_client();
    let base = server.base_url();

    // 1. Default config returns style_preset = "natural"; invalid preset returns 400.
    let (st, cfg_init) = get_json(&client, &format!("{base}/api/translate/config"), &server.token).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cfg_init["style_preset"], "natural");

    let (st, bad_preset) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/config"),
        &server.token,
        &json!({ "style_preset": "unknown_style" }),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(bad_preset["code"], "invalid_style_preset");

    // 2. Empty original + translated returns 400 empty_explain_input.
    let (st, empty_err) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/explain"),
        &server.token,
        &json!({ "original": "   ", "translated": "" }),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(empty_err["code"], "empty_explain_input");

    // 3. Configure Gemini Native with light_novel preset and call POST /api/translate/explain.
    let (st, cfg_gem) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/config"),
        &server.token,
        &json!({
            "enabled": true,
            "provider": "gemini_native",
            "base_url": format!("http://{mock_addr}"),
            "api_key": "AIza-explain-route-test",
            "model": "gemini-2.5-flash",
            "style_preset": "light_novel"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cfg_gem["style_preset"], "light_novel");

    let (st, exp_gem) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/explain"),
        &server.token,
        &json!({
            "work_id": "w1",
            "original": "マジかよ",
            "translated": "不是吧"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(exp_gem["literal"], "字面直译示例");
    assert_eq!(exp_gem["tone"], "轻快吐槽");

    // 4. Switch to OpenAI Compatible and call POST /api/translate/explain again.
    let (st, cfg_oai) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/config"),
        &server.token,
        &json!({
            "provider": "open_ai_compatible",
            "base_url": format!("http://{mock_addr}/v1"),
            "model": "gpt-4o-mini",
            "style_preset": "literal"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cfg_oai["style_preset"], "literal");

    let (st, exp_oai) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/explain"),
        &server.token,
        &json!({
            "original": "なるほど",
            "translated": "原来如此"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(exp_oai["cultural_note"], "常见二次元表达");

    // 5. Verify both calls accumulated token usage in /api/translate/stats.
    let (st, stats) = get_json(&client, &format!("{base}/api/translate/stats"), &server.token).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(stats["total_prompt_tokens"], 33 + 44);
    assert_eq!(stats["total_completion_tokens"], 22 + 26);

    let _ = mock_stop.send(());
    server.shutdown().await;
}

#[tokio::test]
async fn translate_recap_endpoint_handles_empty_validation_and_both_protocols() {
    use http_body_util::{BodyExt as _, Full};
    use hyper::body::{Bytes, Incoming};
    use hyper::service::service_fn;
    use hyper_util::rt::TokioIo;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let mock_hits = Arc::new(AtomicUsize::new(0));
    let mock_hits_srv = Arc::clone(&mock_hits);

    let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let (mock_stop, mut mock_rx) = tokio::sync::oneshot::channel::<()>();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut mock_rx => break,
                accepted = mock_listener.accept() => {
                    let Ok((stream, _)) = accepted else { break };
                    let hits_conn = Arc::clone(&mock_hits_srv);
                    tokio::spawn(async move {
                        let io = TokioIo::new(stream);
                        let svc = service_fn(move |req: hyper::Request<Incoming>| {
                            let hits_req = Arc::clone(&hits_conn);
                            async move {
                                hits_req.fetch_add(1, Ordering::SeqCst);
                                let path = req.uri().path().to_string();
                                let body_bytes = req.into_body().collect().await.unwrap().to_bytes();
                                let body_str = String::from_utf8_lossy(&body_bytes);
                                assert!(
                                    !body_str.contains("inline_data") && !body_str.contains("image_url"),
                                    "recap endpoint must send zero images"
                                );
                                let recap_json = json!({
                                    "story_recap": "主角在雪山旅馆与神秘访客对峙，目前正核对失窃钥匙的线索。",
                                    "key_events": ["暴风雪封山", "发现失窃钥匙"],
                                    "characters": [
                                        { "name": "白川", "role": "旅馆住客", "relation_note": "掌握关键证词" }
                                    ],
                                    "last_cliffhanger": "停电瞬间走廊传来敲门声。"
                                });
                                let resp_json = if path.contains(":generateContent") {
                                    json!({
                                        "candidates": [{
                                            "content": { "parts": [{ "text": recap_json.to_string() }] },
                                            "finishReason": "STOP"
                                        }],
                                        "usageMetadata": { "promptTokenCount": 55, "candidatesTokenCount": 41 }
                                    })
                                } else {
                                    json!({
                                        "choices": [{
                                            "message": { "role": "assistant", "content": recap_json.to_string() }
                                        }],
                                        "usage": { "prompt_tokens": 64, "completion_tokens": 36 }
                                    })
                                };
                                Ok::<_, std::convert::Infallible>(
                                    hyper::Response::builder()
                                        .status(StatusCode::OK)
                                        .header("content-type", "application/json")
                                        .body(Full::new(Bytes::from(resp_json.to_string())))
                                        .unwrap(),
                                )
                            }
                        });
                        let _ = hyper::server::conn::http1::Builder::new()
                            .serve_connection(io, svc)
                            .await;
                    });
                }
            }
        }
    });

    let tmp = TempDir::new().expect("tempdir");
    let server = start_test_server(tmp.path().join("data"), tmp.path().join("ui"), false).await;
    let client = http_client();
    let base = server.base_url();

    // 1. Empty work_id returns 400 empty_work_id.
    let (st, empty_err) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/recap"),
        &server.token,
        &json!({ "work_id": "   " }),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(empty_err["code"], "empty_work_id");

    // 2. Configure Gemini Native.
    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/config"),
        &server.token,
        &json!({
            "enabled": true,
            "provider": "gemini_native",
            "base_url": format!("http://{mock_addr}"),
            "api_key": "AIza-recap-route-test",
            "model": "gemini-2.5-flash"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 3. Work with no cached summaries/glossary/characters returns has_data=false with 0 upstream calls.
    let (st, no_data) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/recap"),
        &server.token,
        &json!({ "work_id": "work-empty-recap", "work_title": "空记录作品" }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(no_data["has_data"], false);
    assert_eq!(mock_hits.load(Ordering::SeqCst), 0);

    // 4. Save character profile for work-snow-1 and call recap via Gemini Native.
    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/characters/work-snow-1"),
        &server.token,
        &json!({
            "characters": [{
                "name": "白川",
                "aliases": [],
                "first_person": "我",
                "speech_style": "沉稳",
                "relations": "住客",
                "locked": true
            }]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, gem_recap) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/recap"),
        &server.token,
        &json!({ "work_id": "work-snow-1", "work_title": "雪山旅馆", "read_summary_limit": 12 }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(gem_recap["has_data"], true);
    assert_eq!(gem_recap["characters"][0]["name"], "白川");
    assert_eq!(mock_hits.load(Ordering::SeqCst), 1);

    // 5. Switch to OpenAI Compatible and call recap again.
    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/config"),
        &server.token,
        &json!({
            "provider": "open_ai_compatible",
            "base_url": format!("http://{mock_addr}/v1"),
            "model": "gpt-4o-mini"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, oai_recap) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/recap"),
        &server.token,
        &json!({ "work_id": "work-snow-1" }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(oai_recap["has_data"], true);
    assert_eq!(oai_recap["last_cliffhanger"], "停电瞬间走廊传来敲门声。");
    assert_eq!(mock_hits.load(Ordering::SeqCst), 2);

    // 6. Verify both calls accumulated token usage in /api/translate/stats.
    let (st, stats) = get_json(&client, &format!("{base}/api/translate/stats"), &server.token).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(stats["total_prompt_tokens"], 55 + 64);
    assert_eq!(stats["total_completion_tokens"], 41 + 36);

    let _ = mock_stop.send(());
    server.shutdown().await;
}

#[tokio::test]
async fn api_translate_region_validates_box_crops_and_merges_cache() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let tmp = tempfile::tempdir().unwrap();
    let ui_dir = tmp.path().join("ui");
    std::fs::create_dir_all(&ui_dir).unwrap();

    let mock_hits = Arc::new(AtomicUsize::new(0));
    let mock_hits_srv = Arc::clone(&mock_hits);
    let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let (mock_stop, mut mock_stop_rx) = tokio::sync::oneshot::channel::<()>();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut mock_stop_rx => break,
                accepted = mock_listener.accept() => {
                    let Ok((stream, _)) = accepted else { break };
                    let hits = Arc::clone(&mock_hits_srv);
                    tokio::spawn(async move {
                        let io = TokioIo::new(stream);
                        let svc = service_fn(move |_req: http::Request<hyper::body::Incoming>| {
                            let hits = Arc::clone(&hits);
                            async move {
                                let idx = hits.fetch_add(1, Ordering::SeqCst);
                                let content = json!({
                                    "page_summary": "",
                                    "bubbles": [{
                                        "id": format!("m{idx}"),
                                        "box_2d": [200, 200, 800, 800],
                                        "kind": "sign",
                                        "direction": "horizontal",
                                        "original": "注意",
                                        "translated": "小心台阶",
                                        "bg_color": "#FFFFFF",
                                        "text_color": "#111111",
                                        "confidence": 0.92
                                    }],
                                    "new_glossary": [],
                                    "new_characters": []
                                })
                                .to_string();
                                let resp = json!({
                                    "id": "chatcmpl-region-http",
                                    "choices": [{
                                        "index": 0,
                                        "message": { "role": "assistant", "content": content }
                                    }],
                                    "usage": { "prompt_tokens": 33, "completion_tokens": 17 }
                                })
                                .to_string();
                                Ok::<_, std::convert::Infallible>(
                                    http::Response::builder()
                                        .status(http::StatusCode::OK)
                                        .header("content-type", "application/json")
                                        .body(Full::new(Bytes::from(resp)))
                                        .unwrap(),
                                )
                            }
                        });
                        let _ = hyper::server::conn::http1::Builder::new().serve_connection(io, svc).await;
                    });
                }
            }
        }
    });

    let server = start_test_server(tmp.path().join("data"), ui_dir, true).await;
    let base = format!("http://{}", server.addr);
    let client = reqwest::Client::new();

    // Fetch seeded demo book_id
    let (st, lib) = get_json(&client, &format!("{base}/api/library"), &server.token).await;
    assert_eq!(st, StatusCode::OK);
    let book_id = lib["books"][0]["id"].as_str().unwrap().to_string();

    // Configure translator to point at mock OpenAI-compatible server
    let (st, _) = send_json(
        &client,
        reqwest::Method::PUT,
        &format!("{base}/api/translate/config"),
        &server.token,
        &json!({
            "enabled": true,
            "provider": "open_ai_compatible",
            "base_url": format!("http://{mock_addr}/v1"),
            "api_key": "mock-key",
            "model": "gpt-4o-mini",
            "skip_readable_hanzi": false
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 1. Invalid box_2d (ymax <= ymin) -> 400 invalid_region_box
    let (st, err_body) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/region"),
        &server.token,
        &json!({
            "book_id": book_id,
            "page_idx": 0,
            "box_2d": [500, 100, 500, 400]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(err_body["code"], "invalid_region_box");
    assert_eq!(mock_hits.load(Ordering::SeqCst), 0);

    // 2. Valid region translation -> 200 with added_bubbles & total_bubbles
    let (st, reg_body) = send_json(
        &client,
        reqwest::Method::POST,
        &format!("{base}/api/translate/region"),
        &server.token,
        &json!({
            "book_id": book_id,
            "page_idx": 0,
            "work_id": book_id,
            "box_2d": [100, 200, 500, 600]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(reg_body["added_bubbles"].as_array().unwrap().len(), 1);
    assert_eq!(reg_body["total_bubbles"], 1);
    assert_eq!(reg_body["added_bubbles"][0]["translated"], "小心台阶");
    assert!(reg_body["added_bubbles"][0]["id"].as_str().unwrap().starts_with("reg_"));
    assert_eq!(mock_hits.load(Ordering::SeqCst), 1);

    // 3. Verify token stats accumulated
    let (st, stats) = get_json(&client, &format!("{base}/api/translate/stats"), &server.token).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(stats["total_prompt_tokens"], 33);
    assert_eq!(stats["total_completion_tokens"], 17);

    let _ = mock_stop.send(());
    server.shutdown().await;
}
