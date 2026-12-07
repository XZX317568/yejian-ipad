//! Four-tier reading preference inheritance engine:
//! `builtin preset (manga / webtoon / comic)` -> `user_default` -> `source_override` -> `book_override`.
//!
//! Resolves the effective preferences and records `source_layer` explanations for every field,
//! preventing hidden/stale options when switching reading modes (E20/E21).

use std::collections::BTreeMap;

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::extra_db::ExtraDb;

/// Effective resolved reading preferences.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ReadingPrefs {
    /// Base preset name: `"manga"` | `"webtoon"` | `"comic"`.
    pub preset: String,
    /// `"paged_rtl"` | `"paged_ltr"` | `"webtoon"`.
    pub reading_mode: String,
    /// `"single"` | `"double"` | `"auto"`.
    pub page_layout: String,
    /// Double-page spread offset correction (shift pairing by 1 page).
    pub spread_offset: bool,
    /// `"contain"` | `"width"` | `"height"` | `"original"`.
    pub fit_mode: String,
    /// Reversible safe white-margin auto-crop.
    pub auto_crop: bool,
    /// Vertical gap between pages in webtoon mode (px).
    pub webtoon_padding_px: u16,
    /// Brightness multiplier (`0.5..=1.3`).
    pub brightness: f32,
    /// Contrast multiplier (`0.6..=1.5`).
    pub contrast: f32,
    /// Warm eye-care tint (`0.0..=1.0`).
    pub warmth: f32,
    /// Grayscale ink filter toggle.
    pub grayscale: bool,
    /// Reader canvas backdrop: `"theme"` | `"white"` | `"paper"` | `"black"`.
    pub background: String,
    /// Tap zone preset: `"default"` | `"edge"` | `"disabled"`.
    pub tap_zones: String,
    /// AI translation overlay mode: `"original"` | `"translated"` | `"bilingual"`.
    pub translate_mode: String,
}

impl Default for ReadingPrefs {
    fn default() -> Self {
        builtin_preset("manga")
    }
}

/// Built-in presets tailored for Manga (RTL), Webtoon (vertical strip), and Western Comics (LTR).
pub fn builtin_preset(name: &str) -> ReadingPrefs {
    match name {
        "webtoon" => ReadingPrefs {
            preset: "webtoon".to_string(),
            reading_mode: "webtoon".to_string(),
            page_layout: "single".to_string(),
            spread_offset: false,
            fit_mode: "width".to_string(),
            auto_crop: false,
            webtoon_padding_px: 0,
            brightness: 1.0,
            contrast: 1.0,
            warmth: 0.0,
            grayscale: false,
            background: "theme".to_string(),
            tap_zones: "edge".to_string(),
            translate_mode: "original".to_string(),
        },
        "comic" => ReadingPrefs {
            preset: "comic".to_string(),
            reading_mode: "paged_ltr".to_string(),
            page_layout: "auto".to_string(),
            spread_offset: false,
            fit_mode: "contain".to_string(),
            auto_crop: false,
            webtoon_padding_px: 0,
            brightness: 1.0,
            contrast: 1.0,
            warmth: 0.0,
            grayscale: false,
            background: "theme".to_string(),
            tap_zones: "default".to_string(),
            translate_mode: "original".to_string(),
        },
        _ => ReadingPrefs {
            preset: "manga".to_string(),
            reading_mode: "paged_rtl".to_string(),
            page_layout: "auto".to_string(),
            spread_offset: false,
            fit_mode: "contain".to_string(),
            auto_crop: false,
            webtoon_padding_px: 0,
            brightness: 1.0,
            contrast: 1.0,
            warmth: 0.0,
            grayscale: false,
            background: "theme".to_string(),
            tap_zones: "default".to_string(),
            translate_mode: "original".to_string(),
        },
    }
}

/// Explanation of which inheritance tier supplied one field's effective value.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrefExplanation {
    /// `"preset"` | `"user_default"` | `"source"` | `"book"`.
    pub source_layer: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrefsLayers {
    pub preset: Value,
    pub user_default: Value,
    pub source_override: Value,
    pub book_override: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResolvedReadingPrefs {
    pub effective: ReadingPrefs,
    pub layers: PrefsLayers,
    pub explanations: BTreeMap<String, PrefExplanation>,
}

const KNOWN_FIELDS: &[&str] = &[
    "preset",
    "reading_mode",
    "page_layout",
    "spread_offset",
    "fit_mode",
    "auto_crop",
    "webtoon_padding_px",
    "brightness",
    "contrast",
    "warmth",
    "grayscale",
    "background",
    "tap_zones",
    "translate_mode",
];

/// Resolves the four-tier inheritance chain for `(source_id, book_id)`.
pub fn resolve_prefs(
    db: &ExtraDb,
    source_id: Option<&str>,
    book_id: Option<&str>,
) -> Result<ResolvedReadingPrefs> {
    let user_layer = db
        .get_prefs_layer("user_default", "default")?
        .unwrap_or_else(|| Value::Object(Map::new()));
    let source_layer = match source_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(sid) => db
            .get_prefs_layer("source", sid)?
            .unwrap_or_else(|| Value::Object(Map::new())),
        None => Value::Object(Map::new()),
    };
    let book_layer = match book_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(bid) => db
            .get_prefs_layer("book", bid)?
            .unwrap_or_else(|| Value::Object(Map::new())),
        None => Value::Object(Map::new()),
    };

    // Determine which built-in preset serves as the base layer.
    let preset_name = book_layer
        .get("preset")
        .and_then(Value::as_str)
        .or_else(|| source_layer.get("preset").and_then(Value::as_str))
        .or_else(|| user_layer.get("preset").and_then(Value::as_str))
        .unwrap_or("manga");

    let base_preset = builtin_preset(preset_name);
    let preset_val = serde_json::to_value(&base_preset)?;
    let mut merged = preset_val
        .as_object()
        .cloned()
        .unwrap_or_default();

    let mut explanations = BTreeMap::new();
    let preset_label = match preset_name {
        "webtoon" => "内置预设（条漫）",
        "comic" => "内置预设（美漫）",
        _ => "内置预设（日漫）",
    };
    for &field in KNOWN_FIELDS {
        explanations.insert(
            field.to_string(),
            PrefExplanation {
                source_layer: "preset".to_string(),
                label: preset_label.to_string(),
            },
        );
    }

    apply_layer(&mut merged, &mut explanations, &user_layer, "user_default", "用户默认");
    apply_layer(&mut merged, &mut explanations, &source_layer, "source", "来源覆盖");
    apply_layer(&mut merged, &mut explanations, &book_layer, "book", "作品覆盖");

    let mut effective: ReadingPrefs =
        serde_json::from_value(Value::Object(merged)).unwrap_or(base_preset);
    sanitize_prefs(&mut effective);

    Ok(ResolvedReadingPrefs {
        effective,
        layers: PrefsLayers {
            preset: preset_val,
            user_default: user_layer,
            source_override: source_layer,
            book_override: book_layer,
        },
        explanations,
    })
}

/// Applies a partial patch to one scope layer. Passing `null` for a field clears
/// that field's override at the specified scope so it inherits from higher layers.
pub fn update_prefs_layer(
    db: &ExtraDb,
    scope: &str,
    scope_id: Option<&str>,
    patch: Value,
    reset: bool,
) -> Result<()> {
    let (norm_scope, norm_id) = normalize_scope(scope, scope_id)?;
    if reset {
        db.clear_prefs_layer(norm_scope, &norm_id)?;
        return Ok(());
    }

    let Some(patch_obj) = patch.as_object() else {
        bail!("patch must be a JSON object");
    };

    let mut current = db
        .get_prefs_layer(norm_scope, &norm_id)?
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();

    for (key, value) in patch_obj {
        if !KNOWN_FIELDS.contains(&key.as_str()) {
            continue;
        }
        if value.is_null() {
            current.remove(key);
        } else {
            current.insert(key.clone(), value.clone());
        }
    }

    if current.is_empty() {
        db.clear_prefs_layer(norm_scope, &norm_id)?;
    } else {
        db.save_prefs_layer(norm_scope, &norm_id, &Value::Object(current))?;
    }
    Ok(())
}

fn normalize_scope<'a>(scope: &'a str, scope_id: Option<&'a str>) -> Result<(&'static str, String)> {
    match scope.trim() {
        "user_default" => Ok(("user_default", "default".to_string())),
        "source" => {
            let sid = scope_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow::anyhow!("scope_id is required for source prefs"))?;
            Ok(("source", sid.to_string()))
        }
        "book" => {
            let bid = scope_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow::anyhow!("scope_id is required for book prefs"))?;
            Ok(("book", bid.to_string()))
        }
        other => bail!("unsupported prefs scope: {other}"),
    }
}

fn apply_layer(
    merged: &mut Map<String, Value>,
    explanations: &mut BTreeMap<String, PrefExplanation>,
    layer: &Value,
    layer_name: &str,
    label: &str,
) {
    let Some(obj) = layer.as_object() else {
        return;
    };
    for (k, v) in obj {
        if !KNOWN_FIELDS.contains(&k.as_str()) || v.is_null() {
            continue;
        }
        merged.insert(k.clone(), v.clone());
        explanations.insert(
            k.clone(),
            PrefExplanation {
                source_layer: layer_name.to_string(),
                label: label.to_string(),
            },
        );
    }
}

fn sanitize_prefs(p: &mut ReadingPrefs) {
    if !matches!(p.preset.as_str(), "manga" | "webtoon" | "comic") {
        p.preset = "manga".to_string();
    }
    if !matches!(p.reading_mode.as_str(), "paged_rtl" | "paged_ltr" | "webtoon") {
        p.reading_mode = "paged_rtl".to_string();
    }
    if !matches!(p.page_layout.as_str(), "single" | "double" | "auto") {
        p.page_layout = "auto".to_string();
    }
    if !matches!(p.fit_mode.as_str(), "contain" | "width" | "height" | "original") {
        p.fit_mode = "contain".to_string();
    }
    if !matches!(p.background.as_str(), "theme" | "white" | "paper" | "black") {
        p.background = "theme".to_string();
    }
    if !matches!(p.tap_zones.as_str(), "default" | "edge" | "disabled") {
        p.tap_zones = "default".to_string();
    }
    if !matches!(p.translate_mode.as_str(), "original" | "translated" | "bilingual") {
        p.translate_mode = "original".to_string();
    }
    p.brightness = if p.brightness.is_finite() {
        p.brightness.clamp(0.5, 1.3)
    } else {
        1.0
    };
    p.contrast = if p.contrast.is_finite() {
        p.contrast.clamp(0.6, 1.5)
    } else {
        1.0
    };
    p.warmth = if p.warmth.is_finite() {
        p.warmth.clamp(0.0, 1.0)
    } else {
        0.0
    };
    p.webtoon_padding_px = p.webtoon_padding_px.min(64);
}
