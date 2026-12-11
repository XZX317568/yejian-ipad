//! Pixel-level visual refinement for translated manga overlays.
//!
//! Samples real border pixels around each normalized `box_2d` directly from the decoded
//! page image to determine:
//! - True background color (median of robust border ring pixels)
//! - Background uniformity (`0.0..=1.0`, distinguishing clean speech bubbles from textured art)
//! - Optimal non-obscuring `render_style` (`soft_patch`, `outlined_text`, `floating_note`, `keep_original`)
//! - Patch geometry (`ellipse` vs `rounded_rect`)
//! - WCAG-readable `text_color` against the sampled background

use image::RgbImage;

use crate::models::BubbleTranslation;

/// Minimum background uniformity required before trusting sampled `bg_color` for a patch.
const MIN_UNIFORMITY_FOR_SAMPLED_BG: f32 = 0.62;
/// Below this uniformity, `sfx` boxes render as transparent outlined text over the artwork.
const SFX_OUTLINED_UNIFORMITY_THRESHOLD: f32 = 0.78;
/// Below this uniformity, `sign` boxes render as unobtrusive floating notes.
const SIGN_FLOATING_UNIFORMITY_THRESHOLD: f32 = 0.72;
/// Below this very low uniformity, even open-air `dialogue`/`thought` boxes avoid opaque rectangles.
const OPEN_AIR_DIALOGUE_UNIFORMITY_THRESHOLD: f32 = 0.28;

#[derive(Debug, Clone, Copy)]
struct RingStats {
    median_rgb: [u8; 3],
    uniformity: f32,
    sample_count: usize,
}

/// Refines `bg_color`, `text_color`, `bg_uniformity`, `patch_shape`, and `render_style`
/// for every bubble using true pixel statistics from `img`.
pub fn refine_bubbles_visually(
    img: &RgbImage,
    bubbles: &mut [BubbleTranslation],
    smart_sfx_style: bool,
) {
    let (w, h) = img.dimensions();
    if w < 2 || h < 2 {
        for bubble in bubbles.iter_mut() {
            assign_fallback_visuals(bubble);
        }
        return;
    }

    for bubble in bubbles.iter_mut() {
        refine_single_bubble(img, bubble, smart_sfx_style);
    }
}

fn assign_fallback_visuals(bubble: &mut BubbleTranslation) {
    if bubble.patch_shape.is_none() {
        bubble.patch_shape = Some(choose_patch_shape(bubble).to_string());
    }
    if bubble.keep_original {
        bubble.render_style = Some("keep_original".to_string());
    } else if bubble.render_style.is_none() {
        bubble.render_style = Some("soft_patch".to_string());
    }
}

fn refine_single_bubble(img: &RgbImage, bubble: &mut BubbleTranslation, smart_sfx_style: bool) {
    let (w, h) = img.dimensions();
    let [ymin, xmin, ymax, xmax] = bubble.box_2d;

    let x0 = (((f32::from(xmin) / 1000.0) * w as f32).floor() as i32).clamp(0, (w - 1) as i32);
    let y0 = (((f32::from(ymin) / 1000.0) * h as f32).floor() as i32).clamp(0, (h - 1) as i32);
    let x1 = (((f32::from(xmax) / 1000.0) * w as f32).ceil() as i32)
        .clamp((x0 + 1).min((w - 1) as i32), (w - 1) as i32);
    let y1 = (((f32::from(ymax) / 1000.0) * h as f32).ceil() as i32)
        .clamp((y0 + 1).min((h - 1) as i32), (h - 1) as i32);

    let outer = sample_outer_ring(img, x0, y0, x1, y1);
    let inner = sample_inner_ring(img, x0, y0, x1, y1);

    let is_art_overlay_kind = matches!(bubble.kind.as_str(), "sfx" | "sign");
    let chosen = if is_art_overlay_kind {
        // Combine outer + inner rings so textured artwork either inside or around the text lowers uniformity.
        let mut combined = Vec::with_capacity(outer.len() + inner.len());
        combined.extend_from_slice(&outer);
        combined.extend_from_slice(&inner);
        analyze_samples(&combined)
    } else {
        let outer_stats = analyze_samples(&outer);
        let inner_stats = analyze_samples(&inner);
        match (outer_stats, inner_stats) {
            (Some(o), Some(i)) => {
                // Prefer outer halo when both are clean (less risk of hitting glyph ink);
                // otherwise pick whichever ring sits cleanly on the bubble background.
                if o.uniformity >= 0.80 && i.uniformity >= 0.80 {
                    Some(o)
                } else if o.uniformity + 0.03 >= i.uniformity {
                    Some(o)
                } else {
                    Some(i)
                }
            }
            (Some(o), None) => Some(o),
            (None, Some(i)) => Some(i),
            (None, None) => None,
        }
    };

    let patch_shape = choose_patch_shape(bubble);
    bubble.patch_shape = Some(patch_shape.to_string());

    let Some(stats) = chosen.filter(|s| s.sample_count >= 4) else {
        assign_fallback_visuals(bubble);
        return;
    };

    let uniformity = (stats.uniformity * 1000.0).round() / 1000.0;
    bubble.bg_uniformity = Some(uniformity);

    let sampled_hex = rgb_to_hex(stats.median_rgb);
    let smart_style = compute_smart_render_style(&bubble.kind, uniformity, smart_sfx_style);

    if bubble.keep_original {
        if uniformity >= MIN_UNIFORMITY_FOR_SAMPLED_BG {
            bubble.bg_color = sampled_hex;
        }
        let bg_rgb = parse_hex_rgb(&bubble.bg_color).unwrap_or(stats.median_rgb);
        let existing_text = parse_hex_rgb(&bubble.text_color);
        let keep_existing = existing_text
            .map(|fg| wcag_contrast_ratio(fg, bg_rgb) >= 4.5)
            .unwrap_or(false);
        if !keep_existing {
            bubble.text_color = high_contrast_text_hex(bg_rgb).to_string();
        }
        if bubble.prev_render_style.is_none() {
            bubble.prev_render_style = Some(smart_style.to_string());
        }
        bubble.render_style = Some("keep_original".to_string());
        return;
    }

    let style = smart_style;
    bubble.render_style = Some(style.to_string());

    match style {
        "soft_patch" => {
            if uniformity >= MIN_UNIFORMITY_FOR_SAMPLED_BG {
                bubble.bg_color = sampled_hex;
            }
            let bg_rgb = parse_hex_rgb(&bubble.bg_color).unwrap_or(stats.median_rgb);
            let existing_text = parse_hex_rgb(&bubble.text_color);
            let keep_existing = existing_text
                .map(|fg| wcag_contrast_ratio(fg, bg_rgb) >= 4.5)
                .unwrap_or(false);
            if !keep_existing {
                bubble.text_color = high_contrast_text_hex(bg_rgb).to_string();
            }
        }
        "outlined_text" => {
            bubble.bg_color = sampled_hex;
            let bg_luma = relative_luminance(stats.median_rgb);
            let existing_text = parse_hex_rgb(&bubble.text_color);
            let keep_existing = existing_text
                .map(|fg| wcag_contrast_ratio(fg, stats.median_rgb) >= 3.5)
                .unwrap_or(false);
            if !keep_existing {
                bubble.text_color = if bg_luma < 0.45 {
                    "#FFFDF7".to_string()
                } else {
                    "#141414".to_string()
                };
            }
        }
        "floating_note" => {
            bubble.bg_color = sampled_hex;
            let bg_rgb = parse_hex_rgb(&bubble.bg_color).unwrap_or(stats.median_rgb);
            bubble.text_color = high_contrast_text_hex(bg_rgb).to_string();
        }
        _ => {}
    }
}

fn compute_smart_render_style(kind: &str, uniformity: f32, smart_sfx_style: bool) -> &'static str {
    if smart_sfx_style {
        match kind {
            "sfx" if uniformity < SFX_OUTLINED_UNIFORMITY_THRESHOLD => "outlined_text",
            "sign" if uniformity < SIGN_FLOATING_UNIFORMITY_THRESHOLD => "floating_note",
            "dialogue" | "thought" if uniformity < OPEN_AIR_DIALOGUE_UNIFORMITY_THRESHOLD => {
                "outlined_text"
            }
            _ => "soft_patch",
        }
    } else {
        "soft_patch"
    }
}

fn choose_patch_shape(bubble: &BubbleTranslation) -> &'static str {
    if !matches!(bubble.kind.as_str(), "dialogue" | "thought") {
        return "rounded_rect";
    }
    let h = f32::from(bubble.box_2d[2].saturating_sub(bubble.box_2d[0]).max(1));
    let w = f32::from(bubble.box_2d[3].saturating_sub(bubble.box_2d[1]).max(1));
    let aspect = (w / h).max(h / w);
    if aspect <= 4.2 {
        "ellipse"
    } else {
        "rounded_rect"
    }
}

fn sample_outer_ring(img: &RgbImage, x0: i32, y0: i32, x1: i32, y1: i32) -> Vec<[u8; 3]> {
    let (w, h) = img.dimensions();
    let max_x = (w - 1) as i32;
    let max_y = (h - 1) as i32;
    let bw = (x1 - x0).max(1);
    let bh = (y1 - y0).max(1);
    let step_x = (bw / 24).max(1);
    let step_y = (bh / 24).max(1);

    let mut out = Vec::with_capacity(192);
    for pad in 1..=3 {
        let top_y = y0 - pad;
        let bot_y = y1 + pad;
        let left_x = x0 - pad;
        let right_x = x1 + pad;

        if top_y >= 0 {
            let mut x = (x0 - pad).max(0);
            let end_x = (x1 + pad).min(max_x);
            while x <= end_x {
                out.push(img.get_pixel(x as u32, top_y as u32).0);
                x += step_x;
            }
        }
        if bot_y <= max_y {
            let mut x = (x0 - pad).max(0);
            let end_x = (x1 + pad).min(max_x);
            while x <= end_x {
                out.push(img.get_pixel(x as u32, bot_y as u32).0);
                x += step_x;
            }
        }
        if left_x >= 0 {
            let mut y = y0.max(0);
            let end_y = y1.min(max_y);
            while y <= end_y {
                out.push(img.get_pixel(left_x as u32, y as u32).0);
                y += step_y;
            }
        }
        if right_x <= max_x {
            let mut y = y0.max(0);
            let end_y = y1.min(max_y);
            while y <= end_y {
                out.push(img.get_pixel(right_x as u32, y as u32).0);
                y += step_y;
            }
        }
    }
    out
}

fn sample_inner_ring(img: &RgbImage, x0: i32, y0: i32, x1: i32, y1: i32) -> Vec<[u8; 3]> {
    let bw = x1 - x0;
    let bh = y1 - y0;
    if bw < 3 || bh < 3 {
        return Vec::new();
    }
    let step_x = (bw / 24).max(1);
    let step_y = (bh / 24).max(1);
    let max_inset = 2.min(bw / 3).min(bh / 3).max(1);

    let mut out = Vec::with_capacity(160);
    for inset in 1..=max_inset {
        let iy0 = y0 + inset;
        let iy1 = y1 - inset;
        let ix0 = x0 + inset;
        let ix1 = x1 - inset;
        if ix0 >= ix1 || iy0 >= iy1 {
            break;
        }
        let mut x = ix0;
        while x <= ix1 {
            out.push(img.get_pixel(x as u32, iy0 as u32).0);
            out.push(img.get_pixel(x as u32, iy1 as u32).0);
            x += step_x;
        }
        let mut y = iy0 + step_y;
        while y < iy1 {
            out.push(img.get_pixel(ix0 as u32, y as u32).0);
            out.push(img.get_pixel(ix1 as u32, y as u32).0);
            y += step_y;
        }
    }
    out
}

fn analyze_samples(samples: &[[u8; 3]]) -> Option<RingStats> {
    if samples.is_empty() {
        return None;
    }
    let n = samples.len();
    let mut rs: Vec<u8> = samples.iter().map(|p| p[0]).collect();
    let mut gs: Vec<u8> = samples.iter().map(|p| p[1]).collect();
    let mut bs: Vec<u8> = samples.iter().map(|p| p[2]).collect();
    rs.sort_unstable();
    gs.sort_unstable();
    bs.sort_unstable();

    let initial_med = [rs[n / 2], gs[n / 2], bs[n / 2]];

    // Compute per-sample mean-channel L1 distance from initial median (0.0..=255.0).
    let mut devs: Vec<(f32, [u8; 3])> = samples
        .iter()
        .map(|&px| {
            let dr = (i16::from(px[0]) - i16::from(initial_med[0])).abs() as f32;
            let dg = (i16::from(px[1]) - i16::from(initial_med[1])).abs() as f32;
            let db = (i16::from(px[2]) - i16::from(initial_med[2])).abs() as f32;
            ((dr + dg + db) / 3.0, px)
        })
        .collect();
    devs.sort_by(|a, b| a.0.total_cmp(&b.0));

    let p50 = devs[n / 2].0;
    let p75 = devs[((n * 3) / 4).min(n - 1)].0;
    let blended_dev = 0.4 * p50 + 0.6 * p75;
    let uniformity = (1.0 - (blended_dev / 42.0)).clamp(0.0, 1.0);

    // Trim top 20% farthest outliers (stray ink strokes or bubble outline hits) for clean median RGB.
    let keep_n = ((n * 4) / 5).max(1);
    let mut tr: Vec<u8> = devs[..keep_n].iter().map(|(_, p)| p[0]).collect();
    let mut tg: Vec<u8> = devs[..keep_n].iter().map(|(_, p)| p[1]).collect();
    let mut tb: Vec<u8> = devs[..keep_n].iter().map(|(_, p)| p[2]).collect();
    tr.sort_unstable();
    tg.sort_unstable();
    tb.sort_unstable();
    let median_rgb = [tr[keep_n / 2], tg[keep_n / 2], tb[keep_n / 2]];

    Some(RingStats {
        median_rgb,
        uniformity,
        sample_count: n,
    })
}

fn rgb_to_hex(rgb: [u8; 3]) -> String {
    format!("#{:02X}{:02X}{:02X}", rgb[0], rgb[1], rgb[2])
}

fn parse_hex_rgb(hex: &str) -> Option<[u8; 3]> {
    let s = hex.trim().strip_prefix('#').unwrap_or(hex.trim());
    if s.len() != 6 || !s.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let r = u8::from_str_radix(&s[0..2], 16).ok()?;
    let g = u8::from_str_radix(&s[2..4], 16).ok()?;
    let b = u8::from_str_radix(&s[4..6], 16).ok()?;
    Some([r, g, b])
}

fn srgb_channel_to_linear(c: u8) -> f32 {
    let v = f32::from(c) / 255.0;
    if v <= 0.03928 {
        v / 12.92
    } else {
        ((v + 0.055) / 1.055).powf(2.4)
    }
}

fn relative_luminance(rgb: [u8; 3]) -> f32 {
    0.2126 * srgb_channel_to_linear(rgb[0])
        + 0.7152 * srgb_channel_to_linear(rgb[1])
        + 0.0722 * srgb_channel_to_linear(rgb[2])
}

fn wcag_contrast_ratio(a: [u8; 3], b: [u8; 3]) -> f32 {
    let la = relative_luminance(a);
    let lb = relative_luminance(b);
    let (hi, lo) = if la >= lb { (la, lb) } else { (lb, la) };
    (hi + 0.05) / (lo + 0.05)
}

fn high_contrast_text_hex(bg: [u8; 3]) -> &'static str {
    let luma = relative_luminance(bg);
    if luma < 0.32 { "#FAFAFA" } else { "#141414" }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgb;

    fn sample_bubble(kind: &str, box_2d: [u16; 4]) -> BubbleTranslation {
        BubbleTranslation {
            id: "b1".to_string(),
            box_2d,
            kind: kind.to_string(),
            direction: "vertical".to_string(),
            original: "テスト".to_string(),
            translated: "测试".to_string(),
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
    fn warm_paper_dialogue_bubble_samples_exact_edge_color_and_ellipse_shape() {
        let img = RgbImage::from_pixel(400, 600, Rgb([246, 239, 226]));
        let mut bubbles = vec![sample_bubble("dialogue", [200, 200, 450, 500])];

        refine_bubbles_visually(&img, &mut bubbles, true);

        let b = &bubbles[0];
        assert_eq!(b.bg_color, "#F6EFE2");
        assert_eq!(b.text_color, "#111111");
        assert_eq!(b.render_style.as_deref(), Some("soft_patch"));
        assert_eq!(b.patch_shape.as_deref(), Some("ellipse"));
        assert!(b.bg_uniformity.unwrap() > 0.95);
    }

    #[test]
    fn dark_bubble_flips_text_color_for_high_wcag_contrast() {
        let img = RgbImage::from_pixel(400, 600, Rgb([20, 22, 26]));
        let mut bubbles = vec![sample_bubble("thought", [150, 150, 400, 450])];

        refine_bubbles_visually(&img, &mut bubbles, true);

        let b = &bubbles[0];
        assert_eq!(b.bg_color, "#14161A");
        assert_eq!(b.text_color, "#FAFAFA");
        assert_eq!(b.render_style.as_deref(), Some("soft_patch"));
        assert_eq!(b.patch_shape.as_deref(), Some("ellipse"));
    }

    #[test]
    fn textured_sfx_switches_to_outlined_text_and_complex_sign_switches_to_floating_note() {
        let mut img = RgbImage::new(400, 600);
        for (x, y, px) in img.enumerate_pixels_mut() {
            // High-contrast screentone / artwork checkerboard pattern
            let dark = ((x / 4) + (y / 4)) % 2 == 0;
            *px = if dark {
                Rgb([36, 48, 72])
            } else {
                Rgb([232, 198, 148])
            };
        }

        let mut bubbles = vec![
            sample_bubble("sfx", [100, 100, 300, 500]),
            sample_bubble("sign", [500, 100, 700, 600]),
        ];

        refine_bubbles_visually(&img, &mut bubbles, true);

        assert_eq!(bubbles[0].render_style.as_deref(), Some("outlined_text"));
        assert_eq!(bubbles[0].patch_shape.as_deref(), Some("rounded_rect"));
        assert!(bubbles[0].bg_uniformity.unwrap() < 0.35);

        assert_eq!(bubbles[1].render_style.as_deref(), Some("floating_note"));
        assert_eq!(bubbles[1].patch_shape.as_deref(), Some("rounded_rect"));
        assert!(bubbles[1].bg_uniformity.unwrap() < 0.35);
    }

    #[test]
    fn keep_original_bubble_is_preserved_by_visual_refinement() {
        let img = RgbImage::from_pixel(300, 400, Rgb([250, 250, 250]));
        let mut b = sample_bubble("sign", [100, 100, 200, 400]);
        b.keep_original = true;
        let mut bubbles = vec![b];

        refine_bubbles_visually(&img, &mut bubbles, true);

        assert!(bubbles[0].keep_original);
        assert_eq!(bubbles[0].render_style.as_deref(), Some("keep_original"));
        assert_eq!(bubbles[0].prev_render_style.as_deref(), Some("soft_patch"));
    }
}
