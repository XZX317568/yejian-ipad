//! Conservative Hanzi / numeric / punctuation equivalence detection.
//!
//! When translating into Chinese (`zh*`), short manga overlays that Chinese readers
//! already understand natively (such as `第13話`, `第一章`, `東京`, `Vol.2`, `100%`, `!?`)
//! are marked `keep_original = true` and `render_style = "keep_original"` so the original
//! artwork remains completely unobstructed. Users can still inspect or un-skip any bubble
//! in bilingual mode.

use crate::models::BubbleTranslation;

/// Short structural Latin abbreviations commonly printed on manga chapter headings,
/// status windows, or volume covers that remain universally readable in Chinese.
const READABLE_SHORT_CODES: &[&str] = &[
    "vol", "ch", "no", "ep", "part", "p", "pt", "pts", "lv", "hp", "mp", "xp", "exp", "kg", "cm",
    "mm", "km", "am", "pm", "vs", "ko", "ok", "ex", "x",
];

/// High-frequency Japanese-Chinese false friends (in normalized simplified form).
/// Even if a weak VLM lazily copies the Kanji verbatim (`norm_orig == norm_trans`),
/// these terms have different meanings in Japanese vs Chinese and must NEVER be auto-skipped.
const JAPANESE_FALSE_FRIENDS_EXACT: &[&str] = &["汤", "床", "走", "娘", "机", "靴", "猪", "狐"];

const JAPANESE_FALSE_FRIENDS_PHRASES: &[&str] = &[
    "大丈夫", "手纸", "勉强", "爱人", "切手", "怪我", "无理", "邪魔", "新闻", "汽车", "远虑",
    "迷惑", "气分", "人间", "仕事", "大家", "老婆", "暗算", "便宜", "得意", "地道", "交代",
    "成败", "用心", "真面目", "油断", "结构", "丁宁", "检讨", "约束", "绍介", "阶段", "喧哗",
    "马鹿", "风吕", "返事", "胜手", "本气", "正气", "御免", "勘弁", "大夫", "挨拶",
];

/// Applies conservative Hanzi/numeric equivalence auto-skip across translated bubbles.
pub fn apply_hanzi_equivalence_skip(
    bubbles: &mut [BubbleTranslation],
    target_lang: &str,
    enabled: bool,
) {
    if !enabled || !is_chinese_target(target_lang) {
        return;
    }

    for bubble in bubbles.iter_mut() {
        if bubble.user_edited || bubble.keep_original {
            continue;
        }
        if should_keep_original(bubble) {
            if let Some(ref existing) = bubble.render_style {
                if existing != "keep_original" && bubble.prev_render_style.is_none() {
                    bubble.prev_render_style = Some(existing.clone());
                }
            }
            bubble.keep_original = true;
            bubble.render_style = Some("keep_original".to_string());
        }
    }
}

/// Returns true if `bubble` can safely remain uncovered in Chinese translated mode.
pub fn should_keep_original(bubble: &BubbleTranslation) -> bool {
    let orig = bubble.original.trim();
    let trans = bubble.translated.trim();
    if orig.is_empty() {
        return false;
    }

    // Never auto-skip if original contains Japanese Kana, Korean Hangul, Cyrillic, etc.
    if orig.chars().any(is_non_chinese_foreign_script) {
        return false;
    }

    // Rule C: Pure punctuation / expression glyphs (e.g. `!?`, `……`, `!!!`)
    if is_pure_punctuation_or_symbol(orig) && is_pure_punctuation_or_symbol(trans) {
        return true;
    }

    // Rule A: Pure numeric / short code overlays (e.g. `100%`, `Vol.2`, `No.07`, `LV.99`, `2026`)
    if is_readable_numeric_code(orig) {
        return true;
    }

    // Rule B: Short Hanzi-dominant text whose normalized Traditional/Shinjitai form
    // matches the normalized Chinese translation (guards against Japanese false friends
    // such as `大丈夫` -> `没关系` or `手紙` -> `信`).
    let orig_compact_len = orig.chars().filter(|c| !c.is_whitespace()).count();
    let max_len = match bubble.kind.as_str() {
        "sign" | "narration" => 18,
        _ => 10,
    };
    if orig_compact_len > max_len {
        return false;
    }

    if !orig.chars().any(is_cjk_ideograph) {
        return false;
    }

    if contains_disallowed_latin_words(orig) {
        return false;
    }

    let norm_orig = normalize_hanzi_text(orig);
    let norm_trans = normalize_hanzi_text(trans);
    if norm_orig.is_empty() || is_japanese_false_friend(&norm_orig) {
        return false;
    }
    norm_orig == norm_trans
}

fn is_japanese_false_friend(norm: &str) -> bool {
    if JAPANESE_FALSE_FRIENDS_EXACT.contains(&norm) {
        return true;
    }
    JAPANESE_FALSE_FRIENDS_PHRASES
        .iter()
        .any(|phrase| norm.contains(phrase))
}

fn is_chinese_target(target_lang: &str) -> bool {
    let lower = target_lang.trim().to_ascii_lowercase();
    lower == "zh" || lower.starts_with("zh-") || lower.starts_with("zh_")
}

fn is_cjk_ideograph(c: char) -> bool {
    matches!(
        c as u32,
        0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF
    )
}

fn is_non_chinese_foreign_script(c: char) -> bool {
    matches!(
        c as u32,
        0x3040..=0x309F // Hiragana
            | 0x30A0..=0x30FF // Katakana
            | 0x31F0..=0x31FF // Katakana Phonetic Extensions
            | 0xFF65..=0xFF9F // Halfwidth Katakana
            | 0x1100..=0x11FF // Hangul Jamo
            | 0x3130..=0x318F // Hangul Compatibility Jamo
            | 0xAC00..=0xD7AF // Hangul Syllables
            | 0x0400..=0x04FF // Cyrillic
            | 0x0600..=0x06FF // Arabic
            | 0x0E00..=0x0E7F // Thai
    )
}

fn is_pure_punctuation_or_symbol(s: &str) -> bool {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return false;
    }
    trimmed.chars().all(|c| {
        c.is_whitespace()
            || matches!(
                c,
                '!' | '?'
                    | '.'
                    | ','
                    | '-'
                    | '~'
                    | ':'
                    | ';'
                    | '/'
                    | '！'
                    | '？'
                    | '。'
                    | '，'
                    | '、'
                    | '…'
                    | '—'
                    | '～'
                    | '·'
                    | '・'
                    | '「'
                    | '」'
                    | '『'
                    | '』'
                    | '（'
                    | '）'
                    | '('
                    | ')'
                    | '♡'
                    | '♥'
                    | '♪'
                    | '♫'
                    | '★'
                    | '☆'
            )
    })
}

fn is_readable_numeric_code(s: &str) -> bool {
    let mut has_digit = false;
    let mut compact_len = 0usize;
    let mut current_word = String::new();
    let mut words: Vec<String> = Vec::new();

    for raw_ch in s.chars() {
        let ch = fold_fullwidth_ascii(raw_ch);
        if ch.is_whitespace() {
            if !current_word.is_empty() {
                words.push(std::mem::take(&mut current_word));
            }
            continue;
        }
        compact_len += 1;
        if compact_len > 14 {
            return false;
        }
        if ch.is_ascii_digit() {
            has_digit = true;
            if !current_word.is_empty() {
                words.push(std::mem::take(&mut current_word));
            }
        } else if ch.is_ascii_alphabetic() {
            current_word.push(ch.to_ascii_lowercase());
        } else if matches!(
            ch,
            '%' | '.' | ',' | ':' | ';' | '/' | '-' | '+' | '#' | '~' | '(' | ')' | '[' | ']'
                | '°' | '％' | '．' | '－' | '～' | '：' | '／' | '＋' | '＃'
        ) {
            if !current_word.is_empty() {
                words.push(std::mem::take(&mut current_word));
            }
        } else {
            return false;
        }
    }

    if !current_word.is_empty() {
        words.push(current_word);
    }

    if !has_digit || words.len() > 2 {
        return false;
    }

    words
        .iter()
        .all(|w| READABLE_SHORT_CODES.contains(&w.as_str()))
}

fn contains_disallowed_latin_words(s: &str) -> bool {
    let mut word = String::new();
    for raw_ch in s.chars() {
        let ch = fold_fullwidth_ascii(raw_ch);
        if ch.is_ascii_alphabetic() {
            word.push(ch.to_ascii_lowercase());
        } else if !word.is_empty() {
            if !READABLE_SHORT_CODES.contains(&word.as_str()) {
                return true;
            }
            word.clear();
        }
    }
    if !word.is_empty() && !READABLE_SHORT_CODES.contains(&word.as_str()) {
        return true;
    }
    false
}

fn fold_fullwidth_ascii(c: char) -> char {
    match c as u32 {
        0xFF01..=0xFF5E => char::from_u32((c as u32) - 0xFEE0).unwrap_or(c),
        0x3000 => ' ',
        _ => c,
    }
}

/// Normalizes a short Hanzi/code string by folding fullwidth ASCII, stripping punctuation/spaces,
/// and mapping common Japanese Shinjitai & Traditional Chinese forms to Simplified Chinese.
pub fn normalize_hanzi_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for raw_ch in input.chars() {
        let ch = fold_fullwidth_ascii(raw_ch);
        if ch.is_whitespace() || is_ignorable_punctuation(ch) {
            continue;
        }
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            continue;
        }
        out.push(map_variant_to_simplified(ch));
    }
    out
}

fn is_ignorable_punctuation(c: char) -> bool {
    matches!(
        c,
        '!' | '?'
            | '.'
            | ','
            | ':'
            | ';'
            | '-'
            | '_'
            | '~'
            | '/'
            | '('
            | ')'
            | '['
            | ']'
            | '{'
            | '}'
            | '"'
            | '\''
            | '！'
            | '？'
            | '。'
            | '，'
            | '、'
            | '：'
            | '；'
            | '—'
            | '…'
            | '～'
            | '·'
            | '・'
            | '「'
            | '」'
            | '『'
            | '』'
            | '【'
            | '】'
            | '《'
            | '》'
            | '〈'
            | '〉'
            | '（'
            | '）'
            | '“'
            | '”'
            | '‘'
            | '’'
    )
}

/// Curated Japanese Shinjitai & Traditional Chinese -> Simplified Chinese table
/// focused on high-frequency manga headings, signs, places, and chapter titles.
fn map_variant_to_simplified(c: char) -> char {
    match c {
        '話' => '话',
        '語' => '语',
        '説' | '說' => '说',
        '読' | '讀' => '读',
        '書' => '书',
        '畫' | '画' => '画',
        '図' | '圖' => '图',
        '東' => '东',
        '學' | '学' => '学',
        '駅' | '驛' | '站' => '站',
        '剣' | '劍' => '剑',
        '龍' | '竜' => '龙',
        '國' | '国' => '国',
        '時' => '时',
        '間' => '间',
        '門' => '门',
        '開' => '开',
        '關' | '関' => '关',
        '閉' => '闭',
        '電' => '电',
        '車' => '车',
        '機' => '机',
        '場' => '场',
        '館' => '馆',
        '島' => '岛',
        '戦' | '戰' => '战',
        '闘' | '鬥' => '斗',
        '術' => '术',
        '悪' | '惡' => '恶',
        '霊' | '靈' => '灵',
        '聖' => '圣',
        '姫' => '姬',
        '様' | '樣' => '样',
        '愛' => '爱',
        '夢' => '梦',
        '涙' | '淚' => '泪',
        '聲' => '声',
        '黒' => '黑',
        '鉄' | '鐵' => '铁',
        '銀' => '银',
        '銭' | '錢' => '钱',
        '長' => '长',
        '頭' => '头',
        '體' => '体',
        '氣' | '気' => '气',
        '発' | '發' => '发',
        '変' | '變' => '变',
        '実' | '實' => '实',
        '覚' | '覺' => '觉',
        '終' => '终',
        '續' | '続' => '续',
        '園' => '园',
        '區' | '区' => '区',
        '県' | '縣' => '县',
        '號' => '号',
        '階' => '阶',
        '層' => '层',
        '課' => '课',
        '組' => '组',
        '隊' => '队',
        '軍' => '军',
        '團' | '団' => '团',
        '會' | '会' => '会',
        '橋' => '桥',
        '陽' => '阳',
        '陰' => '阴',
        '風' => '风',
        '呂' => '吕',
        '眞' => '真',
        '雲' => '云',
        '櫻' | '桜' => '樱',
        '華' => '华',
        '紅' => '红',
        '蒼' => '苍',
        '藍' => '蓝',
        '綠' | '緑' => '绿',
        '黃' => '黄',
        '記' => '记',
        '録' | '錄' => '录',
        '傳' | '伝' => '传',
        '編' => '编',
        '節' => '节',
        '巻' => '卷',
        '後' => '后',
        '無' => '无',
        '雙' | '双' => '双',
        '萬' | '万' => '万',
        '億' => '亿',
        '點' | '点' => '点',
        '線' => '线',
        '圓' | '円' => '圆',
        '廣' | '広' => '广',
        '應' | '応' => '应',
        '當' | '当' => '当',
        '總' | '総' => '总',
        '結' => '结',
        '義' => '义',
        '禮' | '礼' => '礼',
        '醫' | '医' => '医',
        '藥' | '薬' => '药',
        '護' => '护',
        '視' => '视',
        '廳' | '庁' => '厅',
        '撃' | '擊' => '击',
        '殺' => '杀',
        '滅' => '灭',
        '絶' | '絕' => '绝',
        '飛' => '飞',
        '躍' => '跃',
        '歸' | '帰' => '归',
        '來' | '来' => '来',
        '進' => '进',
        '達' => '达',
        '過' => '过',
        '運' => '运',
        '動' => '动',
        '勝' => '胜',
        '敗' => '败',
        '強' => '强',
        '優' => '优',
        '異' => '异',
        '極' => '极',
        '亂' | '乱' => '乱',
        '殘' => '残',
        '響' => '响',
        '鳴' => '鸣',
        '閃' => '闪',
        '轟' => '轰',
        '氷' => '冰',
        '凍' => '冻',
        '鋼' => '钢',
        '槍' => '枪',
        '砲' => '炮',
        '彈' | '弾' => '弹',
        '陣' => '阵',
        '檻' => '槛',
        '獄' => '狱',
        '審' => '审',
        '罰' => '罚',
        '願' => '愿',
        '約' => '约',
        '謎' => '谜',
        '偽' => '伪',
        '假' => '假',
        '虛' => '虚',
        '鏡' => '镜',
        '鐘' => '钟',
        '鈴' => '铃',
        '樂' | '楽' => '乐',
        '詩' => '诗',
        '劇' => '剧',
        '戲' | '戯' => '戏',
        '賞' => '赏',
        '賽' => '赛',
        '試' => '试',
        '験' | '驗' => '验',
        '練' => '练',
        '習' => '习',
        '師' => '师',
        '親' => '亲',
        '爺' => '爷',
        '孫' => '孙',
        '輩' => '辈',
        '們' => '们',
        '個' => '个',
        '隻' => '只',
        '歲' | '歳' => '岁',
        '週' => '周',
        '曉' | '暁' => '晓',
        '邊' | '辺' => '边',
        '側' => '侧',
        '裏' | '裡' => '里',
        '內' => '内',
        '處' | '処' => '处',
        '問' => '问',
        '題' => '题',
        '報' => '报',
        '紙' => '纸',
        '聞' => '闻',
        '雜' | '雑' => '杂',
        '誌' => '志',
        '網' => '网',
        '絡' => '络',
        '訊' => '讯',
        '碼' => '码',
        '鍵' => '键',
        '鎖' => '锁',
        '許' => '许',
        '請' => '请',
        '謝' => '谢',
        '歡' | '歓' => '欢',
        '營' | '営' => '营',
        '業' => '业',
        '務' => '务',
        '職' => '职',
        '員' => '员',
        '監' => '监',
        '議' => '议',
        '選' => '选',
        '舉' | '挙' => '举',
        '黨' | '党' => '党',
        '經' | '経' => '经',
        '濟' | '済' => '济',
        '産' | '產' => '产',
        '製' => '制',
        '築' => '筑',
        '設' => '设',
        '計' => '计',
        '劃' => '划',
        '構' => '构',
        '係' => '系',
        '統' => '统',
        '領' => '领',
        '導' => '导',
        '衛' => '卫',
        '備' => '备',
        '裝' => '装',
        '飾' => '饰',
        '寶' => '宝',
        '財' => '财',
        '貨' => '货',
        '幣' => '币',
        '買' => '买',
        '賣' | '売' => '卖',
        '費' => '费',
        '價' | '価' => '价',
        '額' => '额',
        '數' => '数',
        '質' => '质',
        '類' => '类',
        '種' => '种',
        '項' => '项',
        '條' => '条',
        '狀' => '状',
        '況' => '况',
        '態' => '态',
        '勢' => '势',
        '効' => '效',
        '緣' | '縁' => '缘',
        '転' | '轉' => '转',
        '換' => '换',
        '還' => '还',
        '復' | '複' => '复',
        '獨' => '独',
        '単' | '單' => '单',
        '專' | '専' => '专',
        '對' | '対' => '对',
        '與' => '与',
        '為' => '为',
        '從' | '従' => '从',
        '將' => '将',
        '該' => '该',
        '須' => '须',
        '難' => '难',
        '輕' | '軽' => '轻',
        '遠' => '远',
        '慮' => '虑',
        '湯' => '汤',
        '検' | '檢' => '检',
        '討' => '讨',
        '紹' => '绍',
        '寧' => '宁',
        '斷' => '断',
        '豬' => '猪',
        '馬' => '马',
        '嘩' => '哗',
        '淺' => '浅',
        '狹' => '狭',
        '寬' => '宽',
        '闊' => '阔',
        '滿' | '満' => '满',
        '靜' => '静',
        '鬧' => '闹',
        '熱' => '热',
        '溫' => '温',
        '涼' => '凉',
        '輝' => '辉',
        '麗' => '丽',
        '醜' => '丑',
        '潔' => '洁',
        '淨' | '浄' => '净',
        '汚' => '污',
        '濁' => '浊',
        '純' => '纯',
        '鮮' => '鲜',
        '濃' => '浓',
        '鹹' => '咸',
        '軟' => '软',
        '銳' | '鋭' => '锐',
        '鈍' => '钝',
        '細' => '细',
        '橫' => '横',
        '縦' | '縱' => '纵',
        '緩' => '缓',
        '遲' | '遅' => '迟',
        '舊' | '旧' => '旧',
        '現' => '现',
        '暫' => '暂',
        '畢' => '毕',
        '〇' => '0',
        _ => c,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk(kind: &str, original: &str, translated: &str) -> BubbleTranslation {
        BubbleTranslation {
            id: "b1".to_string(),
            box_2d: [100, 100, 200, 300],
            kind: kind.to_string(),
            direction: "horizontal".to_string(),
            original: original.to_string(),
            translated: translated.to_string(),
            notes: String::new(),
            bg_color: "#FFFFFF".to_string(),
            text_color: "#111111".to_string(),
            confidence: 0.95,
            user_edited: false,
            bg_uniformity: None,
            render_style: None,
            patch_shape: None,
            keep_original: false,
            compacted: false,
            prev_render_style: None,
            keep_original_overridden: false,
        }
    }

    #[test]
    fn skips_obvious_hanzi_variants_and_numeric_codes_for_chinese_target() {
        let mut bubbles = vec![
            mk("sign", "第13話", "第13话"),
            mk("sign", "第一章", "第一章"),
            mk("sign", "東京駅", "东京站"),
            mk("sign", "Vol.2", "第2卷"),
            mk("narration", "100%", "100%"),
            mk("dialogue", "！？", "！？"),
        ];

        apply_hanzi_equivalence_skip(&mut bubbles, "zh-CN", true);

        for b in &bubbles {
            assert!(b.keep_original, "expected keep_original for `{}`", b.original);
            assert_eq!(b.render_style.as_deref(), Some("keep_original"));
        }
    }

    #[test]
    fn never_skips_false_friends_kana_english_or_non_chinese_target() {
        let mut bubbles = vec![
            mk("dialogue", "大丈夫", "没关系"),
            mk("dialogue", "手紙", "信"),
            mk("dialogue", "第13話だよ", "这是第13话"),
            mk("dialogue", "Stop right there!", "站住别动！"),
            mk("dialogue", "すごい", "好厉害"),
        ];

        apply_hanzi_equivalence_skip(&mut bubbles, "zh-CN", true);
        for b in &bubbles {
            assert!(
                !b.keep_original,
                "must NOT skip `{}` -> `{}`",
                b.original, b.translated
            );
        }

        // Disabled for English target
        let mut en_bubbles = vec![mk("sign", "第13話", "Chapter 13")];
        apply_hanzi_equivalence_skip(&mut en_bubbles, "en", true);
        assert!(!en_bubbles[0].keep_original);
    }

    #[test]
    fn false_friend_blacklist_blocks_skip_even_when_vlm_copies_kanji_verbatim() {
        let mut lazy_vlm_bubbles = vec![
            mk("dialogue", "大丈夫", "大丈夫"),
            mk("dialogue", "手紙", "手纸"),
            mk("sign", "湯", "汤"),
            mk("dialogue", "娘", "娘"),
            mk("dialogue", "無理！", "无理！"),
            mk("sign", "勉強中", "勉强中"),
            mk("sign", "遠慮", "远虑"),
            mk("sign", "汽車", "汽车"),
            mk("dialogue", "邪魔", "邪魔"),
            mk("sign", "風呂", "風呂"),
            mk("sign", "風呂", "风吕"),
            mk("dialogue", "眞面目", "眞面目"),
        ];

        apply_hanzi_equivalence_skip(&mut lazy_vlm_bubbles, "zh-CN", true);
        for b in &lazy_vlm_bubbles {
            assert!(
                !b.keep_original,
                "false friend `{}` copied verbatim as `{}` must NEVER be skipped",
                b.original, b.translated
            );
        }
    }

    #[test]
    fn all_japanese_false_friends_in_native_kanji_forms_are_blocked() {
        // Every single entry in JAPANESE_FALSE_FRIENDS_EXACT & JAPANESE_FALSE_FRIENDS_PHRASES
        // tested in authentic Japanese Shinjitai / Traditional Kanji form when lazily copied verbatim.
        let jp_kanji_cases = [
            // EXACT (8)
            "湯", "床", "走", "娘", "机", "機", "靴", "猪", "豬", "狐",
            // PHRASES (43)
            "大丈夫", "手紙", "勉強", "愛人", "切手", "怪我", "無理", "邪魔", "新聞",
            "汽車", "遠慮", "迷惑", "気分", "氣分", "人間", "仕事", "大家", "老婆",
            "暗算", "便宜", "得意", "地道", "交代", "成敗", "用心", "真面目", "眞面目",
            "油断", "油斷", "結構", "丁寧", "検討", "檢討", "約束", "紹介", "階段",
            "喧嘩", "馬鹿", "風呂", "返事", "勝手", "本気", "本氣", "正気", "正氣",
            "御免", "勘弁", "大夫", "挨拶",
        ];

        let mut bubbles: Vec<BubbleTranslation> = jp_kanji_cases
            .iter()
            .enumerate()
            .map(|(i, term)| {
                let mut b = mk("sign", term, term);
                b.id = format!("ff-{i}");
                b
            })
            .collect();

        apply_hanzi_equivalence_skip(&mut bubbles, "zh-CN", true);
        for b in &bubbles {
            assert!(
                !b.keep_original,
                "Japanese false friend `{}` (norm=`{}`) was falsely skipped!",
                b.original,
                normalize_hanzi_text(&b.original)
            );
        }
    }
}
