//! Unified cross-ecosystem data models and diagnostic classification.
//!
//! Strictly follows Section 1 of `rust-reader/API_CONTRACT.md` (all JSON
//! fields use `snake_case`).

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::SourceError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceEcosystem {
    AidokuWasm,
    SuwayomiMihon,
    JsExtension,
    OpdsServer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JsDialect {
    YejianVenera,
    Mangayomi,
    PaperbackSuwatte,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceHealthState {
    Healthy,
    Degraded,
    ChallengeRequired,
    AuthRequired,
    Offline,
    Broken,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnifiedSourceInfo {
    /// Namespaced ID: `aidoku:<id>` | `mihon:<server_id>:<source_id>` | `js:<id>`
    pub id: String,
    pub ecosystem: SourceEcosystem,
    pub name: String,
    pub lang: String,
    pub version: String,
    pub icon_url: Option<String>,
    pub base_url: Option<String>,
    pub enabled: bool,
    pub supports_filters: bool,
    pub supports_listings: bool,
    pub health: SourceHealthState,
    pub last_error: Option<String>,
    pub js_dialect: Option<JsDialect>,
    pub server_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnifiedManga {
    pub source_id: String,
    pub key: String,
    pub title: String,
    pub cover_url: Option<String>,
    pub authors: Vec<String>,
    pub artists: Vec<String>,
    pub description: Option<String>,
    pub tags: Vec<String>,
    /// `"ongoing" | "completed" | "hiatus" | "cancelled" | "unknown"`
    pub status: String,
    /// `"rtl" | "ltr" | "webtoon" | "vertical" | "unknown"`
    pub viewer: String,
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UnifiedChapter {
    pub key: String,
    pub title: String,
    pub chapter_number: Option<f64>,
    pub volume_number: Option<f64>,
    /// Unix timestamp in milliseconds.
    pub date_uploaded: Option<i64>,
    pub scanlator: Option<String>,
    pub lang: Option<String>,
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnifiedPage {
    pub index: usize,
    pub url: Option<String>,
    pub base64_data: Option<String>,
    pub headers: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnifiedMangaPage {
    pub entries: Vec<UnifiedManga>,
    pub has_next_page: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnifiedListing {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UnifiedFilterSpec {
    pub id: String,
    pub name: String,
    /// `"text" | "select" | "multi_select" | "sort" | "toggle"`
    pub kind: String,
    pub options: Vec<String>,
    pub default_value: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceDiagnosis {
    /// `"network" | "cloudflare" | "auth" | "rate_limit" | "broken" | "not_found"`
    pub kind: String,
    pub message: String,
    pub action_url: Option<String>,
    pub retry_after_secs: Option<u64>,
}

impl fmt::Display for SourceDiagnosis {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.kind, self.message)
    }
}

impl std::error::Error for SourceDiagnosis {}

impl SourceDiagnosis {
    pub fn network(message: impl Into<String>) -> Self {
        Self {
            kind: "network".into(),
            message: message.into(),
            action_url: None,
            retry_after_secs: None,
        }
    }

    pub fn cloudflare(message: impl Into<String>, action_url: Option<String>) -> Self {
        Self {
            kind: "cloudflare".into(),
            message: message.into(),
            action_url,
            retry_after_secs: None,
        }
    }

    pub fn auth(message: impl Into<String>, action_url: Option<String>) -> Self {
        Self {
            kind: "auth".into(),
            message: message.into(),
            action_url,
            retry_after_secs: None,
        }
    }

    pub fn rate_limit(message: impl Into<String>, retry_after_secs: Option<u64>) -> Self {
        Self {
            kind: "rate_limit".into(),
            message: message.into(),
            action_url: None,
            retry_after_secs,
        }
    }

    pub fn broken(message: impl Into<String>) -> Self {
        Self {
            kind: "broken".into(),
            message: message.into(),
            action_url: None,
            retry_after_secs: None,
        }
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self {
            kind: "not_found".into(),
            message: message.into(),
            action_url: None,
            retry_after_secs: None,
        }
    }

    pub fn to_health_state(&self) -> SourceHealthState {
        match self.kind.as_str() {
            "cloudflare" => SourceHealthState::ChallengeRequired,
            "auth" => SourceHealthState::AuthRequired,
            "network" => SourceHealthState::Offline,
            "rate_limit" => SourceHealthState::Degraded,
            "not_found" => SourceHealthState::Degraded,
            _ => SourceHealthState::Broken,
        }
    }

    pub fn from_http_status(
        status: u16,
        url: &str,
        headers: &[(String, String)],
        body: &[u8],
    ) -> Option<Self> {
        if (200..=299).contains(&status) {
            return None;
        }
        if is_cloudflare_response(status, headers, body) {
            let origin = url::Url::parse(url)
                .ok()
                .map(|u| u.origin().ascii_serialization())
                .or_else(|| Some(url.to_string()));
            return Some(Self::cloudflare(
                format!("HTTP {status}: site requires Cloudflare/browser verification"),
                origin,
            ));
        }
        match status {
            401 | 403 => Some(Self::auth(
                format!("HTTP {status}: authentication or access permission denied"),
                Some(url.to_string()),
            )),
            404 => Some(Self::not_found(format!("HTTP 404: resource not found at {url}"))),
            429 => {
                let retry_after = headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("retry-after"))
                    .and_then(|(_, v)| v.trim().parse::<u64>().ok());
                Some(Self::rate_limit(
                    format!("HTTP 429: rate limited by upstream ({url})"),
                    retry_after,
                ))
            }
            500..=599 => Some(Self::network(format!(
                "HTTP {status}: upstream server error at {url}"
            ))),
            other => Some(Self::broken(format!(
                "HTTP {other}: unexpected response from {url}"
            ))),
        }
    }

    pub fn from_source_error(err: &SourceError) -> Self {
        match err {
            SourceError::WebVerificationRequired { detail } => {
                let challenge = crate::http::take_web_challenge();
                Self::cloudflare(detail.clone(), challenge)
            }
            SourceError::Network(msg) => Self::network(msg.clone()),
            SourceError::UnknownChapter(id) => Self::not_found(format!("unknown chapter: {id}")),
            SourceError::FuelExhausted { limit } => {
                Self::broken(format!("source execution exceeded fuel budget ({limit})"))
            }
            other => Self::broken(other.to_string()),
        }
    }

    pub fn from_anyhow(err: &anyhow::Error) -> Self {
        if let Some(diag) = err.downcast_ref::<SourceDiagnosis>() {
            return diag.clone();
        }
        if let Some(se) = err.downcast_ref::<SourceError>() {
            return Self::from_source_error(se);
        }
        let msg = err.to_string();
        let lower = msg.to_ascii_lowercase();
        if lower.contains("cloudflare")
            || lower.contains("cf-mitigated")
            || lower.contains("challenge")
            || lower.contains("web verification")
        {
            let url = crate::http::take_web_challenge();
            return Self::cloudflare(msg, url);
        }
        if lower.contains("401")
            || lower.contains("unauthorized")
            || lower.contains("authentication")
            || lower.contains("forbidden")
        {
            return Self::auth(msg, None);
        }
        if lower.contains("429") || lower.contains("rate limit") || lower.contains("too many requests")
        {
            return Self::rate_limit(msg, None);
        }
        if lower.contains("404") || lower.contains("not found") {
            return Self::not_found(msg);
        }
        if lower.contains("timed out")
            || lower.contains("timeout")
            || lower.contains("connection")
            || lower.contains("dns")
            || lower.contains("network")
            || lower.contains("offline")
        {
            return Self::network(msg);
        }
        Self::broken(msg)
    }
}

pub(crate) fn is_cloudflare_response(
    status: u16,
    headers: &[(String, String)],
    body: &[u8],
) -> bool {
    if !matches!(status, 403 | 429 | 503) {
        return false;
    }
    let header = |name: &str| {
        headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.to_ascii_lowercase())
    };
    if header("cf-mitigated").is_some_and(|v| v.contains("challenge")) {
        return true;
    }
    let sample = String::from_utf8_lossy(&body[..body.len().min(64 * 1024)]);
    header("server").is_some_and(|v| v.contains("cloudflare"))
        && (sample.contains("challenge-platform")
            || sample.contains("Just a moment")
            || sample.contains("cf-browser-verification"))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SuwayomiServerConfig {
    pub id: String,
    pub name: String,
    pub base_url: String,
    /// `"none" | "basic" | "bearer"`
    pub auth_mode: String,
    pub username: Option<String>,
    pub password: Option<String>,
    pub token: Option<String>,
}

fn default_opds_enabled() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpdsServerConfig {
    pub id: String,
    pub name: String,
    pub base_url: String,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default = "default_opds_enabled")]
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SuwayomiExtensionInfo {
    pub pkg_name: String,
    pub name: String,
    pub lang: String,
    pub version_name: String,
    pub version_code: i64,
    pub icon_url: Option<String>,
    pub is_installed: bool,
    pub has_update: bool,
    pub is_obsolete: bool,
    pub is_nsfw: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JsRepoEntry {
    pub id: String,
    pub name: String,
    pub lang: String,
    pub version: String,
    pub download_url: String,
    pub icon_url: Option<String>,
    pub base_url: Option<String>,
    pub dialect: Option<JsDialect>,
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GlobalSearchSourceResult {
    pub source_id: String,
    pub source_name: String,
    pub ecosystem: SourceEcosystem,
    pub entries: Vec<UnifiedManga>,
    pub has_next_page: bool,
    pub elapsed_ms: u64,
    pub error: Option<SourceDiagnosis>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GlobalSearchReport {
    pub generation: u64,
    pub query: String,
    pub results: Vec<GlobalSearchSourceResult>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MigrationChapterInput {
    pub chapter_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub chapter_number: Option<f64>,
    #[serde(default)]
    pub volume_number: Option<f64>,
    #[serde(default)]
    pub current_page: usize,
    #[serde(default)]
    pub page_count: usize,
    #[serde(default)]
    pub completed: bool,
    #[serde(default)]
    pub explicitly_unread: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MigrationMatchItem {
    pub old_chapter_id: String,
    pub new_chapter_key: Option<String>,
    /// `"exact_number" | "volume_chapter" | "title_fuzzy" | "unmatched"`
    pub match_kind: String,
    /// `"completed" | "in_progress" | "explicitly_unread" | "untouched"`
    pub preserve_read_state: String,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MigrationPreview {
    pub from_source_id: String,
    pub to_source_id: String,
    pub matched_count: usize,
    pub unmatched_count: usize,
    pub items: Vec<MigrationMatchItem>,
}

/// Normalizes status strings from Aidoku / Suwayomi / JS extensions to the
/// canonical contract vocabulary.
pub(crate) fn normalize_status(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "ongoing" | "publishing" | "releasing" | "1" | "连载中" => "ongoing".into(),
        "completed" | "complete" | "finished" | "publishing_finished" | "2" | "已完结" | "完结" => {
            "completed".into()
        }
        "hiatus" | "on_hiatus" | "paused" | "4" | "休刊" => "hiatus".into(),
        "cancelled" | "canceled" | "dropped" | "discontinued" | "3" | "腰斩" => "cancelled".into(),
        _ => "unknown".into(),
    }
}

/// Normalizes viewer hints to the canonical contract vocabulary.
pub(crate) fn normalize_viewer(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "rtl" | "right_to_left" | "righttoleft" | "manga" | "2" => "rtl".into(),
        "ltr" | "left_to_right" | "lefttoright" | "comic" | "1" => "ltr".into(),
        "webtoon" | "longstrip" | "long_strip" | "4" => "webtoon".into(),
        "vertical" | "3" => "vertical".into(),
        _ => "unknown".into(),
    }
}
