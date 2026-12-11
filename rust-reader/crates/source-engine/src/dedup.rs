//! Cross-ecosystem duplicate manga detection and aggregation.
//!
//! Normalizes manga titles across Aidoku (`.aix`), Suwayomi (Mihon/Tachiyomi),
//! and sandboxed QuickJS sources so that concurrent global search results for
//! the same work can be grouped, deduplicated, and ranked by cross-source
//! coverage.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::network::SourceTelemetry;
use crate::unified::{GlobalSearchSourceResult, SourceEcosystem, SourceHealthState};

/// Ranking context passed to [`group_and_rank_global_search`] so duplicate
/// sources for the same manga are scored and automatically ordered best-first.
#[derive(Debug, Clone, Default)]
pub struct DedupRankContext {
    /// `"balanced"` | `"speed"` | `"self_hosted"` | `"quality"`
    pub strategy: String,
    pub source_health: HashMap<String, SourceHealthState>,
    pub source_telemetry: BTreeMap<String, SourceTelemetry>,
    /// User-pinned priority overrides (`+30` preferred, `-25` demoted).
    pub source_priorities: BTreeMap<String, i32>,
}

/// A single source entry belonging to a deduplicated manga group.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DedupMangaItem {
    pub source_id: String,
    pub source_name: String,
    pub ecosystem: SourceEcosystem,
    pub key: String,
    pub title: String,
    pub cover_url: Option<String>,
    pub url: Option<String>,
    /// Composite quality/availability score (`0..=100`).
    #[serde(default)]
    pub score: i32,
    /// `true` for the auto-selected best source (`items[0]`).
    #[serde(default)]
    pub is_recommended: bool,
    /// Human-readable ranking reasons (e.g. `["状态正常", "延迟 180ms", "含封面"]`).
    #[serde(default)]
    pub reasons: Vec<String>,
    #[serde(default = "default_healthy")]
    pub health: SourceHealthState,
    #[serde(default)]
    pub avg_latency_ms: Option<u64>,
    #[serde(default)]
    pub route_used: Option<String>,
}

fn default_healthy() -> SourceHealthState {
    SourceHealthState::Healthy
}

/// A cross-ecosystem group of search results representing the same manga work.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DedupMangaGroup {
    pub normalized_title: String,
    pub canonical_title: String,
    pub cover_url: Option<String>,
    pub source_count: usize,
    pub is_duplicate: bool,
    /// Auto-selected best source ID (`items[0].source_id`).
    #[serde(default)]
    pub best_source_id: String,
    #[serde(default)]
    pub best_source_name: String,
    #[serde(default)]
    pub best_score: i32,
    #[serde(default)]
    pub best_reasons: Vec<String>,
    pub items: Vec<DedupMangaItem>,
}

/// Cleans a manga title into a readable search query by stripping bracketed
/// release annotations (`[完整版]`, `(全彩)`, `【汉化】`) and trailing volume/chapter
/// suffixes (`Vol.1`, `第12话`) while preserving spaces for upstream search engines.
pub fn clean_search_query_title(title: &str) -> String {
    let trimmed = title.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let stripped_brackets = strip_bracket_annotations(trimmed);
    let stripped_suffixes = strip_trailing_volume_chapter_suffixes(&stripped_brackets);
    let cleaned = stripped_suffixes.trim();
    if cleaned.is_empty() {
        trimmed.to_string()
    } else {
        cleaned.to_string()
    }
}

/// Normalizes a manga title for cross-ecosystem duplicate matching:
/// 1. Strips common bracketed annotations such as `[完整版]`, `(全彩)`, `【汉化】`, `[RAW]`.
/// 2. Strips trailing volume/chapter suffixes such as `Vol.1`, `Volume 2`, `第1卷`, `第12话`.
/// 3. Converts full-width ASCII alphanumerics to half-width and lowercases all characters.
/// 4. Removes all full-width/half-width punctuation, symbols, and whitespace.
pub fn normalize_manga_title(title: &str) -> String {
    let trimmed = title.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let stripped_brackets = strip_bracket_annotations(trimmed);
    let stripped_suffixes = strip_trailing_volume_chapter_suffixes(&stripped_brackets);
    let normalized = compact_alphanumeric(&stripped_suffixes);

    if !normalized.is_empty() {
        normalized
    } else {
        // Fallback: if the entire title was inside brackets (e.g. "[RAW]"),
        // keep the inner alphanumeric characters instead of returning empty.
        compact_alphanumeric(trimmed)
    }
}

/// Strips paired bracketed annotations: `(...)`, `（...）`, `[...]`, `【...】`, `［...］`, `{...}`, `｛...｝`.
/// Book title marks `《...》` / `〈...〉` are NOT stripped with their contents, because
/// some sources wrap the entire manga title in `《...》`.
fn strip_bracket_annotations(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut stack: Vec<char> = Vec::new();

    for ch in input.chars() {
        if let Some(expected_close) = matching_bracket_close(ch) {
            stack.push(expected_close);
            continue;
        }
        if let Some(&top) = stack.last() {
            if ch == top {
                stack.pop();
                continue;
            }
            // Handle mismatched/cross-width closing brackets gracefully.
            if is_closing_bracket(ch) {
                if let Some(pos) = stack.iter().rposition(|&c| c == ch) {
                    stack.truncate(pos);
                    continue;
                }
            }
        }
        if stack.is_empty() {
            out.push(ch);
        }
    }

    // If there was an unclosed opening bracket, fall back to the original input
    // so we don't accidentally discard the rest of the title.
    if !stack.is_empty() {
        return input.to_string();
    }
    out
}

fn matching_bracket_close(ch: char) -> Option<char> {
    match ch {
        '(' => Some(')'),
        '（' => Some('）'),
        '[' => Some(']'),
        '［' => Some('］'),
        '【' => Some('】'),
        '{' => Some('}'),
        '｛' => Some('｝'),
        _ => None,
    }
}

fn is_closing_bracket(ch: char) -> bool {
    matches!(ch, ')' | '）' | ']' | '］' | '】' | '}' | '｝')
}

/// Repeatedly strips trailing volume/chapter suffixes like `Vol.1`, `Volume 2`,
/// `Ch.12`, `Chapter 5`, `第1卷`, `第12话`, `第3話`, `全1卷`, etc.
fn strip_trailing_volume_chapter_suffixes(input: &str) -> String {
    let mut current = input.trim().to_string();

    loop {
        let trimmed_sep = trim_trailing_separators(&current);
        let next = strip_one_cjk_suffix(trimmed_sep)
            .or_else(|| strip_one_ascii_suffix(trimmed_sep));

        match next {
            Some(stripped) => {
                let cleaned = trim_trailing_separators(stripped).to_string();
                if cleaned.is_empty() || cleaned.len() == current.len() {
                    break;
                }
                current = cleaned;
            }
            None => break,
        }
    }

    current
}

fn trim_trailing_separators(s: &str) -> &str {
    s.trim_end_matches(|c: char| {
        c.is_whitespace() || matches!(c, '-' | '–' | '—' | ':' | '：' | '/' | '|' | '~' | '～' | ',' | '，' | '.')
    })
}

fn strip_one_cjk_suffix(s: &str) -> Option<&str> {
    let unit_chars = ['卷', '巻', '话', '話', '章', '回', '集', '册', '冊', '部', '篇'];
    let last_char = s.chars().last()?;
    if !unit_chars.contains(&last_char) {
        return None;
    }

    let before_unit = &s[..s.len() - last_char.len_utf8()];
    let before_unit = before_unit.trim_end();

    // Walk backwards over digits, CJK numerals, range markers, and decimal dots.
    let mut split_idx = before_unit.len();
    let mut saw_num = false;
    for (idx, ch) in before_unit.char_indices().rev() {
        if is_number_or_range_char(ch) {
            saw_num = true;
            split_idx = idx;
        } else {
            break;
        }
    }

    if !saw_num {
        return None;
    }

    let prefix = before_unit[..split_idx].trim_end();
    if let Some(rest) = prefix.strip_suffix('第').or_else(|| prefix.strip_suffix('全')) {
        return Some(rest);
    }

    None
}

fn is_number_or_range_char(ch: char) -> bool {
    ch.is_ascii_digit()
        || ('０'..='９').contains(&ch)
        || matches!(
            ch,
            '.' | '-' | '~' | '～' | '零' | '〇' | '一' | '二' | '两' | '兩' | '三' | '四' | '五'
                | '六' | '七' | '八' | '九' | '十' | '百' | '千' | '万' | '萬'
        )
}

fn strip_one_ascii_suffix(s: &str) -> Option<&str> {
    // Convert full-width ASCII characters in the tail to half-width for matching,
    // while keeping byte indices aligned by working on a normalized copy only if needed.
    let chars: Vec<(usize, char)> = s.char_indices().collect();
    if chars.is_empty() {
        return None;
    }

    // 1. Must end with a numeric token (e.g. `1`, `01`, `12.5`, `1-10`).
    let mut i = chars.len();
    let mut saw_digit = false;
    while i > 0 {
        let c = to_halfwidth_ascii(chars[i - 1].1);
        if c.is_ascii_digit() {
            saw_digit = true;
            i -= 1;
        } else if matches!(c, '.' | '-' | '~') && saw_digit {
            i -= 1;
        } else {
            break;
        }
    }
    if !saw_digit {
        return None;
    }

    // 2. Skip optional whitespace / dot / hash between keyword and number.
    while i > 0 {
        let c = to_halfwidth_ascii(chars[i - 1].1);
        if c.is_whitespace() || matches!(c, '.' | ':' | '-' | '#') {
            i -= 1;
        } else {
            break;
        }
    }

    // 3. Collect ASCII letters immediately before the separator.
    let word_end = i;
    while i > 0 {
        let c = to_halfwidth_ascii(chars[i - 1].1);
        if c.is_ascii_alphabetic() {
            i -= 1;
        } else {
            break;
        }
    }

    let word: String = chars[i..word_end]
        .iter()
        .map(|(_, c)| to_halfwidth_ascii(*c).to_ascii_lowercase())
        .collect();

    let is_keyword = matches!(
        word.as_str(),
        "vol" | "volume" | "v" | "ch" | "chap" | "chapter" | "ep" | "episode" | "part" | "pt"
    );
    if !is_keyword {
        return None;
    }

    // Ensure the keyword is at a word boundary (either start of string or preceded by non-ASCII-alphanumeric).
    if i > 0 {
        let prev = to_halfwidth_ascii(chars[i - 1].1);
        if prev.is_ascii_alphanumeric() {
            return None;
        }
    }

    let byte_pos = chars[i].0;
    Some(&s[..byte_pos])
}

fn to_halfwidth_ascii(ch: char) -> char {
    match ch {
        '\u{FF01}'..='\u{FF5E}' => char::from_u32(ch as u32 - 0xFEE0).unwrap_or(ch),
        '\u{3000}' => ' ',
        _ => ch,
    }
}

fn compact_alphanumeric(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        let hw = to_halfwidth_ascii(ch);
        if hw.is_alphanumeric() {
            for lower in hw.to_lowercase() {
                out.push(lower);
            }
        }
    }
    out
}

fn has_bracket_annotation(title: &str) -> bool {
    title
        .chars()
        .any(|c| matching_bracket_close(c).is_some())
}

/// Aggregates concurrent global search results across all ecosystems into
/// deduplicated manga groups, automatically scoring and selecting the best
/// source for each work.
pub fn group_global_search_duplicates(
    results: &[GlobalSearchSourceResult],
) -> Vec<DedupMangaGroup> {
    group_and_rank_global_search(results, &DedupRankContext::default())
}

fn score_source_item(
    source_res: &GlobalSearchSourceResult,
    entry: &crate::unified::UnifiedManga,
    has_cover: bool,
    ctx: &DedupRankContext,
) -> (i32, i32, i32, Vec<String>, SourceHealthState, Option<u64>, Option<String>) {
    let sid = &source_res.source_id;
    let health = ctx
        .source_health
        .get(sid)
        .copied()
        .unwrap_or_else(|| {
            source_res
                .error
                .as_ref()
                .map(|d| d.to_health_state())
                .unwrap_or(SourceHealthState::Healthy)
        });
    let telem = ctx.source_telemetry.get(sid);
    let latency_ms = telem
        .and_then(|t| t.avg_latency_ms)
        .or_else(|| (source_res.elapsed_ms > 0).then_some(source_res.elapsed_ms));
    let route_used = telem.and_then(|t| t.last_route_used.clone());
    let strategy = ctx.strategy.as_str();

    let mut score: i32 = 50;
    let mut reasons: Vec<String> = Vec::new();
    let user_boost = ctx.source_priorities.get(sid).copied().unwrap_or(0);

    // 1. User explicit priority pin
    if user_boost != 0 {
        score += user_boost;
        if user_boost > 0 {
            reasons.push("首选置顶".into());
        } else {
            reasons.push("已降权".into());
        }
    }

    // 2. Source health state
    match health {
        SourceHealthState::Healthy => {
            score += 22;
            reasons.push("状态正常".into());
        }
        SourceHealthState::Degraded => {
            score += 4;
            reasons.push("轻度波动".into());
        }
        SourceHealthState::ChallengeRequired => {
            score -= 18;
            reasons.push("需过盾".into());
        }
        SourceHealthState::AuthRequired => {
            score -= 22;
            reasons.push("需登录".into());
        }
        SourceHealthState::Offline | SourceHealthState::Broken => {
            score -= 38;
            reasons.push("源异常".into());
        }
    }

    // 3. Latency score (weighted heavier in `speed` mode)
    if let Some(ms) = latency_ms {
        let speed_bonus = if ms <= 350 {
            16
        } else if ms <= 800 {
            11
        } else if ms <= 1_800 {
            5
        } else if ms <= 3_500 {
            0
        } else {
            -8
        };
        let weighted = if strategy == "speed" {
            (speed_bonus * 3) / 2
        } else {
            speed_bonus
        };
        score += weighted;
        if ms <= 800 {
            reasons.push(format!("{ms}ms"));
        } else {
            reasons.push(format!("较慢 {}ms", ms));
        }
    }

    // 4. Historical success rate
    if let Some(t) = telem
        && let Some(rate) = t.success_rate()
        && t.total_requests >= 2
    {
        let pct = (rate * 100.0).round() as i32;
        if pct >= 95 {
            score += 10;
            reasons.push(format!("稳定 {pct}%"));
        } else if pct >= 80 {
            score += 4;
        } else if pct < 60 {
            score -= 12;
            reasons.push(format!("成功率低 {pct}%"));
        }
    }

    // 5. Ecosystem & metadata completeness
    match source_res.ecosystem {
        SourceEcosystem::OpdsServer => {
            let bonus = if strategy == "self_hosted" { 24 } else { 10 };
            score += bonus;
            reasons.push("自建直连".into());
        }
        SourceEcosystem::SuwayomiMihon => {
            score += if strategy == "self_hosted" { 10 } else { 4 };
        }
        SourceEcosystem::AidokuWasm => {
            score += 3;
        }
        SourceEcosystem::JsExtension => {}
    }

    let meta_bonus = if strategy == "quality" { 2 } else { 1 };
    if has_cover {
        score += 6 * meta_bonus;
        if reasons.len() < 4 {
            reasons.push("含封面".into());
        }
    }
    if !entry.authors.is_empty() || entry.description.as_deref().is_some_and(|d| !d.trim().is_empty()) {
        score += 4 * meta_bonus;
    }

    let raw_score = score;
    let clamped = score.clamp(0, 100);
    reasons.truncate(4);
    (clamped, raw_score, user_boost, reasons, health, latency_ms, route_used)
}

/// Aggregates and auto-ranks global search results across all 4 ecosystems,
/// sorting every group's `items` best-first so `items[0]` is always the
/// recommended optimal source and `items[1..]` are ready for automatic failover.
pub fn group_and_rank_global_search(
    results: &[GlobalSearchSourceResult],
    ctx: &DedupRankContext,
) -> Vec<DedupMangaGroup> {
    struct RankedEntry {
        raw_score: i32,
        user_boost: i32,
        item: DedupMangaItem,
    }
    struct Accumulator {
        normalized_title: String,
        canonical_title: String,
        canonical_has_brackets: bool,
        cover_url: Option<String>,
        source_ids: HashSet<String>,
        seen_source_keys: HashSet<(String, String)>,
        items: Vec<RankedEntry>,
        first_seen_order: usize,
    }

    let mut groups: HashMap<String, Accumulator> = HashMap::new();
    let mut order_counter: usize = 0;

    for source_res in results {
        for entry in &source_res.entries {
            let normalized = normalize_manga_title(&entry.title);
            if normalized.is_empty() {
                continue;
            }

            let trimmed_title = entry.title.trim().to_string();
            let title_has_brackets = has_bracket_annotation(&trimmed_title);
            let clean_cover = entry
                .cover_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);

            let acc = groups.entry(normalized.clone()).or_insert_with(|| {
                let idx = order_counter;
                order_counter += 1;
                Accumulator {
                    normalized_title: normalized,
                    canonical_title: trimmed_title.clone(),
                    canonical_has_brackets: title_has_brackets,
                    cover_url: clean_cover.clone(),
                    source_ids: HashSet::new(),
                    seen_source_keys: HashSet::new(),
                    items: Vec::new(),
                    first_seen_order: idx,
                }
            });

            if acc.canonical_has_brackets && !title_has_brackets && !trimmed_title.is_empty() {
                acc.canonical_title = trimmed_title.clone();
                acc.canonical_has_brackets = false;
            }
            if acc.cover_url.is_none() && clean_cover.is_some() {
                acc.cover_url = clean_cover.clone();
            }

            let dedup_key = (source_res.source_id.clone(), entry.key.clone());
            if acc.seen_source_keys.insert(dedup_key) {
                acc.source_ids.insert(source_res.source_id.clone());
                let (score, raw_score, user_boost, reasons, health, avg_latency_ms, route_used) =
                    score_source_item(source_res, entry, clean_cover.is_some(), ctx);
                acc.items.push(RankedEntry {
                    raw_score,
                    user_boost,
                    item: DedupMangaItem {
                        source_id: source_res.source_id.clone(),
                        source_name: source_res.source_name.clone(),
                        ecosystem: source_res.ecosystem,
                        key: entry.key.clone(),
                        title: entry.title.clone(),
                        cover_url: clean_cover,
                        url: entry.url.clone(),
                        score,
                        is_recommended: false,
                        reasons,
                        health,
                        avg_latency_ms,
                        route_used,
                    },
                });
            }
        }
    }

    let mut out: Vec<(usize, DedupMangaGroup)> = groups
        .into_values()
        .map(|mut acc| {
            // Sort items descending by explicit user pin, unclamped raw score,
            // lower latency, and cover presence (prevents 100-score ceiling tie bugs).
            acc.items.sort_by(|a, b| {
                b.user_boost
                    .cmp(&a.user_boost)
                    .then_with(|| b.raw_score.cmp(&a.raw_score))
                    .then_with(|| {
                        a.item
                            .avg_latency_ms
                            .unwrap_or(u64::MAX)
                            .cmp(&b.item.avg_latency_ms.unwrap_or(u64::MAX))
                    })
                    .then_with(|| b.item.cover_url.is_some().cmp(&a.item.cover_url.is_some()))
            });

            let mut sorted_items: Vec<DedupMangaItem> =
                acc.items.into_iter().map(|r| r.item).collect();

            let mut best_source_id = String::new();
            let mut best_source_name = String::new();
            let mut best_score = 0;
            let mut best_reasons = Vec::new();
            if let Some(first) = sorted_items.first_mut() {
                first.is_recommended = true;
                best_source_id = first.source_id.clone();
                best_source_name = first.source_name.clone();
                best_score = first.score;
                best_reasons = first.reasons.clone();
                if first.cover_url.is_some() {
                    acc.cover_url = first.cover_url.clone();
                }
            }

            let source_count = acc.source_ids.len();
            let group = DedupMangaGroup {
                normalized_title: acc.normalized_title,
                canonical_title: acc.canonical_title,
                cover_url: acc.cover_url,
                source_count,
                is_duplicate: source_count >= 2,
                best_source_id,
                best_source_name,
                best_score,
                best_reasons,
                items: sorted_items,
            };
            (acc.first_seen_order, group)
        })
        .collect();

    out.sort_by(|(order_a, a), (order_b, b)| {
        b.source_count
            .cmp(&a.source_count)
            .then_with(|| b.best_score.cmp(&a.best_score))
            .then_with(|| order_a.cmp(order_b))
    });

    out.into_iter().map(|(_, g)| g).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::unified::UnifiedManga;

    fn make_manga(source_id: &str, key: &str, title: &str, cover: Option<&str>) -> UnifiedManga {
        UnifiedManga {
            source_id: source_id.to_string(),
            key: key.to_string(),
            title: title.to_string(),
            cover_url: cover.map(str::to_string),
            authors: Vec::new(),
            artists: Vec::new(),
            description: None,
            tags: Vec::new(),
            status: "ongoing".to_string(),
            viewer: "rtl".to_string(),
            url: None,
        }
    }

    fn make_source_result(
        source_id: &str,
        source_name: &str,
        ecosystem: SourceEcosystem,
        entries: Vec<UnifiedManga>,
    ) -> GlobalSearchSourceResult {
        GlobalSearchSourceResult {
            source_id: source_id.to_string(),
            source_name: source_name.to_string(),
            ecosystem,
            entries,
            has_next_page: false,
            elapsed_ms: 10,
            error: None,
        }
    }

    #[test]
    fn normalize_strips_brackets_punctuation_whitespace_and_volume_suffixes() {
        assert_eq!(
            normalize_manga_title("海贼王 [完整版] (全彩) 【汉化】"),
            "海贼王"
        );
        assert_eq!(
            normalize_manga_title("One Piece: Vol. 1 [RAW]"),
            "onepiece"
        );
        assert_eq!(
            normalize_manga_title("Ｏｎｅ　Ｐｉｅｃｅ！第1卷"),
            "onepiece"
        );
        assert_eq!(
            normalize_manga_title("进击的巨人 - 第12话（高清）"),
            "进击的巨人"
        );
        assert_eq!(
            normalize_manga_title("Chainsaw Man Chapter 15.5"),
            "chainsawman"
        );
        assert_eq!(
            normalize_manga_title("《电锯人》"),
            "电锯人"
        );
    }

    #[test]
    fn groups_three_ecosystems_and_marks_duplicates() {
        let results = vec![
            make_source_result(
                "aidoku:zh.copymanga",
                "CopyManga",
                SourceEcosystem::AidokuWasm,
                vec![make_manga(
                    "aidoku:zh.copymanga",
                    "op-1",
                    "One Piece [完整版]",
                    None,
                )],
            ),
            make_source_result(
                "mihon:srv1:mangadex",
                "MangaDex",
                SourceEcosystem::SuwayomiMihon,
                vec![make_manga(
                    "mihon:srv1:mangadex",
                    "op-2",
                    "ONE PIECE (全彩) Vol.1",
                    Some("https://example.com/op.jpg"),
                )],
            ),
            make_source_result(
                "js:venera_demo",
                "Venera Demo",
                SourceEcosystem::JsExtension,
                vec![make_manga(
                    "js:venera_demo",
                    "op-3",
                    "One Piece",
                    Some("https://example.com/op2.jpg"),
                )],
            ),
        ];

        let groups = group_global_search_duplicates(&results);
        assert_eq!(groups.len(), 1);
        let group = &groups[0];
        assert_eq!(group.normalized_title, "onepiece");
        assert_eq!(group.canonical_title, "One Piece");
        assert_eq!(group.cover_url.as_deref(), Some("https://example.com/op.jpg"));
        assert_eq!(group.source_count, 3);
        assert!(group.is_duplicate);
        assert_eq!(group.items.len(), 3);
    }

    #[test]
    fn single_source_is_not_marked_duplicate() {
        let results = vec![make_source_result(
            "aidoku:zh.solo",
            "SoloSource",
            SourceEcosystem::AidokuWasm,
            vec![
                make_manga("aidoku:zh.solo", "m1", "葬送的芙莉莲", Some("https://a/1.jpg")),
                make_manga("aidoku:zh.solo", "m2", "葬送的芙莉莲 [RAW]", None),
            ],
        )];

        let groups = group_global_search_duplicates(&results);
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].source_count, 1);
        assert!(!groups[0].is_duplicate);
        assert_eq!(groups[0].items.len(), 2);
    }

    #[test]
    fn groups_are_sorted_by_source_count_descending() {
        let results = vec![
            make_source_result(
                "aidoku:s1",
                "S1",
                SourceEcosystem::AidokuWasm,
                vec![
                    make_manga("aidoku:s1", "a1", "Solo Work", None),
                    make_manga("aidoku:s1", "a2", "Two Source Work", None),
                    make_manga("aidoku:s1", "a3", "Three Source Work 【汉化】", None),
                ],
            ),
            make_source_result(
                "mihon:srv:s2",
                "S2",
                SourceEcosystem::SuwayomiMihon,
                vec![
                    make_manga("mihon:srv:s2", "b2", "Two Source Work (全彩)", None),
                    make_manga("mihon:srv:s2", "b3", "Three Source Work Vol.1", None),
                ],
            ),
            make_source_result(
                "js:s3",
                "S3",
                SourceEcosystem::JsExtension,
                vec![make_manga("js:s3", "c3", "Three Source Work", None)],
            ),
        ];

        let groups = group_global_search_duplicates(&results);
        assert_eq!(groups.len(), 3);
        assert_eq!(groups[0].normalized_title, "threesourcework");
        assert_eq!(groups[0].source_count, 3);
        assert!(groups[0].is_duplicate);

        assert_eq!(groups[1].normalized_title, "twosourcework");
        assert_eq!(groups[1].source_count, 2);
        assert!(groups[1].is_duplicate);

        assert_eq!(groups[2].normalized_title, "solowork");
        assert_eq!(groups[2].source_count, 1);
        assert!(!groups[2].is_duplicate);
    }

    #[test]
    fn auto_ranks_healthy_fast_and_pinned_sources_best_first() {
        let mut r_cf = make_source_result(
            "js:cf_blocked",
            "CF Blocked",
            SourceEcosystem::JsExtension,
            vec![make_manga("js:cf_blocked", "k1", "Frieren", None)],
        );
        r_cf.elapsed_ms = 2400;

        let mut r_fast = make_source_result(
            "aidoku:fast_src",
            "Fast Source",
            SourceEcosystem::AidokuWasm,
            vec![make_manga(
                "aidoku:fast_src",
                "k2",
                "Frieren",
                Some("https://img/cover.jpg"),
            )],
        );
        r_fast.elapsed_ms = 180;

        let mut r_opds = make_source_result(
            "opds:home",
            "Home Komga",
            SourceEcosystem::OpdsServer,
            vec![make_manga(
                "opds:home",
                "k3",
                "Frieren",
                Some("http://192.168.1.2/cover.jpg"),
            )],
        );
        r_opds.elapsed_ms = 220;

        let results = vec![r_cf, r_fast, r_opds];

        let mut ctx = DedupRankContext {
            strategy: "self_hosted".into(),
            ..Default::default()
        };
        ctx.source_health
            .insert("js:cf_blocked".into(), SourceHealthState::ChallengeRequired);
        ctx.source_health
            .insert("aidoku:fast_src".into(), SourceHealthState::Healthy);
        ctx.source_health
            .insert("opds:home".into(), SourceHealthState::Healthy);

        let groups = group_and_rank_global_search(&results, &ctx);
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].best_source_id, "opds:home");
        assert!(groups[0].items[0].is_recommended);
        assert_eq!(groups[0].items[2].source_id, "js:cf_blocked");

        // Pinning aidoku:fast_src as preferred (+30) should overtake even under self_hosted
        ctx.source_priorities.insert("aidoku:fast_src".into(), 30);
        let groups2 = group_and_rank_global_search(&results, &ctx);
        assert_eq!(groups2[0].best_source_id, "aidoku:fast_src");
        assert!(groups2[0].best_reasons.iter().any(|r| r.contains("首选")));
    }
}
