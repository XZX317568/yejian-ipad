//! Manga-specialized multimodal prompt construction, cross-page context memory,
//! and canonical glossary hashing for cache invalidation.

use std::collections::HashSet;

use sha2::{Digest, Sha256};

use crate::models::{
    BubbleExplainRequest, CharacterProfile, CompactBubbleRequest, DialogueTurn, GlossaryEntry,
    TranslatorConfig, normalize_style_preset,
};

/// Maximum number of glossary entries injected into a single VLM prompt.
const MAX_PROMPT_GLOSSARY_TERMS: usize = 80;
/// Maximum number of character profiles injected into a single VLM prompt.
const MAX_PROMPT_CHARACTERS: usize = 24;
/// Maximum number of preceding page summaries injected for cross-page continuity.
const MAX_PREV_SUMMARIES: usize = 2;
/// Maximum number of recent dialogue turns injected as a sliding conversation window.
const MAX_PREV_DIALOGUES: usize = 8;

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

/// Computes a deterministic SHA-256 cache key component combining locked glossary terms,
/// locked character persona profiles, style prompt, and source language (assuming default
/// post-processing switches `skip_readable_hanzi = true` and `smart_sfx_style = true`).
///
/// When no locked character profiles exist, delegates to `compute_glossary_hash` so
/// existing caches remain 100% valid.
pub fn compute_context_hash(
    glossary: &[GlossaryEntry],
    characters: &[CharacterProfile],
    style_prompt: &str,
    source_lang: &str,
) -> String {
    compute_context_hash_with_options(glossary, characters, style_prompt, source_lang, true, true)
}

/// Computes a deterministic SHA-256 cache key component combining locked glossary terms,
/// locked character persona profiles, style prompt, source language, and post-processing
/// style flags (`skip_readable_hanzi`, `smart_sfx_style`).
///
/// When both flags are `true` (default), preserves exact backward compatibility with
/// `compute_context_hash` so existing caches remain valid; toggling either switch off
/// produces a distinct hash and naturally invalidates stale cached styles.
pub fn compute_context_hash_with_options(
    glossary: &[GlossaryEntry],
    characters: &[CharacterProfile],
    style_prompt: &str,
    source_lang: &str,
    skip_readable_hanzi: bool,
    smart_sfx_style: bool,
) -> String {
    let mut locked_chars: Vec<(String, Vec<String>, String, String, String)> = characters
        .iter()
        .filter(|c| c.locked && !c.name.trim().is_empty())
        .map(|c| {
            let mut aliases: Vec<String> = c
                .aliases
                .iter()
                .map(|a| a.trim().to_string())
                .filter(|a| !a.is_empty())
                .collect();
            aliases.sort_unstable();
            aliases.dedup();
            (
                c.name.trim().to_string(),
                aliases,
                c.first_person.trim().to_string(),
                c.speech_style.trim().to_string(),
                c.relations.trim().to_string(),
            )
        })
        .collect();

    let base_context_hash = if locked_chars.is_empty() {
        compute_glossary_hash(glossary, style_prompt, source_lang)
    } else {
        locked_chars.sort_unstable();
        locked_chars.dedup();

        let base_hash = compute_glossary_hash(glossary, style_prompt, source_lang);
        let mut hasher = Sha256::new();
        hasher.update(b"yejian-context-v2\0");
        hasher.update(base_hash.as_bytes());
        hasher.update(b"\0");
        for (name, aliases, fp, style, rel) in locked_chars {
            hasher.update(name.as_bytes());
            hasher.update(b"\x1f");
            hasher.update(aliases.join(",").as_bytes());
            hasher.update(b"\x1f");
            hasher.update(fp.as_bytes());
            hasher.update(b"\x1f");
            hasher.update(style.as_bytes());
            hasher.update(b"\x1f");
            hasher.update(rel.as_bytes());
            hasher.update(b"\n");
        }
        hex::encode(hasher.finalize())
    };

    if skip_readable_hanzi && smart_sfx_style {
        return base_context_hash;
    }

    let mut hasher = Sha256::new();
    hasher.update(b"yejian-context-v3\0");
    hasher.update(base_context_hash.as_bytes());
    hasher.update(b"\0");
    hasher.update(if skip_readable_hanzi { b"1" } else { b"0" });
    hasher.update(b":");
    hasher.update(if smart_sfx_style { b"1" } else { b"0" });
    hex::encode(hasher.finalize())
}

/// Returns clear, idiomatic translation style instructions for a canonical `style_preset`.
pub fn style_preset_guidance(preset: &str) -> &'static str {
    match normalize_style_preset(preset) {
        "shonen" => {
            "【文风预设：热血少年（shonen）】句式短促有力、气势饱满、情绪张力强，突出少年漫的燃感、羁绊与爆发力，招式名与喊话干脆利落。"
        }
        "light_novel" => {
            "【文风预设：轻小说吐槽（light_novel）】节奏轻快活泼，善用恰当的二次元语感、反差吐槽与细腻心理独白，保留轻松诙谐的阅读氛围。"
        }
        "literal" => {
            "【文风预设：忠实直译（literal）】尽量贴近原文词序、修辞、敬语称谓与双关结构，减少过度意译与发挥，便于对照学习原文语义。"
        }
        _ => {
            "【文风预设：自然地道（natural）】使用自然流畅的现代中文口语，兼顾角色年龄感、关系亲疏与漫画分镜节奏，杜绝生硬机翻腔。"
        }
    }
}

/// Computes a deterministic SHA-256 cache key component combining locked glossary terms,
/// locked character persona profiles, style prompt, source language, `style_preset`, and
/// post-processing style flags (`skip_readable_hanzi`, `smart_sfx_style`).
///
/// When `style_preset` is `"natural"` (default), preserves exact backward compatibility with
/// `compute_context_hash_with_options`; switching to any other preset (`shonen`, `light_novel`,
/// `literal`) produces a distinct hash so stale caches from another style are never hit.
pub fn compute_context_hash_with_style_and_options(
    glossary: &[GlossaryEntry],
    characters: &[CharacterProfile],
    style_prompt: &str,
    source_lang: &str,
    style_preset: &str,
    skip_readable_hanzi: bool,
    smart_sfx_style: bool,
) -> String {
    let base_hash = compute_context_hash_with_options(
        glossary,
        characters,
        style_prompt,
        source_lang,
        skip_readable_hanzi,
        smart_sfx_style,
    );
    let preset = normalize_style_preset(style_preset);
    if preset == "natural" {
        return base_hash;
    }

    let mut hasher = Sha256::new();
    hasher.update(b"yejian-style-v4\0");
    hasher.update(base_hash.as_bytes());
    hasher.update(b"\0");
    hasher.update(preset.as_bytes());
    hex::encode(hasher.finalize())
}

/// Merges newly discovered unlocked character personas into existing profiles without
/// overwriting any existing character (especially locked profiles).
pub fn merge_suggested_characters(
    existing: &[CharacterProfile],
    suggested: &[CharacterProfile],
) -> Vec<CharacterProfile> {
    let mut merged = existing.to_vec();
    let mut seen: HashSet<String> = existing
        .iter()
        .map(|c| normalize_term_key(&c.name))
        .collect();

    for ch in suggested {
        let name = ch.name.trim();
        if name.is_empty() {
            continue;
        }
        let key = normalize_term_key(name);
        if seen.insert(key) {
            let mut aliases: Vec<String> = ch
                .aliases
                .iter()
                .map(|a| a.trim().to_string())
                .filter(|a| !a.is_empty() && !a.eq_ignore_ascii_case(name))
                .collect();
            aliases.sort();
            aliases.dedup();
            merged.push(CharacterProfile {
                name: name.to_string(),
                aliases,
                first_person: ch.first_person.trim().to_string(),
                speech_style: ch.speech_style.trim().to_string(),
                relations: ch.relations.trim().to_string(),
                locked: false,
            });
        }
    }

    merged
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
    build_translation_prompts_with_context(cfg, glossary, &[], prev_summaries, &[], slice_hint)
}

/// Builds manga-tuned prompts enriched with work character personas and recent dialogue turns.
pub fn build_translation_prompts_with_context(
    cfg: &TranslatorConfig,
    glossary: &[GlossaryEntry],
    characters: &[CharacterProfile],
    prev_summaries: &[String],
    prev_dialogues: &[DialogueTurn],
    slice_hint: Option<SlicePromptHint>,
) -> PromptBundle {
    let target_lang = cfg.effective_target_lang();
    let source_lang = cfg.effective_source_lang();
    let style = cfg.style_prompt.trim();
    let preset_guidance = style_preset_guidance(cfg.effective_style_preset());

    let system_prompt = format!(
        "你是世界顶级的漫画本地化翻译专家与嵌字顾问（擅长日漫、韩漫条漫、美漫及轻漫画）。\n\
         你的任务是精准定位当前漫画页面中所有可读文字区域（对话气泡、内心独白、旁白框、招牌文字与有剧情含义的拟声词），并将其翻译为地道、自然、富有角色张力的 {target_lang}。\n\
         {preset_guidance}\n\n\
         【严格输出规范】\n\
         1. 仅输出合法 JSON 对象，绝对不要附加 Markdown 代码块、解释文字或多余前后缀。\n\
         2. 坐标系统：`box_2d` 为 `[ymin, xmin, ymax, xmax]`，归一化到 `0..=1000` 整数（0 为图片上/左边缘，1000 为下/右边缘）。框体必须紧贴气泡内部文字区域，严禁过度外扩遮挡画面主体。\n\
         3. `kind` 仅允许取值：`\"dialogue\"`（对话）、`\"thought\"`（心理独白）、`\"narration\"`（旁白/说明框）、`\"sfx\"`（拟声词/效果音）、`\"sign\"`（招牌/界面/书信文字）。\n\
         4. `direction` 仅允许取值：`\"vertical\"`（传统日漫竖排）或 `\"horizontal\"`（横排对话、条漫、美漫或横向招牌）。\n\
         5. `bg_color` 与 `text_color` 必须为 `#RRGGBB` 十六进制颜色，准确匹配气泡底色与高对比度字色（白底气泡通常 `#FFFFFF` + `#111111`，黑底反白气泡 `#111111` + `#FFFFFF`）。\n\
         6. 译文质量：保持角色人设口吻、第一人称自称、年龄感、敬语/粗口层次与情绪爆发力；句子简洁利落以适配气泡排版；仅在存在双关、文化梗或专有名词说明时填写 `notes`，普通对话留空字符串 `\"\"`。\n\
         7. 阅读顺序：日漫按从右到左、从上到下排序气泡；韩漫条漫与美漫按从上到下、从左到右排序。\n\
         8. `page_summary`：用 1~2 句简练的 {target_lang} 概括本页关键对话与人物动作，供下一页翻译保持语境连贯。\n\
         9. `new_glossary`：若本页新出现重要人名、地名、招式或组织名且未在下方术语表中列出，请提取为 `[{{\"source\":\"原文\",\"target\":\"译名\",\"note\":\"性别/身份/语气\"}}]`；无新专词则返回空数组 `[]`。\n\
         10. `new_characters`（可选）：若本页新出现明确名字且有鲜明口吻/自称/人物关系的角色，且未在下方角色人设表中列出，可补充为 `[{{\"name\":\"角色中文译名\",\"aliases\":[\"原文名\"],\"first_person\":\"我/老子/在下等\",\"speech_style\":\"口吻特点\",\"relations\":\"与其他角色关系\"}}]`；无新角色则返回空数组 `[]`。"
    );

    let mut user = String::with_capacity(2048);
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

    // Inject up to the 8 most recent dialogue turns from adjacent pages for smooth continuity.
    let recent_turns: Vec<&DialogueTurn> = prev_dialogues
        .iter()
        .filter(|d| !d.translated.trim().is_empty())
        .rev()
        .take(MAX_PREV_DIALOGUES)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();

    if !recent_turns.is_empty() {
        user.push_str("\n【近期对话滑动窗口（保持相邻页台词接续与口吻一致）】\n");
        for turn in recent_turns {
            let speaker = turn.speaker.trim();
            let orig = turn.original.trim();
            let trans = turn.translated.trim();
            if !speaker.is_empty() && !orig.is_empty() {
                user.push_str(&format!("- {speaker}：{trans}（原：{orig}）\n"));
            } else if !speaker.is_empty() {
                user.push_str(&format!("- {speaker}：{trans}\n"));
            } else if !orig.is_empty() {
                user.push_str(&format!("- {trans}（原：{orig}）\n"));
            } else {
                user.push_str(&format!("- {trans}\n"));
            }
        }
    }

    // Inject character persona memory: locked profiles first, then unlocked reference entries.
    let mut locked_chars: Vec<&CharacterProfile> = Vec::new();
    let mut unlocked_chars: Vec<&CharacterProfile> = Vec::new();
    for ch in characters {
        if ch.name.trim().is_empty() {
            continue;
        }
        if ch.locked {
            locked_chars.push(ch);
        } else {
            unlocked_chars.push(ch);
        }
    }

    if !locked_chars.is_empty() || !unlocked_chars.is_empty() {
        user.push_str("\n【角色人设与称谓】\n");
        let mut emitted = 0usize;
        for (tag, list) in [("[锁定人设]", locked_chars), ("[参考人设]", unlocked_chars)] {
            for ch in list {
                if emitted >= MAX_PROMPT_CHARACTERS {
                    break;
                }
                let mut details = Vec::new();
                let aliases: Vec<&str> = ch
                    .aliases
                    .iter()
                    .map(|a| a.trim())
                    .filter(|a| !a.is_empty())
                    .collect();
                if !aliases.is_empty() {
                    details.push(format!("别名/原名：{}", aliases.join("/")));
                }
                if !ch.first_person.trim().is_empty() {
                    details.push(format!("自称：{}", ch.first_person.trim()));
                }
                if !ch.speech_style.trim().is_empty() {
                    details.push(format!("口吻：{}", ch.speech_style.trim()));
                }
                if !ch.relations.trim().is_empty() {
                    details.push(format!("关系：{}", ch.relations.trim()));
                }
                if details.is_empty() {
                    user.push_str(&format!("- {tag} {}\n", ch.name.trim()));
                } else {
                    user.push_str(&format!(
                        "- {tag} {}（{}）\n",
                        ch.name.trim(),
                        details.join("；")
                    ));
                }
                emitted += 1;
            }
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
           ],\n\
           \"new_characters\": [\n\
             { \"name\": \"角色名\", \"aliases\": [\"原名\"], \"first_person\": \"自称\", \"speech_style\": \"口吻\", \"relations\": \"关系\" }\n\
           ]\n\
         }",
    );

    PromptBundle {
        system_prompt,
        user_prompt: user,
    }
}

/// Builds a specialized multimodal prompt for translating a user-cropped sub-region of a manga page.
/// Emphasizes handwritten annotations, tiny corner captions, background signs, SFX, and missed dialogue.
pub fn build_region_translation_prompts(
    cfg: &TranslatorConfig,
    glossary: &[GlossaryEntry],
    characters: &[CharacterProfile],
) -> PromptBundle {
    let mut bundle = build_translation_prompts_with_context(cfg, glossary, characters, &[], &[], None);
    bundle.system_prompt.push_str(
        "\n\n【局部框选精准补译模式】\n\
         当前图片是用户在漫画页面上手动画框裁剪出来的局部特写区域，用于补充整页翻译可能遗漏的细节。\n\
         请重点且仔细识别以下内容：\n\
         1. 手写注释、吐槽小字、气泡外浮字与角落细小文字；\n\
         2. 背景招牌、告示、书信、屏幕文字与拟声词/拟态词（SFX）；\n\
         3. 任何此前被漏译的对白或旁白。\n\
         所有返回的 `box_2d` 必须严格相对于当前这张局部裁剪图的 `0..=1000` 归一化坐标系（[ymin, xmin, ymax, xmax]）。\n\
         如果区域内确实没有任何可读文字，返回空 `bubbles: []`。",
    );
    bundle.user_prompt.push_str(
        "\n\n【特别提醒】请专注于当前局部特写裁剪图内的所有文字（尤其是手写注释、角落小字、背景招牌或漏译对白），按上述 JSON 格式精准输出。",
    );
    bundle
}

/// Builds a lightweight text-only prompt to condense overflowing manga bubble translations
/// without re-uploading any image bytes.
pub fn build_compact_retranslate_prompts(
    cfg: &TranslatorConfig,
    items: &[CompactBubbleRequest],
    glossary: &[GlossaryEntry],
    characters: &[CharacterProfile],
) -> PromptBundle {
    let target_lang = cfg.effective_target_lang();
    let style = cfg.style_prompt.trim();
    let preset_guidance = style_preset_guidance(cfg.effective_style_preset());

    let system_prompt = format!(
        "你是专业漫画嵌字润色与台词精炼编辑。\n\
         当前有若干漫画气泡的译文偏长，导致排入原气泡后字号被迫缩得太小影响阅读。\n\
         {preset_guidance}\n\
         请将每条译文精炼为更紧致、利落、口语化的 {target_lang}，严格遵守以下原则：\n\
         1. 每条精简后的译文字数尽量不超过各自的 `target_max_chars` 建议上限，同时保持句子自然通顺、不生硬截断。\n\
         2. 绝对保留核心语义、人名、数字、专有名词与角色情绪语气，不可篡改事实。\n\
         3. 仅输出合法 JSON 对象：`{{\"items\":[{{\"id\":\"b1\",\"translated\":\"精简译文\"}}]}}`，不要附加任何 Markdown 代码块或解释。"
    );

    let mut user = String::with_capacity(1024);
    if !style.is_empty() {
        user.push_str(&format!("【风格参考】{style}\n"));
    }

    let locked_terms: Vec<&GlossaryEntry> = glossary
        .iter()
        .filter(|g| g.locked && !g.source.trim().is_empty() && !g.target.trim().is_empty())
        .take(30)
        .collect();
    if !locked_terms.is_empty() {
        user.push_str("【锁定专词（必须保留译名）】\n");
        for g in locked_terms {
            user.push_str(&format!("- {} => {}\n", g.source.trim(), g.target.trim()));
        }
    }

    let locked_chars: Vec<&CharacterProfile> = characters
        .iter()
        .filter(|c| c.locked && !c.name.trim().is_empty())
        .take(12)
        .collect();
    if !locked_chars.is_empty() {
        user.push_str("【锁定角色口吻】\n");
        for c in locked_chars {
            user.push_str(&format!(
                "- {}（自称：{}；口吻：{}）\n",
                c.name.trim(),
                c.first_person.trim(),
                c.speech_style.trim()
            ));
        }
    }

    user.push_str("\n【待精简气泡清单】\n");
    for item in items {
        let dir_label = if item.direction.eq_ignore_ascii_case("vertical") {
            "竖排"
        } else {
            "横排"
        };
        let target_max = item.target_max_chars.clamp(4, 120);
        user.push_str(&format!(
            "- id=\"{}\" | 方向={} | 建议上限={}字 | 原文=\"{}\" | 当前译文=\"{}\"\n",
            item.id.trim(),
            dir_label,
            target_max,
            item.original.trim(),
            item.translated.trim()
        ));
    }

    user.push_str("\n请按 JSON 格式返回 `{\"items\":[{\"id\":\"...\",\"translated\":\"...\"}]}`。");

    PromptBundle {
        system_prompt,
        user_prompt: user,
    }
}

/// Builds a lightweight text-only prompt to explain the literal meaning, tone/nuance,
/// and cultural references/puns of a single manga speech bubble (zero image upload).
pub fn build_explain_bubble_prompts(
    cfg: &TranslatorConfig,
    req: &BubbleExplainRequest,
) -> PromptBundle {
    let target_lang = cfg.effective_target_lang();
    let source_lang = cfg.effective_source_lang();

    let system_prompt = format!(
        "你是精通日漫、韩漫、美漫与 ACG 文化的资深漫画语言学解说顾问。\n\
         用户正在阅读漫画，希望你用简洁、准确、易懂的 {target_lang} 深度解说单个气泡台词的字面原意、语气语感以及其中隐藏的文化梗/双关语/专有名词。\n\n\
         【严格输出规范】\n\
         1. 仅输出合法 JSON 对象，绝对不要附加 Markdown 代码块、解释文字或多余前后缀。\n\
         2. 必须包含以下 4 个字符串字段：\n\
            - `literal`: 贴近原文词汇与句法结构的字面直译，帮助读者对照原文理解。\n\
            - `nuance`: 拆解该句的语气、潜台词、人称/敬语/粗口层次，以及与当前译文之间的微妙语感差异。\n\
            - `cultural_note`: 解释文化梗、双关语、谐音、方言、ACG 典故或专有名词背景；若无特殊文化梗可简述惯用表达或返回空字符串 `\"\"`。\n\
            - `tone`: 用 2~8 个字概括该句核心语气标签（例如“热血鼓舞”“傲娇吐槽”“冷淡警告”“惊慌失措”）。"
    );

    let mut user = String::with_capacity(512);
    user.push_str(&format!(
        "请解说以下漫画气泡台词（源语言：{source_lang}，解说语言：{target_lang}）：\n"
    ));
    if !req.original.trim().is_empty() {
        user.push_str(&format!("- 原文：{}\n", req.original.trim()));
    }
    if !req.translated.trim().is_empty() {
        user.push_str(&format!("- 当前译文：{}\n", req.translated.trim()));
    }
    if let Some(ctx) = req.context.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        user.push_str(&format!("- 剧情/前后文语境：{ctx}\n"));
    }
    user.push_str(
        "\n请直接返回 JSON 对象：`{\"literal\":\"...\",\"nuance\":\"...\",\"cultural_note\":\"...\",\"tone\":\"...\"}`。",
    );

    PromptBundle {
        system_prompt,
        user_prompt: user,
    }
}

/// Builds a text-only, strictly spoiler-free prompt to summarize already-read story progress
/// and character relationships from cached page summaries, work glossary, and character profiles.
pub fn build_work_recap_prompts(
    cfg: &TranslatorConfig,
    work_title: Option<&str>,
    summaries: &[String],
    glossary: &[GlossaryEntry],
    characters: &[CharacterProfile],
) -> PromptBundle {
    let target_lang = cfg.effective_target_lang();

    let system_prompt = format!(
        "你是严谨、克制的漫画阅读助手，负责为读者生成【绝对防剧透】的前情提要与角色关系速览（输出语言：{target_lang}）。\n\n\
         【防剧透铁律（最高优先级）】\n\
         1. 你只能基于用户本次提供的“已读页面摘要”“已保存术语表”与“已出现角色人设表”进行整理归纳。\n\
         2. 严禁动用你自身记忆中关于该漫画的后续剧情、未出场角色、隐藏身份、未来伏笔或结局反转；哪怕你认出了作品名，也绝不能剧透任何未在输入材料中出现的内容。\n\
         3. 如果输入信息有限，请如实概括已知内容，不要编造未发生的情节。\n\n\
         【严格输出规范】\n\
         1. 仅输出合法 JSON 对象，绝对不要附加 Markdown 代码块、解释文字或多余前后缀。\n\
         2. 必须包含以下 4 个字段：\n\
            - `story_recap` (string): 120~260 字左右的连贯前情提要，按时间顺序回顾目前读到的主线进展。\n\
            - `key_events` (string[]): 3~6 条简明关键事件列表，按先后顺序排列。\n\
            - `characters` (object[]): 已出场核心角色速览数组，每项包含 `name` (string)、`role` (string，一句话定位/性格)、`relation_note` (string，与主角或其他角色的关系备注)。\n\
            - `last_cliffhanger` (string): 一句话概括最近一页停下的悬念、冲突或当前状态；若无明显悬念可简述当前所处场景。"
    );

    let mut user = String::with_capacity(1024);
    if let Some(title) = work_title.map(str::trim).filter(|s| !s.is_empty()) {
        user.push_str(&format!("作品名称：{title}\n"));
    }
    user.push_str(&format!(
        "请严格基于以下已读资料，用 {target_lang} 生成防剧透前情提要与角色关系速览：\n\n"
    ));

    if !summaries.is_empty() {
        user.push_str("【已读页面摘要（按阅读时间从早到晚）】\n");
        for (idx, s) in summaries.iter().enumerate() {
            user.push_str(&format!("{}. {}\n", idx + 1, s.trim()));
        }
        user.push('\n');
    }

    if !characters.is_empty() {
        user.push_str("【已保存角色人设表】\n");
        for ch in characters.iter().take(24) {
            let mut line = format!("- {}", ch.name.trim());
            if !ch.aliases.is_empty() {
                line.push_str(&format!("（别名：{}）", ch.aliases.join(" / ")));
            }
            if !ch.speech_style.trim().is_empty() {
                line.push_str(&format!("；口癖/性格：{}", ch.speech_style.trim()));
            }
            if !ch.relations.trim().is_empty() {
                line.push_str(&format!("；关系：{}", ch.relations.trim()));
            }
            user.push_str(&line);
            user.push('\n');
        }
        user.push('\n');
    }

    if !glossary.is_empty() {
        user.push_str("【已保存专有名词/术语表】\n");
        for entry in glossary.iter().take(32) {
            if entry.note.trim().is_empty() {
                user.push_str(&format!(
                    "- {} => {}\n",
                    entry.source.trim(),
                    entry.target.trim()
                ));
            } else {
                user.push_str(&format!(
                    "- {} => {}（{}）\n",
                    entry.source.trim(),
                    entry.target.trim(),
                    entry.note.trim()
                ));
            }
        }
        user.push('\n');
    }

    user.push_str(
        "请直接返回 JSON 对象：`{\"story_recap\":\"...\",\"key_events\":[\"...\"],\"characters\":[{\"name\":\"...\",\"role\":\"...\",\"relation_note\":\"...\"}],\"last_cliffhanger\":\"...\"}`。",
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

    #[test]
    fn context_hash_and_prompt_include_characters_and_recent_dialogues() {
        let cfg = TranslatorConfig::default();
        let chars = vec![CharacterProfile {
            name: "索隆".to_string(),
            aliases: vec!["ゾロ".to_string()],
            first_person: "老子".to_string(),
            speech_style: "豪爽强硬、简短直接".to_string(),
            relations: "路飞的副手".to_string(),
            locked: true,
        }];
        let dialogues = vec![DialogueTurn {
            speaker: "路飞".to_string(),
            original: "行くぞ！".to_string(),
            translated: "出发吧！".to_string(),
        }];

        let h_base = compute_context_hash(&[], &[], &cfg.style_prompt, "auto");
        let h_with_char = compute_context_hash(&[], &chars, &cfg.style_prompt, "auto");
        assert_ne!(h_base, h_with_char);

        // Toggling skip_readable_hanzi or smart_sfx_style must invalidate cache hash,
        // while (true, true) remains backward-compatible with compute_context_hash.
        let h_default = compute_context_hash_with_options(
            &[],
            &[],
            &cfg.style_prompt,
            "auto",
            true,
            true,
        );
        let h_no_hanzi = compute_context_hash_with_options(
            &[],
            &[],
            &cfg.style_prompt,
            "auto",
            false,
            true,
        );
        let h_no_sfx = compute_context_hash_with_options(
            &[],
            &[],
            &cfg.style_prompt,
            "auto",
            true,
            false,
        );
        let h_neither = compute_context_hash_with_options(
            &[],
            &[],
            &cfg.style_prompt,
            "auto",
            false,
            false,
        );
        assert_eq!(h_base, h_default);
        assert_ne!(h_default, h_no_hanzi);
        assert_ne!(h_default, h_no_sfx);
        assert_ne!(h_default, h_neither);
        assert_ne!(h_no_hanzi, h_no_sfx);
        assert_ne!(h_no_hanzi, h_neither);
        assert_ne!(h_no_sfx, h_neither);

        let bundle = build_translation_prompts_with_context(
            &cfg,
            &[],
            &chars,
            &["上一页整备船只。".to_string()],
            &dialogues,
            None,
        );
        assert!(bundle.user_prompt.contains("【角色人设与称谓】"));
        assert!(bundle.user_prompt.contains("[锁定人设] 索隆"));
        assert!(bundle.user_prompt.contains("【近期对话滑动窗口"));
        assert!(bundle.user_prompt.contains("路飞：出发吧！"));
    }
}
