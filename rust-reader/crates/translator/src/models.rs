//! Core public data models for `yejian-translator`.
//!
//! All field names and serde representations strictly follow
//! `rust-reader/API_CONTRACT.md` Section 2.

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Default Gemini Native API base URL.
pub const DEFAULT_GEMINI_BASE_URL: &str = "https://generativelanguage.googleapis.com";
/// Default OpenAI-compatible API base URL.
pub const DEFAULT_OPENAI_BASE_URL: &str = "https://api.openai.com/v1";
/// Default Gemini multimodal model.
pub const DEFAULT_GEMINI_MODEL: &str = "gemini-2.5-flash";
/// Default OpenAI-compatible multimodal model.
pub const DEFAULT_OPENAI_MODEL: &str = "gpt-4o";
/// Default target translation language.
pub const DEFAULT_TARGET_LANG: &str = "zh-CN";
/// Default source language (`auto` lets the VLM detect Japanese/Korean/English/etc.).
pub const DEFAULT_SOURCE_LANG: &str = "auto";
/// Default manga translation style guidance.
pub const DEFAULT_STYLE_PROMPT: &str =
    "自然流畅的现代中文口语，忠实保留角色性格、情绪张力与漫画节奏，拒绝生硬机翻腔。";
/// Default manga translation style preset (`"natural" | "shonen" | "light_novel" | "literal"`).
pub const DEFAULT_STYLE_PRESET: &str = "natural";

/// Normalizes a translation style preset identifier to one of the 4 canonical presets.
pub fn normalize_style_preset(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "shonen" => "shonen",
        "light_novel" | "light-novel" | "lightnovel" => "light_novel",
        "literal" => "literal",
        _ => DEFAULT_STYLE_PRESET,
    }
}

/// Validates and parses an explicit style preset value from API input.
pub fn parse_style_preset(raw: &str) -> Result<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "natural" => Ok("natural"),
        "shonen" => Ok("shonen"),
        "light_novel" | "light-novel" | "lightnovel" => Ok("light_novel"),
        "literal" => Ok("literal"),
        other => bail!("unsupported style_preset: {other} (expected natural, shonen, light_novel, or literal)"),
    }
}

/// Multimodal VLM protocol provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderKind {
    #[default]
    #[serde(alias = "gemini")]
    GeminiNative,
    #[serde(alias = "openai_compatible", alias = "openai")]
    OpenAiCompatible,
}

impl ProviderKind {
    /// Canonical snake_case identifier stored in SQLite and serialized over HTTP.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::GeminiNative => "gemini_native",
            Self::OpenAiCompatible => "open_ai_compatible",
        }
    }

    /// Parses canonical or alias provider names.
    pub fn from_db(value: &str) -> Result<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "gemini_native" | "gemini" => Ok(Self::GeminiNative),
            "open_ai_compatible" | "openai_compatible" | "openai" => Ok(Self::OpenAiCompatible),
            other => bail!("unknown translator provider kind: {other}"),
        }
    }

    /// Default endpoint base URL for this provider.
    pub fn default_base_url(self) -> &'static str {
        match self {
            Self::GeminiNative => DEFAULT_GEMINI_BASE_URL,
            Self::OpenAiCompatible => DEFAULT_OPENAI_BASE_URL,
        }
    }

    /// Default model name for this provider.
    pub fn default_model(self) -> &'static str {
        match self {
            Self::GeminiNative => DEFAULT_GEMINI_MODEL,
            Self::OpenAiCompatible => DEFAULT_OPENAI_MODEL,
        }
    }
}

fn default_true() -> bool {
    true
}

fn default_style_preset() -> String {
    DEFAULT_STYLE_PRESET.to_string()
}

fn is_false(v: &bool) -> bool {
    !*v
}

/// Persistent translator configuration.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct TranslatorConfig {
    pub enabled: bool,
    pub provider: ProviderKind,
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub target_lang: String,
    pub source_lang: String,
    pub style_prompt: String,
    /// Translation tone/style preset: `"natural" | "shonen" | "light_novel" | "literal"`.
    #[serde(default = "default_style_preset")]
    pub style_preset: String,
    pub prefetch_ahead: usize,
    pub max_image_edge: u32,
    pub strip_aspect_threshold: f32,
    pub timeout_secs: u64,
    /// Auto-trigger image-free compact retranslation when bubble text shrinks below comfort threshold.
    #[serde(default = "default_true")]
    pub auto_compact_overflow: bool,
    /// Auto-skip patching short Hanzi/number-equivalent text boxes when translating into Chinese.
    #[serde(default = "default_true")]
    pub skip_readable_hanzi: bool,
    /// Render non-uniform SFX/sign boxes as outlined transparent text or floating corner badges.
    #[serde(default = "default_true")]
    pub smart_sfx_style: bool,
}

impl Default for TranslatorConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: ProviderKind::GeminiNative,
            base_url: DEFAULT_GEMINI_BASE_URL.to_string(),
            api_key: String::new(),
            model: DEFAULT_GEMINI_MODEL.to_string(),
            target_lang: DEFAULT_TARGET_LANG.to_string(),
            source_lang: DEFAULT_SOURCE_LANG.to_string(),
            style_prompt: DEFAULT_STYLE_PROMPT.to_string(),
            style_preset: DEFAULT_STYLE_PRESET.to_string(),
            prefetch_ahead: 2,
            max_image_edge: 1600,
            strip_aspect_threshold: 2.4,
            timeout_secs: 45,
            auto_compact_overflow: true,
            skip_readable_hanzi: true,
            smart_sfx_style: true,
        }
    }
}

impl TranslatorConfig {
    /// Returns a safely masked representation of `api_key` suitable for UI display and logs.
    pub fn masked_api_key(&self) -> String {
        mask_secret(&self.api_key)
    }

    /// Returns true if `value` looks like a masked placeholder previously sent to the UI.
    pub fn is_masked_placeholder(value: &str) -> bool {
        let trimmed = value.trim();
        trimmed.contains("••••") || trimmed.contains("****")
    }

    /// Returns whether a non-empty API key is configured.
    pub fn has_api_key(&self) -> bool {
        !self.api_key.trim().is_empty()
    }

    /// Returns whether `base_url` points to a local loopback endpoint (e.g., Ollama/vLLM/mock).
    pub fn is_local_endpoint(&self) -> bool {
        is_loopback_url(&self.normalized_base_url())
    }

    /// Returns whether the translator is enabled and has enough configuration to serve requests.
    pub fn is_ready(&self) -> bool {
        if !self.enabled || self.effective_model().is_empty() {
            return false;
        }
        if self.has_api_key() {
            return true;
        }
        self.provider == ProviderKind::OpenAiCompatible && self.is_local_endpoint()
    }

    /// Returns trimmed `base_url` without trailing slashes, falling back to provider default.
    pub fn normalized_base_url(&self) -> String {
        let trimmed = self.base_url.trim().trim_end_matches('/');
        if trimmed.is_empty() {
            self.provider.default_base_url().to_string()
        } else {
            trimmed.to_string()
        }
    }

    /// Returns trimmed model name, falling back to provider default if empty.
    pub fn effective_model(&self) -> String {
        let trimmed = self.model.trim();
        if trimmed.is_empty() {
            self.provider.default_model().to_string()
        } else {
            trimmed.to_string()
        }
    }

    /// Returns trimmed target language, defaulting to `zh-CN`.
    pub fn effective_target_lang(&self) -> String {
        let trimmed = self.target_lang.trim();
        if trimmed.is_empty() {
            DEFAULT_TARGET_LANG.to_string()
        } else {
            trimmed.to_string()
        }
    }

    /// Returns trimmed source language, defaulting to `auto`.
    pub fn effective_source_lang(&self) -> String {
        let trimmed = self.source_lang.trim();
        if trimmed.is_empty() {
            DEFAULT_SOURCE_LANG.to_string()
        } else {
            trimmed.to_string()
        }
    }

    /// Returns canonical style preset (`"natural" | "shonen" | "light_novel" | "literal"`).
    pub fn effective_style_preset(&self) -> &'static str {
        normalize_style_preset(&self.style_preset)
    }

    /// Returns clamped maximum longest image edge (`512..=4096`).
    pub fn effective_max_image_edge(&self) -> u32 {
        if self.max_image_edge == 0 {
            1600
        } else {
            self.max_image_edge.clamp(512, 4096)
        }
    }

    /// Returns validated vertical-strip aspect ratio threshold (`>= 1.2`).
    pub fn effective_strip_aspect_threshold(&self) -> f32 {
        if !self.strip_aspect_threshold.is_finite() || self.strip_aspect_threshold < 1.2 {
            2.4
        } else {
            self.strip_aspect_threshold.clamp(1.2, 20.0)
        }
    }

    /// Returns validated request timeout in seconds (`5..=300`).
    pub fn effective_timeout_secs(&self) -> u64 {
        if self.timeout_secs == 0 {
            45
        } else {
            self.timeout_secs.clamp(5, 300)
        }
    }

    /// Returns a log-safe summary string that never contains the raw API key.
    pub fn redacted_summary(&self) -> String {
        format!(
            "provider={} base_url={} model={} key={}",
            self.provider.as_str(),
            self.normalized_base_url(),
            self.effective_model(),
            if self.has_api_key() {
                self.masked_api_key()
            } else {
                "<empty>".to_string()
            }
        )
    }
}

/// One translated manga speech bubble / caption / SFX overlay box.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BubbleTranslation {
    pub id: String,
    /// Normalized `[ymin, xmin, ymax, xmax]` in `0..=1000`.
    pub box_2d: [u16; 4],
    /// `"dialogue" | "thought" | "narration" | "sfx" | "sign"`
    pub kind: String,
    /// `"vertical" | "horizontal"`
    pub direction: String,
    pub original: String,
    pub translated: String,
    #[serde(default)]
    pub notes: String,
    pub bg_color: String,
    pub text_color: String,
    pub confidence: f32,
    #[serde(default)]
    pub user_edited: bool,
    /// Measured border background uniformity in `0.0..=1.0` (higher = cleaner solid fill).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bg_uniformity: Option<f32>,
    /// Visual rendering strategy: `"soft_patch" | "outlined_text" | "floating_note" | "keep_original"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub render_style: Option<String>,
    /// Soft patch geometry hint: `"ellipse" | "rounded_rect"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub patch_shape: Option<String>,
    /// True when the original artwork should remain uncovered in translated mode.
    #[serde(default)]
    pub keep_original: bool,
    /// True after text-only compact retranslation has shortened an overflowing bubble.
    #[serde(default)]
    pub compacted: bool,
    /// Previous non-`keep_original` render style remembered before switching to `keep_original`,
    /// enabling lossless restoration of `outlined_text` / `floating_note` / `soft_patch`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prev_render_style: Option<String>,
    /// True when the user explicitly toggled `keep_original` or `render_style` (distinct from
    /// manually editing translation text/notes, which sets `user_edited = true`).
    #[serde(default, skip_serializing_if = "is_false")]
    pub keep_original_overridden: bool,
}

/// Partial update payload for editing or toggling rendering options on one bubble.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BubblePatch {
    #[serde(default)]
    pub translated: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub keep_original: Option<bool>,
    #[serde(default)]
    pub render_style: Option<String>,
    #[serde(default)]
    pub compacted: Option<bool>,
}

/// One work-scoped glossary term for consistent character/term translation across pages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GlossaryEntry {
    pub source: String,
    pub target: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub locked: bool,
}

/// One work-scoped character persona and relationship entry for consistent tone & pronouns.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CharacterProfile {
    pub name: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub first_person: String,
    #[serde(default)]
    pub speech_style: String,
    #[serde(default)]
    pub relations: String,
    #[serde(default)]
    pub locked: bool,
}

/// One recent dialogue turn carried across adjacent pages as a rolling conversation window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DialogueTurn {
    #[serde(default)]
    pub speaker: String,
    #[serde(default)]
    pub original: String,
    pub translated: String,
}

/// Request item for image-free text-only compact retranslation when a bubble overflows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompactBubbleRequest {
    pub id: String,
    #[serde(default)]
    pub original: String,
    #[serde(default)]
    pub translated: String,
    pub target_max_chars: usize,
    #[serde(default)]
    pub direction: String,
}

/// Request payload for image-free text-only bubble idiom/nuance deep explanation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BubbleExplainRequest {
    #[serde(default)]
    pub work_id: Option<String>,
    #[serde(default)]
    pub page_hash: Option<String>,
    #[serde(default)]
    pub bubble_id: Option<String>,
    #[serde(default)]
    pub original: String,
    #[serde(default)]
    pub translated: String,
    #[serde(default)]
    pub context: Option<String>,
}

/// Structured deep explanation for a single manga bubble.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BubbleExplanation {
    pub literal: String,
    pub nuance: String,
    pub cultural_note: String,
    pub tone: String,
}

/// Request payload for image-free, spoiler-free story recap & character relationship overview.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkRecapRequest {
    pub work_id: String,
    #[serde(default)]
    pub work_title: Option<String>,
    #[serde(default)]
    pub read_summary_limit: Option<usize>,
}

/// One character entry in the spoiler-free recap overview.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecapCharacterEntry {
    pub name: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub relation_note: String,
}

/// Structured spoiler-free story recap generated strictly from already-read translated pages,
/// saved glossary terms, and character profiles.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkRecapResult {
    pub has_data: bool,
    #[serde(default)]
    pub story_recap: String,
    #[serde(default)]
    pub key_events: Vec<String>,
    #[serde(default)]
    pub characters: Vec<RecapCharacterEntry>,
    #[serde(default)]
    pub last_cliffhanger: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Full translation result for a single manga page.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PageTranslationResult {
    pub page_hash: String,
    pub provider: ProviderKind,
    pub model: String,
    pub target_lang: String,
    pub page_summary: String,
    pub bubbles: Vec<BubbleTranslation>,
    pub suggested_glossary: Vec<GlossaryEntry>,
    #[serde(default)]
    pub suggested_characters: Vec<CharacterProfile>,
    #[serde(default)]
    pub recent_dialogues: Vec<DialogueTurn>,
    pub from_cache: bool,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub latency_ms: u64,
    pub created_at: i64,
}

/// Aggregate cache and token usage statistics.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranslationStats {
    pub cached_pages: u64,
    pub total_prompt_tokens: u64,
    pub total_completion_tokens: u64,
    pub edited_bubbles: u64,
}

/// Computes the canonical lowercase hex SHA-256 digest of raw page image bytes.
pub fn compute_page_hash(page_bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(page_bytes);
    hex::encode(hasher.finalize())
}

/// Extracts up to the `limit` most recent non-empty dialogue/thought/narration turns
/// from a page's bubbles for cross-page sliding-window continuity.
pub fn extract_recent_dialogues(bubbles: &[BubbleTranslation], limit: usize) -> Vec<DialogueTurn> {
    if limit == 0 {
        return Vec::new();
    }
    let turns: Vec<DialogueTurn> = bubbles
        .iter()
        .filter(|b| {
            matches!(b.kind.as_str(), "dialogue" | "thought" | "narration")
                && !b.translated.trim().is_empty()
        })
        .map(|b| DialogueTurn {
            speaker: String::new(),
            original: b.original.trim().to_string(),
            translated: b.translated.trim().to_string(),
        })
        .collect();
    if turns.len() <= limit {
        turns
    } else {
        turns[turns.len() - limit..].to_vec()
    }
}

/// Masks a secret string without leaking short keys.
pub fn mask_secret(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    let len = chars.len();
    if len <= 6 {
        "••••••••".to_string()
    } else if len <= 10 {
        let head: String = chars[..2].iter().collect();
        let tail: String = chars[len - 2..].iter().collect();
        format!("{head}••••{tail}")
    } else {
        let head: String = chars[..4].iter().collect();
        let tail: String = chars[len - 4..].iter().collect();
        format!("{head}••••{tail}")
    }
}

/// Returns true if the URL points to a loopback host (`127.0.0.1`, `localhost`, `[::1]`).
pub(crate) fn is_loopback_url(url: &str) -> bool {
    let trimmed = url.trim();
    let rest = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .unwrap_or(trimmed);
    let host_port = rest.split('/').next().unwrap_or("");
    let host = if let Some(after_bracket) = host_port.strip_prefix('[') {
        after_bracket.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    matches!(
        host.to_ascii_lowercase().as_str(),
        "127.0.0.1" | "localhost" | "::1" | "0.0.0.0"
    )
}

/// Result returned by `POST /api/translate/region` after translating a cropped sub-region
/// and merging newly detected bubbles into the page's cached translation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RegionTranslationResult {
    pub page_hash: String,
    pub added_bubbles: Vec<BubbleTranslation>,
    pub total_bubbles: usize,
    pub page: PageTranslationResult,
}

/// Validates a normalized `[ymin, xmin, ymax, xmax]` region box in `0..=1000`.
/// Rejects out-of-range coordinates or degenerate (`ymax <= ymin` / `xmax <= xmin`) boxes.
pub fn validate_region_box(box_2d: [i32; 4]) -> Result<[u16; 4]> {
    let [ymin, xmin, ymax, xmax] = box_2d;
    if !(0..=1000).contains(&ymin)
        || !(0..=1000).contains(&xmin)
        || !(0..=1000).contains(&ymax)
        || !(0..=1000).contains(&xmax)
    {
        bail!("box_2d coordinates must be within 0..=1000");
    }
    if ymax <= ymin || xmax <= xmin {
        bail!("box_2d must satisfy ymax > ymin and xmax > xmin");
    }
    Ok([ymin as u16, xmin as u16, ymax as u16, xmax as u16])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masked_api_key_handles_empty_short_and_long() {
        let mut cfg = TranslatorConfig::default();
        assert_eq!(cfg.masked_api_key(), "");
        assert!(!cfg.has_api_key());

        cfg.api_key = "123456".to_string();
        assert_eq!(cfg.masked_api_key(), "••••••••");
        assert!(TranslatorConfig::is_masked_placeholder(&cfg.masked_api_key()));

        cfg.api_key = "demo-key-1234567890xyz".to_string();
        assert_eq!(cfg.masked_api_key(), "demo••••0xyz");
        assert!(!cfg.redacted_summary().contains("demo-key-1234567890xyz"));
    }

    #[test]
    fn provider_kind_serde_contract() {
        let g = serde_json::to_string(&ProviderKind::GeminiNative).unwrap();
        let o = serde_json::to_string(&ProviderKind::OpenAiCompatible).unwrap();
        assert_eq!(g, "\"gemini_native\"");
        assert_eq!(o, "\"open_ai_compatible\"");

        // Alias compatibility
        let parsed: ProviderKind = serde_json::from_str("\"openai_compatible\"").unwrap();
        assert_eq!(parsed, ProviderKind::OpenAiCompatible);
    }

    #[test]
    fn loopback_detection_works() {
        assert!(is_loopback_url("http://127.0.0.1:11434/v1"));
        assert!(is_loopback_url("http://localhost:8080"));
        assert!(is_loopback_url("http://[::1]:8000/v1"));
        assert!(!is_loopback_url("https://generativelanguage.googleapis.com"));
        assert!(!is_loopback_url("https://api.openai.com/v1"));
    }
}
