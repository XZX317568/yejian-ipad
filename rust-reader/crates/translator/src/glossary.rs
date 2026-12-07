//! Manga-specialized multimodal prompt construction, cross-page context memory,
//! and canonical glossary hashing for cache invalidation.

use std::collections::HashSet;

use sha2::{Digest, Sha256};

use crate::models::{GlossaryEntry, TranslatorConfig};

/// Maximum number of glossary entries injected into a single VLM prompt.
const MAX_PROMPT_GLOSSARY_TERMS: usize = 80;
/// Maximum number of preceding page summaries injected for cross-page continuity.
const MAX_PREV_SUMMARIES: usize = 2;

/// System and user prompts prepared for a single VLM translation request.
#[derive(Debug, Clone)]
pub struct PromptBundle {
    pub system_prompt: String,
    pub user_prompt: String,
}

/// Optional metadata describing which slice of a long vertical strip is being translated.
#[derive(Debug, Clone, Copy)]
pub struct SlicePromptHint {
    pub index: usize,
    pub total_slices: usize,
}

/// Computes a deterministic SHA-256 cache key component from locked glossary terms
/// plus style/source-language settings.
///
/// Only `locked == true` glossary entries affect the hash so that auto-extracted
/// unlocked suggestions do not thrash existing page caches, while locking, editing,
/// or removing a locked term immediately invalidates stale caches.
pub fn compute_glossary_hash(
    glossary: &[GlossaryEntry],
    style_prompt: &str,
    source_lang: &str,
) -> String {
    let mut locked_terms: Vec<(&str, &str, &str)> = glossary
        .iter()
        .filter(|e| e.locked && !e.source.trim().is_empty() && !e.target.trim().is_empty())
        .map(|e| (e.source.trim(), e.target.trim(), e.note.trim()))
        .collect();

    locked_terms.sort_unstable();
    locked_terms.dedup();

    let mut hasher = Sha256::new();
    hasher.update(b"yejian-glossary-v1\0");
    hasher.update(source_lang.trim().as_bytes());
    hasher.update(b"\0");
    hasher.update(style_prompt.trim().as_bytes());
    hasher.update(b"\0");

    for (src, tgt, note) in locked_terms {
        hasher.update(src.as_bytes());
        hasher.update(b"\x1f");
        hasher.update(tgt.as_bytes());
        hasher.update(b"\x1f");
        hasher.update(note.as_bytes());
        hasher.update(b"\n");
    }

    hex::encode(hasher.finalize())
}

/// Merges newly suggested glossary terms into an existing work glossary without
/// overwriting any existing term (especially locked terms).
pub fn merge_suggested_glossary(
    existing: &[GlossaryEntry],
    suggested: &[GlossaryEntry],
) -> Vec<GlossaryEntry> {
    let mut merged = existing.to_vec();
    let mut seen: HashSet<String> = existing
        .iter()
        .map(|e| normalize_term_key(&e.source))
        .collect();

    for entry in suggested {
        let src = entry.source.trim();
        let tgt = entry.target.trim();
        if src.is_empty() || tgt.is_empty() {
            continue;
        }
        let key = normalize_term_key(src);
        if seen.insert(key) {
            merged.push(GlossaryEntry {
                source: src.to_string(),
                target: tgt.to_string(),
                note: entry.note.trim().to_string(),
                locked: false,
            });
        }
    }

    merged
}

fn normalize_term_key(source: &str) -> String {
    source.trim().to_lowercase()
}

/// Builds the manga-tuned system and user prompts for a page or webtoon strip slice.
pub fn build_translation_prompts(
    cfg: &TranslatorConfig,
    glossary: &[GlossaryEntry],
    prev_summaries: &[String],
    slice_hint: Option<SlicePromptHint>,
) -> PromptBundle {
    let target_lang = cfg.effective_target_lang();
    let source_lang = cfg.effective_source_lang();
    let style = cfg.style_prompt.trim();

    let system_prompt = format!(
        "你是世界顶级的漫画本地化翻译专家与嵌字顾问（擅长日漫、韩漫条漫、美漫及轻漫画）。\n\
         你的任务是精准定位当前漫画页面中所有可读文字区域（对话气泡、内心独白、旁白框、招牌文字与有剧情含义的拟声词），并将其翻译为地道、自然、富有角色张力的 {target_lang}。\n\n\
         【严格输出规范】\n\
         1. 仅输出合法 JSON 对象，绝对不要附加 Markdown 代码块、解释文字或多余前后缀。\n\
         2. 坐标系统：`box_2d` 为 `[ymin, xmin, ymax, xmax]`，归一化到 `0..=1000` 整数（0 为图片上/左边缘，1000 为下/右边缘）。框体必须紧贴气泡内部文字区域，严禁过度外扩遮挡画面主体。\n\
         3. `kind` 仅允许取值：`\"dialogue\"`（对话）、`\"thought\"`（心理独白）、`\"narration\"`（旁白/说明框）、`\"sfx\"`（拟声词/效果音）、`\"sign\"`（招牌/界面/书信文字）。\n\
         4. `direction` 仅允许取值：`\"vertical\"`（传统日漫竖排）或 `\"horizontal\"`（横排对话、条漫、美漫或横向招牌）。\n\
         5. `bg_color` 与 `text_color` 必须为 `#RRGGBB` 十六进制颜色，准确匹配气泡底色与高对比度字色（白底气泡通常 `#FFFFFF` + `#111111`，黑底反白气泡 `#111111` + `#FFFFFF`）。\n\
         6. 译文质量：保持角色口吻、年龄感、敬语/粗口层次与情绪爆发力；句子简洁利落以适配气泡排版；仅在存在双关、文化梗或专有名词说明时填写 `notes`，普通对话留空字符串 `\"\"`。\n\
         7. 阅读顺序：日漫按从右到左、从上到下排序气泡；韩漫条漫与美漫按从上到下、从左到右排序。\n\
         8. `page_summary`：用 1~2 句简练的 {target_lang} 概括本页关键对话与人物动作，供下一页翻译保持语境连贯。\n\
         9. `new_glossary`：若本页新出现重要人名、地名、招式或组织名且未在下方术语表中列出，请提取为 `[{{\"source\":\"原文\",\"target\":\"译名\",\"note\":\"性别/身份/语气\"}}]`；无新专词则返回空数组 `[]`。"
    );

    let mut user = String::with_capacity(1536);
    user.push_str(&format!(
        "请翻译这张漫画图片。\n- 源语言：{source_lang}\n- 目标语言：{target_lang}\n"
    ));
    if !style.is_empty() {
        user.push_str(&format!("- 翻译风格要求：{style}\n"));
    }

    if let Some(hint) = slice_hint {
        user.push_str(&format!(
            "- 长条漫分片提示：当前是整张长条漫的第 {}/{} 个纵向连续分片，相邻分片存在重叠带。请聚焦准确识别本分片内完整可见的气泡文字，坐标相对当前分片图像归一化到 0..=1000。\n",
            hint.index + 1,
            hint.total_slices
        ));
    }

    // Inject up to the 2 most recent non-empty preceding page summaries.
    let recent_summaries: Vec<&str> = prev_summaries
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .rev()
        .take(MAX_PREV_SUMMARIES)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();

    if !recent_summaries.is_empty() {
        user.push_str("\n【前页剧情语境（供代词、称谓与语气连贯参考）】\n");
        let total = recent_summaries.len();
        for (idx, summary) in recent_summaries.iter().enumerate() {
            let pages_ago = total - idx;
            user.push_str(&format!("- 前第 {pages_ago} 页：{summary}\n"));
        }
    }

    // Inject work glossary: locked entries first, then unlocked reference entries.
    let mut locked: Vec<&GlossaryEntry> = Vec::new();
    let mut unlocked: Vec<&GlossaryEntry> = Vec::new();
    for entry in glossary {
        if entry.source.trim().is_empty() || entry.target.trim().is_empty() {
            continue;
        }
        if entry.locked {
            locked.push(entry);
        } else {
            unlocked.push(entry);
        }
    }

    if !locked.is_empty() || !unlocked.is_empty() {
        user.push_str("\n【作品术语表】\n");
        let mut emitted = 0usize;
        for entry in locked {
            if emitted >= MAX_PROMPT_GLOSSARY_TERMS {
                break;
            }
            if entry.note.trim().is_empty() {
                user.push_str(&format!(
                    "- [必须遵守] {} => {}\n",
                    entry.source.trim(),
                    entry.target.trim()
                ));
            } else {
                user.push_str(&format!(
                    "- [必须遵守] {} => {}（{}）\n",
                    entry.source.trim(),
                    entry.target.trim(),
                    entry.note.trim()
                ));
            }
            emitted += 1;
        }
        for entry in unlocked {
            if emitted >= MAX_PROMPT_GLOSSARY_TERMS {
                break;
            }
            if entry.note.trim().is_empty() {
                user.push_str(&format!(
                    "- [参考] {} => {}\n",
                    entry.source.trim(),
                    entry.target.trim()
                ));
            } else {
                user.push_str(&format!(
                    "- [参考] {} => {}（{}）\n",
                    entry.source.trim(),
                    entry.target.trim(),
                    entry.note.trim()
                ));
            }
            emitted += 1;
        }
    }

    user.push_str(
        "\n【返回 JSON 结构模板】\n\
         {\n\
           \"page_summary\": \"本页简短剧情摘要\",\n\
           \"bubbles\": [\n\
             {\n\
               \"id\": \"b1\",\n\
               \"box_2d\": [120, 640, 295, 810],\n\
               \"kind\": \"dialogue\",\n\
               \"direction\": \"vertical\",\n\
               \"original\": \"原文\",\n\
               \"translated\": \"译文\",\n\
               \"notes\": \"\",\n\
               \"bg_color\": \"#FFFFFF\",\n\
               \"text_color\": \"#111111\",\n\
               \"confidence\": 0.95\n\
             }\n\
           ],\n\
           \"new_glossary\": [\n\
             { \"source\": \"原文专词\", \"target\": \"标准译名\", \"note\": \"简要备注\" }\n\
           ]\n\
         }",
    );

    PromptBundle {
        system_prompt,
        user_prompt: user,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn glossary_hash_changes_only_for_locked_terms_and_is_order_independent() {
        let a = vec![
            GlossaryEntry {
                source: "ルフィ".to_string(),
                target: "路飞".to_string(),
                note: "主角".to_string(),
                locked: true,
            },
            GlossaryEntry {
                source: "ゾロ".to_string(),
                target: "索隆".to_string(),
                note: String::new(),
                locked: true,
            },
        ];
        let b = vec![
            a[1].clone(),
            a[0].clone(),
            GlossaryEntry {
                source: "ナミ".to_string(),
                target: "娜美".to_string(),
                note: "未锁定建议".to_string(),
                locked: false,
            },
        ];
        let h_a = compute_glossary_hash(&a, "自然口语", "auto");
        let h_b = compute_glossary_hash(&b, "自然口语", "auto");
        assert_eq!(h_a, h_b);

        // Locking a term or updating a locked term invalidates the hash.
        let mut c = b.clone();
        c[2].locked = true;
        let h_c = compute_glossary_hash(&c, "自然口语", "auto");
        assert_ne!(h_a, h_c);
    }

    #[test]
    fn prompt_injects_last_two_summaries_and_locked_glossary() {
        let cfg = TranslatorConfig::default();
        let glossary = vec![GlossaryEntry {
            source: "炭治郎".to_string(),
            target: "炭治郎".to_string(),
            note: "主角，温和坚定".to_string(),
            locked: true,
        }];
        let summaries = vec![
            "第1页远古摘要".to_string(),
            "第2页进城找线索".to_string(),
            "第3页发现异常气息".to_string(),
        ];
        let bundle = build_translation_prompts(
            &cfg,
            &glossary,
            &summaries,
            Some(SlicePromptHint {
                index: 1,
                total_slices: 3,
            }),
        );
        assert!(bundle.user_prompt.contains("[必须遵守] 炭治郎 => 炭治郎"));
        assert!(!bundle.user_prompt.contains("第1页远古摘要"));
        assert!(bundle.user_prompt.contains("第2页进城找线索"));
        assert!(bundle.user_prompt.contains("第3页发现异常气息"));
        assert!(bundle.user_prompt.contains("第 2/3 个纵向连续分片"));
    }
}
