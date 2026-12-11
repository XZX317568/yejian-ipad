//! Multimodal VLM provider implementations: Gemini Native API & OpenAI-Compatible API,
//! plus a fault-tolerant structured JSON response parser and lightweight connection probe.

use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use reqwest::Client;
use reqwest::header::CONTENT_TYPE;
use serde_json::{Value, json};

use crate::glossary::PromptBundle;
use crate::models::{
    BubbleExplanation, BubbleTranslation, CharacterProfile, GlossaryEntry, ProviderKind,
    RecapCharacterEntry, TranslatorConfig, WorkRecapResult, is_loopback_url,
};

/// Minimum box width/height (in `0..=1000` normalized units) accepted as a real bubble.
const MIN_BOX_DIM: u16 = 5;
/// Minimum box area (in `0..=1000` squared units) accepted as a real bubble.
const MIN_BOX_AREA: u32 = 36;

/// Normalized single-slice inference result returned by any VLM provider.
#[derive(Debug, Clone)]
pub struct ProviderInferenceOutput {
    pub page_summary: String,
    pub bubbles: Vec<BubbleTranslation>,
    pub new_glossary: Vec<GlossaryEntry>,
    pub new_characters: Vec<CharacterProfile>,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
}

/// Text-only compact retranslation output returned by any provider (no image upload).
#[derive(Debug, Clone)]
pub struct CompactInferenceOutput {
    pub items: Vec<(String, String)>,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
}

/// Text-only bubble deep explanation output returned by any provider (no image upload).
#[derive(Debug, Clone)]
pub struct ExplainInferenceOutput {
    pub explanation: BubbleExplanation,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
}

/// Text-only spoiler-free work recap output returned by any provider (no image upload).
#[derive(Debug, Clone)]
pub struct RecapInferenceOutput {
    pub recap: WorkRecapResult,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
}

/// Abstract multimodal translation provider protocol.
pub trait TranslationProvider {
    fn kind(&self) -> ProviderKind;

    fn translate_slice(
        &self,
        cfg: &TranslatorConfig,
        jpeg_bytes: &[u8],
        prompts: &PromptBundle,
    ) -> impl std::future::Future<Output = Result<ProviderInferenceOutput>> + Send;

    fn test_connection(
        &self,
        cfg: &TranslatorConfig,
    ) -> impl std::future::Future<Output = Result<Value>> + Send;
}

/// Gemini Native API provider (`{base_url}/v1beta/models/{model}:generateContent`).
#[derive(Debug, Default, Clone, Copy)]
pub struct GeminiNativeProvider;

/// OpenAI-Compatible Chat Completions vision provider (`{base_url}/[v1/]chat/completions`).
#[derive(Debug, Default, Clone, Copy)]
pub struct OpenAiCompatibleProvider;

/// Dispatches a slice translation request to the provider selected in `cfg`.
pub async fn call_provider_translate_slice(
    cfg: &TranslatorConfig,
    jpeg_bytes: &[u8],
    prompts: &PromptBundle,
) -> Result<ProviderInferenceOutput> {
    validate_provider_config(cfg)?;
    match cfg.provider {
        ProviderKind::GeminiNative => {
            GeminiNativeProvider
                .translate_slice(cfg, jpeg_bytes, prompts)
                .await
        }
        ProviderKind::OpenAiCompatible => {
            OpenAiCompatibleProvider
                .translate_slice(cfg, jpeg_bytes, prompts)
                .await
        }
    }
}

/// Dispatches a lightweight connectivity probe to the provider selected in `cfg`.
pub async fn call_provider_test_connection(cfg: &TranslatorConfig) -> Result<Value> {
    validate_provider_config(cfg)?;
    match cfg.provider {
        ProviderKind::GeminiNative => GeminiNativeProvider.test_connection(cfg).await,
        ProviderKind::OpenAiCompatible => OpenAiCompatibleProvider.test_connection(cfg).await,
    }
}

/// Dispatches an image-free, text-only compact retranslation request to shorten
/// overflowing manga bubbles cleanly without re-uploading any page image.
pub async fn call_provider_compact_bubbles(
    cfg: &TranslatorConfig,
    prompts: &PromptBundle,
) -> Result<CompactInferenceOutput> {
    validate_provider_config(cfg)?;
    match cfg.provider {
        ProviderKind::GeminiNative => gemini_compact_bubbles(cfg, prompts).await,
        ProviderKind::OpenAiCompatible => openai_compact_bubbles(cfg, prompts).await,
    }
}

/// Dispatches an image-free, text-only deep explanation request for a single manga bubble.
pub async fn call_provider_explain_bubble(
    cfg: &TranslatorConfig,
    prompts: &PromptBundle,
) -> Result<ExplainInferenceOutput> {
    validate_provider_config(cfg)?;
    match cfg.provider {
        ProviderKind::GeminiNative => gemini_explain_bubble(cfg, prompts).await,
        ProviderKind::OpenAiCompatible => openai_explain_bubble(cfg, prompts).await,
    }
}

/// Dispatches an image-free, text-only spoiler-free work recap request.
pub async fn call_provider_work_recap(
    cfg: &TranslatorConfig,
    prompts: &PromptBundle,
) -> Result<RecapInferenceOutput> {
    validate_provider_config(cfg)?;
    match cfg.provider {
        ProviderKind::GeminiNative => gemini_work_recap(cfg, prompts).await,
        ProviderKind::OpenAiCompatible => openai_work_recap(cfg, prompts).await,
    }
}

fn validate_provider_config(cfg: &TranslatorConfig) -> Result<()> {
    if cfg.effective_model().is_empty() {
        bail!("翻译模型名称不能为空");
    }
    let needs_key = !(cfg.provider == ProviderKind::OpenAiCompatible && cfg.is_local_endpoint());
    if needs_key && !cfg.has_api_key() {
        bail!("尚未配置 API Key，请先在翻译设置中填写有效的 API Key");
    }
    Ok(())
}

fn build_http_client(base_url: &str, timeout_secs: u64) -> Result<Client> {
    let mut builder = Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .connect_timeout(Duration::from_secs(timeout_secs.min(15)))
        .user_agent("YejianReader/0.1");

    // Loopback endpoints (mock tests, Ollama, vLLM) must bypass system/env HTTP proxies.
    if is_loopback_url(base_url) {
        builder = builder.no_proxy();
    }

    builder.build().context("build translator HTTP client")
}

/// Builds the Gemini Native `generateContent` endpoint URL without embedding any API key.
pub fn gemini_generate_content_url(base_url: &str, model: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    let clean_model = model.trim().strip_prefix("models/").unwrap_or(model.trim());
    if base.ends_with("/v1beta") {
        format!("{base}/models/{clean_model}:generateContent")
    } else {
        format!("{base}/v1beta/models/{clean_model}:generateContent")
    }
}

/// Normalizes an OpenAI-compatible `base_url` to the `/chat/completions` endpoint,
/// supporting inputs with or without trailing `/v1` (or full `/chat/completions`).
pub fn openai_chat_completions_url(base_url: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    if base.ends_with("/chat/completions") {
        base.to_string()
    } else if base.ends_with("/v1")
        || base.ends_with("/v1beta")
        || base.ends_with("/v1beta/openai")
        || base.ends_with("/openai")
    {
        format!("{base}/chat/completions")
    } else {
        format!("{base}/v1/chat/completions")
    }
}

fn gemini_response_schema() -> Value {
    json!({
        "type": "OBJECT",
        "properties": {
            "page_summary": { "type": "STRING" },
            "bubbles": {
                "type": "ARRAY",
                "items": {
                    "type": "OBJECT",
                    "properties": {
                        "id": { "type": "STRING" },
                        "box_2d": {
                            "type": "ARRAY",
                            "items": { "type": "INTEGER" }
                        },
                        "kind": {
                            "type": "STRING",
                            "enum": ["dialogue", "thought", "narration", "sfx", "sign"]
                        },
                        "direction": {
                            "type": "STRING",
                            "enum": ["vertical", "horizontal"]
                        },
                        "original": { "type": "STRING" },
                        "translated": { "type": "STRING" },
                        "notes": { "type": "STRING" },
                        "bg_color": { "type": "STRING" },
                        "text_color": { "type": "STRING" },
                        "confidence": { "type": "NUMBER" }
                    },
                    "required": ["box_2d", "kind", "direction", "original", "translated"]
                }
            },
            "new_glossary": {
                "type": "ARRAY",
                "items": {
                    "type": "OBJECT",
                    "properties": {
                        "source": { "type": "STRING" },
                        "target": { "type": "STRING" },
                        "note": { "type": "STRING" }
                    },
                    "required": ["source", "target"]
                }
            },
            "new_characters": {
                "type": "ARRAY",
                "items": {
                    "type": "OBJECT",
                    "properties": {
                        "name": { "type": "STRING" },
                        "aliases": {
                            "type": "ARRAY",
                            "items": { "type": "STRING" }
                        },
                        "first_person": { "type": "STRING" },
                        "speech_style": { "type": "STRING" },
                        "relations": { "type": "STRING" }
                    },
                    "required": ["name"]
                }
            }
        },
        "required": ["page_summary", "bubbles"]
    })
}

fn gemini_compact_response_schema() -> Value {
    json!({
        "type": "OBJECT",
        "properties": {
            "items": {
                "type": "ARRAY",
                "items": {
                    "type": "OBJECT",
                    "properties": {
                        "id": { "type": "STRING" },
                        "translated": { "type": "STRING" }
                    },
                    "required": ["id", "translated"]
                }
            }
        },
        "required": ["items"]
    })
}

fn gemini_explain_response_schema() -> Value {
    json!({
        "type": "OBJECT",
        "properties": {
            "literal": { "type": "STRING" },
            "nuance": { "type": "STRING" },
            "cultural_note": { "type": "STRING" },
            "tone": { "type": "STRING" }
        },
        "required": ["literal", "nuance", "cultural_note", "tone"]
    })
}

fn gemini_recap_response_schema() -> Value {
    json!({
        "type": "OBJECT",
        "properties": {
            "story_recap": { "type": "STRING" },
            "key_events": {
                "type": "ARRAY",
                "items": { "type": "STRING" }
            },
            "characters": {
                "type": "ARRAY",
                "items": {
                    "type": "OBJECT",
                    "properties": {
                        "name": { "type": "STRING" },
                        "role": { "type": "STRING" },
                        "relation_note": { "type": "STRING" }
                    },
                    "required": ["name", "role", "relation_note"]
                }
            },
            "last_cliffhanger": { "type": "STRING" }
        },
        "required": ["story_recap", "key_events", "characters", "last_cliffhanger"]
    })
}

impl TranslationProvider for GeminiNativeProvider {
    fn kind(&self) -> ProviderKind {
        ProviderKind::GeminiNative
    }

    async fn translate_slice(
        &self,
        cfg: &TranslatorConfig,
        jpeg_bytes: &[u8],
        prompts: &PromptBundle,
    ) -> Result<ProviderInferenceOutput> {
        let base_url = cfg.normalized_base_url();
        let model = cfg.effective_model();
        let url = gemini_generate_content_url(&base_url, &model);
        let client = build_http_client(&base_url, cfg.effective_timeout_secs())?;
        let image_b64 = BASE64_STANDARD.encode(jpeg_bytes);

        let payload = json!({
            "system_instruction": {
                "parts": [
                    { "text": prompts.system_prompt }
                ]
            },
            "contents": [
                {
                    "role": "user",
                    "parts": [
                        {
                            "inline_data": {
                                "mime_type": "image/jpeg",
                                "data": image_b64
                            }
                        },
                        {
                            "text": prompts.user_prompt
                        }
                    ]
                }
            ],
            "generationConfig": {
                "temperature": 0.2,
                "responseMimeType": "application/json",
                "responseSchema": gemini_response_schema()
            }
        });

        let body_bytes =
            serde_json::to_vec(&payload).context("serialize Gemini generateContent request")?;
        let resp = client
            .post(&url)
            .header(CONTENT_TYPE, "application/json")
            .header("x-goog-api-key", cfg.api_key.trim())
            .body(body_bytes)
            .send()
            .await
            .map_err(|err| {
                anyhow!(
                    "Gemini 请求失败 ({}): {}",
                    cfg.redacted_summary(),
                    redact_secret(&err.to_string(), &cfg.api_key)
                )
            })?;

        let status = resp.status();
        let raw_body = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(format_http_error("Gemini", status.as_u16(), &raw_body, &cfg.api_key));
        }

        let root: Value = serde_json::from_str(&raw_body)
            .context("parse Gemini HTTP response envelope as JSON")?;
        let (prompt_tokens, completion_tokens) = extract_gemini_usage(&root);
        let content_text = extract_gemini_text(&root)?;
        let mut parsed = parse_model_translation_output(&content_text)?;
        parsed.prompt_tokens = prompt_tokens;
        parsed.completion_tokens = completion_tokens;
        Ok(parsed)
    }

    async fn test_connection(&self, cfg: &TranslatorConfig) -> Result<Value> {
        let base_url = cfg.normalized_base_url();
        let model = cfg.effective_model();
        let url = gemini_generate_content_url(&base_url, &model);
        let client = build_http_client(&base_url, cfg.effective_timeout_secs().min(20))?;

        let payload = json!({
            "contents": [
                {
                    "role": "user",
                    "parts": [{ "text": "Reply with OK" }]
                }
            ],
            "generationConfig": {
                "temperature": 0.0,
                "maxOutputTokens": 16
            }
        });

        let started = Instant::now();
        let body_bytes = serde_json::to_vec(&payload).context("serialize Gemini probe request")?;
        let resp = client
            .post(&url)
            .header(CONTENT_TYPE, "application/json")
            .header("x-goog-api-key", cfg.api_key.trim())
            .body(body_bytes)
            .send()
            .await
            .map_err(|err| {
                anyhow!(
                    "Gemini 连接测试失败 ({}): {}",
                    cfg.redacted_summary(),
                    redact_secret(&err.to_string(), &cfg.api_key)
                )
            })?;

        let latency_ms = started.elapsed().as_millis() as u64;
        let status = resp.status();
        let raw_body = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(format_http_error("Gemini", status.as_u16(), &raw_body, &cfg.api_key));
        }

        let root: Value = serde_json::from_str(&raw_body)
            .context("parse Gemini probe response as JSON")?;
        let (prompt_tokens, completion_tokens) = extract_gemini_usage(&root);
        let reply = extract_gemini_text(&root).unwrap_or_else(|_| "OK".to_string());

        Ok(json!({
            "ok": true,
            "provider": cfg.provider,
            "model": model,
            "endpoint": url,
            "latency_ms": latency_ms,
            "reply": truncate_str(&reply, 80),
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "message": format!("Gemini 连接成功（{} ms）", latency_ms)
        }))
    }
}

impl TranslationProvider for OpenAiCompatibleProvider {
    fn kind(&self) -> ProviderKind {
        ProviderKind::OpenAiCompatible
    }

    async fn translate_slice(
        &self,
        cfg: &TranslatorConfig,
        jpeg_bytes: &[u8],
        prompts: &PromptBundle,
    ) -> Result<ProviderInferenceOutput> {
        let base_url = cfg.normalized_base_url();
        let model = cfg.effective_model();
        let url = openai_chat_completions_url(&base_url);
        let client = build_http_client(&base_url, cfg.effective_timeout_secs())?;
        let data_uri = format!(
            "data:image/jpeg;base64,{}",
            BASE64_STANDARD.encode(jpeg_bytes)
        );

        let build_payload = |with_response_format: bool| -> Value {
            let mut obj = json!({
                "model": model,
                "temperature": 0.2,
                "messages": [
                    {
                        "role": "system",
                        "content": prompts.system_prompt
                    },
                    {
                        "role": "user",
                        "content": [
                            {
                                "type": "text",
                                "text": prompts.user_prompt
                            },
                            {
                                "type": "image_url",
                                "image_url": {
                                    "url": data_uri,
                                    "detail": "high"
                                }
                            }
                        ]
                    }
                ]
            });
            if with_response_format {
                obj["response_format"] = json!({ "type": "json_object" });
            }
            obj
        };

        let (status, raw_body) =
            send_openai_post(&client, &url, cfg, &build_payload(true)).await?;

        // Some lightweight OpenAI-compatible gateways reject `response_format`; retry once without it.
        let (final_status, final_body) = if status == 400
            && raw_body.to_ascii_lowercase().contains("response_format")
        {
            send_openai_post(&client, &url, cfg, &build_payload(false)).await?
        } else {
            (status, raw_body)
        };

        if !(200..300).contains(&final_status) {
            return Err(format_http_error(
                "OpenAI-compatible",
                final_status,
                &final_body,
                &cfg.api_key,
            ));
        }

        let root: Value = serde_json::from_str(&final_body)
            .context("parse OpenAI-compatible HTTP response envelope as JSON")?;
        let (prompt_tokens, completion_tokens) = extract_openai_usage(&root);
        let content_text = extract_openai_text(&root)?;
        let mut parsed = parse_model_translation_output(&content_text)?;
        parsed.prompt_tokens = prompt_tokens;
        parsed.completion_tokens = completion_tokens;
        Ok(parsed)
    }

    async fn test_connection(&self, cfg: &TranslatorConfig) -> Result<Value> {
        let base_url = cfg.normalized_base_url();
        let model = cfg.effective_model();
        let url = openai_chat_completions_url(&base_url);
        let client = build_http_client(&base_url, cfg.effective_timeout_secs().min(20))?;

        let payload = json!({
            "model": model,
            "temperature": 0.0,
            "max_tokens": 16,
            "messages": [
                { "role": "user", "content": "Reply with OK" }
            ]
        });

        let started = Instant::now();
        let (status, raw_body) = send_openai_post(&client, &url, cfg, &payload).await?;
        let latency_ms = started.elapsed().as_millis() as u64;

        if !(200..300).contains(&status) {
            return Err(format_http_error(
                "OpenAI-compatible",
                status,
                &raw_body,
                &cfg.api_key,
            ));
        }

        let root: Value = serde_json::from_str(&raw_body)
            .context("parse OpenAI-compatible probe response as JSON")?;
        let (prompt_tokens, completion_tokens) = extract_openai_usage(&root);
        let reply = extract_openai_text(&root).unwrap_or_else(|_| "OK".to_string());

        Ok(json!({
            "ok": true,
            "provider": cfg.provider,
            "model": model,
            "endpoint": url,
            "latency_ms": latency_ms,
            "reply": truncate_str(&reply, 80),
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "message": format!("OpenAI 兼容接口连接成功（{} ms）", latency_ms)
        }))
    }
}

async fn gemini_compact_bubbles(
    cfg: &TranslatorConfig,
    prompts: &PromptBundle,
) -> Result<CompactInferenceOutput> {
    let base_url = cfg.normalized_base_url();
    let model = cfg.effective_model();
    let url = gemini_generate_content_url(&base_url, &model);
    let client = build_http_client(&base_url, cfg.effective_timeout_secs())?;

    let payload = json!({
        "system_instruction": {
            "parts": [
                { "text": prompts.system_prompt }
            ]
        },
        "contents": [
            {
                "role": "user",
                "parts": [
                    { "text": prompts.user_prompt }
                ]
            }
        ],
        "generationConfig": {
            "temperature": 0.2,
            "responseMimeType": "application/json",
            "responseSchema": gemini_compact_response_schema()
        }
    });

    let body_bytes =
        serde_json::to_vec(&payload).context("serialize Gemini compact retranslate request")?;
    let resp = client
        .post(&url)
        .header(CONTENT_TYPE, "application/json")
        .header("x-goog-api-key", cfg.api_key.trim())
        .body(body_bytes)
        .send()
        .await
        .map_err(|err| {
            anyhow!(
                "Gemini 精简重译请求失败 ({}): {}",
                cfg.redacted_summary(),
                redact_secret(&err.to_string(), &cfg.api_key)
            )
        })?;

    let status = resp.status();
    let raw_body = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format_http_error(
            "Gemini",
            status.as_u16(),
            &raw_body,
            &cfg.api_key,
        ));
    }

    let root: Value = serde_json::from_str(&raw_body)
        .context("parse Gemini compact HTTP response envelope as JSON")?;
    let (prompt_tokens, completion_tokens) = extract_gemini_usage(&root);
    let content_text = extract_gemini_text(&root)?;
    let mut parsed = parse_compact_retranslate_output(&content_text)?;
    parsed.prompt_tokens = prompt_tokens;
    parsed.completion_tokens = completion_tokens;
    Ok(parsed)
}

async fn openai_compact_bubbles(
    cfg: &TranslatorConfig,
    prompts: &PromptBundle,
) -> Result<CompactInferenceOutput> {
    let base_url = cfg.normalized_base_url();
    let model = cfg.effective_model();
    let url = openai_chat_completions_url(&base_url);
    let client = build_http_client(&base_url, cfg.effective_timeout_secs())?;

    let build_payload = |with_response_format: bool| -> Value {
        let mut obj = json!({
            "model": model,
            "temperature": 0.2,
            "messages": [
                { "role": "system", "content": prompts.system_prompt },
                { "role": "user", "content": prompts.user_prompt }
            ]
        });
        if with_response_format {
            obj["response_format"] = json!({ "type": "json_object" });
        }
        obj
    };

    let (status, raw_body) =
        send_openai_post(&client, &url, cfg, &build_payload(true)).await?;
    let (final_status, final_body) = if status == 400
        && raw_body.to_ascii_lowercase().contains("response_format")
    {
        send_openai_post(&client, &url, cfg, &build_payload(false)).await?
    } else {
        (status, raw_body)
    };

    if !(200..300).contains(&final_status) {
        return Err(format_http_error(
            "OpenAI-compatible",
            final_status,
            &final_body,
            &cfg.api_key,
        ));
    }

    let root: Value = serde_json::from_str(&final_body)
        .context("parse OpenAI-compatible compact HTTP response envelope as JSON")?;
    let (prompt_tokens, completion_tokens) = extract_openai_usage(&root);
    let content_text = extract_openai_text(&root)?;
    let mut parsed = parse_compact_retranslate_output(&content_text)?;
    parsed.prompt_tokens = prompt_tokens;
    parsed.completion_tokens = completion_tokens;
    Ok(parsed)
}

async fn gemini_explain_bubble(
    cfg: &TranslatorConfig,
    prompts: &PromptBundle,
) -> Result<ExplainInferenceOutput> {
    let base_url = cfg.normalized_base_url();
    let model = cfg.effective_model();
    let url = gemini_generate_content_url(&base_url, &model);
    let client = build_http_client(&base_url, cfg.effective_timeout_secs())?;

    let payload = json!({
        "system_instruction": {
            "parts": [
                { "text": prompts.system_prompt }
            ]
        },
        "contents": [
            {
                "role": "user",
                "parts": [
                    { "text": prompts.user_prompt }
                ]
            }
        ],
        "generationConfig": {
            "temperature": 0.3,
            "responseMimeType": "application/json",
            "responseSchema": gemini_explain_response_schema()
        }
    });

    let body_bytes =
        serde_json::to_vec(&payload).context("serialize Gemini explain bubble request")?;
    let resp = client
        .post(&url)
        .header(CONTENT_TYPE, "application/json")
        .header("x-goog-api-key", cfg.api_key.trim())
        .body(body_bytes)
        .send()
        .await
        .map_err(|err| {
            anyhow!(
                "Gemini 气泡解说请求失败 ({}): {}",
                cfg.redacted_summary(),
                redact_secret(&err.to_string(), &cfg.api_key)
            )
        })?;

    let status = resp.status();
    let raw_body = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format_http_error(
            "Gemini",
            status.as_u16(),
            &raw_body,
            &cfg.api_key,
        ));
    }

    let root: Value = serde_json::from_str(&raw_body)
        .context("parse Gemini explain HTTP response envelope as JSON")?;
    let (prompt_tokens, completion_tokens) = extract_gemini_usage(&root);
    let content_text = extract_gemini_text(&root)?;
    let mut parsed = parse_explain_bubble_output(&content_text)?;
    parsed.prompt_tokens = prompt_tokens;
    parsed.completion_tokens = completion_tokens;
    Ok(parsed)
}

async fn openai_explain_bubble(
    cfg: &TranslatorConfig,
    prompts: &PromptBundle,
) -> Result<ExplainInferenceOutput> {
    let base_url = cfg.normalized_base_url();
    let model = cfg.effective_model();
    let url = openai_chat_completions_url(&base_url);
    let client = build_http_client(&base_url, cfg.effective_timeout_secs())?;

    let build_payload = |with_response_format: bool| -> Value {
        let mut obj = json!({
            "model": model,
            "temperature": 0.3,
            "messages": [
                { "role": "system", "content": prompts.system_prompt },
                { "role": "user", "content": prompts.user_prompt }
            ]
        });
        if with_response_format {
            obj["response_format"] = json!({ "type": "json_object" });
        }
        obj
    };

    let (status, raw_body) =
        send_openai_post(&client, &url, cfg, &build_payload(true)).await?;
    let (final_status, final_body) = if status == 400
        && raw_body.to_ascii_lowercase().contains("response_format")
    {
        send_openai_post(&client, &url, cfg, &build_payload(false)).await?
    } else {
        (status, raw_body)
    };

    if !(200..300).contains(&final_status) {
        return Err(format_http_error(
            "OpenAI-compatible",
            final_status,
            &final_body,
            &cfg.api_key,
        ));
    }

    let root: Value = serde_json::from_str(&final_body)
        .context("parse OpenAI-compatible explain HTTP response envelope as JSON")?;
    let (prompt_tokens, completion_tokens) = extract_openai_usage(&root);
    let content_text = extract_openai_text(&root)?;
    let mut parsed = parse_explain_bubble_output(&content_text)?;
    parsed.prompt_tokens = prompt_tokens;
    parsed.completion_tokens = completion_tokens;
    Ok(parsed)
}

async fn gemini_work_recap(
    cfg: &TranslatorConfig,
    prompts: &PromptBundle,
) -> Result<RecapInferenceOutput> {
    let base_url = cfg.normalized_base_url();
    let model = cfg.effective_model();
    let url = gemini_generate_content_url(&base_url, &model);
    let client = build_http_client(&base_url, cfg.effective_timeout_secs())?;

    let payload = json!({
        "system_instruction": {
            "parts": [
                { "text": prompts.system_prompt }
            ]
        },
        "contents": [
            {
                "role": "user",
                "parts": [
                    { "text": prompts.user_prompt }
                ]
            }
        ],
        "generationConfig": {
            "temperature": 0.25,
            "responseMimeType": "application/json",
            "responseSchema": gemini_recap_response_schema()
        }
    });

    let body_bytes =
        serde_json::to_vec(&payload).context("serialize Gemini work recap request")?;
    let resp = client
        .post(&url)
        .header(CONTENT_TYPE, "application/json")
        .header("x-goog-api-key", cfg.api_key.trim())
        .body(body_bytes)
        .send()
        .await
        .map_err(|err| {
            anyhow!(
                "Gemini 前情提要请求失败 ({}): {}",
                cfg.redacted_summary(),
                redact_secret(&err.to_string(), &cfg.api_key)
            )
        })?;

    let status = resp.status();
    let raw_body = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format_http_error(
            "Gemini",
            status.as_u16(),
            &raw_body,
            &cfg.api_key,
        ));
    }

    let root: Value = serde_json::from_str(&raw_body)
        .context("parse Gemini work recap HTTP response envelope as JSON")?;
    let (prompt_tokens, completion_tokens) = extract_gemini_usage(&root);
    let content_text = extract_gemini_text(&root)?;
    let mut parsed = parse_work_recap_output(&content_text)?;
    parsed.prompt_tokens = prompt_tokens;
    parsed.completion_tokens = completion_tokens;
    Ok(parsed)
}

async fn openai_work_recap(
    cfg: &TranslatorConfig,
    prompts: &PromptBundle,
) -> Result<RecapInferenceOutput> {
    let base_url = cfg.normalized_base_url();
    let model = cfg.effective_model();
    let url = openai_chat_completions_url(&base_url);
    let client = build_http_client(&base_url, cfg.effective_timeout_secs())?;

    let build_payload = |with_response_format: bool| -> Value {
        let mut obj = json!({
            "model": model,
            "temperature": 0.25,
            "messages": [
                { "role": "system", "content": prompts.system_prompt },
                { "role": "user", "content": prompts.user_prompt }
            ]
        });
        if with_response_format {
            obj["response_format"] = json!({ "type": "json_object" });
        }
        obj
    };

    let (status, raw_body) =
        send_openai_post(&client, &url, cfg, &build_payload(true)).await?;
    let (final_status, final_body) = if status == 400
        && raw_body.to_ascii_lowercase().contains("response_format")
    {
        send_openai_post(&client, &url, cfg, &build_payload(false)).await?
    } else {
        (status, raw_body)
    };

    if !(200..300).contains(&final_status) {
        return Err(format_http_error(
            "OpenAI-compatible",
            final_status,
            &final_body,
            &cfg.api_key,
        ));
    }

    let root: Value = serde_json::from_str(&final_body)
        .context("parse OpenAI-compatible work recap HTTP response envelope as JSON")?;
    let (prompt_tokens, completion_tokens) = extract_openai_usage(&root);
    let content_text = extract_openai_text(&root)?;
    let mut parsed = parse_work_recap_output(&content_text)?;
    parsed.prompt_tokens = prompt_tokens;
    parsed.completion_tokens = completion_tokens;
    Ok(parsed)
}

async fn send_openai_post(
    client: &Client,
    url: &str,
    cfg: &TranslatorConfig,
    payload: &Value,
) -> Result<(u16, String)> {
    let body_bytes =
        serde_json::to_vec(payload).context("serialize OpenAI chat/completions request")?;
    let mut req = client
        .post(url)
        .header(CONTENT_TYPE, "application/json")
        .body(body_bytes);

    if cfg.has_api_key() {
        req = req.header(
            reqwest::header::AUTHORIZATION,
            format!("Bearer {}", cfg.api_key.trim()),
        );
    }

    let resp = req.send().await.map_err(|err| {
        anyhow!(
            "OpenAI 兼容接口请求失败 ({}): {}",
            cfg.redacted_summary(),
            redact_secret(&err.to_string(), &cfg.api_key)
        )
    })?;

    let status = resp.status().as_u16();
    let body = resp.text().await.unwrap_or_default();
    Ok((status, body))
}

fn extract_gemini_usage(root: &Value) -> (u64, u64) {
    let Some(usage) = root.get("usageMetadata") else {
        return (0, 0);
    };
    let prompt = usage
        .get("promptTokenCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let completion = usage
        .get("candidatesTokenCount")
        .and_then(Value::as_u64)
        .unwrap_or_else(|| {
            usage
                .get("totalTokenCount")
                .and_then(Value::as_u64)
                .map(|total| total.saturating_sub(prompt))
                .unwrap_or(0)
        });
    (prompt, completion)
}

fn extract_gemini_text(root: &Value) -> Result<String> {
    if let Some(candidates) = root.get("candidates").and_then(Value::as_array) {
        if let Some(first) = candidates.first() {
            if let Some(parts) = first
                .get("content")
                .and_then(|c| c.get("parts"))
                .and_then(Value::as_array)
            {
                let mut combined = String::new();
                for part in parts {
                    if part.get("thought").and_then(Value::as_bool) == Some(true) {
                        continue;
                    }
                    if let Some(text) = part.get("text").and_then(Value::as_str) {
                        combined.push_str(text);
                    }
                }
                if !combined.trim().is_empty() {
                    return Ok(combined);
                }
            }
            if let Some(reason) = first.get("finishReason").and_then(Value::as_str) {
                bail!("Gemini 未返回译文内容（finishReason={reason}）");
            }
        }
    }
    if let Some(block) = root
        .get("promptFeedback")
        .and_then(|pf| pf.get("blockReason"))
        .and_then(Value::as_str)
    {
        bail!("Gemini 内容安全策略拦截了本页请求（blockReason={block}）");
    }
    bail!("Gemini 响应缺少有效 candidates/text 字段")
}

fn extract_openai_usage(root: &Value) -> (u64, u64) {
    let Some(usage) = root.get("usage") else {
        return (0, 0);
    };
    let prompt = usage
        .get("prompt_tokens")
        .or_else(|| usage.get("input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let completion = usage
        .get("completion_tokens")
        .or_else(|| usage.get("output_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or_else(|| {
            usage
                .get("total_tokens")
                .and_then(Value::as_u64)
                .map(|total| total.saturating_sub(prompt))
                .unwrap_or(0)
        });
    (prompt, completion)
}

fn extract_openai_text(root: &Value) -> Result<String> {
    let choice = root
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .ok_or_else(|| anyhow!("OpenAI 响应缺少 choices[0]"))?;

    let message = choice
        .get("message")
        .ok_or_else(|| anyhow!("OpenAI 响应缺少 choices[0].message"))?;

    match message.get("content") {
        Some(Value::String(s)) if !s.trim().is_empty() => Ok(s.clone()),
        Some(Value::Array(parts)) => {
            let mut combined = String::new();
            for part in parts {
                if let Some(text) = part.get("text").and_then(Value::as_str) {
                    combined.push_str(text);
                }
            }
            if !combined.trim().is_empty() {
                Ok(combined)
            } else {
                bail!("OpenAI 响应消息文本为空")
            }
        }
        _ => {
            if let Some(refusal) = message.get("refusal").and_then(Value::as_str) {
                bail!("模型拒绝翻译本页：{refusal}");
            }
            bail!("OpenAI 响应缺少 choices[0].message.content")
        }
    }
}

/// Fault-tolerant parser for VLM manga translation JSON output.
///
/// Automatically strips Markdown code fences (`` ```json ... ``` ``), extracts the outermost
/// balanced JSON object from surrounding prose, tolerates float coordinates, clamps out-of-range
/// coordinates to `0..=1000`, discards degenerate/tiny dirty boxes, and fills sensible defaults
/// for missing `id`, `kind`, `direction`, `bg_color`, `text_color`, and `confidence`.
pub fn parse_model_translation_output(raw_text: &str) -> Result<ProviderInferenceOutput> {
    let root = extract_json_object_value(raw_text)
        .context("模型返回内容不包含合法的翻译 JSON 对象")?;

    let page_summary = root
        .get("page_summary")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .unwrap_or_default();

    let mut bubbles = Vec::new();
    if let Some(arr) = root.get("bubbles").and_then(Value::as_array) {
        for (idx, item) in arr.iter().enumerate() {
            if let Some(bubble) = sanitize_bubble(item, idx) {
                bubbles.push(bubble);
            }
        }
    }

    let mut new_glossary = Vec::new();
    let glossary_arr = root
        .get("new_glossary")
        .or_else(|| root.get("suggested_glossary"))
        .and_then(Value::as_array);
    if let Some(arr) = glossary_arr {
        let mut seen = std::collections::HashSet::new();
        for item in arr {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let source = obj
                .get("source")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let target = obj
                .get("target")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if source.is_empty() || target.is_empty() {
                continue;
            }
            if !seen.insert(source.to_lowercase()) {
                continue;
            }
            let note = obj
                .get("note")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            new_glossary.push(GlossaryEntry {
                source: source.to_string(),
                target: target.to_string(),
                note,
                locked: false,
            });
        }
    }

    let mut new_characters = Vec::new();
    let chars_arr = root
        .get("new_characters")
        .or_else(|| root.get("suggested_characters"))
        .and_then(Value::as_array);
    if let Some(arr) = chars_arr {
        let mut seen = std::collections::HashSet::new();
        for item in arr {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let name = obj
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if name.is_empty() || !seen.insert(name.to_lowercase()) {
                continue;
            }
            let mut aliases: Vec<String> = obj
                .get("aliases")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case(name))
                        .map(ToString::to_string)
                        .collect()
                })
                .unwrap_or_default();
            aliases.sort();
            aliases.dedup();
            let first_person = obj
                .get("first_person")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            let speech_style = obj
                .get("speech_style")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            let relations = obj
                .get("relations")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();

            new_characters.push(CharacterProfile {
                name: name.to_string(),
                aliases,
                first_person,
                speech_style,
                relations,
                locked: false,
            });
        }
    }

    Ok(ProviderInferenceOutput {
        page_summary,
        bubbles,
        new_glossary,
        new_characters,
        prompt_tokens: 0,
        completion_tokens: 0,
    })
}

/// Fault-tolerant parser for text-only compact retranslation JSON output.
pub fn parse_compact_retranslate_output(raw_text: &str) -> Result<CompactInferenceOutput> {
    let root = extract_json_object_value(raw_text)
        .context("精简重译模型返回内容不包含合法的 JSON 对象")?;

    let mut items: Vec<(String, String)> = Vec::new();
    let mut seen = std::collections::HashSet::new();

    if let Some(arr) = root
        .get("items")
        .or_else(|| root.get("bubbles"))
        .and_then(Value::as_array)
    {
        for entry in arr {
            let Some(obj) = entry.as_object() else {
                continue;
            };
            let id = obj
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let translated = obj
                .get("translated")
                .or_else(|| obj.get("text"))
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if id.is_empty() || translated.is_empty() {
                continue;
            }
            if seen.insert(id.to_string()) {
                items.push((id.to_string(), translated.to_string()));
            }
        }
    } else if let Some(map) = root.as_object() {
        for (k, v) in map {
            if let Some(translated) = v.as_str() {
                let id = k.trim();
                let t = translated.trim();
                if !id.is_empty() && !t.is_empty() && seen.insert(id.to_string()) {
                    items.push((id.to_string(), t.to_string()));
                }
            }
        }
    }

    Ok(CompactInferenceOutput {
        items,
        prompt_tokens: 0,
        completion_tokens: 0,
    })
}

/// Fault-tolerant parser for text-only bubble deep explanation JSON output.
pub fn parse_explain_bubble_output(raw_text: &str) -> Result<ExplainInferenceOutput> {
    let root = extract_json_object_value(raw_text)
        .context("模型返回内容不包含合法的气泡解说 JSON 对象")?;
    let obj = root
        .as_object()
        .ok_or_else(|| anyhow!("气泡解说 JSON 根节点必须是对象"))?;

    let get_str = |keys: &[&str]| -> String {
        for key in keys {
            if let Some(s) = obj.get(*key).and_then(Value::as_str) {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_string();
                }
            }
        }
        String::new()
    };

    let literal = get_str(&["literal", "literal_translation", "direct"]);
    let nuance = get_str(&["nuance", "tone_nuance", "explanation"]);
    let cultural_note = get_str(&["cultural_note", "cultural", "notes", "trivia"]);
    let tone = get_str(&["tone", "mood", "attitude"]);

    if literal.is_empty() && nuance.is_empty() && cultural_note.is_empty() && tone.is_empty() {
        bail!("气泡解说 JSON 缺少有效解说字段");
    }

    Ok(ExplainInferenceOutput {
        explanation: BubbleExplanation {
            literal,
            nuance,
            cultural_note,
            tone,
        },
        prompt_tokens: 0,
        completion_tokens: 0,
    })
}

/// Fault-tolerant parser for text-only spoiler-free work recap JSON output.
pub fn parse_work_recap_output(raw_text: &str) -> Result<RecapInferenceOutput> {
    let root = extract_json_object_value(raw_text)
        .context("模型返回内容不包含合法的前情提要 JSON 对象")?;
    let obj = root
        .as_object()
        .ok_or_else(|| anyhow!("前情提要 JSON 根节点必须是对象"))?;

    let get_str = |keys: &[&str]| -> String {
        for key in keys {
            if let Some(s) = obj.get(*key).and_then(Value::as_str) {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_string();
                }
            }
        }
        String::new()
    };

    let story_recap = get_str(&["story_recap", "recap", "summary"]);
    let last_cliffhanger = get_str(&["last_cliffhanger", "cliffhanger", "current_status"]);

    let key_events: Vec<String> = obj
        .get("key_events")
        .or_else(|| obj.get("events"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();

    let characters: Vec<RecapCharacterEntry> = obj
        .get("characters")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let item_obj = item.as_object()?;
                    let name = item_obj
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())?
                        .to_string();
                    let role = item_obj
                        .get("role")
                        .or_else(|| item_obj.get("description"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .unwrap_or("")
                        .to_string();
                    let relation_note = item_obj
                        .get("relation_note")
                        .or_else(|| item_obj.get("relations"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .unwrap_or("")
                        .to_string();
                    Some(RecapCharacterEntry {
                        name,
                        role,
                        relation_note,
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    if story_recap.is_empty() && key_events.is_empty() && characters.is_empty() {
        bail!("前情提要 JSON 缺少有效的剧情或角色总结内容");
    }

    Ok(RecapInferenceOutput {
        recap: WorkRecapResult {
            has_data: true,
            story_recap,
            key_events,
            characters,
            last_cliffhanger,
            message: None,
        },
        prompt_tokens: 0,
        completion_tokens: 0,
    })
}

fn sanitize_bubble(item: &Value, index: usize) -> Option<BubbleTranslation> {
    let obj = item.as_object()?;
    let box_2d = parse_and_sanitize_box(obj.get("box_2d")?)?;

    let original = obj
        .get("original")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let mut translated = obj
        .get("translated")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();

    if translated.is_empty() && original.is_empty() {
        return None;
    }
    if translated.is_empty() {
        translated = original.clone();
    }

    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("b{}", index + 1));

    let kind = normalize_kind(obj.get("kind").and_then(Value::as_str));
    let direction = normalize_direction(obj.get("direction").and_then(Value::as_str), box_2d);
    let notes = obj
        .get("notes")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();

    let bg_color = normalize_hex_color(obj.get("bg_color").and_then(Value::as_str))
        .unwrap_or_else(|| "#FFFFFF".to_string());
    let text_color = normalize_hex_color(obj.get("text_color").and_then(Value::as_str))
        .unwrap_or_else(|| contrasting_text_color(&bg_color).to_string());

    let confidence = obj
        .get("confidence")
        .and_then(parse_json_f64)
        .filter(|v| v.is_finite())
        .map(|v| (v as f32).clamp(0.0, 1.0))
        .unwrap_or(0.85);

    Some(BubbleTranslation {
        id,
        box_2d,
        kind,
        direction,
        original,
        translated,
        notes,
        bg_color,
        text_color,
        confidence,
        user_edited: false,
        bg_uniformity: None,
        render_style: None,
        patch_shape: None,
        keep_original: false,
        compacted: false,
        prev_render_style: None,
        keep_original_overridden: false,
    })
}

fn parse_and_sanitize_box(val: &Value) -> Option<[u16; 4]> {
    let arr = val.as_array()?;
    if arr.len() != 4 {
        return None;
    }
    let mut coords = [0.0f64; 4];
    for (i, v) in arr.iter().enumerate() {
        let n = parse_json_f64(v)?;
        if !n.is_finite() {
            return None;
        }
        coords[i] = n;
    }

    let (mut ymin_f, mut ymax_f) = (coords[0], coords[2]);
    let (mut xmin_f, mut xmax_f) = (coords[1], coords[3]);

    // Normalize inverted axis order if a model swapped start/end.
    if ymin_f > ymax_f {
        std::mem::swap(&mut ymin_f, &mut ymax_f);
    }
    if xmin_f > xmax_f {
        std::mem::swap(&mut xmin_f, &mut xmax_f);
    }

    // Discard boxes lying completely outside the [0, 1000] canvas.
    if ymax_f <= 0.0 || xmax_f <= 0.0 || ymin_f >= 1000.0 || xmin_f >= 1000.0 {
        return None;
    }

    let ymin = ymin_f.round().clamp(0.0, 1000.0) as u16;
    let xmin = xmin_f.round().clamp(0.0, 1000.0) as u16;
    let ymax = ymax_f.round().clamp(0.0, 1000.0) as u16;
    let xmax = xmax_f.round().clamp(0.0, 1000.0) as u16;

    if ymin >= ymax || xmin >= xmax {
        return None;
    }

    let h = ymax - ymin;
    let w = xmax - xmin;
    let area = u32::from(h) * u32::from(w);
    if h < MIN_BOX_DIM || w < MIN_BOX_DIM || area < MIN_BOX_AREA {
        return None;
    }

    Some([ymin, xmin, ymax, xmax])
}

fn parse_json_f64(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}

fn normalize_kind(raw: Option<&str>) -> String {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("dialogue" | "speech" | "talk" | "bubble") => "dialogue".to_string(),
        Some("thought" | "monologue" | "inner") => "thought".to_string(),
        Some("narration" | "narrator" | "caption" | "box") => "narration".to_string(),
        Some("sfx" | "sound_effect" | "onomatopoeia") => "sfx".to_string(),
        Some("sign" | "label" | "title" | "screen" | "letter") => "sign".to_string(),
        _ => "dialogue".to_string(),
    }
}

fn normalize_direction(raw: Option<&str>, box_2d: [u16; 4]) -> String {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("vertical" | "vertical-rl" | "v") => "vertical".to_string(),
        Some("horizontal" | "horizontal-tb" | "h") => "horizontal".to_string(),
        _ => {
            let h = f32::from(box_2d[2].saturating_sub(box_2d[0]));
            let w = f32::from(box_2d[3].saturating_sub(box_2d[1]));
            if h > w * 1.25 {
                "vertical".to_string()
            } else {
                "horizontal".to_string()
            }
        }
    }
}

fn normalize_hex_color(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    let hex = s.strip_prefix('#').unwrap_or(s);
    if hex.len() == 6 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return Some(format!("#{}", hex.to_ascii_uppercase()));
    }
    if hex.len() == 3 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
        let mut expanded = String::with_capacity(7);
        expanded.push('#');
        for ch in hex.chars() {
            let up = ch.to_ascii_uppercase();
            expanded.push(up);
            expanded.push(up);
        }
        return Some(expanded);
    }
    None
}

fn contrasting_text_color(bg_hex: &str) -> &'static str {
    let hex = bg_hex.strip_prefix('#').unwrap_or("FFFFFF");
    if hex.len() != 6 {
        return "#111111";
    }
    let r = u8::from_str_radix(&hex[0..2], 16).unwrap_or(255) as f32;
    let g = u8::from_str_radix(&hex[2..4], 16).unwrap_or(255) as f32;
    let b = u8::from_str_radix(&hex[4..6], 16).unwrap_or(255) as f32;
    let luma = 0.299 * r + 0.587 * g + 0.114 * b;
    if luma < 128.0 { "#FFFFFF" } else { "#111111" }
}

/// Extracts a JSON object from raw model output, stripping code fences and chatter.
fn extract_json_object_value(raw: &str) -> Result<Value> {
    let cleaned = raw.trim().trim_start_matches('\u{feff}').trim();
    if cleaned.is_empty() {
        bail!("模型返回内容为空");
    }

    // 1. Direct parse.
    if let Ok(val) = serde_json::from_str::<Value>(cleaned) {
        if val.is_object() {
            return Ok(val);
        }
    }

    // 2. Strip Markdown fenced code block (```json ... ``` or ``` ... ```).
    if let Some(fenced) = extract_fenced_block(cleaned) {
        if let Ok(val) = serde_json::from_str::<Value>(fenced.trim()) {
            if val.is_object() {
                return Ok(val);
            }
        }
    }

    // 3. Scan for balanced `{ ... }` JSON object respecting strings and escapes.
    if let Some(slice) = find_balanced_json_object(cleaned) {
        let val: Value = serde_json::from_str(slice)
            .context("parse extracted balanced JSON object")?;
        if val.is_object() {
            return Ok(val);
        }
    }

    bail!("无法从模型返回文本中提取 JSON 对象")
}

fn extract_fenced_block(text: &str) -> Option<&str> {
    let start_fence = text.find("```")?;
    let after_open = &text[start_fence + 3..];
    let body_start = match after_open.find('\n') {
        Some(nl) => nl + 1,
        None => return None,
    };
    let rest = &after_open[body_start..];
    let end_fence = rest.rfind("```")?;
    Some(&rest[..end_fence])
}

fn find_balanced_json_object(text: &str) -> Option<&str> {
    let bytes = text.as_bytes();
    let mut start: Option<usize> = None;
    let mut depth: usize = 0;
    let mut in_string = false;
    let mut escaped = false;

    for (i, &b) in bytes.iter().enumerate() {
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            continue;
        }
        match b {
            b'"' => in_string = true,
            b'{' => {
                if start.is_none() {
                    start = Some(i);
                }
                depth += 1;
            }
            b'}' => {
                if depth > 0 {
                    depth -= 1;
                    if depth == 0 {
                        if let Some(s) = start {
                            return Some(&text[s..=i]);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    None
}

fn format_http_error(provider_label: &str, status: u16, body: &str, api_key: &str) -> anyhow::Error {
    let detail = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            v.get("error")
                .and_then(|e| e.get("message").and_then(Value::as_str).or_else(|| e.as_str()))
                .or_else(|| v.get("message").and_then(Value::as_str))
                .map(ToString::to_string)
        })
        .unwrap_or_else(|| truncate_str(body.trim(), 240));

    let safe_detail = redact_secret(&detail, api_key);
    let hint = match status {
        401 | 403 => "鉴权失败，请检查 API Key 或模型权限",
        404 => "接口地址或模型名称不存在",
        429 => "触发限流或配额不足，请稍后重试",
        500..=599 => "上游模型服务端暂时异常",
        _ => "上游接口返回错误",
    };
    anyhow!("{provider_label} HTTP {status}（{hint}）：{safe_detail}")
}

fn redact_secret(text: &str, secret: &str) -> String {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return text.to_string();
    }
    text.replace(trimmed, "[REDACTED]")
}

fn truncate_str(s: &str, max_chars: usize) -> String {
    let mut out: String = s.chars().take(max_chars).collect();
    if s.chars().count() > max_chars {
        out.push('…');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn openai_url_normalization_handles_with_or_without_v1() {
        assert_eq!(
            openai_chat_completions_url("https://api.openai.com"),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            openai_chat_completions_url("https://api.openai.com/v1/"),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            openai_chat_completions_url("http://127.0.0.1:11434/v1/chat/completions"),
            "http://127.0.0.1:11434/v1/chat/completions"
        );
        assert_eq!(
            openai_chat_completions_url("https://generativelanguage.googleapis.com/v1beta/openai"),
            "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
        );
    }

    #[test]
    fn gemini_url_normalization_never_embeds_key() {
        let u1 = gemini_generate_content_url(
            "https://generativelanguage.googleapis.com",
            "gemini-2.5-flash",
        );
        assert_eq!(
            u1,
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
        );
        let u2 = gemini_generate_content_url(
            "http://127.0.0.1:8080/v1beta/",
            "models/gemini-2.5-pro",
        );
        assert_eq!(
            u2,
            "http://127.0.0.1:8080/v1beta/models/gemini-2.5-pro:generateContent"
        );
    }

    #[test]
    fn parser_strips_markdown_clamps_floats_drops_dirty_boxes_and_fills_defaults() {
        let dirty = r##"好的，翻译如下：
```json
{
  "page_summary": "主角追赶同伴。",
  "bubbles": [
    {
      "box_2d": [-12.6, 620.4, 295.8, 1042.2],
      "kind": "dialogue",
      "original": "待ってくれ！",
      "translated": "等等我！",
      "confidence": 1.35
    },
    {
      "id": "tiny_junk",
      "box_2d": [10, 10, 12, 12],
      "original": ".",
      "translated": "."
    },
    {
      "id": "outside_junk",
      "box_2d": [1100, 1200, 1300, 1400],
      "original": "x",
      "translated": "x"
    },
    {
      "box_2d": [500, 100, 620, 420],
      "kind": "narration",
      "direction": "horizontal",
      "original": "Meanwhile",
      "translated": "与此同时",
      "bg_color": "#000",
      "confidence": 0.91
    }
  ],
  "new_glossary": [
    { "source": "ルフィ", "target": "路飞", "note": "主角" },
    { "source": "ルフィ", "target": "重复忽略", "note": "" }
  ]
}
```"##;

        let parsed = parse_model_translation_output(dirty).unwrap();
        assert_eq!(parsed.page_summary, "主角追赶同伴。");
        assert_eq!(parsed.bubbles.len(), 2);

        let b0 = &parsed.bubbles[0];
        assert_eq!(b0.id, "b1");
        assert_eq!(b0.box_2d, [0, 620, 296, 1000]);
        assert_eq!(b0.bg_color, "#FFFFFF");
        assert_eq!(b0.text_color, "#111111");
        assert_eq!(b0.confidence, 1.0);

        let b1 = &parsed.bubbles[1];
        assert_eq!(b1.bg_color, "#000000");
        assert_eq!(b1.text_color, "#FFFFFF");
        assert_eq!(b1.direction, "horizontal");

        assert_eq!(parsed.new_glossary.len(), 1);
        assert_eq!(parsed.new_glossary[0].target, "路飞");
    }

    #[test]
    fn parser_extracts_new_characters_and_compact_retranslation_output() {
        let with_chars = r##"{
          "page_summary": "测试角色提取。",
          "bubbles": [],
          "new_characters": [
            {
              "name": "艾莉丝",
              "aliases": ["アリス", "艾莉丝", "Alice"],
              "first_person": "本小姐",
              "speech_style": "傲娇直率",
              "relations": "男主的青梅竹马"
            },
            {
              "name": "艾莉丝",
              "aliases": ["重复应忽略"]
            }
          ]
        }"##;
        let parsed = parse_model_translation_output(with_chars).unwrap();
        assert_eq!(parsed.new_characters.len(), 1);
        assert_eq!(parsed.new_characters[0].name, "艾莉丝");
        assert_eq!(parsed.new_characters[0].aliases, vec!["Alice", "アリス"]);
        assert_eq!(parsed.new_characters[0].first_person, "本小姐");
        assert!(!parsed.new_characters[0].locked);

        let compact_raw = r##"```json
        {
          "items": [
            { "id": "b1", "translated": "快停下！" },
            { "id": "b2", "translated": "别碰那个！" },
            { "id": "b1", "translated": "重复忽略" }
          ]
        }
        ```"##;
        let compact = parse_compact_retranslate_output(compact_raw).unwrap();
        assert_eq!(
            compact.items,
            vec![
                ("b1".to_string(), "快停下！".to_string()),
                ("b2".to_string(), "别碰那个！".to_string())
            ]
        );
    }
}
