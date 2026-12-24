//! End-to-end HTTP integration tests for Aidoku & JS source repository
//! subscription, live index fetching, deletion, restart persistence, and URL validation.

use std::convert::Infallible;
use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use bytes::Bytes;
use http::{Response, StatusCode};
use http_body_util::Full;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use reqwest::{Client, Method};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use yejian_server::{RunningServer, ServerConfig, start_server};

struct MockRepoServer {
    base_url: String,
    aidoku_hits: Arc<AtomicUsize>,
    js_hits: Arc<AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}

impl MockRepoServer {
    async fn start() -> Self {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let aidoku_hits = Arc::new(AtomicUsize::new(0));
        let js_hits = Arc::new(AtomicUsize::new(0));

        let aidoku_counter = Arc::clone(&aidoku_hits);
        let js_counter = Arc::clone(&js_hits);
        let task = tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let aidoku_counter = Arc::clone(&aidoku_counter);
                let js_counter = Arc::clone(&js_counter);
                tokio::spawn(async move {
                    let service = service_fn(move |req: http::Request<hyper::body::Incoming>| {
                        let aidoku_counter = Arc::clone(&aidoku_counter);
                        let js_counter = Arc::clone(&js_counter);
                        async move {
                            let path = req.uri().path();
                            let (status, body) = match path {
                                "/aidoku/index.json" => {
                                    let hit = aidoku_counter.fetch_add(1, Ordering::SeqCst) + 1;
                                    (
                                        StatusCode::OK,
                                        json!({
                                            "name": "Mock Aidoku Repo",
                                            "sources": [
                                                {
                                                    "id": "zh.alpha",
                                                    "name": "Alpha Manga",
                                                    "version": hit,
                                                    "downloadURL": "packages/alpha.aix",
                                                    "iconURL": "icons/alpha.png",
                                                    "languages": ["zh", "en"],
                                                    "contentRating": 0,
                                                    "baseURL": "https://alpha.invalid"
                                                },
                                                {
                                                    "id": "ja.beta",
                                                    "name": "Beta Comics",
                                                    "version": 2,
                                                    "downloadURL": "packages/beta.aix",
                                                    "languages": ["ja"],
                                                    "contentRating": 1
                                                }
                                            ]
                                        })
                                        .to_string(),
                                    )
                                }
                                "/aidoku/legacy.json" => (
                                    StatusCode::OK,
                                    json!([
                                        {
                                            "id": "zh.legacy",
                                            "name": "Legacy Source",
                                            "version": 3,
                                            "file": "Legacy.aix",
                                            "lang": "zh",
                                            "nsfw": 0
                                        }
                                    ])
                                    .to_string(),
                                ),
                                "/js/index.json" => {
                                    let hit = js_counter.fetch_add(1, Ordering::SeqCst) + 1;
                                    (
                                        StatusCode::OK,
                                        json!({
                                            "sources": [
                                                {
                                                    "id": "demo_zh",
                                                    "name": "Demo JS Source",
                                                    "lang": "zh",
                                                    "version": format!("1.0.{hit}"),
                                                    "download_url": "scripts/demo_zh.js",
                                                    "icon_url": "icons/demo_zh.png",
                                                    "base_url": "https://demo-js.invalid",
                                                    "dialect": "yejian",
                                                    "description": "Mock JS source for tests"
                                                },
                                                {
                                                    "id": "demo_en",
                                                    "name": "Demo Mangayomi",
                                                    "lang": "en",
                                                    "version": "2.1.0",
                                                    "downloadUrl": "scripts/demo_en.js",
                                                    "dialect": "mangayomi"
                                                }
                                            ]
                                        })
                                        .to_string(),
                                    )
                                }
                                "/js/extra.json" => (
                                    StatusCode::OK,
                                    json!([
                                        {
                                            "id": "extra_one",
                                            "name": "Extra JS",
                                            "lang": "multi",
                                            "version": "0.5.0",
                                            "url": "scripts/extra.js"
                                        }
                                    ])
                                    .to_string(),
                                ),
                                "/broken.json" => (
                                    StatusCode::INTERNAL_SERVER_ERROR,
                                    json!({ "error": "upstream down" }).to_string(),
                                ),
                                _ => (
                                    StatusCode::NOT_FOUND,
                                    json!({ "error": "not found" }).to_string(),
                                ),
                            };
                            Ok::<_, Infallible>(
                                Response::builder()
                                    .status(status)
                                    .header("content-type", "application/json")
                                    .body(Full::new(Bytes::from(body)))
                                    .unwrap(),
                            )
                        }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(socket), service)
                        .await;
                });
            }
        });

        Self {
            base_url,
            aidoku_hits,
            js_hits,
            task,
        }
    }
}

impl Drop for MockRepoServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn enc(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

fn test_client() -> Client {
    Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(15))
        .build()
        .unwrap()
}

async fn boot_server(data_dir: PathBuf, ui_dir: PathBuf) -> RunningServer {
    start_server(ServerConfig {
        data_dir,
        ui_dir,
        host: IpAddr::V4(Ipv4Addr::LOCALHOST),
        port: 0,
        token_override: None,
        seed_demo: false,
    })
    .await
    .unwrap()
}

async fn call_json(
    client: &Client,
    server: &RunningServer,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut req = client
        .request(method, format!("{}{path}", server.base_url()))
        .header("X-Yejian-Token", &server.token);
    if let Some(payload) = body {
        req = req
            .header("Content-Type", "application/json")
            .body(payload.to_string());
    }
    let resp = req.send().await.unwrap();
    let status = resp.status();
    let raw = resp.bytes().await.unwrap();
    let val: Value = serde_json::from_slice(&raw).unwrap_or_else(|e| {
        panic!(
            "invalid JSON ({status}) for {path}: {e} — {}",
            String::from_utf8_lossy(&raw)
        )
    });
    (status, val)
}

#[tokio::test]
async fn aidoku_repos_full_lifecycle_and_restart_persistence() {
    let root = tempfile::tempdir().unwrap();
    let data_dir = root.path().join("data");
    let ui_dir = root.path().join("ui");
    std::fs::create_dir(&ui_dir).unwrap();

    let mock = MockRepoServer::start().await;
    let client = test_client();
    let server = boot_server(data_dir.clone(), ui_dir.clone()).await;

    let aidoku_url = format!("{}/aidoku/index.json", mock.base_url);
    let legacy_url = format!("{}/aidoku/legacy.json", mock.base_url);

    // 1. Add primary Aidoku repo (with surrounding whitespace to verify trim + dedup).
    let (st, add_res) = call_json(
        &client,
        &server,
        Method::POST,
        "/api/sources/aidoku/repos",
        Some(json!({ "url": format!("  {aidoku_url}  ") })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{add_res}");
    assert_eq!(add_res["ok"], true);
    assert_eq!(add_res["repo_url"], aidoku_url);
    assert_eq!(add_res["index"]["sources"].as_array().unwrap().len(), 2);

    // Re-adding the same URL must not create duplicates.
    let (st, _) = call_json(
        &client,
        &server,
        Method::POST,
        "/api/sources/aidoku/repos",
        Some(json!({ "url": aidoku_url })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 2. Visible in /api/sources/aidoku/repos, /api/sources/repos, and /api/sources.
    let (st, list_res) = call_json(
        &client,
        &server,
        Method::GET,
        "/api/sources/aidoku/repos",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list_res["repos"], json!([aidoku_url]));

    let (st, inv_res) = call_json(&client, &server, Method::GET, "/api/sources", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(inv_res["aidoku_repos"], json!([aidoku_url]));

    // 3. Re-fetch live entries via GET /api/sources/aidoku/repos/entries?url=...
    let hits_before = mock.aidoku_hits.load(Ordering::SeqCst);
    let (st, entries_res) = call_json(
        &client,
        &server,
        Method::GET,
        &format!("/api/sources/aidoku/repos/entries?url={}", enc(&aidoku_url)),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{entries_res}");
    assert_eq!(mock.aidoku_hits.load(Ordering::SeqCst), hits_before + 1);
    assert_eq!(entries_res["url"], aidoku_url);
    assert_eq!(entries_res["index"]["name"], "Mock Aidoku Repo");
    let sources = entries_res["sources"].as_array().unwrap();
    assert_eq!(sources.len(), 2);
    assert_eq!(entries_res["index"]["sources"], entries_res["sources"]);
    assert_eq!(sources[0]["id"], "zh.alpha");
    assert_eq!(
        sources[0]["download_url"],
        format!("{}/aidoku/packages/alpha.aix", mock.base_url)
    );
    assert_eq!(
        sources[0]["icon_url"],
        format!("{}/aidoku/icons/alpha.png", mock.base_url)
    );
    // Live version incremented on mock server to prove fresh fetch.
    assert_eq!(sources[0]["version"], (hits_before + 1) as i64);

    // Fetching an unsubscribed repo index must work without auto-subscribing it.
    let (st, legacy_entries) = call_json(
        &client,
        &server,
        Method::GET,
        &format!("/api/sources/aidoku/repos/entries?url={}", enc(&legacy_url)),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{legacy_entries}");
    assert_eq!(legacy_entries["sources"].as_array().unwrap().len(), 1);
    assert_eq!(legacy_entries["sources"][0]["id"], "zh.legacy");
    let (st, still_one) = call_json(
        &client,
        &server,
        Method::GET,
        "/api/sources/aidoku/repos",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(still_one["repos"], json!([aidoku_url]));

    // 4. Add second repo, delete it via compatibility alias DELETE /api/sources/repos?url=...
    let (st, _) = call_json(
        &client,
        &server,
        Method::POST,
        "/api/sources/aidoku/repos",
        Some(json!({ "url": legacy_url })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, del_alias) = call_json(
        &client,
        &server,
        Method::DELETE,
        &format!("/api/sources/repos?url={}", enc(&legacy_url)),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{del_alias}");
    assert_eq!(del_alias["ok"], true);
    assert_eq!(del_alias["removed"], true);
    assert_eq!(del_alias["repos"], json!([aidoku_url]));

    // Deleting an already removed repo returns removed: false.
    let (st, del_again) = call_json(
        &client,
        &server,
        Method::DELETE,
        &format!("/api/sources/aidoku/repos?url={}", enc(&legacy_url)),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{del_again}");
    assert_eq!(del_again["ok"], true);
    assert_eq!(del_again["removed"], false);
    assert_eq!(del_again["repos"], json!([aidoku_url]));

    // 5. Restart server: partial deletion persisted, primary repo remains.
    server.shutdown().await;
    let server = boot_server(data_dir.clone(), ui_dir.clone()).await;
    let (st, after_restart_1) = call_json(
        &client,
        &server,
        Method::GET,
        "/api/sources/aidoku/repos",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(after_restart_1["repos"], json!([aidoku_url]));

    // 6. Delete the remaining repo and verify empty list persists across restart.
    let (st, del_last) = call_json(
        &client,
        &server,
        Method::DELETE,
        &format!("/api/sources/aidoku/repos?url={}", enc(&aidoku_url)),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{del_last}");
    assert_eq!(del_last["ok"], true);
    assert_eq!(del_last["removed"], true);
    assert_eq!(del_last["repos"], json!([]));

    server.shutdown().await;
    let server = boot_server(data_dir, ui_dir).await;
    let (st, after_restart_2) = call_json(
        &client,
        &server,
        Method::GET,
        "/api/sources/aidoku/repos",
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(after_restart_2["repos"], json!([]));

    let (st, inv_after) = call_json(&client, &server, Method::GET, "/api/sources", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(inv_after["aidoku_repos"], json!([]));

    server.shutdown().await;
}

#[tokio::test]
async fn js_repos_full_lifecycle_and_restart_persistence() {
    let root = tempfile::tempdir().unwrap();
    let data_dir = root.path().join("data");
    let ui_dir = root.path().join("ui");
    std::fs::create_dir(&ui_dir).unwrap();

    let mock = MockRepoServer::start().await;
    let client = test_client();
    let server = boot_server(data_dir.clone(), ui_dir.clone()).await;

    let js_url = format!("{}/js/index.json", mock.base_url);
    let extra_url = format!("{}/js/extra.json", mock.base_url);

    // 1. Add JS repo (with whitespace to check trim & dedup).
    let (st, add_res) = call_json(
        &client,
        &server,
        Method::POST,
        "/api/sources/js/repos",
        Some(json!({ "url": format!("  {js_url}  ") })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{add_res}");
    assert_eq!(add_res["ok"], true);
    assert_eq!(add_res["repo_url"], js_url);
    let initial_entries = add_res["entries"].as_array().unwrap();
    assert_eq!(initial_entries.len(), 2);
    assert_eq!(initial_entries[0]["id"], "demo_zh");
    assert_eq!(
        initial_entries[0]["download_url"],
        format!("{}/js/scripts/demo_zh.js", mock.base_url)
    );

    // Re-adding same URL must not duplicate.
    let (st, _) = call_json(
        &client,
        &server,
        Method::POST,
        "/api/sources/js/repos",
        Some(json!({ "url": js_url })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // 2. Visible in /api/sources/js/repos and /api/sources.
    let (st, list_res) = call_json(&client, &server, Method::GET, "/api/sources/js/repos", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list_res["repos"], json!([js_url]));

    let (st, inv_res) = call_json(&client, &server, Method::GET, "/api/sources", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(inv_res["js_repos"], json!([js_url]));

    // 3. Re-fetch live JS entries via GET /api/sources/js/repos/entries?url=...
    let hits_before = mock.js_hits.load(Ordering::SeqCst);
    let (st, entries_res) = call_json(
        &client,
        &server,
        Method::GET,
        &format!("/api/sources/js/repos/entries?url={}", enc(&js_url)),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{entries_res}");
    assert_eq!(mock.js_hits.load(Ordering::SeqCst), hits_before + 1);
    assert_eq!(entries_res["url"], js_url);
    let entries = entries_res["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries_res["sources"], entries_res["entries"]);
    assert_eq!(entries[0]["id"], "demo_zh");
    assert_eq!(entries[0]["name"], "Demo JS Source");
    assert_eq!(entries[0]["lang"], "zh");
    assert_eq!(entries[0]["version"], format!("1.0.{}", hits_before + 1));
    assert_eq!(
        entries[0]["download_url"],
        format!("{}/js/scripts/demo_zh.js", mock.base_url)
    );
    assert_eq!(entries[0]["dialect"], "yejian_venera");
    assert_eq!(entries[1]["id"], "demo_en");
    assert_eq!(entries[1]["dialect"], "mangayomi");

    // Fetching an unsubscribed JS repo must not auto-subscribe it.
    let (st, extra_res) = call_json(
        &client,
        &server,
        Method::GET,
        &format!("/api/sources/js/repos/entries?url={}", enc(&extra_url)),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{extra_res}");
    assert_eq!(extra_res["entries"].as_array().unwrap().len(), 1);
    assert_eq!(extra_res["entries"][0]["id"], "extra_one");
    let (st, list_check) = call_json(&client, &server, Method::GET, "/api/sources/js/repos", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list_check["repos"], json!([js_url]));

    // 4. Delete JS repo via DELETE /api/sources/js/repos?url=...
    let (st, del_res) = call_json(
        &client,
        &server,
        Method::DELETE,
        &format!("/api/sources/js/repos?url={}", enc(&js_url)),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{del_res}");
    assert_eq!(del_res["ok"], true);
    assert_eq!(del_res["removed"], true);
    assert_eq!(del_res["repos"], json!([]));

    // Deleting again returns removed: false.
    let (st, del_again) = call_json(
        &client,
        &server,
        Method::DELETE,
        &format!("/api/sources/js/repos?url={}", enc(&js_url)),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{del_again}");
    assert_eq!(del_again["ok"], true);
    assert_eq!(del_again["removed"], false);
    assert_eq!(del_again["repos"], json!([]));

    // 5. Restart server and verify deletion persists.
    server.shutdown().await;
    let server = boot_server(data_dir, ui_dir).await;
    let (st, list_after) = call_json(&client, &server, Method::GET, "/api/sources/js/repos", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list_after["repos"], json!([]));

    let (st, inv_after) = call_json(&client, &server, Method::GET, "/api/sources", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(inv_after["js_repos"], json!([]));

    server.shutdown().await;
}

#[tokio::test]
async fn repo_routes_reject_invalid_urls_with_400_bad_request() {
    let root = tempfile::tempdir().unwrap();
    let data_dir = root.path().join("data");
    let ui_dir = root.path().join("ui");
    std::fs::create_dir(&ui_dir).unwrap();

    let mock = MockRepoServer::start().await;
    let client = test_client();
    let server = boot_server(data_dir, ui_dir).await;

    let endpoints = [
        (Method::DELETE, "/api/sources/aidoku/repos"),
        (Method::DELETE, "/api/sources/repos"),
        (Method::GET, "/api/sources/aidoku/repos/entries"),
        (Method::DELETE, "/api/sources/js/repos"),
        (Method::GET, "/api/sources/js/repos/entries"),
    ];

    let bad_queries = [
        "",
        "?url=",
        "?url=%20%20%20",
        "?url=ftp%3A%2F%2F127.0.0.1%2Findex.json",
        "?url=file%3A%2F%2F%2Fetc%2Fpasswd",
        "?url=javascript%3Aalert(1)",
        "?url=not-a-valid-url",
        "?url=http%3A%2F%2F",
    ];

    for (method, path) in endpoints {
        for qs in bad_queries {
            let full = format!("{path}{qs}");
            let (st, body) = call_json(&client, &server, method.clone(), &full, None).await;
            assert_eq!(
                st,
                StatusCode::BAD_REQUEST,
                "expected 400 for {method} {full}, got {st}: {body}"
            );
            assert_eq!(
                body["code"], "bad_request",
                "expected bad_request code for {method} {full}, got {body}"
            );
        }
    }

    // Upstream HTTP 500 surfaces as 502 Bad Gateway rather than 400.
    let broken_url = format!("{}/broken.json", mock.base_url);
    for path in [
        "/api/sources/aidoku/repos/entries",
        "/api/sources/js/repos/entries",
    ] {
        let (st, body) = call_json(
            &client,
            &server,
            Method::GET,
            &format!("{path}?url={}", enc(&broken_url)),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::BAD_GATEWAY, "{path}: {body}");
    }

    server.shutdown().await;
}
