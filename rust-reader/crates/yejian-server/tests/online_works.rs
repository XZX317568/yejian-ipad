//! End-to-end HTTP tests for the online manga shelf, chapter progress,
//! incognito interception, updates synchronization, and reading history.

use std::net::{IpAddr, Ipv4Addr};
use std::time::Duration;

use reqwest::{Client, Method, Response};
use serde_json::{Value, json};
use yejian_server::{ServerConfig, start_server};

async fn parse_json(resp: Response) -> Value {
    let status = resp.status();
    let bytes = resp.bytes().await.unwrap();
    let val: Value = serde_json::from_slice(&bytes).unwrap_or_else(|e| {
        panic!("invalid JSON ({status}): {e} — {}", String::from_utf8_lossy(&bytes))
    });
    assert!(status.is_success(), "{status}: {val}");
    val
}

async fn req_json(
    client: &Client,
    method: Method,
    url: String,
    token: &str,
    body: Option<Value>,
) -> Value {
    let mut b = client
        .request(method, url)
        .header("X-Yejian-Token", token);
    if let Some(payload) = body {
        b = b
            .header("Content-Type", "application/json")
            .body(payload.to_string());
    }
    parse_json(b.send().await.unwrap()).await
}

#[tokio::test]
async fn online_shelf_follow_progress_incognito_and_history_lifecycle() {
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

    let base = server.base_url();
    let tok = server.token.clone();

    // 1. Add an online manga to the shelf.
    let add_res = req_json(
        &client,
        Method::POST,
        format!("{base}/api/online/works"),
        &tok,
        Some(json!({
            "source_id": "js:live.demo",
            "manga_key": "m-42",
            "title": "深蓝星海",
            "author": "林风",
            "cover_url": "https://example.invalid/c42.jpg",
            "viewer": "rtl",
            "in_library": true,
            "total_chapters": 2,
            "latest_chapter": "第 2 话",
            "latest_chapter_key": "ch-2",
            "known_chapter_keys": ["ch-2", "ch-1"]
        })),
    )
    .await;
    assert_eq!(add_res["ok"], true);
    assert_eq!(add_res["work"]["in_library"], true);
    assert_eq!(add_res["work"]["unread_count"], 2);

    // 2. Verify it appears in BOTH online shelf AND grouped updates.
    let shelf_res = req_json(
        &client,
        Method::GET,
        format!("{base}/api/online/works?in_library=1"),
        &tok,
        None,
    )
    .await;
    assert_eq!(shelf_res["total"], 1);
    assert_eq!(shelf_res["works"][0]["title"], "深蓝星海");

    let updates_res = req_json(
        &client,
        Method::GET,
        format!("{base}/api/library/updates"),
        &tok,
        None,
    )
    .await;
    let groups = updates_res["groups"].as_array().unwrap();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["manga_key"], "m-42");
    assert_eq!(groups[0]["unread_count"], 2);

    // 3. Save mid-chapter progress (page 3 of 10): must NOT mark completed (E04).
    let mid_res = req_json(
        &client,
        Method::PUT,
        format!("{base}/api/online/works/progress"),
        &tok,
        Some(json!({
            "source_id": "js:live.demo",
            "manga_key": "m-42",
            "chapter_key": "ch-1",
            "chapter_title": "第 1 话",
            "chapter_number": 1.0,
            "page": 3,
            "page_count": 10,
            "page_fraction": 0.35
        })),
    )
    .await;
    assert_eq!(mid_res["persisted"], true);
    assert_eq!(mid_res["chapter"]["completed"], false);
    assert_eq!(mid_res["chapter"]["current_page"], 3);
    assert_eq!(mid_res["work"]["unread_count"], 2);

    // 4. Enable incognito mode: progress write must be intercepted server-side.
    req_json(
        &client,
        Method::POST,
        format!("{base}/api/system/incognito"),
        &tok,
        Some(json!({ "incognito": true })),
    )
    .await;

    let incog_res = req_json(
        &client,
        Method::PUT,
        format!("{base}/api/online/works/progress"),
        &tok,
        Some(json!({
            "source_id": "js:live.demo",
            "manga_key": "m-42",
            "chapter_key": "ch-1",
            "page": 9,
            "page_count": 10
        })),
    )
    .await;
    assert_eq!(incog_res["incognito"], true);
    assert_eq!(incog_res["persisted"], false);

    // Confirm state stayed at page 3, NOT page 9.
    let state_after_incog = req_json(
        &client,
        Method::GET,
        format!("{base}/api/online/works/state?source_id=js%3Alive.demo&manga_key=m-42"),
        &tok,
        None,
    )
    .await;
    assert_eq!(state_after_incog["chapters"]["ch-1"]["current_page"], 3);
    assert_eq!(state_after_incog["chapters"]["ch-1"]["completed"], false);

    // Disable incognito & finish ch-1.
    req_json(
        &client,
        Method::POST,
        format!("{base}/api/system/incognito"),
        &tok,
        Some(json!({ "incognito": false })),
    )
    .await;

    let done_res = req_json(
        &client,
        Method::PUT,
        format!("{base}/api/online/works/progress"),
        &tok,
        Some(json!({
            "source_id": "js:live.demo",
            "manga_key": "m-42",
            "chapter_key": "ch-1",
            "chapter_title": "第 1 话",
            "page": 9,
            "page_count": 10
        })),
    )
    .await;
    assert_eq!(done_res["chapter"]["completed"], true);
    assert_eq!(done_res["work"]["unread_count"], 1);

    // 5. Batch mark ch-1 explicitly unread -> unread_count returns to 2.
    let mark_res = req_json(
        &client,
        Method::PATCH,
        format!("{base}/api/online/works/chapters"),
        &tok,
        Some(json!({
            "source_id": "js:live.demo",
            "manga_key": "m-42",
            "chapters": [{ "chapter_key": "ch-1" }],
            "completed": false,
            "explicitly_unread": true
        })),
    )
    .await;
    assert_eq!(mark_res["unread_count"], 2);
    assert_eq!(mark_res["chapters"]["ch-1"]["explicitly_unread"], true);

    // 6. Remove from shelf keeping history: gone from shelf & updates, present in history.
    let del_res = req_json(
        &client,
        Method::DELETE,
        format!("{base}/api/online/works?source_id=js%3Alive.demo&manga_key=m-42&keep_history=1"),
        &tok,
        None,
    )
    .await;
    assert_eq!(del_res["ok"], true);
    assert_eq!(del_res["keep_history"], true);

    let shelf_empty = req_json(
        &client,
        Method::GET,
        format!("{base}/api/online/works?in_library=1"),
        &tok,
        None,
    )
    .await;
    assert_eq!(shelf_empty["total"], 0);

    let hist_res = req_json(
        &client,
        Method::GET,
        format!("{base}/api/online/works?history=1"),
        &tok,
        None,
    )
    .await;
    assert_eq!(hist_res["total"], 1);
    assert_eq!(hist_res["works"][0]["last_chapter_key"], "ch-1");

    server.shutdown().await;
}
