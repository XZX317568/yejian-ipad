//! End-to-end integration tests for `yejian-translator` using real localhost `hyper`
//! mock servers for both Gemini Native API and OpenAI-Compatible API.

use std::convert::Infallible;
use std::future::Future;
use std::io::Cursor;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use image::{DynamicImage, Rgb, RgbImage};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::net::TcpListener;

use yejian_translator::{
    GlossaryEntry, PrefetchEvent, PrefetchPageItem, ProviderKind, TranslatorConfig,
    TranslatorService,
};

#[derive(Debug, Clone)]
struct CapturedRequest {
    method: String,
    uri: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl CapturedRequest {
    fn header(&self, name: &str) -> Option<&str> {
        let lower = name.to_ascii_lowercase();
        self.headers
            .iter()
            .find(|(k, _)| k == &lower)
            .map(|(_, v)| v.as_str())
    }

    fn json_body(&self) -> Value {
        serde_json::from_slice(&self.body).expect("captured HTTP body should be valid JSON")
    }
}

type BoxMockFuture = Pin<Box<dyn Future<Output = (StatusCode, String)> + Send>>;
type MockHandler = Arc<dyn Fn(CapturedRequest) -> BoxMockFuture + Send + Sync>;

struct MockServer {
    addr: SocketAddr,
    requests: Arc<Mutex<Vec<CapturedRequest>>>,
    hit_count: Arc<AtomicUsize>,
    _handle: tokio::task::JoinHandle<()>,
}

impl MockServer {
    async fn start<F, Fut>(handler: F) -> Self
    where
        F: Fn(CapturedRequest) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = (StatusCode, String)> + Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let hit_count = Arc::new(AtomicUsize::new(0));
        let wrapped: MockHandler = Arc::new(move |req| Box::pin(handler(req)));

        let reqs_clone = Arc::clone(&requests);
        let hits_clone = Arc::clone(&hit_count);

        let handle = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let handler = Arc::clone(&wrapped);
                let reqs = Arc::clone(&reqs_clone);
                let hits = Arc::clone(&hits_clone);

                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req: Request<Incoming>| {
                        let handler = Arc::clone(&handler);
                        let reqs = Arc::clone(&reqs);
                        let hits = Arc::clone(&hits);
                        async move {
                            let method = req.method().to_string();
                            let uri = req.uri().to_string();
                            let headers = req
                                .headers()
                                .iter()
                                .map(|(k, v)| {
                                    (
                                        k.as_str().to_ascii_lowercase(),
                                        v.to_str().unwrap_or("").to_string(),
                                    )
                                })
                                .collect();
                            let body = req
                                .into_body()
                                .collect()
                                .await
                                .map(|c| c.to_bytes().to_vec())
                                .unwrap_or_default();

                            let captured = CapturedRequest {
                                method,
                                uri,
                                headers,
                                body,
                            };
                            hits.fetch_add(1, Ordering::SeqCst);
                            reqs.lock().push(captured.clone());

                            let (status, resp_body) = handler(captured).await;
                            let resp = Response::builder()
                                .status(status)
                                .header("content-type", "application/json")
                                .body(Full::new(Bytes::from(resp_body)))
                                .unwrap();
                            Ok::<_, Infallible>(resp)
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        Self {
            addr,
            requests,
            hit_count,
            _handle: handle,
        }
    }

    fn base_url(&self) -> String {
        format!("http://{}", self.addr)
    }

    fn hits(&self) -> usize {
        self.hit_count.load(Ordering::SeqCst)
    }

    fn captured_requests(&self) -> Vec<CapturedRequest> {
        self.requests.lock().clone()
    }
}

fn make_test_png(width: u32, height: u32, tint: [u8; 3]) -> Vec<u8> {
    let img = RgbImage::from_pixel(width, height, Rgb(tint));
    let mut cursor = Cursor::new(Vec::new());
    DynamicImage::ImageRgb8(img)
        .write_to(&mut cursor, image::ImageFormat::Png)
        .unwrap();
    cursor.into_inner()
}

fn gemini_ok_response(inner_json: Value, prompt_tokens: u64, completion_tokens: u64) -> String {
    json!({
        "candidates": [
            {
                "content": {
                    "role": "model",
                    "parts": [
                        { "text": serde_json::to_string(&inner_json).unwrap() }
                    ]
                },
                "finishReason": "STOP"
            }
        ],
        "usageMetadata": {
            "promptTokenCount": prompt_tokens,
            "candidatesTokenCount": completion_tokens,
            "totalTokenCount": prompt_tokens + completion_tokens
        }
    })
    .to_string()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gemini_native_protocol_cache_hit_and_token_stats() {
    let expected_key = "gem-mock-secret-2026".to_string();

    let server = MockServer::start(move |_req| async move {
        let model_json = json!({
            "page_summary": "路飞在港口大喊着让大家等等他。",
            "bubbles": [
                {
                    "id": "b1",
                    "box_2d": [120, 640, 295, 810],
                    "kind": "dialogue",
                    "direction": "vertical",
                    "original": "待ってくれ！",
                    "translated": "等等我！",
                    "notes": "兴奋喊话",
                    "bg_color": "#FFFFFF",
                    "text_color": "#111111",
                    "confidence": 0.96
                }
            ],
            "new_glossary": [
                { "source": "ルフィ", "target": "路飞", "note": "主角，男，直爽口吻" }
            ]
        });
        (StatusCode::OK, gemini_ok_response(model_json, 1420, 280))
    })
    .await;

    let tmp = tempfile::tempdir().unwrap();
    let svc = TranslatorService::open(tmp.path()).unwrap();

    let cfg = TranslatorConfig {
        enabled: true,
        provider: ProviderKind::GeminiNative,
        base_url: server.base_url(),
        api_key: expected_key.clone(),
        model: "gemini-2.5-flash".to_string(),
        ..TranslatorConfig::default()
    };
    svc.save_config(cfg).unwrap();
    assert!(svc.is_ready());

    let page_png = make_test_png(1200, 1800, [250, 248, 244]);
    let prev = vec!["上一页他们准备启航。".to_string()];

    // First call hits Mock Gemini Server.
    let res1 = svc
        .translate_page("work-one-piece", &page_png, &prev, false)
        .await
        .unwrap();
    assert!(!res1.from_cache);
    assert_eq!(res1.provider, ProviderKind::GeminiNative);
    assert_eq!(res1.model, "gemini-2.5-flash");
    assert_eq!(res1.prompt_tokens, 1420);
    assert_eq!(res1.completion_tokens, 280);
    assert_eq!(res1.bubbles.len(), 1);
    assert_eq!(res1.bubbles[0].id, "b1");
    assert_eq!(res1.bubbles[0].translated, "等等我！");
    assert_eq!(res1.bubbles[0].box_2d, [120, 640, 295, 810]);
    assert_eq!(res1.suggested_glossary.len(), 1);
    assert_eq!(server.hits(), 1);

    // Inspect exact Gemini Native HTTP protocol structure.
    let reqs = server.captured_requests();
    assert_eq!(reqs.len(), 1);
    assert_eq!(reqs[0].method, "POST");
    assert_eq!(
        reqs[0].uri,
        "/v1beta/models/gemini-2.5-flash:generateContent"
    );
    assert!(!reqs[0].uri.contains(&expected_key));
    assert_eq!(
        reqs[0].header("x-goog-api-key"),
        Some(expected_key.as_str())
    );

    let body = reqs[0].json_body();
    assert!(body["system_instruction"]["parts"][0]["text"]
        .as_str()
        .unwrap()
        .contains("zh-CN"));
    assert_eq!(
        body["contents"][0]["parts"][0]["inline_data"]["mime_type"],
        "image/jpeg"
    );
    assert!(!body["contents"][0]["parts"][0]["inline_data"]["data"]
        .as_str()
        .unwrap()
        .is_empty());
    assert!(body["contents"][0]["parts"][1]["text"]
        .as_str()
        .unwrap()
        .contains("上一页他们准备启航"));
    assert_eq!(
        body["generationConfig"]["responseMimeType"],
        "application/json"
    );
    assert!(body["generationConfig"]["responseSchema"]["properties"]["bubbles"].is_object());

    // Auto-suggested unlocked glossary was saved without invalidating cache.
    let glossary = svc.get_glossary("work-one-piece").unwrap();
    assert_eq!(glossary.len(), 1);
    assert_eq!(glossary[0].source, "ルフィ");
    assert!(!glossary[0].locked);

    // Second call must hit SQLite cache -> HTTP counter remains strictly 1!
    let res2 = svc
        .translate_page("work-one-piece", &page_png, &prev, false)
        .await
        .unwrap();
    assert!(res2.from_cache);
    assert_eq!(res2.bubbles, res1.bubbles);
    assert_eq!(server.hits(), 1);

    // Direct lookup by page_hash and aggregate stats.
    let cached = svc.get_cached(&res1.page_hash).unwrap().unwrap();
    assert!(cached.from_cache);
    assert_eq!(cached.bubbles[0].translated, "等等我！");

    let stats = svc.stats().unwrap();
    assert_eq!(stats.cached_pages, 1);
    assert_eq!(stats.total_prompt_tokens, 1420);
    assert_eq!(stats.total_completion_tokens, 280);
    assert_eq!(stats.edited_bubbles, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn openai_compatible_dirty_markdown_json_and_base_url_normalization() {
    let bearer_key = "oai-mock-secret-2026".to_string();

    let server = MockServer::start(move |_req| async move {
        let dirty_content = r##"这是本页的漫画翻译结果：
```json
{
  "page_summary": "两人对峙，气氛紧张。",
  "bubbles": [
    {
      "box_2d": [-15.4, 510.6, 220.2, 1080.9],
      "kind": "dialogue",
      "original": "Stop right there!",
      "translated": "站住别动！",
      "confidence": 1.2
    },
    {
      "id": "junk_tiny",
      "box_2d": [5, 5, 7, 7],
      "original": ".",
      "translated": "."
    },
    {
      "id": "junk_out_of_bounds",
      "box_2d": [1050, 200, 1200, 400],
      "original": "bad",
      "translated": "bad"
    }
  ],
  "new_glossary": []
}
```
以上。"##;

        let resp = json!({
            "id": "chatcmpl-mock-1",
            "object": "chat.completion",
            "choices": [
                {
                    "index": 0,
                    "message": {
                        "role": "assistant",
                        "content": dirty_content
                    },
                    "finish_reason": "stop"
                }
            ],
            "usage": {
                "prompt_tokens": 980,
                "completion_tokens": 195,
                "total_tokens": 1175
            }
        });
        (StatusCode::OK, resp.to_string())
    })
    .await;

    let tmp = tempfile::tempdir().unwrap();
    let svc = TranslatorService::open(tmp.path()).unwrap();

    // Intentionally omit `/v1` from base_url to verify automatic normalization.
    let cfg = TranslatorConfig {
        enabled: true,
        provider: ProviderKind::OpenAiCompatible,
        base_url: server.base_url(),
        api_key: bearer_key.clone(),
        model: "gpt-4o".to_string(),
        ..TranslatorConfig::default()
    };
    svc.save_config(cfg).unwrap();

    let page_png = make_test_png(900, 1300, [240, 240, 240]);
    let res = svc
        .translate_page("work-oai", &page_png, &[], false)
        .await
        .unwrap();

    assert!(!res.from_cache);
    assert_eq!(res.provider, ProviderKind::OpenAiCompatible);
    assert_eq!(res.prompt_tokens, 980);
    assert_eq!(res.completion_tokens, 195);
    assert_eq!(res.page_summary, "两人对峙，气氛紧张。");
    assert_eq!(res.bubbles.len(), 1);

    let b = &res.bubbles[0];
    assert_eq!(b.id, "b1");
    assert_eq!(b.box_2d, [0, 511, 220, 1000]);
    assert_eq!(b.bg_color, "#FFFFFF");
    assert_eq!(b.text_color, "#111111");
    assert_eq!(b.confidence, 1.0);
    assert_eq!(b.translated, "站住别动！");

    let reqs = server.captured_requests();
    assert_eq!(reqs.len(), 1);
    assert_eq!(reqs[0].uri, "/v1/chat/completions");
    assert_eq!(
        reqs[0].header("authorization"),
        Some(format!("Bearer {bearer_key}").as_str())
    );
    let body = reqs[0].json_body();
    assert_eq!(body["response_format"]["type"], "json_object");
    let image_url = body["messages"][1]["content"][1]["image_url"]["url"]
        .as_str()
        .unwrap();
    assert!(image_url.starts_with("data:image/jpeg;base64,"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn long_strip_webtoon_tiling_coordinate_mapping_and_overlap_dedup() {
    let call_idx = Arc::new(AtomicUsize::new(0));
    let call_idx_srv = Arc::clone(&call_idx);

    let server = MockServer::start(move |_req| {
        let idx = call_idx_srv.fetch_add(1, Ordering::SeqCst);
        async move {
            // For a 400x3200 strip:
            // Slice 0: y_offset = 0,    slice_height = 1400  [0..1400)
            // Slice 1: y_offset = 1220, slice_height = 1400  [1220..2620)
            // Slice 2: y_offset = 2440, slice_height = 760   [2440..3200)
            let model_json = match idx {
                0 => json!({
                    "page_summary": "分片一：主角登场。",
                    "bubbles": [
                        {
                            "id": "b1",
                            "box_2d": [100, 100, 250, 500],
                            "kind": "dialogue",
                            "direction": "horizontal",
                            "original": "Top line",
                            "translated": "顶部开场",
                            "confidence": 0.94
                        },
                        {
                            // Same bubble inside overlap band [1260..1360], near bottom edge of slice 0.
                            "id": "b2",
                            "box_2d": [900, 200, 995, 700],
                            "kind": "dialogue",
                            "direction": "horizontal",
                            "original": "Overlap line",
                            "translated": "重叠边缘低置信版",
                            "confidence": 0.80
                        }
                    ],
                    "new_glossary": []
                }),
                1 => json!({
                    "page_summary": "分片二：推进剧情。",
                    "bubbles": [
                        {
                            // Same overlap bubble cleanly rendered in slice 1 with higher confidence.
                            "id": "b1",
                            "box_2d": [29, 200, 100, 700],
                            "kind": "dialogue",
                            "direction": "horizontal",
                            "original": "Overlap line",
                            "translated": "重叠清晰高置信版",
                            "confidence": 0.97
                        },
                        {
                            // Middle of slice 1: y = 1220 + [700..840] = [1920..2060] -> [600..644]
                            "id": "b2",
                            "box_2d": [500, 150, 600, 650],
                            "kind": "thought",
                            "direction": "horizontal",
                            "original": "Middle line",
                            "translated": "中段心理独白",
                            "confidence": 0.95
                        }
                    ],
                    "new_glossary": []
                }),
                _ => json!({
                    "page_summary": "分片三：章节收尾。",
                    "bubbles": [
                        {
                            // Slice 2: y = 2440 + [380..532] = [2820..2972] -> [881..929]
                            "id": "b1",
                            "box_2d": [500, 120, 700, 620],
                            "kind": "narration",
                            "direction": "horizontal",
                            "original": "Bottom line",
                            "translated": "底部旁白收尾",
                            "confidence": 0.96
                        }
                    ],
                    "new_glossary": []
                }),
            };
            (StatusCode::OK, gemini_ok_response(model_json, 500, 100))
        }
    })
    .await;

    let tmp = tempfile::tempdir().unwrap();
    let svc = TranslatorService::open(tmp.path()).unwrap();
    svc.save_config(TranslatorConfig {
        enabled: true,
        provider: ProviderKind::GeminiNative,
        base_url: server.base_url(),
        api_key: "strip-test-secret".to_string(),
        model: "gemini-2.5-flash".to_string(),
        ..TranslatorConfig::default()
    })
    .unwrap();

    // 400x3200 aspect ratio = 8.0 > 2.4 -> automatically split into 3 slices.
    let strip_png = make_test_png(400, 3200, [252, 250, 245]);
    let res = svc
        .translate_page("work-webtoon", &strip_png, &[], false)
        .await
        .unwrap();

    assert_eq!(server.hits(), 3);
    assert_eq!(res.prompt_tokens, 1500);
    assert_eq!(res.completion_tokens, 300);

    // 5 raw bubbles across 3 slices -> deduplicated down to 4 unique bubbles!
    assert_eq!(res.bubbles.len(), 4);
    assert_eq!(res.bubbles[0].id, "b1");
    assert_eq!(res.bubbles[0].translated, "顶部开场");
    assert_eq!(res.bubbles[0].box_2d, [44, 100, 109, 500]);

    // Overlap band kept the high-confidence non-clipped bubble.
    assert_eq!(res.bubbles[1].id, "b2");
    assert_eq!(res.bubbles[1].translated, "重叠清晰高置信版");
    assert_eq!(res.bubbles[1].box_2d, [394, 200, 425, 700]);

    // Slice 1 center bubble mapped precisely onto full 0..=1000 space.
    assert_eq!(res.bubbles[2].id, "b3");
    assert_eq!(res.bubbles[2].translated, "中段心理独白");
    assert_eq!(res.bubbles[2].box_2d, [600, 150, 644, 650]);

    // Slice 2 bottom bubble mapped precisely onto full 0..=1000 space.
    assert_eq!(res.bubbles[3].id, "b4");
    assert_eq!(res.bubbles[3].translated, "底部旁白收尾");
    assert_eq!(res.bubbles[3].box_2d, [881, 120, 929, 620]);

    // Slice 2 prompt should have received earlier slice summary context.
    let reqs = server.captured_requests();
    let slice2_prompt = reqs[1].json_body()["contents"][0]["parts"][1]["text"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(slice2_prompt.contains("分片一：主角登场"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn glossary_invalidation_protects_manual_edits_and_preserves_masked_key() {
    let server = MockServer::start(move |req| async move {
        let prompt = req.json_body()["contents"][0]["parts"][1]["text"]
            .as_str()
            .unwrap_or("")
            .to_string();
        let has_locked_term = prompt.contains("[必须遵守] 鬼殺隊 => 鬼杀队");

        let model_json = json!({
            "page_summary": "队伍出发。",
            "bubbles": [
                {
                    "id": "b1",
                    "box_2d": [100, 100, 280, 380],
                    "kind": "dialogue",
                    "direction": "vertical",
                    "original": "行くぞ",
                    "translated": if has_locked_term { "新机翻不应覆盖人工编辑" } else { "出发吧" },
                    "confidence": 0.92
                },
                {
                    "id": "b2",
                    "box_2d": [520, 100, 720, 420],
                    "kind": "dialogue",
                    "direction": "vertical",
                    "original": "鬼殺隊の使命だ",
                    "translated": if has_locked_term { "这是鬼杀队的使命！" } else { "这是斩鬼队的使命！" },
                    "confidence": 0.93
                }
            ],
            "new_glossary": []
        });
        (StatusCode::OK, gemini_ok_response(model_json, 700, 150))
    })
    .await;

    let tmp = tempfile::tempdir().unwrap();
    let svc = TranslatorService::open(tmp.path()).unwrap();
    let initial_key = "preserve-key-secret-8888".to_string();

    svc.save_config(TranslatorConfig {
        enabled: true,
        provider: ProviderKind::GeminiNative,
        base_url: server.base_url(),
        api_key: initial_key.clone(),
        model: "gemini-2.5-flash".to_string(),
        ..TranslatorConfig::default()
    })
    .unwrap();

    // Verify blank or masked api_key in save_config keeps the existing key intact.
    let mut cfg_from_ui = svc.get_config();
    cfg_from_ui.api_key = cfg_from_ui.masked_api_key();
    cfg_from_ui.prefetch_ahead = 3;
    svc.save_config(cfg_from_ui).unwrap();
    assert_eq!(svc.get_config().api_key, initial_key);
    assert_eq!(svc.get_config().prefetch_ahead, 3);

    let page_png = make_test_png(800, 1200, [245, 245, 245]);
    let r1 = svc
        .translate_page("work-ds", &page_png, &[], false)
        .await
        .unwrap();
    assert_eq!(server.hits(), 1);
    assert_eq!(r1.bubbles[1].translated, "这是斩鬼队的使命！");

    // User manually refines bubble b1.
    let edited = svc
        .update_bubble(&r1.page_hash, "b1", "走吧，大家！", Some("人工精校语气"))
        .unwrap();
    assert!(edited.bubbles[0].user_edited);
    assert_eq!(edited.bubbles[0].translated, "走吧，大家！");
    assert_eq!(edited.bubbles[0].notes, "人工精校语气");
    assert_eq!(svc.stats().unwrap().edited_bubbles, 1);

    // Reopen service from SQLite to confirm durability.
    let svc_reopened = TranslatorService::open(tmp.path()).unwrap();
    let persisted = svc_reopened.get_cached(&r1.page_hash).unwrap().unwrap();
    assert!(persisted.bubbles[0].user_edited);
    assert_eq!(persisted.bubbles[0].translated, "走吧，大家！");

    // User locks a glossary term -> changes glossary_hash -> cache misses on next translate_page,
    // updating b2 with the locked term while protecting b1's user_edited = true text!
    svc_reopened
        .save_glossary(
            "work-ds",
            vec![GlossaryEntry {
                source: "鬼殺隊".to_string(),
                target: "鬼杀队".to_string(),
                note: "官方译名".to_string(),
                locked: true,
            }],
        )
        .unwrap();
    let loaded_glossary = svc_reopened.get_glossary("work-ds").unwrap();
    assert_eq!(loaded_glossary.len(), 1);
    assert!(loaded_glossary[0].locked);

    let r2 = svc_reopened
        .translate_page("work-ds", &page_png, &[], false)
        .await
        .unwrap();
    assert!(!r2.from_cache);
    assert_eq!(server.hits(), 2);
    // b1 protected!
    assert_eq!(r2.bubbles[0].translated, "走吧，大家！");
    assert_eq!(r2.bubbles[0].notes, "人工精校语气");
    assert!(r2.bubbles[0].user_edited);
    // b2 updated with locked glossary!
    assert_eq!(r2.bubbles[1].translated, "这是鬼杀队的使命！");
    assert!(!r2.bubbles[1].user_edited);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_connection_and_prefetch_cancellation_guard() {
    let secret_key = "probe-secret-key-9999".to_string();
    let secret_key_srv = secret_key.clone();

    let server = MockServer::start(move |req| {
        let expected = secret_key_srv.clone();
        async move {
            let is_gemini = req.uri.contains(":generateContent");
            if is_gemini {
                if req.header("x-goog-api-key") != Some(expected.as_str()) {
                    return (
                        StatusCode::UNAUTHORIZED,
                        json!({ "error": { "message": "Invalid API key provided" } }).to_string(),
                    );
                }
            } else if req.header("authorization")
                != Some(format!("Bearer {expected}").as_str())
            {
                return (
                    StatusCode::UNAUTHORIZED,
                    json!({ "error": { "message": "Incorrect Bearer token" } }).to_string(),
                );
            }

            let body = req.json_body();
            let is_probe = if is_gemini {
                body["generationConfig"]["maxOutputTokens"].is_number()
            } else {
                body["max_tokens"].is_number()
            };

            if is_probe {
                if is_gemini {
                    return (
                        StatusCode::OK,
                        json!({
                            "candidates": [{
                                "content": { "parts": [{ "text": "OK" }] }
                            }],
                            "usageMetadata": {
                                "promptTokenCount": 5,
                                "candidatesTokenCount": 2
                            }
                        })
                        .to_string(),
                    );
                } else {
                    return (
                        StatusCode::OK,
                        json!({
                            "choices": [{
                                "message": { "role": "assistant", "content": "OK" }
                            }],
                            "usage": { "prompt_tokens": 6, "completion_tokens": 2 }
                        })
                        .to_string(),
                    );
                }
            }

            // Simulate slight network latency for prefetch cancellation testing.
            tokio::time::sleep(Duration::from_millis(80)).await;
            let model_json = json!({
                "page_summary": "预译完成页摘要。",
                "bubbles": [
                    {
                        "id": "b1",
                        "box_2d": [100, 100, 300, 400],
                        "kind": "dialogue",
                        "direction": "vertical",
                        "original": "よし",
                        "translated": "太好了",
                        "confidence": 0.95
                    }
                ],
                "new_glossary": []
            });
            (StatusCode::OK, gemini_ok_response(model_json, 300, 60))
        }
    })
    .await;

    let tmp = tempfile::tempdir().unwrap();
    let svc = TranslatorService::open(tmp.path()).unwrap();

    svc.save_config(TranslatorConfig {
        enabled: true,
        provider: ProviderKind::GeminiNative,
        base_url: server.base_url(),
        api_key: secret_key.clone(),
        model: "gemini-2.5-flash".to_string(),
        prefetch_ahead: 2,
        ..TranslatorConfig::default()
    })
    .unwrap();

    // 1. Test Gemini connection probe (saved config).
    let probe_gemini = svc.test_connection(None).await.unwrap();
    assert_eq!(probe_gemini["ok"], true);
    assert_eq!(probe_gemini["model"], "gemini-2.5-flash");
    assert!(probe_gemini["latency_ms"].is_number());

    // 2. Test OpenAI connection probe (override config with masked key inheriting saved key).
    let probe_oai = svc
        .test_connection(Some(TranslatorConfig {
            enabled: true,
            provider: ProviderKind::OpenAiCompatible,
            base_url: server.base_url(),
            api_key: svc.get_config().masked_api_key(),
            model: "gpt-4o".to_string(),
            ..TranslatorConfig::default()
        }))
        .await
        .unwrap();
    assert_eq!(probe_oai["ok"], true);
    assert_eq!(probe_oai["model"], "gpt-4o");

    // 3. Invalid key returns redacted error (never leaking raw secret).
    let bad_key = "wrong-secret-leak-check-1234";
    let err = svc
        .test_connection(Some(TranslatorConfig {
            enabled: true,
            provider: ProviderKind::GeminiNative,
            base_url: server.base_url(),
            api_key: bad_key.to_string(),
            model: "gemini-2.5-flash".to_string(),
            ..TranslatorConfig::default()
        }))
        .await
        .unwrap_err();
    let err_msg = err.to_string();
    assert!(err_msg.contains("401"));
    assert!(!err_msg.contains(bad_key));

    // 4. Prefetch cancellation guard immediately aborts stale prefetch when turning page.
    let p1 = make_test_png(600, 900, [230, 230, 230]);
    let p2 = make_test_png(600, 900, [210, 210, 210]);
    let cancelled_events = Arc::new(Mutex::new(Vec::<PrefetchEvent>::new()));
    let ev_clone = Arc::clone(&cancelled_events);

    let g1 = svc.schedule_prefetch(
        "work-prefetch".to_string(),
        vec![
            PrefetchPageItem {
                page_index: 1,
                page_bytes: p1.clone(),
            },
            PrefetchPageItem {
                page_index: 2,
                page_bytes: p2.clone(),
            },
        ],
        vec!["第 0 页摘要".to_string()],
        move |ev| {
            ev_clone.lock().push(ev);
        },
    );
    svc.cancel_work_prefetch("work-prefetch");
    assert!(svc.current_work_generation("work-prefetch") > g1);

    tokio::time::sleep(Duration::from_millis(220)).await;
    assert!(
        cancelled_events.lock().is_empty(),
        "cancelled prefetch must not emit stale Done/Failed events"
    );

    // 5. Uncancelled prefetch completes both pages and chains page summaries.
    let done_events = Arc::new(Mutex::new(Vec::<PrefetchEvent>::new()));
    let done_clone = Arc::clone(&done_events);
    svc.schedule_prefetch(
        "work-prefetch".to_string(),
        vec![
            PrefetchPageItem {
                page_index: 1,
                page_bytes: p1,
            },
            PrefetchPageItem {
                page_index: 2,
                page_bytes: p2,
            },
        ],
        vec!["第 0 页摘要".to_string()],
        move |ev| {
            done_clone.lock().push(ev);
        },
    );

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while done_events.lock().len() < 2 && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    let events = done_events.lock().clone();
    assert_eq!(events.len(), 2);
    match (&events[0], &events[1]) {
        (
            PrefetchEvent::Done {
                page_index: idx1,
                result: r1,
                ..
            },
            PrefetchEvent::Done {
                page_index: idx2,
                result: r2,
                ..
            },
        ) => {
            assert_eq!(*idx1, 1);
            assert_eq!(*idx2, 2);
            assert_eq!(r1.bubbles[0].translated, "太好了");
            assert_eq!(r2.bubbles[0].translated, "太好了");
        }
        other => panic!("expected two PrefetchEvent::Done, got {other:?}"),
    }
}
