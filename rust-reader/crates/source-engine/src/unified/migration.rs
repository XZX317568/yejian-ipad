//! Lossless cross-source chapter migration preview engine.
//!
//! Anti-regression invariants (E04 / E07):
//! - Never promotes `in_progress` (partially read) chapters to `completed`.
//! - Never overwrites `explicitly_unread` chapters.
//! - Never matches decimal/extra chapters (e.g. 12.5) onto integer neighbors (12 or 13).
//! - Unmatched chapters keep their original record intact with a clear warning.

use std::collections::HashSet;

use once_cell::sync::Lazy;
use regex::Regex;

use super::models::{
    MigrationChapterInput, MigrationMatchItem, MigrationPreview, UnifiedChapter,
};

const NUM_EPSILON: f64 = 1e-6;
const FUZZY_THRESHOLD: f64 = 0.72;

static RE_VOL_CH: Lazy<Regex> = Lazy::new(|| {
    Regex::new(
        r"(?i)(?:vol(?:ume)?\.?\s*|v\.?\s*|第\s*)(\d+(?:\.\d+)?)\s*(?:卷|册|部)?[\s\-_:,/]+(?:ch(?:apter)?\.?\s*|c\.?\s*|ep\.?\s*|第\s*)(\d+(?:\.\d+)?)",
    )
    .expect("valid RE_VOL_CH regex")
});

static RE_VOL_ONLY: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)(?:(?:vol(?:ume)?\.?\s*|v)(\d+(?:\.\d+)?)|第\s*(\d+(?:\.\d+)?)\s*(?:卷|册|部))")
        .expect("valid RE_VOL_ONLY regex")
});

static RE_CH_ONLY: Lazy<Regex> = Lazy::new(|| {
    Regex::new(
        r"(?i)(?:(?:ch(?:apter)?\.?\s*|ep(?:isode)?\.?\s*|#)(\d+(?:\.\d+)?)|第\s*(\d+(?:\.\d+)?)\s*(?:话|話|章|回|节|節))",
    )
    .expect("valid RE_CH_ONLY regex")
});

static RE_BRACKET_TAG: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(\[[^\]]*\]|\([^)]*\)|【[^】]*】|（[^）]*）)")
        .expect("valid RE_BRACKET_TAG regex")
});

static RE_NUMBER_TOKEN: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"\d+(?:\.\d+)?").expect("valid RE_NUMBER_TOKEN regex"));

/// Computes a lossless migration preview mapping old chapters to target-source chapters.
///
/// Match precedence:
/// 1. `exact_number` (exact chapter number match without conflicting volume)
/// 2. `volume_chapter` (volume + chapter pair match from metadata or parsed title)
/// 3. `title_fuzzy` (normalized title similarity, guarded against conflicting chapter numbers)
/// 4. `unmatched` (original record preserved with warning)
pub fn preview_migration(
    from_source_id: &str,
    to_source_id: &str,
    old_chapters: &[MigrationChapterInput],
    new_chapters: &[UnifiedChapter],
) -> MigrationPreview {
    let mut used_new: HashSet<usize> = HashSet::new();
    let mut items = Vec::with_capacity(old_chapters.len());
    let mut matched_count = 0usize;
    let mut unmatched_count = 0usize;

    let new_parsed: Vec<ParsedNewChapter> = new_chapters
        .iter()
        .map(ParsedNewChapter::from_chapter)
        .collect();

    for old in old_chapters {
        let preserve_read_state = determine_preserve_read_state(old).to_string();
        let (old_vol_parsed, old_ch_parsed) = extract_vol_and_ch(&old.title);
        let old_ch_explicit = finite_opt(old.chapter_number);
        let old_vol_explicit = finite_opt(old.volume_number);
        let old_ch_eff = old_ch_explicit.or(old_ch_parsed);
        let old_vol_eff = old_vol_explicit.or(old_vol_parsed);
        let old_norm_title = normalize_title(&old.title);

        let mut matched: Option<(usize, &'static str, Option<String>)> = None;

        // 1. Exact chapter number match (metadata chapter_number).
        if let Some(och) = old_ch_explicit {
            let candidates: Vec<usize> = new_parsed
                .iter()
                .enumerate()
                .filter(|(idx, nc)| {
                    !used_new.contains(idx)
                        && nc
                            .explicit_ch
                            .is_some_and(|nch| approx_eq(och, nch))
                })
                .map(|(idx, _)| idx)
                .collect();

            if candidates.len() == 1 {
                let idx = candidates[0];
                let nc = &new_parsed[idx];
                let vol_conflicts = match (old_vol_explicit, nc.explicit_vol) {
                    (Some(ov), Some(nv)) => !approx_eq(ov, nv),
                    _ => false,
                };
                if !vol_conflicts {
                    let warning = if preserve_read_state == "in_progress" {
                        Some(format!(
                            "保留半读进度（第 {} / {} 页），不会误标为已读",
                            old.current_page,
                            old.page_count.max(old.current_page)
                        ))
                    } else {
                        None
                    };
                    matched = Some((idx, "exact_number", warning));
                }
            } else if candidates.len() > 1 {
                // Multiple candidates share the exact chapter number (e.g., per-volume numbering
                // or multiple scanlators). First try disambiguating via volume_number.
                if let Some(ov) = old_vol_eff {
                    let vol_matches: Vec<usize> = candidates
                        .iter()
                        .copied()
                        .filter(|&idx| {
                            new_parsed[idx]
                                .effective_vol()
                                .is_some_and(|nv| approx_eq(ov, nv))
                        })
                        .collect();
                    if let Some(best) = pick_best_title_candidate(&old_norm_title, &vol_matches, &new_parsed) {
                        let warn = if vol_matches.len() > 1 {
                            Some("目标源存在多个同卷同章译本，已按标题最接近项匹配".into())
                        } else {
                            None
                        };
                        matched = Some((best, "volume_chapter", warn));
                    }
                }
                if matched.is_none() {
                    if let Some(best) = pick_best_title_candidate(&old_norm_title, &candidates, &new_parsed) {
                        matched = Some((
                            best,
                            "exact_number",
                            Some("目标源存在多个相同章节号条目，已按标题相似度择优匹配".into()),
                        ));
                    }
                }
            }
        }

        // 2. Volume + Chapter pair match (handles missing metadata numbers or title-encoded Vol+Ch).
        if matched.is_none() {
            if let (Some(ov), Some(och)) = (old_vol_eff, old_ch_eff) {
                let candidates: Vec<usize> = new_parsed
                    .iter()
                    .enumerate()
                    .filter(|(idx, nc)| {
                        !used_new.contains(idx)
                            && nc.effective_vol().is_some_and(|nv| approx_eq(ov, nv))
                            && nc.effective_ch().is_some_and(|nch| approx_eq(och, nch))
                    })
                    .map(|(idx, _)| idx)
                    .collect();

                if let Some(best) = pick_best_title_candidate(&old_norm_title, &candidates, &new_parsed) {
                    matched = Some((best, "volume_chapter", None));
                }
            }
        }

        // 2b. Parsed chapter number fallback when metadata chapter_number was absent on either side.
        if matched.is_none() {
            if let Some(och) = old_ch_eff {
                let candidates: Vec<usize> = new_parsed
                    .iter()
                    .enumerate()
                    .filter(|(idx, nc)| {
                        if used_new.contains(idx) {
                            return false;
                        }
                        let Some(nch) = nc.effective_ch() else {
                            return false;
                        };
                        if !approx_eq(och, nch) {
                            return false;
                        }
                        match (old_vol_eff, nc.effective_vol()) {
                            (Some(ov), Some(nv)) => approx_eq(ov, nv),
                            _ => true,
                        }
                    })
                    .map(|(idx, _)| idx)
                    .collect();

                if candidates.len() == 1 {
                    let idx = candidates[0];
                    let kind = if old_vol_eff.is_some() && new_parsed[idx].effective_vol().is_some()
                    {
                        "volume_chapter"
                    } else {
                        "exact_number"
                    };
                    matched = Some((idx, kind, None));
                } else if candidates.len() > 1 {
                    if let Some(best) = pick_best_title_candidate(&old_norm_title, &candidates, &new_parsed) {
                        matched = Some((
                            best,
                            "exact_number",
                            Some("按标题解析出的章节号匹配到多个候选，已择优关联".into()),
                        ));
                    }
                }
            }
        }

        // 3. Normalized title fuzzy matching (strictly rejecting conflicting chapter numbers).
        if matched.is_none() && !old_norm_title.is_empty() {
            let mut best: Option<(usize, f64)> = None;
            for (idx, nc) in new_parsed.iter().enumerate() {
                if used_new.contains(&idx) || nc.norm_title.is_empty() {
                    continue;
                }
                // Guard: never fuzzy-match across conflicting explicit/parsed chapter numbers
                // (prevents matching Ch 12.5 onto Ch 12 or Ch 13).
                if let (Some(och), Some(nch)) = (old_ch_eff, nc.effective_ch()) {
                    if !approx_eq(och, nch) {
                        continue;
                    }
                }
                if let (Some(ov), Some(nv)) = (old_vol_eff, nc.effective_vol()) {
                    if !approx_eq(ov, nv) {
                        continue;
                    }
                }
                // Guard: if both titles carry numeric tokens and no chapter number matched,
                // prevent matching distinct numeric identifiers (e.g. "Extra 1" vs "Extra 2").
                if old_ch_eff.is_none()
                    && nc.effective_ch().is_none()
                    && has_conflicting_numbers(&old_norm_title, &nc.norm_title)
                {
                    continue;
                }

                let score = title_similarity(&old_norm_title, &nc.norm_title);
                if score >= FUZZY_THRESHOLD {
                    if best.is_none_or(|(_, best_score)| score > best_score) {
                        best = Some((idx, score));
                    }
                }
            }

            if let Some((idx, score)) = best {
                let warn = if score < 0.999 {
                    Some(format!(
                        "仅通过标题规范化模糊匹配（相似度 {:.0}%），建议核对章节内容",
                        score * 100.0
                    ))
                } else {
                    Some("按规范化标题匹配（缺少章节号），建议确认".into())
                };
                matched = Some((idx, "title_fuzzy", warn));
            }
        }

        match matched {
            Some((idx, kind, mut warning)) => {
                used_new.insert(idx);
                matched_count += 1;
                if preserve_read_state == "explicitly_unread" && warning.is_none() {
                    warning = Some("保留用户手动标记的未读状态".into());
                }
                items.push(MigrationMatchItem {
                    old_chapter_id: old.chapter_id.clone(),
                    new_chapter_key: Some(new_chapters[idx].key.clone()),
                    match_kind: kind.to_string(),
                    preserve_read_state,
                    warning,
                });
            }
            None => {
                unmatched_count += 1;
                let detail = match old_ch_eff {
                    Some(num) => format!(
                        "目标源缺失对应章节（第 {num} 话 / \"{}\"），将保留原源阅读记录不丢弃",
                        old.title
                    ),
                    None => format!(
                        "目标源未找到与 \"{}\" 匹配的章节，将保留原源阅读记录不丢弃",
                        old.title
                    ),
                };
                items.push(MigrationMatchItem {
                    old_chapter_id: old.chapter_id.clone(),
                    new_chapter_key: None,
                    match_kind: "unmatched".into(),
                    preserve_read_state,
                    warning: Some(detail),
                });
            }
        }
    }

    MigrationPreview {
        from_source_id: from_source_id.to_string(),
        to_source_id: to_source_id.to_string(),
        matched_count,
        unmatched_count,
        items,
    }
}

/// Strictly preserves read state without ever upgrading `in_progress` to `completed`
/// or overwriting `explicitly_unread`.
fn determine_preserve_read_state(old: &MigrationChapterInput) -> &'static str {
    if old.explicitly_unread {
        "explicitly_unread"
    } else if !old.completed && old.current_page > 0 {
        "in_progress"
    } else if old.completed {
        "completed"
    } else {
        "untouched"
    }
}

struct ParsedNewChapter {
    explicit_ch: Option<f64>,
    explicit_vol: Option<f64>,
    parsed_ch: Option<f64>,
    parsed_vol: Option<f64>,
    norm_title: String,
}

impl ParsedNewChapter {
    fn from_chapter(ch: &UnifiedChapter) -> Self {
        let (parsed_vol, parsed_ch) = extract_vol_and_ch(&ch.title);
        Self {
            explicit_ch: finite_opt(ch.chapter_number),
            explicit_vol: finite_opt(ch.volume_number),
            parsed_ch,
            parsed_vol,
            norm_title: normalize_title(&ch.title),
        }
    }

    fn effective_ch(&self) -> Option<f64> {
        self.explicit_ch.or(self.parsed_ch)
    }

    fn effective_vol(&self) -> Option<f64> {
        self.explicit_vol.or(self.parsed_vol)
    }
}

fn finite_opt(v: Option<f64>) -> Option<f64> {
    v.filter(|n| n.is_finite() && *n >= 0.0)
}

fn approx_eq(a: f64, b: f64) -> bool {
    (a - b).abs() < NUM_EPSILON
}

fn extract_vol_and_ch(title: &str) -> (Option<f64>, Option<f64>) {
    let folded = fold_fullwidth(title);
    if let Some(caps) = RE_VOL_CH.captures(&folded) {
        let vol = caps.get(1).and_then(|m| m.as_str().parse::<f64>().ok());
        let ch = caps.get(2).and_then(|m| m.as_str().parse::<f64>().ok());
        if vol.is_some() || ch.is_some() {
            return (finite_opt(vol), finite_opt(ch));
        }
    }
    let vol = RE_VOL_ONLY.captures(&folded).and_then(|caps| {
        caps.get(1)
            .or_else(|| caps.get(2))
            .and_then(|m| m.as_str().parse::<f64>().ok())
    });
    let ch = RE_CH_ONLY.captures(&folded).and_then(|caps| {
        caps.get(1)
            .or_else(|| caps.get(2))
            .and_then(|m| m.as_str().parse::<f64>().ok())
    });
    (finite_opt(vol), finite_opt(ch))
}

fn fold_fullwidth(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            '\u{FF01}'..='\u{FF5E}' => char::from_u32(c as u32 - 0xFEE0).unwrap_or(c),
            '\u{3000}' => ' ',
            other => other,
        })
        .collect()
}

fn normalize_title(title: &str) -> String {
    let folded = fold_fullwidth(title);
    let stripped = RE_BRACKET_TAG.replace_all(&folded, " ");
    let mut out = String::with_capacity(stripped.len());
    let mut prev_space = true;
    for ch in stripped.chars() {
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
            prev_space = false;
        } else if ch == '.' && !prev_space {
            // Preserve decimal points like `12.5` inside numeric tokens.
            out.push('.');
        } else if !prev_space {
            out.push(' ');
            prev_space = true;
        }
    }
    out.trim().to_string()
}

fn has_conflicting_numbers(a: &str, b: &str) -> bool {
    let nums_a: Vec<f64> = RE_NUMBER_TOKEN
        .find_iter(a)
        .filter_map(|m| m.as_str().parse::<f64>().ok())
        .collect();
    let nums_b: Vec<f64> = RE_NUMBER_TOKEN
        .find_iter(b)
        .filter_map(|m| m.as_str().parse::<f64>().ok())
        .collect();
    if nums_a.is_empty() && nums_b.is_empty() {
        return false;
    }
    if nums_a.len() != nums_b.len() {
        return true;
    }
    nums_a
        .iter()
        .zip(nums_b.iter())
        .any(|(x, y)| !approx_eq(*x, *y))
}

fn pick_best_title_candidate(
    old_norm: &str,
    candidates: &[usize],
    new_parsed: &[ParsedNewChapter],
) -> Option<usize> {
    if candidates.is_empty() {
        return None;
    }
    if candidates.len() == 1 || old_norm.is_empty() {
        return Some(candidates[0]);
    }
    candidates
        .iter()
        .copied()
        .max_by(|&a, &b| {
            let sa = title_similarity(old_norm, &new_parsed[a].norm_title);
            let sb = title_similarity(old_norm, &new_parsed[b].norm_title);
            sa.total_cmp(&sb)
        })
}

/// Combines character-bigram Dice coefficient (strong for CJK titles) and
/// whitespace-token Jaccard similarity (strong for Latin titles).
fn title_similarity(a: &str, b: &str) -> f64 {
    if a == b {
        return 1.0;
    }
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }

    let dice = char_bigram_dice(a, b);
    let jaccard = token_jaccard(a, b);
    dice.max(jaccard)
}

fn char_bigram_dice(a: &str, b: &str) -> f64 {
    let ca: Vec<char> = a.chars().filter(|c| !c.is_whitespace()).collect();
    let cb: Vec<char> = b.chars().filter(|c| !c.is_whitespace()).collect();
    if ca.is_empty() || cb.is_empty() {
        return 0.0;
    }
    if ca == cb {
        return 1.0;
    }
    if ca.len() < 2 || cb.len() < 2 {
        return if ca == cb { 1.0 } else { 0.0 };
    }
    let bigrams_a: Vec<(char, char)> = ca.windows(2).map(|w| (w[0], w[1])).collect();
    let mut bigrams_b: Vec<(char, char)> = cb.windows(2).map(|w| (w[0], w[1])).collect();
    let mut matches = 0usize;
    for bg in &bigrams_a {
        if let Some(pos) = bigrams_b.iter().position(|x| x == bg) {
            matches += 1;
            bigrams_b.swap_remove(pos);
        }
    }
    let total = bigrams_a.len() + (cb.len() - 1);
    if total == 0 {
        0.0
    } else {
        (2.0 * matches as f64) / (total as f64)
    }
}

fn token_jaccard(a: &str, b: &str) -> f64 {
    let ta: HashSet<&str> = a.split_whitespace().collect();
    let tb: HashSet<&str> = b.split_whitespace().collect();
    if ta.is_empty() || tb.is_empty() {
        return 0.0;
    }
    let inter = ta.intersection(&tb).count();
    let union = ta.union(&tb).count();
    if union == 0 {
        0.0
    } else {
        inter as f64 / union as f64
    }
}
