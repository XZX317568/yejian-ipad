//! Home checks the bound installation before using a chapter's page response.
//! All data, scripts and HTTP traffic in this test are local to a temporary library.

use std::net::{IpAddr, Ipv4Addr};
use std::time::Duration;

use reqwest::{Client, Response};
use serde_json::{Value, json};
use yejian_server::{RunningServer, ServerConfig, start_server};

const ID: &str = "js:paper";
const PAGES: &str = "/api/sources/js%3Apaper/pages?manga_key=M&chapter_key=online-3.5";

async fn body(response: Response) -> Value {
    let status = response.status();
    let data: Value = serde_json::from_slice(&response.bytes().await.unwrap()).unwrap();
    assert!(status.is_success(), "{status}: {data}");
    data
}

async fn get(client: &Client, server: &RunningServer, path: &str) -> Response {
    client
        .get(format!("{}{path}", server.base_url()))
        .header("X-Yejian-Token", &server.token)
        .send()
        .await
        .unwrap()
}

async fn install(client: &Client, server: &RunningServer, id: &str, count: usize) -> Value {
    let script = r#"
        registerSource({ id: 'SOURCE_ID', name: 'Paper', version: '1.0.0',
            baseUrl: 'https://serial-qa.invalid', lang: 'zh',
            chapters() { return [{key:'online-3.5', title:'Chapter 3.5', chapter_number:3.5}] },
            pages() { return Array.from({length:PAGE_COUNT}, (_, i) => '/image/' + i) }
        });"#
        .replace("SOURCE_ID", id)
        .replace("PAGE_COUNT", &count.to_string());
    let response = client
        .post(format!("{}/api/sources/js/import", server.base_url()))
        .header("X-Yejian-Token", &server.token)
        .header("Content-Type", "application/json")
        .body(json!({"script":script}).to_string())
        .send()
        .await
        .unwrap();
    body(response).await["source"].clone()
}

async fn instance(client: &Client, server: &RunningServer) -> String {
    let inventory = body(get(client, server, "/api/sources").await).await;
    let value = inventory["js_instances"][ID].as_str().unwrap();
    assert!(!value.is_empty());
    value.to_owned()
}

#[tokio::test]
async fn home_uses_only_the_bound_script_instance_across_page_delivery() {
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

    let source = install(&client, &server, "paper", 7).await;
    assert_eq!(source["id"], ID);
    assert_eq!(source["base_url"], "https://serial-qa.invalid");
    assert_eq!(source["version"], "1.0.0");
    let original = instance(&client, &server).await;
    let chapters =
        body(get(&client, &server, "/api/sources/js%3Apaper/chapters?key=M").await).await;
    assert_eq!(chapters["chapters"][0]["key"], "online-3.5");
    let ordinary = body(get(&client, &server, PAGES).await).await;
    assert_eq!(ordinary["pages"].as_array().unwrap().len(), 7);
    assert_eq!(ordinary["pages"][2]["index"], 2);
    assert_eq!(instance(&client, &server).await, original);

    // Delay consuming the old response, as in the browser reproduction.
    let held = get(&client, &server, PAGES).await;
    install(&client, &server, "other", 7).await;
    install(&client, &server, "other", 2).await;
    assert_eq!(instance(&client, &server).await, original);
    assert_eq!(install(&client, &server, "paper", 2).await, source);
    let live = body(get(&client, &server, PAGES).await).await;
    assert_eq!(live["pages"].as_array().unwrap().len(), 2);
    assert_eq!(body(held).await["pages"], ordinary["pages"]);
    let short = instance(&client, &server).await;
    assert_ne!(short, original);

    // Even switching back to the original script cannot revive a held response.
    assert_eq!(install(&client, &server, "paper", 7).await, source);
    let restored = instance(&client, &server).await;
    assert_ne!(restored, original);
    assert_ne!(restored, short);
    server.shutdown().await;
}
