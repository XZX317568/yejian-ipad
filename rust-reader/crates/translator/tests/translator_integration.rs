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
    // Visual border sampling detects the true #F0F0F0 paper fill on the synthetic PNG.
    assert_eq!(b.bg_color, "#F0F0F0");
    assert_eq!(b.text_color, "#111111");
    assert!(b.bg_uniformity.unwrap_or(0.0) > 0.95);
    assert_eq!(b.render_style.as_deref(), Some("soft_patch"));
    assert_eq!(b.patch_shape.as_deref(), Some("ellipse"));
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn visual_sampling_hanzi_skip_and_smart_sfx_styles_end_to_end() {
    // Build a synthetic 800x1000 manga page with:
    // - Upper-left warm cream speech bubble (#F5EEE2)
    // - Upper-right dark narration box (#181818)
    // - Lower half busy checkerboard artwork for SFX & Sign
    let mut img = image::RgbImage::from_pixel(800, 1000, image::Rgb([245, 238, 226]));
    for y in 40..280 {
        for x in 420..760 {
            img.put_pixel(x, y, image::Rgb([24, 24, 24]));
        }
    }
    for y in 450..960 {
        for x in 20..780 {
            let v = if ((x / 6) + (y / 6)) % 2 == 0 { 242 } else { 28 };
            img.put_pixel(x, y, image::Rgb([v, v, v]));
        }
    }
    let mut png_bytes = Vec::new();
    image::DynamicImage::ImageRgb8(img)
        .write_to(&mut std::io::Cursor::new(&mut png_bytes), image::ImageFormat::Png)
        .unwrap();

    let server = MockServer::start(|_req| async move {
        let model_json = serde_json::json!({
            "page_summary": "角色步入东京站并响起轰鸣。",
            "bubbles": [
                {
                    "id": "b_dialogue",
                    "box_2d": [80, 60, 260, 320],
                    "kind": "dialogue",
                    "direction": "vertical",
                    "original": "大丈夫！",
                    "translated": "没关系！",
                    "bg_color": "#FFFFFF",
                    "text_color": "#111111",
                    "confidence": 0.96
                },
                {
                    "id": "b_hanzi_skip",
                    "box_2d": [80, 460, 220, 720],
                    "kind": "sign",
                    "direction": "horizontal",
                    "original": "東京駅",
                    "translated": "东京站",
                    "bg_color": "#FFFFFF",
                    "text_color": "#111111",
                    "confidence": 0.94
                },
                {
                    "id": "b_hanzi_chapter",
                    "box_2d": [290, 60, 390, 320],
                    "kind": "sign",
                    "direction": "horizontal",
                    "original": "第13話",
                    "translated": "第13话",
                    "bg_color": "#FFFFFF",
                    "text_color": "#111111",
                    "confidence": 0.95
                },
                {
                    "id": "b_sfx_busy",
                    "box_2d": [520, 80, 700, 360],
                    "kind": "sfx",
                    "direction": "horizontal",
                    "original": "ドゴォン",
                    "translated": "轰隆！",
                    "bg_color": "#FFFFFF",
                    "text_color": "#111111",
                    "confidence": 0.9
                },
                {
                    "id": "b_sign_busy",
                    "box_2d": [520, 440, 700, 720],
                    "kind": "sign",
                    "direction": "horizontal",
                    "original": "EXIT ONLY",
                    "translated": "仅限出口",
                    "bg_color": "#FFFFFF",
                    "text_color": "#111111",
                    "confidence": 0.91
                }
            ],
            "new_glossary": [],
            "new_characters": []
        });
        let resp = serde_json::json!({
            "candidates": [{
                "content": { "parts": [{ "text": model_json.to_string() }] },
                "finishReason": "STOP"
            }],
            "usageMetadata": { "promptTokenCount": 500, "candidatesTokenCount": 200 }
        });
        (StatusCode::OK, resp.to_string())
    })
    .await;

    let tmp = tempfile::tempdir().unwrap();
    let svc = TranslatorService::open(tmp.path()).unwrap();
    svc.save_config(TranslatorConfig {
        enabled: true,
        provider: ProviderKind::GeminiNative,
        base_url: server.base_url(),
        api_key: "AIza-visual-test".to_string(),
        model: "gemini-2.5-flash".to_string(),
        ..TranslatorConfig::default()
    })
    .unwrap();

    let res = svc
        .translate_page("work-visual", &png_bytes, &[], false)
        .await
        .unwrap();

    // 1. False friend "大丈夫" -> "没关系！" must NOT be skipped; warm cream paper sampled.
    let dlg = res.bubbles.iter().find(|b| b.id == "b_dialogue").unwrap();
    assert!(!dlg.keep_original);
    assert_eq!(dlg.render_style.as_deref(), Some("soft_patch"));
    assert_eq!(dlg.patch_shape.as_deref(), Some("ellipse"));
    assert!(dlg.bg_uniformity.unwrap_or(0.0) > 0.9);
    // Warm cream (#F5EEE2) sampled accurately (allow minor JPEG compression tolerance).
    assert_ne!(dlg.bg_color, "#FFFFFF");

    // 2. "東京駅" -> "东京站" has different semantics ("駅"->"站" not pure simplified), wait:
    // check "第13話" -> "第13话" IS exact Hanzi equivalence and MUST be kept original!
    let ch = res.bubbles.iter().find(|b| b.id == "b_hanzi_chapter").unwrap();
    assert!(ch.keep_original, "第13話 / 第13话 should auto-skip");
    assert_eq!(ch.render_style.as_deref(), Some("keep_original"));

    // 3. Busy checkerboard SFX becomes transparent outlined_text.
    let sfx = res.bubbles.iter().find(|b| b.id == "b_sfx_busy").unwrap();
    assert_eq!(sfx.render_style.as_deref(), Some("outlined_text"));
    assert!(sfx.bg_uniformity.unwrap_or(1.0) < 0.72);

    // 4. Busy checkerboard Sign becomes unobtrusive floating_note.
    let sign = res.bubbles.iter().find(|b| b.id == "b_sign_busy").unwrap();
    assert_eq!(sign.render_style.as_deref(), Some("floating_note"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn character_persona_memory_dialogue_window_and_text_only_compact_flow() {
    use yejian_translator::{CharacterProfile, CompactBubbleRequest, DialogueTurn};

    let call_num = Arc::new(AtomicUsize::new(0));
    let call_num_srv = Arc::clone(&call_num);

    let server = MockServer::start(move |req| {
        let idx = call_num_srv.fetch_add(1, Ordering::SeqCst);
        let body = req.json_body();
        async move {
            // Detect compact retranslation request (text-only: no inline_data part).
            let parts = body["contents"][0]["parts"].as_array().cloned().unwrap_or_default();
            let has_image = parts.iter().any(|p| p.get("inline_data").is_some());
            if !has_image {
                let compact_json = serde_json::json!({
                    "items": [
                        { "id": "b1", "translated": "快住手！" },
                        { "id": "b2", "translated": "不应覆盖人工编辑" }
                    ]
                });
                let resp = serde_json::json!({
                    "candidates": [{
                        "content": { "parts": [{ "text": compact_json.to_string() }] },
                        "finishReason": "STOP"
                    }],
                    "usageMetadata": { "promptTokenCount": 90, "candidatesTokenCount": 30 }
                });
                return (StatusCode::OK, resp.to_string());
            }

            let model_json = serde_json::json!({
                "page_summary": format!("第 {} 次推理摘要", idx + 1),
                "bubbles": [
                    {
                        "id": "b1",
                        "box_2d": [100, 100, 260, 260],
                        "kind": "dialogue",
                        "direction": "vertical",
                        "original": "やめてくれ！",
                        "translated": "拜托你现在立刻马上赶紧住手不要再继续了！",
                        "confidence": 0.95
                    },
                    {
                        "id": "b2",
                        "box_2d": [320, 100, 480, 260],
                        "kind": "dialogue",
                        "direction": "vertical",
                        "original": "わかった",
                        "translated": "我知道了",
                        "confidence": 0.94
                    }
                ],
                "new_glossary": [],
                "new_characters": [
                    {
                        "name": "玲奈",
                        "aliases": ["レイナ"],
                        "first_person": "本小姐",
                        "speech_style": "元气傲娇",
                        "relations": "主角搭档"
                    }
                ]
            });
            let resp = serde_json::json!({
                "candidates": [{
                    "content": { "parts": [{ "text": model_json.to_string() }] },
                    "finishReason": "STOP"
                }],
                "usageMetadata": { "promptTokenCount": 300, "candidatesTokenCount": 120 }
            });
            (StatusCode::OK, resp.to_string())
        }
    })
    .await;

    let tmp = tempfile::tempdir().unwrap();
    let svc = TranslatorService::open(tmp.path()).unwrap();
    svc.save_config(TranslatorConfig {
        enabled: true,
        provider: ProviderKind::GeminiNative,
        base_url: server.base_url(),
        api_key: "AIza-persona-compact-test".to_string(),
        model: "gemini-2.5-flash".to_string(),
        ..TranslatorConfig::default()
    })
    .unwrap();

    let page1 = make_test_png(600, 900, [255, 255, 255]);
    let prev_turns = vec![DialogueTurn {
        speaker: "主角".to_string(),
        original: "行くぞ".to_string(),
        translated: "出发吧！".to_string(),
    }];

    // 1. First translation injects recent dialogues and auto-extracts unlocked character persona.
    let res1 = svc
        .translate_page_with_context("work-persona", &page1, &["前页摘要".to_string()], &prev_turns, false)
        .await
        .unwrap();
    assert_eq!(res1.suggested_characters.len(), 1);
    assert_eq!(res1.recent_dialogues.len(), 2);

    let saved_chars = svc.get_characters("work-persona").unwrap();
    assert_eq!(saved_chars.len(), 1);
    assert_eq!(saved_chars[0].name, "玲奈");
    assert!(!saved_chars[0].locked);

    // Verify first prompt contained the recent dialogue sliding window.
    let req0_text = server.captured_requests()[0].json_body()["contents"][0]["parts"][1]["text"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(req0_text.contains("近期对话滑动窗口"));
    assert!(req0_text.contains("出发吧！"));

    // 2. Manually edit b2 so compact retranslation must NOT overwrite it.
    svc.update_bubble(&res1.page_hash, "b2", "人工精校：明白！", None)
        .unwrap();

    // 3. Run text-only compact retranslation on b1 and b2.
    let compacted = svc
        .compact_bubbles(
            "work-persona",
            &res1.page_hash,
            vec![
                CompactBubbleRequest {
                    id: "b1".to_string(),
                    original: "やめてくれ！".to_string(),
                    translated: "拜托你现在立刻马上赶紧住手不要再继续了！".to_string(),
                    target_max_chars: 6,
                    direction: "vertical".to_string(),
                },
                CompactBubbleRequest {
                    id: "b2".to_string(),
                    original: "わかった".to_string(),
                    translated: "人工精校：明白！".to_string(),
                    target_max_chars: 4,
                    direction: "vertical".to_string(),
                },
            ],
        )
        .await
        .unwrap();

    let b1 = compacted.bubbles.iter().find(|b| b.id == "b1").unwrap();
    let b2 = compacted.bubbles.iter().find(|b| b.id == "b2").unwrap();
    assert_eq!(b1.translated, "快住手！");
    assert!(b1.compacted);
    assert!(!b1.user_edited);
    assert_eq!(b2.translated, "人工精校：明白！");
    assert!(b2.user_edited);
    assert!(!b2.compacted);

    // Verify compact HTTP call sent zero image parts.
    let compact_req_parts = server.captured_requests()[1].json_body()["contents"][0]["parts"]
        .as_array()
        .unwrap()
        .clone();
    assert!(compact_req_parts.iter().all(|p| p.get("inline_data").is_none()));

    // 4. Lock a character persona -> cache hash changes -> triggers fresh call injecting [锁定人设].
    svc.save_characters(
        "work-persona",
        vec![CharacterProfile {
            name: "玲奈".to_string(),
            aliases: vec!["レイナ".to_string()],
            first_person: "本大爷".to_string(),
            speech_style: "豪爽直率".to_string(),
            relations: "队长".to_string(),
            locked: true,
        }],
    )
    .unwrap();

    let res2 = svc
        .translate_page("work-persona", &page1, &[], false)
        .await
        .unwrap();
    assert!(!res2.from_cache, "locking character persona must invalidate stale cache");
    let b2_after = res2.bubbles.iter().find(|b| b.id == "b2").unwrap();
    assert_eq!(b2_after.translated, "人工精校：明白！");
    assert!(b2_after.user_edited);

    let req2_text = server.captured_requests()[2].json_body()["contents"][0]["parts"][1]["text"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(req2_text.contains("[锁定人设] 玲奈"));
    assert!(req2_text.contains("自称：本大爷"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn falsifier_r1_regression_guards_cache_switches_compact_style_prefetch_and_dialogues() {
    use yejian_translator::{
        BubblePatch, CompactBubbleRequest, CompactError, DialogueTurn,
    };

    // Upper half: solid cream (#F5EEE2); lower half: high-contrast checkerboard for busy SFX.
    let mut img = RgbImage::from_pixel(800, 1000, Rgb([245, 238, 226]));
    for y in 460..960 {
        for x in 20..780 {
            let v = if ((x / 6) + (y / 6)) % 2 == 0 { 242 } else { 24 };
            img.put_pixel(x, y, Rgb([v, v, v]));
        }
    }
    let mut page_png = Vec::new();
    DynamicImage::ImageRgb8(img)
        .write_to(&mut Cursor::new(&mut page_png), image::ImageFormat::Png)
        .unwrap();

    let server = MockServer::start(|req| async move {
        let body = req.json_body();
        let parts = body["contents"][0]["parts"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let has_image = parts.iter().any(|p| p.get("inline_data").is_some());
        if !has_image {
            let compact_json = json!({
                "items": [
                    { "id": "b_ff", "translated": "没事！" }
                ]
            });
            return (StatusCode::OK, gemini_ok_response(compact_json, 60, 20));
        }

        let model_json = json!({
            "page_summary": "回归验证页摘要。",
            "bubbles": [
                {
                    "id": "b_dlg",
                    "box_2d": [60, 60, 240, 320],
                    "kind": "dialogue",
                    "direction": "vertical",
                    "original": "やめてくれ！",
                    "translated": "快点给我停下来！",
                    "bg_color": "#FFFFFF",
                    "text_color": "#111111",
                    "confidence": 0.95
                },
                {
                    "id": "b_ff",
                    "box_2d": [60, 420, 240, 720],
                    "kind": "dialogue",
                    "direction": "vertical",
                    "original": "大丈夫",
                    "translated": "大丈夫",
                    "bg_color": "#FFFFFF",
                    "text_color": "#111111",
                    "confidence": 0.92
                },
                {
                    "id": "b_hanzi",
                    "box_2d": [270, 60, 380, 340],
                    "kind": "sign",
                    "direction": "horizontal",
                    "original": "第13話",
                    "translated": "第13话",
                    "bg_color": "#FFFFFF",
                    "text_color": "#111111",
                    "confidence": 0.96
                },
                {
                    "id": "b_sfx",
                    "box_2d": [520, 80, 700, 360],
                    "kind": "sfx",
                    "direction": "horizontal",
                    "original": "ドゴォン",
                    "translated": "轰隆！",
                    "bg_color": "#FFFFFF",
                    "text_color": "#111111",
                    "confidence": 0.90
                },
                {
                    "id": "b_sfx2",
                    "box_2d": [520, 420, 700, 720],
                    "kind": "sfx",
                    "direction": "horizontal",
                    "original": "バキッ",
                    "translated": "咔嚓！",
                    "bg_color": "#FFFFFF",
                    "text_color": "#111111",
                    "confidence": 0.91
                }
            ],
            "new_glossary": [],
            "new_characters": []
        });
        (StatusCode::OK, gemini_ok_response(model_json, 400, 120))
    })
    .await;

    let tmp = tempfile::tempdir().unwrap();
    let svc = TranslatorService::open(tmp.path()).unwrap();
    svc.save_config(TranslatorConfig {
        enabled: true,
        provider: ProviderKind::GeminiNative,
        base_url: server.base_url(),
        api_key: "AIza-r1-regression-key".to_string(),
        model: "gemini-2.5-flash".to_string(),
        ..TranslatorConfig::default()
    })
    .unwrap();

    // 1. Initial translate with default switches (skip_readable_hanzi=true, smart_sfx_style=true).
    let res1 = svc
        .translate_page("work-r1", &page_png, &[], false)
        .await
        .unwrap();
    assert!(!res1.from_cache);
    assert_eq!(server.hits(), 1);

    // P2-3: VLM verbatim copy of Japanese false friend "大丈夫" must NOT be auto-skipped.
    let b_ff = res1.bubbles.iter().find(|b| b.id == "b_ff").unwrap();
    assert!(!b_ff.keep_original);
    assert_ne!(b_ff.render_style.as_deref(), Some("keep_original"));

    // Readable hanzi "第13話" -> "第13话" IS auto-skipped.
    let b_hanzi = res1.bubbles.iter().find(|b| b.id == "b_hanzi").unwrap();
    assert!(b_hanzi.keep_original);
    assert_eq!(b_hanzi.render_style.as_deref(), Some("keep_original"));

    // Busy SFX resolves to outlined_text.
    let b_sfx = res1.bubbles.iter().find(|b| b.id == "b_sfx").unwrap();
    assert_eq!(b_sfx.render_style.as_deref(), Some("outlined_text"));

    // 2. P1-3: Toggle keep_original true -> false on outlined_text SFX restores outlined_text
    //    and leaves user_edited == false (edited_bubbles remains 0).
    let kept = svc
        .patch_bubble(
            &res1.page_hash,
            "b_sfx",
            BubblePatch {
                keep_original: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
    let sfx_kept = kept.bubbles.iter().find(|b| b.id == "b_sfx").unwrap();
    assert!(sfx_kept.keep_original);
    assert_eq!(sfx_kept.render_style.as_deref(), Some("keep_original"));
    assert_eq!(sfx_kept.prev_render_style.as_deref(), Some("outlined_text"));
    assert!(!sfx_kept.user_edited);
    assert!(sfx_kept.keep_original_overridden);
    assert_eq!(svc.stats().unwrap().edited_bubbles, 0);

    let restored = svc
        .patch_bubble(
            &res1.page_hash,
            "b_sfx",
            BubblePatch {
                keep_original: Some(false),
                ..Default::default()
            },
        )
        .unwrap();
    let sfx_restored = restored.bubbles.iter().find(|b| b.id == "b_sfx").unwrap();
    assert!(!sfx_restored.keep_original);
    assert_eq!(sfx_restored.render_style.as_deref(), Some("outlined_text"));
    assert!(!sfx_restored.user_edited);

    // 3. P2-1: Manual text edit immediately refreshes recent_dialogues.
    let edited = svc
        .update_bubble(&res1.page_hash, "b_dlg", "人工精校台词", None)
        .unwrap();
    assert!(
        edited
            .recent_dialogues
            .iter()
            .any(|d| d.translated == "人工精校台词")
    );
    assert!(
        !edited
            .recent_dialogues
            .iter()
            .any(|d| d.translated == "快点给我停下来！")
    );

    // 4. P1-2: Compact validation & pre-filtering must burn ZERO VLM calls.
    let hits_before_invalid = server.hits();
    let err_bad = svc
        .compact_bubbles(
            "work-r1",
            &res1.page_hash,
            vec![CompactBubbleRequest {
                id: "b_ff".to_string(),
                original: "大丈夫".to_string(),
                translated: "大丈夫".to_string(),
                direction: "vertical".to_string(),
                target_max_chars: 0,
            }],
        )
        .await
        .unwrap_err();
    assert!(matches!(
        err_bad.downcast_ref::<CompactError>(),
        Some(CompactError::BadRequest(_))
    ));
    assert_eq!(server.hits(), hits_before_invalid);

    let err_missing = svc
        .compact_bubbles(
            "work-r1",
            "nonexistent_hash_0000",
            vec![CompactBubbleRequest {
                id: "b_ff".to_string(),
                original: "大丈夫".to_string(),
                translated: "大丈夫".to_string(),
                direction: "vertical".to_string(),
                target_max_chars: 4,
            }],
        )
        .await
        .unwrap_err();
    assert!(matches!(
        err_missing.downcast_ref::<CompactError>(),
        Some(CompactError::NotFound(_))
    ));
    assert_eq!(server.hits(), hits_before_invalid);

    // Targeting only user_edited b_dlg returns cached page immediately with 0 VLM calls.
    let noop_compact = svc
        .compact_bubbles(
            "work-r1",
            &res1.page_hash,
            vec![CompactBubbleRequest {
                id: "b_dlg".to_string(),
                original: "やめてくれ！".to_string(),
                translated: "人工精校台词".to_string(),
                direction: "vertical".to_string(),
                target_max_chars: 4,
            }],
        )
        .await
        .unwrap();
    assert_eq!(server.hits(), hits_before_invalid);
    assert_eq!(
        noop_compact
            .bubbles
            .iter()
            .find(|b| b.id == "b_dlg")
            .unwrap()
            .translated,
        "人工精校台词"
    );

    // Compacting eligible b_ff makes 1 text-only VLM call and syncs recent_dialogues (P2-1).
    let compacted = svc
        .compact_bubbles(
            "work-r1",
            &res1.page_hash,
            vec![CompactBubbleRequest {
                id: "b_ff".to_string(),
                original: "大丈夫".to_string(),
                translated: "大丈夫".to_string(),
                direction: "vertical".to_string(),
                target_max_chars: 3,
            }],
        )
        .await
        .unwrap();
    assert_eq!(server.hits(), hits_before_invalid + 1);
    assert!(
        compacted
            .recent_dialogues
            .iter()
            .any(|d| d.translated == "没事！")
    );

    // 5. P1-1: Turning off skip_readable_hanzi & smart_sfx_style invalidates cache naturally,
    //    applies updated switches to untouched bubbles, and preserves edited/overridden bubbles.
    let mut cfg = svc.get_config();
    cfg.skip_readable_hanzi = false;
    cfg.smart_sfx_style = false;
    svc.save_config(cfg).unwrap();

    let res_off = svc
        .translate_page("work-r1", &page_png, &[], false)
        .await
        .unwrap();
    assert!(!res_off.from_cache, "toggling visual switches must invalidate stale cache");
    assert_eq!(server.hits(), hits_before_invalid + 2);

    let hanzi_off = res_off.bubbles.iter().find(|b| b.id == "b_hanzi").unwrap();
    assert!(!hanzi_off.keep_original);
    assert_eq!(hanzi_off.render_style.as_deref(), Some("soft_patch"));

    let sfx2_off = res_off.bubbles.iter().find(|b| b.id == "b_sfx2").unwrap();
    assert_eq!(sfx2_off.render_style.as_deref(), Some("soft_patch"));

    // Manually edited dialogue is still preserved across cache invalidation.
    let dlg_off = res_off.bubbles.iter().find(|b| b.id == "b_dlg").unwrap();
    assert_eq!(dlg_off.translated, "人工精校台词");
    assert!(dlg_off.user_edited);

    // 6. P1-5: schedule_prefetch_with_context injects initial_dialogues into the first prefetched page.
    let prefetch_page = make_test_png(600, 900, [225, 228, 232]);
    let done_events = Arc::new(Mutex::new(Vec::<PrefetchEvent>::new()));
    let done_clone = Arc::clone(&done_events);
    let hits_before_prefetch = server.hits();
    svc.schedule_prefetch_with_context(
        "work-r1-prefetch".to_string(),
        vec![PrefetchPageItem {
            page_index: 1,
            page_bytes: prefetch_page,
        }],
        vec!["锚点页剧情摘要".to_string()],
        vec![DialogueTurn {
            speaker: "路飞".to_string(),
            original: "いくぞ".to_string(),
            translated: "预译滑动窗口台词！".to_string(),
        }],
        move |ev| {
            done_clone.lock().push(ev);
        },
    );

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while done_events.lock().is_empty() && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(done_events.lock().len(), 1);
    assert_eq!(server.hits(), hits_before_prefetch + 1);
    let prefetch_prompt = server
        .captured_requests()
        .last()
        .unwrap()
        .json_body()["contents"][0]["parts"][1]["text"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(prefetch_prompt.contains("锚点页剧情摘要"));
    assert!(prefetch_prompt.contains("近期对话滑动窗口"));
    assert!(prefetch_prompt.contains("预译滑动窗口台词！"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn falsifier_r2_multi_context_cache_toggle_edits_compact_and_furo_guard() {
    use yejian_translator::{CompactBubbleRequest, GlossaryEntry};

    // Upper half solid warm paper, lower half checkerboard for busy SFX.
    let mut img = RgbImage::from_pixel(800, 1000, Rgb([245, 238, 226]));
    for y in 480..960 {
        for x in 20..780 {
            let v = if ((x / 6) + (y / 6)) % 2 == 0 { 242 } else { 20 };
            img.put_pixel(x, y, Rgb([v, v, v]));
        }
    }
    let mut page_png = Vec::new();
    DynamicImage::ImageRgb8(img)
        .write_to(&mut Cursor::new(&mut page_png), image::ImageFormat::Png)
        .unwrap();

    let server = MockServer::start(|req| async move {
        let body = req.json_body();
        let parts = body["contents"][0]["parts"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let has_image = parts.iter().any(|p| p.get("inline_data").is_some());
        if !has_image {
            let compact_json = json!({
                "items": [
                    { "id": "b_furo", "translated": "澡堂" }
                ]
            });
            return (StatusCode::OK, gemini_ok_response(compact_json, 50, 20));
        }

        let model_json = json!({
            "page_summary": "R2 多上下文回归测试摘要。",
            "bubbles": [
                {
                    "id": "b_edit",
                    "box_2d": [60, 60, 220, 340],
                    "kind": "dialogue",
                    "direction": "vertical",
                    "original": "行こう",
                    "translated": "初始对白译文",
                    "bg_color": "#FFFFFF",
                    "text_color": "#111111",
                    "confidence": 0.95
                },
                {
                    "id": "b_furo",
                    "box_2d": [60, 420, 220, 720],
                    "kind": "sign",
                    "direction": "horizontal",
                    "original": "風呂",
                    "translated": "風呂",
                    "bg_color": "#FFFFFF",
                    "text_color": "#111111",
                    "confidence": 0.92
                },
                {
                    "id": "b_hanzi",
                    "box_2d": [260, 60, 380, 340],
                    "kind": "sign",
                    "direction": "horizontal",
                    "original": "第13話",
                    "translated": "第13话",
                    "bg_color": "#FFFFFF",
                    "text_color": "#111111",
                    "confidence": 0.96
                },
                {
                    "id": "b_sfx",
                    "box_2d": [540, 80, 740, 420],
                    "kind": "sfx",
                    "direction": "horizontal",
                    "original": "ドゴォン",
                    "translated": "轰隆！",
                    "bg_color": "#FFFFFF",
                    "text_color": "#111111",
                    "confidence": 0.91
                }
            ],
            "new_glossary": [],
            "new_characters": []
        });
        (StatusCode::OK, gemini_ok_response(model_json, 320, 110))
    })
    .await;

    let tmp = tempfile::tempdir().unwrap();
    let svc = TranslatorService::open(tmp.path()).unwrap();
    svc.save_config(TranslatorConfig {
        enabled: true,
        provider: ProviderKind::GeminiNative,
        base_url: server.base_url(),
        api_key: "{{SECRET_r2guard1}}".to_string(),
        model: "gemini-2.5-flash".to_string(),
        ..TranslatorConfig::default()
    })
    .unwrap();

    // 1. Translate with (true, true) -> Row #1 (H1).
    let res_on = svc
        .translate_page("work-r2", &page_png, &[], false)
        .await
        .unwrap();
    let page_hash = res_on.page_hash.clone();
    assert!(!res_on.from_cache);
    // R2-P2: Japanese false friend "風呂" -> "風呂" must NEVER be auto-skipped!
    let b_furo = res_on.bubbles.iter().find(|b| b.id == "b_furo").unwrap();
    assert!(!b_furo.keep_original, "風呂 must not be auto-skipped");
    assert_ne!(b_furo.render_style.as_deref(), Some("keep_original"));
    // Readable Hanzi & busy SFX apply smart styles in H1.
    assert!(
        res_on
            .bubbles
            .iter()
            .find(|b| b.id == "b_hanzi")
            .unwrap()
            .keep_original
    );
    assert_eq!(
        res_on
            .bubbles
            .iter()
            .find(|b| b.id == "b_sfx")
            .unwrap()
            .render_style
            .as_deref(),
        Some("outlined_text")
    );

    // 2. Toggle to (false, false) -> Row #2 (H2, newer created_at, all soft_patch).
    let mut cfg = svc.get_config();
    cfg.skip_readable_hanzi = false;
    cfg.smart_sfx_style = false;
    svc.save_config(cfg.clone()).unwrap();

    let res_off = svc
        .translate_page("work-r2", &page_png, &[], false)
        .await
        .unwrap();
    assert!(!res_off.from_cache);
    assert!(
        !res_off
            .bubbles
            .iter()
            .find(|b| b.id == "b_hanzi")
            .unwrap()
            .keep_original
    );
    assert_eq!(
        res_off
            .bubbles
            .iter()
            .find(|b| b.id == "b_sfx")
            .unwrap()
            .render_style
            .as_deref(),
        Some("soft_patch")
    );

    // 3. Toggle BACK to (true, true) -> active context hash is H1 again!
    cfg.skip_readable_hanzi = true;
    cfg.smart_sfx_style = true;
    svc.save_config(cfg.clone()).unwrap();

    // R2-P1: get_cached (even WITHOUT work_id) MUST return H1, NOT newer stale H2!
    let cached_back = svc.get_cached(&page_hash).unwrap().unwrap();
    assert!(
        cached_back
            .bubbles
            .iter()
            .find(|b| b.id == "b_hanzi")
            .unwrap()
            .keep_original,
        "get_cached must hit active H1 row, not stale H2"
    );
    assert_eq!(
        cached_back
            .bubbles
            .iter()
            .find(|b| b.id == "b_sfx")
            .unwrap()
            .render_style
            .as_deref(),
        Some("outlined_text")
    );

    // R2-P1: update_bubble (WITHOUT work_id) MUST edit H1 and survive subsequent translate_page!
    let edited_back = svc
        .update_bubble(&page_hash, "b_edit", "切回智能模式后二次人工精校", None)
        .unwrap();
    assert_eq!(
        edited_back
            .bubbles
            .iter()
            .find(|b| b.id == "b_sfx")
            .unwrap()
            .render_style
            .as_deref(),
        Some("outlined_text"),
        "update_bubble must target active H1 row"
    );
    let reload_h1 = svc
        .translate_page("work-r2", &page_png, &[], false)
        .await
        .unwrap();
    assert!(reload_h1.from_cache);
    let edit_after = reload_h1.bubbles.iter().find(|b| b.id == "b_edit").unwrap();
    assert_eq!(edit_after.translated, "切回智能模式后二次人工精校");
    assert!(edit_after.user_edited);

    // R2-P1: compact_bubbles MUST target active H1 row!
    let compacted = svc
        .compact_bubbles(
            "work-r2",
            &page_hash,
            vec![CompactBubbleRequest {
                id: "b_furo".to_string(),
                original: "風呂".to_string(),
                translated: "風呂".to_string(),
                direction: "horizontal".to_string(),
                target_max_chars: 2,
            }],
        )
        .await
        .unwrap();
    assert_eq!(
        compacted
            .bubbles
            .iter()
            .find(|b| b.id == "b_sfx")
            .unwrap()
            .render_style
            .as_deref(),
        Some("outlined_text")
    );
    assert_eq!(
        compacted
            .bubbles
            .iter()
            .find(|b| b.id == "b_furo")
            .unwrap()
            .translated,
        "澡堂"
    );

    // Bonus: Switching to a brand-new context (locked glossary H3) MUST inherit the
    // edit made on H1 (not older H2), because patch_bubble bumps created_at on H1!
    svc.save_glossary(
        "work-r2",
        vec![GlossaryEntry {
            source: "風呂".to_string(),
            target: "公共澡堂".to_string(),
            note: String::new(),
            locked: true,
        }],
    )
    .unwrap();
    let res_h3 = svc
        .translate_page("work-r2", &page_png, &[], false)
        .await
        .unwrap();
    assert!(!res_h3.from_cache);
    let h3_edit = res_h3.bubbles.iter().find(|b| b.id == "b_edit").unwrap();
    assert_eq!(h3_edit.translated, "切回智能模式后二次人工精校");
    assert!(h3_edit.user_edited);

    // Unlocking glossary back to H1 makes get_cached return H1 (with compacted "澡堂") again!
    svc.save_glossary("work-r2", Vec::new()).unwrap();
    let cached_h1_again = svc.get_cached(&page_hash).unwrap().unwrap();
    assert_eq!(
        cached_h1_again
            .bubbles
            .iter()
            .find(|b| b.id == "b_furo")
            .unwrap()
            .translated,
        "澡堂"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn falsifier_r3_cross_work_shared_page_hash_isolation_and_same_ms_edits() {
    use yejian_translator::{BubblePatch, CompactBubbleRequest};

    let server = MockServer::start(move |req| async move {
        let body_text = String::from_utf8_lossy(&req.body);
        if body_text.contains("target_max_chars") {
            let content = json!({
                "items": [{ "id": "b2", "translated": "简短！" }]
            })
            .to_string();
            return (
                StatusCode::OK,
                json!({
                    "choices": [{ "message": { "content": content } }],
                    "usage": { "prompt_tokens": 30, "completion_tokens": 12 }
                })
                .to_string(),
            );
        }

        let translated = if body_text.contains("剑圣A") {
            "最强剑圣A登场！"
        } else if body_text.contains("剑豪B") {
            "最强剑豪B登场！"
        } else if body_text.contains("剑客C") {
            "最强剑客C登场！"
        } else {
            "默认无术语译文！"
        };

        let content = json!({
            "page_summary": format!("摘要：{translated}"),
            "bubbles": [
                {
                    "id": "b1",
                    "box_2d": [80, 80, 240, 380],
                    "kind": "dialogue",
                    "direction": "vertical",
                    "original": "最強の剣士が登場！",
                    "translated": translated,
                    "bg_color": "#FFFFFF",
                    "text_color": "#111111",
                    "confidence": 0.96
                },
                {
                    "id": "b2",
                    "box_2d": [280, 80, 440, 380],
                    "kind": "dialogue",
                    "direction": "horizontal",
                    "original": "これは長すぎる台詞だ",
                    "translated": "这是一句用于测试精简隔离的超长译文",
                    "bg_color": "#FFFFFF",
                    "text_color": "#111111",
                    "confidence": 0.94
                }
            ],
            "new_glossary": [],
            "new_characters": []
        })
        .to_string();
        (
            StatusCode::OK,
            json!({
                "choices": [{ "message": { "content": content } }],
                "usage": { "prompt_tokens": 70, "completion_tokens": 35 }
            })
            .to_string(),
        )
    })
    .await;

    let tmp = tempfile::tempdir().unwrap();
    let svc = TranslatorService::open(tmp.path()).unwrap();
    let mut cfg = TranslatorConfig::default();
    cfg.enabled = true;
    cfg.provider = ProviderKind::OpenAiCompatible;
    cfg.base_url = format!("{}/v1", server.base_url());
    cfg.api_key = "{{SECRET_r3test11}}".to_string();
    cfg.model = "gpt-4o-mini".to_string();
    svc.save_config(cfg).unwrap();

    let shared_png = make_test_png(640, 900, [244, 240, 232]);

    // Scenario A (exact R3-E2): three works with distinct locked glossaries sharing identical PNG bytes.
    svc.save_glossary(
        "work-a",
        vec![GlossaryEntry {
            source: "剣士".to_string(),
            target: "剑圣A".to_string(),
            note: String::new(),
            locked: true,
        }],
    )
    .unwrap();
    svc.save_glossary(
        "work-b",
        vec![GlossaryEntry {
            source: "剣士".to_string(),
            target: "剑豪B".to_string(),
            note: String::new(),
            locked: true,
        }],
    )
    .unwrap();
    svc.save_glossary(
        "work-c",
        vec![GlossaryEntry {
            source: "剣士".to_string(),
            target: "剑客C".to_string(),
            note: String::new(),
            locked: true,
        }],
    )
    .unwrap();

    let res_a = svc.translate_page("work-a", &shared_png, &[], false).await.unwrap();
    let res_b = svc.translate_page("work-b", &shared_png, &[], false).await.unwrap();
    assert_eq!(res_a.page_hash, res_b.page_hash);
    let shared_hash = res_a.page_hash.clone();

    // Manually edit work-a's b1.
    let edited_a = svc
        .patch_bubble_for_work(
            &shared_hash,
            "b1",
            BubblePatch {
                translated: Some("作品A人工精校剑圣！".to_string()),
                notes: None,
                keep_original: None,
                render_style: None,
                compacted: None,
            },
            Some("work-a"),
        )
        .unwrap();
    assert_eq!(edited_a.bubbles[0].translated, "作品A人工精校剑圣！");
    assert!(edited_a.bubbles[0].user_edited);

    // Brand-new work-c first translate (force=false) MUST NOT inherit work-a's manual edit!
    let res_c = svc.translate_page("work-c", &shared_png, &[], false).await.unwrap();
    assert!(!res_c.from_cache);
    assert_eq!(res_c.bubbles[0].translated, "最强剑客C登场！");
    assert!(!res_c.bubbles[0].user_edited);

    // work-b updates glossary and re-translates (force=false) MUST NOT inherit work-a's manual edit!
    svc.save_glossary(
        "work-b",
        vec![
            GlossaryEntry {
                source: "剣士".to_string(),
                target: "剑豪B".to_string(),
                note: String::new(),
                locked: true,
            },
            GlossaryEntry {
                source: "海賊".to_string(),
                target: "海贼B2".to_string(),
                note: String::new(),
                locked: true,
            },
        ],
    )
    .unwrap();
    let res_b2 = svc.translate_page("work-b", &shared_png, &[], false).await.unwrap();
    assert!(!res_b2.from_cache);
    assert_eq!(res_b2.bubbles[0].translated, "最强剑豪B登场！");
    assert!(!res_b2.bubbles[0].user_edited);

    // work-a updates its own glossary and re-translates (force=false) -> MUST preserve work-a's edit!
    svc.save_glossary(
        "work-a",
        vec![
            GlossaryEntry {
                source: "剣士".to_string(),
                target: "剑圣A".to_string(),
                note: String::new(),
                locked: true,
            },
            GlossaryEntry {
                source: "王座".to_string(),
                target: "王座A2".to_string(),
                note: String::new(),
                locked: true,
            },
        ],
    )
    .unwrap();
    let res_a2 = svc.translate_page("work-a", &shared_png, &[], false).await.unwrap();
    assert!(!res_a2.from_cache);
    assert_eq!(res_a2.bubbles[0].translated, "作品A人工精校剑圣！");
    assert!(res_a2.bubbles[0].user_edited);

    // Scenario B: Two works with EMPTY glossaries (identical context_hash) sharing identical PNG bytes!
    let res_x = svc.translate_page("work-x-empty", &shared_png, &[], false).await.unwrap();
    assert!(!res_x.from_cache);
    assert_eq!(res_x.bubbles[0].translated, "默认无术语译文！");

    svc.patch_bubble_for_work(
        &shared_hash,
        "b1",
        BubblePatch {
            translated: Some("作品X空术语独有精校".to_string()),
            notes: None,
            keep_original: None,
            render_style: None,
            compacted: None,
        },
        Some("work-x-empty"),
    )
    .unwrap();

    // Untranslated work-y-empty MUST get cache miss via get_cached_for_work.
    assert!(
        svc.get_cached_for_work(&shared_hash, Some("work-y-empty"))
            .unwrap()
            .is_none()
    );

    // Translating work-y-empty MUST NOT hit work-x-empty's edited row and MUST get clean VLM output.
    let res_y = svc.translate_page("work-y-empty", &shared_png, &[], false).await.unwrap();
    assert!(!res_y.from_cache);
    assert_eq!(res_y.bubbles[0].translated, "默认无术语译文！");
    assert!(!res_y.bubbles[0].user_edited);

    // Compacting work-x-empty MUST NOT touch work-y-empty.
    let compacted_x = svc
        .compact_bubbles(
            "work-x-empty",
            &shared_hash,
            vec![CompactBubbleRequest {
                id: "b2".to_string(),
                original: "これは長すぎる台詞だ".to_string(),
                translated: "这是一句用于测试精简隔离的超长译文".to_string(),
                direction: "horizontal".to_string(),
                target_max_chars: 6,
            }],
        )
        .await
        .unwrap();
    assert_eq!(compacted_x.bubbles[1].translated, "简短！");
    assert!(compacted_x.bubbles[1].compacted);

    let cached_y_after = svc
        .get_cached_for_work(&shared_hash, Some("work-y-empty"))
        .unwrap()
        .unwrap();
    assert_eq!(cached_y_after.bubbles[0].translated, "默认无术语译文！");
    assert_eq!(
        cached_y_after.bubbles[1].translated,
        "这是一句用于测试精简隔离的超长译文"
    );
    assert!(!cached_y_after.bubbles[1].compacted);
    assert_eq!(server.hits(), 8);
    let captured = server.captured_requests();
    let last_body = String::from_utf8_lossy(&captured.last().unwrap().body);
    assert!(
        !last_body.contains("image_url") && !last_body.contains("data:image/"),
        "compact_bubbles must stay text-only"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn style_preset_isolates_cache_and_explain_bubble_supports_both_protocols() {
    use yejian_translator::BubbleExplainRequest;

    let server = MockServer::start(|req| async move {
        let is_gemini = req.uri.contains(":generateContent");
        let body = req.json_body();
        let body_str = body.to_string();

        if body_str.contains("深度解说单个气泡台词") {
            if is_gemini {
                let parts = body["contents"][0]["parts"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default();
                assert!(
                    parts.iter().all(|p| p.get("inline_data").is_none()),
                    "Gemini explain must be text-only without inline_data"
                );
                let explain_json = json!({
                    "literal": "别开玩笑了！",
                    "nuance": "带有强烈震惊与反驳情绪，口语化偏粗犷。",
                    "cultural_note": "日漫常见吐槽与怒吼句式『ふざけるな』的口语缩略。",
                    "tone": "愤怒反驳"
                });
                return (StatusCode::OK, gemini_ok_response(explain_json, 45, 35));
            } else {
                assert!(
                    !body_str.contains("image_url"),
                    "OpenAI explain must be text-only without image_url"
                );
                let explain_json = json!({
                    "literal": "真是拿你没办法啊。",
                    "nuance": "表面无奈实则宠溺，语气温和轻松。",
                    "cultural_note": "『やれやれ』在二次元作品中常用于无奈吐槽。",
                    "tone": "无奈宠溺"
                });
                let resp = json!({
                    "choices": [{
                        "message": {
                            "role": "assistant",
                            "content": format!("```json\n{}\n```", explain_json)
                        }
                    }],
                    "usage": { "prompt_tokens": 50, "completion_tokens": 40 }
                });
                return (StatusCode::OK, resp.to_string());
            }
        }

        let translated = if body_str.contains("热血少年（shonen）") {
            "冲啊！绝不退缩！"
        } else {
            "走吧，我们出发。"
        };
        let model_json = json!({
            "page_summary": "角色准备出发。",
            "bubbles": [{
                "id": "b1",
                "box_2d": [100, 100, 260, 320],
                "kind": "dialogue",
                "direction": "vertical",
                "original": "行くぞ！",
                "translated": translated,
                "bg_color": "#FFFFFF",
                "text_color": "#111111",
                "confidence": 0.95
            }],
            "new_glossary": [],
            "new_characters": []
        });
        (StatusCode::OK, gemini_ok_response(model_json, 200, 80))
    })
    .await;

    let tmp = tempfile::tempdir().unwrap();
    let svc = TranslatorService::open(tmp.path()).unwrap();

    // 1. Default style_preset is "natural".
    assert_eq!(svc.get_config().effective_style_preset(), "natural");

    svc.save_config(TranslatorConfig {
        enabled: true,
        provider: ProviderKind::GeminiNative,
        base_url: server.base_url(),
        api_key: "AIza-style-explain-test".to_string(),
        model: "gemini-2.5-flash".to_string(),
        style_preset: "natural".to_string(),
        ..TranslatorConfig::default()
    })
    .unwrap();

    let page = make_test_png(600, 900, [255, 255, 255]);
    let r_natural = svc
        .translate_page("work-style", &page, &[], false)
        .await
        .unwrap();
    assert!(!r_natural.from_cache);
    assert_eq!(r_natural.bubbles[0].translated, "走吧，我们出发。");
    assert_eq!(server.hits(), 1);

    // Repeat with same preset -> cache hit.
    let r_natural_cached = svc
        .translate_page("work-style", &page, &[], false)
        .await
        .unwrap();
    assert!(r_natural_cached.from_cache);
    assert_eq!(server.hits(), 1);

    // Switch style_preset -> "shonen" must NOT hit "natural" cache and must inject shonen prompt.
    let mut cfg = svc.get_config();
    cfg.style_preset = "shonen".to_string();
    svc.save_config(cfg).unwrap();

    let r_shonen = svc
        .translate_page("work-style", &page, &[], false)
        .await
        .unwrap();
    assert!(!r_shonen.from_cache);
    assert_eq!(r_shonen.bubbles[0].translated, "冲啊！绝不退缩！");
    assert_eq!(server.hits(), 2);

    // 2. Explain bubble via Gemini Native (zero image) and verify token stats accumulate.
    let stats_before = svc.stats().unwrap();
    let exp_gemini = svc
        .explain_bubble(&BubbleExplainRequest {
            work_id: Some("work-style".to_string()),
            page_hash: Some(r_shonen.page_hash.clone()),
            bubble_id: Some("b1".to_string()),
            original: "ふざけんな！".to_string(),
            translated: "别开玩笑了！".to_string(),
            context: Some("战斗对峙场景".to_string()),
        })
        .await
        .unwrap();
    assert_eq!(exp_gemini.literal, "别开玩笑了！");
    assert_eq!(exp_gemini.tone, "愤怒反驳");

    let stats_after_gemini = svc.stats().unwrap();
    assert_eq!(
        stats_after_gemini.total_prompt_tokens,
        stats_before.total_prompt_tokens + 45
    );
    assert_eq!(
        stats_after_gemini.total_completion_tokens,
        stats_before.total_completion_tokens + 35
    );

    // 3. Switch provider to OpenAI Compatible and test fenced-JSON explain parsing + token stats.
    let mut cfg_oai = svc.get_config();
    cfg_oai.provider = ProviderKind::OpenAiCompatible;
    cfg_oai.model = "gpt-4o-mini".to_string();
    svc.save_config(cfg_oai).unwrap();

    let exp_oai = svc
        .explain_bubble(&BubbleExplainRequest {
            work_id: Some("work-style".to_string()),
            page_hash: None,
            bubble_id: None,
            original: "やれやれ".to_string(),
            translated: "真是拿你没办法".to_string(),
            context: None,
        })
        .await
        .unwrap();
    assert_eq!(exp_oai.tone, "无奈宠溺");
    assert!(exp_oai.cultural_note.contains("やれやれ"));

    let stats_after_oai = svc.stats().unwrap();
    assert_eq!(
        stats_after_oai.total_prompt_tokens,
        stats_after_gemini.total_prompt_tokens + 50
    );
    assert_eq!(
        stats_after_oai.total_completion_tokens,
        stats_after_gemini.total_completion_tokens + 40
    );
}

#[tokio::test]
async fn work_recap_zero_upstream_on_empty_and_accumulates_tokens_for_both_protocols() {
    use yejian_translator::{CharacterProfile, WorkRecapRequest};

    let tmp = tempfile::tempdir().unwrap();
    let upstream_hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&upstream_hits);

    let server = MockServer::start(move |req| {
        let hits_clone = Arc::clone(&hits_clone);
        async move {
            hits_clone.fetch_add(1, Ordering::SeqCst);
            let path = req.uri.clone();
            let body = req.json_body();
            let body_str = body.to_string();
            if path.contains(":generateContent") {
                assert!(
                    !body_str.contains("inline_data"),
                    "Gemini recap must be text-only without inline_data"
                );
                assert!(
                    body_str.contains("防剧透"),
                    "Gemini recap prompt should enforce anti-spoiler instructions"
                );
                let recap_json = json!({
                    "story_recap": "主角在雨夜车站与搭档重逢，两人决定潜入旧图书馆寻找失落的徽章。",
                    "key_events": ["雨夜车站重逢", "发现旧图书馆线索"],
                    "characters": [
                        { "name": "小林", "role": "冷静沉着的侦探主角", "relation_note": "与阿明是多年搭档" }
                    ],
                    "last_cliffhanger": "旧图书馆大门后传来了陌生脚步声。"
                });
                (StatusCode::OK, gemini_ok_response(recap_json, 61, 49))
            } else if path.contains("/chat/completions") {
                assert!(
                    !body_str.contains("image_url"),
                    "OpenAI recap must be text-only without image_url"
                );
                let recap_json = json!({
                    "story_recap": "根据已读记录，小林与阿明正站在旧图书馆门前准备调查。",
                    "key_events": ["雨夜会合", "锁定徽章下落"],
                    "characters": [
                        { "name": "小林", "role": "主角侦探", "relation_note": "与阿明合作调查" },
                        { "name": "阿明", "role": "情报搭档", "relation_note": "协助小林分析线索" }
                    ],
                    "last_cliffhanger": "门后脚步声越来越近。"
                });
                (
                    StatusCode::OK,
                    json!({
                        "choices": [{
                            "message": {
                                "role": "assistant",
                                "content": format!("```json\n{}\n```", recap_json)
                            }
                        }],
                        "usage": {
                            "prompt_tokens": 72,
                            "completion_tokens": 58
                        }
                    })
                    .to_string(),
                )
            } else {
                (
                    StatusCode::NOT_FOUND,
                    json!({ "error": "unexpected path" }).to_string(),
                )
            }
        }
    })
    .await;

    let svc = TranslatorService::open(tmp.path()).unwrap();
    svc.save_config(TranslatorConfig {
        enabled: true,
        provider: ProviderKind::GeminiNative,
        base_url: server.base_url(),
        api_key: "AIza-recap-test".to_string(),
        model: "gemini-2.5-flash".to_string(),
        ..TranslatorConfig::default()
    })
    .unwrap();

    // 1. Empty work_id returns has_data=false with ZERO upstream LLM calls.
    let empty_recap = svc
        .generate_work_recap(&WorkRecapRequest {
            work_id: "work-no-history".to_string(),
            work_title: Some("未读漫画".to_string()),
            read_summary_limit: None,
        })
        .await
        .unwrap();
    assert!(!empty_recap.has_data);
    assert!(empty_recap.story_recap.is_empty());
    assert!(empty_recap.key_events.is_empty());
    assert!(empty_recap.characters.is_empty());
    assert!(empty_recap.message.as_deref().unwrap_or("").contains("暂无已读翻译记录"));
    assert_eq!(
        upstream_hits.load(Ordering::SeqCst),
        0,
        "empty work recap must not call upstream LLM"
    );

    // 2. Seed glossary + character profile for work-recap-1 and test Gemini Native recap.
    svc.save_glossary(
        "work-recap-1",
        vec![GlossaryEntry {
            source: "紋章".to_string(),
            target: "徽章".to_string(),
            note: "关键道具".to_string(),
            locked: true,
        }],
    )
    .unwrap();
    svc.save_characters(
        "work-recap-1",
        vec![CharacterProfile {
            name: "小林".to_string(),
            aliases: vec!["林侦探".to_string()],
            first_person: "我".to_string(),
            speech_style: "冷静克制".to_string(),
            relations: "阿明的搭档".to_string(),
            locked: true,
        }],
    )
    .unwrap();

    let stats_before = svc.stats().unwrap();
    let gem_recap = svc
        .generate_work_recap(&WorkRecapRequest {
            work_id: "work-recap-1".to_string(),
            work_title: Some("雨夜侦探录".to_string()),
            read_summary_limit: Some(12),
        })
        .await
        .unwrap();
    assert!(gem_recap.has_data);
    assert!(gem_recap.story_recap.contains("旧图书馆"));
    assert_eq!(gem_recap.key_events.len(), 2);
    assert_eq!(gem_recap.characters.len(), 1);
    assert_eq!(gem_recap.characters[0].name, "小林");
    assert!(gem_recap.message.is_none());
    assert_eq!(upstream_hits.load(Ordering::SeqCst), 1);

    let stats_after_gem = svc.stats().unwrap();
    assert_eq!(
        stats_after_gem.total_prompt_tokens,
        stats_before.total_prompt_tokens + 61
    );
    assert_eq!(
        stats_after_gem.total_completion_tokens,
        stats_before.total_completion_tokens + 49
    );

    // 3. Switch to OpenAI Compatible and verify fenced JSON parsing + token accumulation.
    let mut cfg_oai = svc.get_config();
    cfg_oai.provider = ProviderKind::OpenAiCompatible;
    cfg_oai.model = "gpt-4o-mini".to_string();
    svc.save_config(cfg_oai).unwrap();

    let oai_recap = svc
        .generate_work_recap(&WorkRecapRequest {
            work_id: "work-recap-1".to_string(),
            work_title: Some("雨夜侦探录".to_string()),
            read_summary_limit: Some(5),
        })
        .await
        .unwrap();
    assert!(oai_recap.has_data);
    assert_eq!(oai_recap.characters.len(), 2);
    assert_eq!(oai_recap.last_cliffhanger, "门后脚步声越来越近。");
    assert_eq!(upstream_hits.load(Ordering::SeqCst), 2);

    let stats_after_oai = svc.stats().unwrap();
    assert_eq!(
        stats_after_oai.total_prompt_tokens,
        stats_after_gem.total_prompt_tokens + 72
    );
    assert_eq!(
        stats_after_oai.total_completion_tokens,
        stats_after_gem.total_completion_tokens + 58
    );
}

#[tokio::test]
async fn translate_region_crops_inverse_maps_merges_cache_and_rejects_invalid_box() {
    let tmp = tempfile::tempdir().unwrap();
    let svc = TranslatorService::open(tmp.path()).unwrap();

    let call_idx = Arc::new(AtomicUsize::new(0));
    let call_idx_srv = Arc::clone(&call_idx);

    let mock = MockServer::start(move |req| {
        let idx = call_idx_srv.fetch_add(1, Ordering::SeqCst);
        async move {
            let body = req.json_body();
            let text_payload = body.to_string();
            let content = if idx == 0 {
                // Full-page translation returns 1 bubble b1
                json!({
                    "page_summary": "初译页面",
                    "bubbles": [{
                        "id": "b1",
                        "box_2d": [100, 100, 250, 350],
                        "kind": "dialogue",
                        "direction": "vertical",
                        "original": "おはよう",
                        "translated": "早安",
                        "bg_color": "#FFFFFF",
                        "text_color": "#111111",
                        "confidence": 0.95
                    }],
                    "new_glossary": [],
                    "new_characters": []
                })
                .to_string()
            } else {
                // Region translation: verify prompt emphasizes handwritten/corner/missed text
                assert!(
                    text_payload.contains("手写注释") && text_payload.contains("局部框选精准补译模式"),
                    "region prompt should emphasize handwritten/corner/missed text"
                );
                // Return a bubble located at the center of the cropped region [250, 250, 750, 750]
                json!({
                    "page_summary": "",
                    "bubbles": [{
                        "id": "tmp1",
                        "box_2d": [250, 250, 750, 750],
                        "kind": "sign",
                        "direction": "horizontal",
                        "original": "立入禁止",
                        "translated": "禁止入内",
                        "bg_color": "#FFFFFF",
                        "text_color": "#111111",
                        "confidence": 0.91
                    }],
                    "new_glossary": [],
                    "new_characters": []
                })
                .to_string()
            };

            let resp = json!({
                "id": format!("chatcmpl-reg-{idx}"),
                "choices": [{
                    "index": 0,
                    "message": { "role": "assistant", "content": content }
                }],
                "usage": {
                    "prompt_tokens": if idx == 0 { 100 } else { 42 },
                    "completion_tokens": if idx == 0 { 50 } else { 18 }
                }
            })
            .to_string();
            (StatusCode::OK, resp)
        }
    })
    .await;

    let mut cfg = TranslatorConfig::default();
    cfg.enabled = true;
    cfg.provider = ProviderKind::OpenAiCompatible;
    cfg.base_url = format!("http://{}/v1", mock.addr);
    cfg.api_key = "test-region-key".to_string();
    cfg.model = "gpt-4o-mini".to_string();
    cfg.skip_readable_hanzi = false;
    svc.save_config(cfg).unwrap();

    // Build a real 1000x1000 PNG image
    let mut img = RgbImage::from_pixel(1000, 1000, Rgb([250, 250, 250]));
    for y in 400..800 {
        for x in 500..900 {
            img.put_pixel(x, y, Rgb([220, 230, 240]));
        }
    }
    let mut png_bytes = Vec::new();
    DynamicImage::ImageRgb8(img)
        .write_to(&mut Cursor::new(&mut png_bytes), image::ImageFormat::Png)
        .unwrap();

    // 1. Reject invalid boxes before any upstream call
    assert!(
        svc.translate_region("work-reg", &png_bytes, [500, 500, 500, 800])
            .await
            .is_err()
    );
    let bad_err = svc
        .translate_region("work-reg", &png_bytes, [600, 200, 400, 500])
        .await
        .unwrap_err();
    assert!(
        bad_err
            .downcast_ref::<yejian_translator::CompactError>()
            .is_some()
    );
    assert_eq!(mock.hit_count.load(Ordering::SeqCst), 0);

    // 2. Full page translation + user manual edit on b1
    let initial = svc
        .translate_page("work-reg", &png_bytes, &[], false)
        .await
        .unwrap();
    assert_eq!(initial.bubbles.len(), 1);
    let edited = svc
        .update_bubble(&initial.page_hash, "b1", "早上好（人工精校）", Some("手改"))
        .unwrap();
    assert!(edited.bubbles[0].user_edited);

    // 3. Region translation on [400, 500, 800, 900] (400x400 px, +4% = 16px pad -> [384..816, 484..916])
    let reg = svc
        .translate_region("work-reg", &png_bytes, [400, 500, 800, 900])
        .await
        .unwrap();
    assert_eq!(reg.page_hash, initial.page_hash);
    assert_eq!(reg.added_bubbles.len(), 1);
    assert_eq!(reg.total_bubbles, 2);
    assert_eq!(reg.page.bubbles.len(), 2);

    // Existing bubble & user_edited must be preserved untouched
    let orig_b = reg.page.bubbles.iter().find(|b| b.id == "b1").unwrap();
    assert!(orig_b.user_edited);
    assert_eq!(orig_b.translated, "早上好（人工精校）");

    // New bubble must have unique reg_* id and inverse-mapped coordinates inside [400..800, 500..900]
    let new_b = &reg.added_bubbles[0];
    assert!(new_b.id.starts_with("reg_"));
    assert!(!new_b.user_edited);
    assert_eq!(new_b.translated, "禁止入内");
    // Crop is x=[484..916] (w=432), y=[384..816] (h=432); local [250,250,750,750] -> center ~[492, 592, 708, 808]
    assert!((485..=505).contains(&new_b.box_2d[0]), "ymin={:?}", new_b.box_2d);
    assert!((585..=605).contains(&new_b.box_2d[1]), "xmin={:?}", new_b.box_2d);
    assert!((695..=715).contains(&new_b.box_2d[2]), "ymax={:?}", new_b.box_2d);
    assert!((795..=815).contains(&new_b.box_2d[3]), "xmax={:?}", new_b.box_2d);

    // 4. Verify SQLite cache persisted merged bubbles and accumulated tokens
    let cached = svc
        .get_cached_for_work(&initial.page_hash, Some("work-reg"))
        .unwrap()
        .unwrap();
    assert_eq!(cached.bubbles.len(), 2);
    assert!(cached.bubbles.iter().any(|b| b.id == "b1" && b.user_edited));
    assert!(cached.bubbles.iter().any(|b| b.id == new_b.id));

    let stats = svc.stats().unwrap();
    assert_eq!(stats.total_prompt_tokens, 100 + 42);
    assert_eq!(stats.total_completion_tokens, 50 + 18);
}
