//! Real HTTP routes against synthetic, loopback-only Suwayomi connections.

use std::convert::Infallible;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use http::{Response, StatusCode};
use http_body_util::{BodyExt, Full};
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use reqwest::{Client, Method};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use yejian_server::{RunningServer, ServerConfig, start_server};

const RAW_ID: &str = "5148895169070562838";
const SOURCE_PATH: &str = "/api/sources/mihon%3Anas%3A5148895169070562838";
const INVENTORY: &str = "/api/sources?batch_preview=1";

struct Upstream {
    url: String,
    queries: Arc<Mutex<Vec<String>>>,
    listener: tokio::task::JoinHandle<()>,
}

impl Upstream {
    async fn start() -> Self {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let queries = Arc::new(Mutex::new(Vec::new()));
        let log = Arc::clone(&queries);
        let listener = tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let log = Arc::clone(&log);
                tokio::spawn(async move {
                    let service = service_fn(move |req: http::Request<hyper::body::Incoming>| {
                        let log = Arc::clone(&log);
                        async move {
                            assert_eq!(req.uri().path(), "/api/graphql");
                            let bytes = req.into_body().collect().await.unwrap().to_bytes();
                            let body: Value = serde_json::from_slice(&bytes).unwrap();
                            let data = if body["query"].as_str().unwrap().contains("query Sources")
                            {
                                json!({ "sources": { "nodes": [{
                                    "id": RAW_ID, "name": "MangaDex", "lang": "zh-Hans",
                                    "baseUrl": "https://mangadex.org",
                                }] } })
                            } else {
                                let input = &body["variables"]["input"];
                                assert_eq!(input["source"], RAW_ID);
                                assert_eq!(input["type"], "SEARCH");
                                assert_eq!(input["page"], 1);
                                let query = input["query"].as_str().unwrap();
                                log.lock().unwrap().push(query.to_owned());
                                json!({ "fetchSourceManga": { "hasNextPage": false, "mangas": [{
                                    "id": 70, "title": query,
                                    "url": "/manga/e6143ba3-16cb-4014-aa21-000000000001",
                                }] } })
                            };
                            Ok::<_, Infallible>(
                                Response::builder()
                                    .header("content-type", "application/json")
                                    .body(Full::new(Bytes::from(
                                        json!({ "data": data }).to_string(),
                                    )))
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
            url,
            queries,
            listener,
        }
    }

    fn saw(&self, expected: &[&str]) {
        assert_eq!(
            self.queries
                .lock()
                .unwrap()
                .iter()
                .map(String::as_str)
                .collect::<Vec<_>>(),
            expected
        );
    }
}

impl Drop for Upstream {
    fn drop(&mut self) {
        self.listener.abort();
    }
}

async fn call(
    client: &Client,
    server: &RunningServer,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut request = client
        .request(method, format!("{}{path}", server.base_url()))
        .header("X-Yejian-Token", &server.token);
    if let Some(body) = body {
        request = request
            .header("Content-Type", "application/json")
            .body(body.to_string());
    }
    let reply = request.send().await.unwrap();
    let status = reply.status();
    (
        status,
        serde_json::from_slice(&reply.bytes().await.unwrap()).unwrap(),
    )
}

async fn guard(client: &Client, server: &RunningServer) -> String {
    let (status, inventory) = call(client, server, Method::GET, INVENTORY, None).await;
    assert_eq!(status, StatusCode::OK, "{inventory}");
    let id = format!("mihon:nas:{RAW_ID}");
    inventory["batch_preview_guards"][id.as_str()]
        .as_str()
        .unwrap()
        .to_owned()
}

async fn configure(
    client: &Client,
    server: &RunningServer,
    upstream: &Upstream,
    token: &str,
    sync: bool,
) {
    let (status, body) = call(
        client,
        server,
        Method::POST,
        "/api/sources/suwayomi/servers",
        Some(json!({
            "id": "nas", "name": "Fixture NAS", "base_url": upstream.url, "auth_mode": "bearer",
            "token": token, "sync": sync,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    if sync {
        assert_eq!(body["synced_count"], 1);
    }
}

async fn enabled(client: &Client, server: &RunningServer, enabled: bool) {
    let (status, body) = call(
        client,
        server,
        Method::PATCH,
        SOURCE_PATH,
        Some(json!({ "enabled": enabled })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

async fn browse(
    client: &Client,
    server: &RunningServer,
    query: &str,
    guard: &str,
) -> (StatusCode, Value) {
    call(
        client,
        server,
        Method::POST,
        &format!("{SOURCE_PATH}/batch-preview"),
        Some(json!({ "query": query, "guard": guard })),
    )
    .await
}

async fn rejected(client: &Client, server: &RunningServer, query: &str, guard: &str) {
    let (status, body) = browse(client, server, query, guard).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "batch_source_changed");
    assert!(!body.to_string().contains(query));
}

#[tokio::test]
async fn preview_dispatch_checks_current_connection_without_changing_legacy_browse() {
    let root = tempfile::tempdir().unwrap();
    let ui_dir = root.path().join("ui");
    std::fs::create_dir(&ui_dir).unwrap();
    let server = start_server(ServerConfig {
        data_dir: root.path().join("data"),
        ui_dir,
        host: IpAddr::V4(Ipv4Addr::LOCALHOST),
        port: 0,
        token_override: None,
        seed_demo: false,
    })
    .await
    .unwrap();
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(15))
        .build()
        .unwrap();
    let original = Upstream::start().await;
    let replacement = Upstream::start().await;
    configure(&client, &server, &original, "synthetic-token-a", true).await;
    let (status, plain) = call(&client, &server, Method::GET, "/api/sources", None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(plain.get("batch_preview_guards").is_none());
    let first_guard = guard(&client, &server).await;

    let (status, page) = browse(&client, &server, "synthetic A", &first_guard).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(page["entries"][0]["title"], "synthetic A");
    original.saw(&["synthetic A"]);
    replacement.saw(&[]);

    // #8: the next request has an enabled inventory snapshot, now stale.
    let stale = guard(&client, &server).await;
    enabled(&client, &server, false).await;
    rejected(&client, &server, "blocked while disabled", &stale).await;
    original.saw(&["synthetic A"]);
    replacement.saw(&[]);

    // Legacy direct browsing has no new protocol requirement or enabled check.
    let (status, page) = call(
        &client,
        &server,
        Method::POST,
        &format!("{SOURCE_PATH}/browse"),
        Some(json!({ "query": "legacy one", "page": 1 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{page}");
    original.saw(&["synthetic A", "legacy one"]);

    enabled(&client, &server, true).await;
    let stale = guard(&client, &server).await;
    configure(&client, &server, &replacement, "synthetic-token-a", false).await;
    rejected(&client, &server, "blocked on replacement", &stale).await;
    original.saw(&["synthetic A", "legacy one"]);
    replacement.saw(&[]);

    // Address and source ID are unchanged, but the full connection includes auth.
    let stale = guard(&client, &server).await;
    configure(&client, &server, &replacement, "synthetic-token-b", false).await;
    rejected(&client, &server, "blocked on credential rotation", &stale).await;
    replacement.saw(&[]);

    let current = guard(&client, &server).await;
    let (status, page) = browse(&client, &server, "synthetic B", &current).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(page["entries"][0]["title"], "synthetic B");
    original.saw(&["synthetic A", "legacy one"]);
    replacement.saw(&["synthetic B"]);
    server.shutdown().await;
}
