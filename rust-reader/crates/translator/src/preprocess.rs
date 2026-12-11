//! Image preprocessing, high-resolution scaling, vertical webtoon strip tiling,
//! exact normalized coordinate inverse-mapping, and overlap-band deduplication.

use std::collections::HashSet;
use std::io::Cursor;

use anyhow::{Context, Result, bail};
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView, ImageReader, Rgb, RgbImage};

use crate::models::BubbleTranslation;

/// Vertical window height (in pixels) for slicing long webtoon strips.
pub const DEFAULT_STRIP_WINDOW_HEIGHT: u32 = 1400;
/// Vertical overlap (in pixels) between adjacent strip slices.
pub const DEFAULT_STRIP_OVERLAP: u32 = 180;
/// Cross-slice IoU threshold above which overlapping bubbles are deduplicated.
pub const OVERLAP_IOU_THRESHOLD: f32 = 0.45;
/// Same-slice IoU threshold above which duplicate VLM boxes are suppressed.
pub const SAME_SLICE_DUPLICATE_IOU_THRESHOLD: f32 = 0.85;
/// JPEG quality used when encoding preprocessed slices for VLM upload.
pub const JPEG_QUALITY: u8 = 88;
/// Safety ceiling against decompression bombs (150 megapixels).
pub const MAX_IMAGE_PIXELS: u64 = 150_000_000;
/// Safety ceiling on slice count per single image.
pub const MAX_STRIP_SLICES: usize = 48;

/// One encoded JPEG image slice ready for multimodal VLM inference.
#[derive(Debug, Clone)]
pub struct ImageSlice {
    pub index: usize,
    pub total_slices: usize,
    /// Vertical start pixel offset of this slice in the full logical image space.
    pub y_offset: u32,
    /// Height of this slice in the full logical image space.
    pub slice_height: u32,
    /// Width of the full logical image space.
    pub full_width: u32,
    /// Height of the full logical image space.
    pub full_height: u32,
    /// Encoded JPEG pixel width sent to the VLM.
    pub encoded_width: u32,
    /// Encoded JPEG pixel height sent to the VLM.
    pub encoded_height: u32,
    /// Encoded JPEG payload (Q=88).
    pub jpeg_bytes: Vec<u8>,
    /// True if produced by long-strip vertical slicing.
    pub is_strip_slice: bool,
}

/// Result of preprocessing a manga page image before calling a VLM provider.
#[derive(Debug, Clone)]
pub struct PreparedPage {
    pub orig_width: u32,
    pub orig_height: u32,
    pub is_strip: bool,
    pub slices: Vec<ImageSlice>,
    /// Working RGB image in the exact full-page coordinate space used for pixel border sampling.
    pub sampling_rgb: Option<RgbImage>,
}

/// Fast `< 1ms` pixel-level pre-filter detecting completely blank, solid-color,
/// or smooth single-tone transition pages/slices that contain zero text or
/// speech bubbles.
///
/// Uses a conservative dual threshold (both luminance standard deviation AND
/// high-contrast edge stroke density must be tiny) so even a single small
/// dialogue bubble on a plain background is NEVER skipped.
pub fn is_textless_uniform_region(rgb: &RgbImage, y_start: u32, height: u32) -> bool {
    let w = rgb.width();
    let h = rgb.height();
    // Only pre-filter full-sized manga pages/slices (>= 256px on both axes)
    // so tiny synthetic fixtures, icons, or tight panel crops are never skipped.
    if w < 256 || h < 256 || height < 256 || y_start >= h {
        return false;
    }
    let y_end = y_start.saturating_add(height).min(h);
    let span_h = y_end.saturating_sub(y_start);
    if span_h < 256 {
        return false;
    }

    let cols = 64u32.min(w);
    let rows = 64u32.min(span_h);
    let step_x = (w / cols).max(1);
    let step_y = (span_h / rows).max(1);

    let mut lums: Vec<f64> = Vec::with_capacity((cols * rows) as usize);
    let mut sum = 0.0f64;
    let mut strong_edges = 0u64;
    let mut comparisons = 0u64;

    let mut prev_row: Vec<f64> = Vec::with_capacity(cols as usize);
    let mut row_idx = 0usize;
    let mut y = y_start;
    while y < y_end && row_idx < rows as usize {
        let mut cur_row: Vec<f64> = Vec::with_capacity(cols as usize);
        let mut prev_x_lum: Option<f64> = None;
        let mut col_idx = 0usize;
        let mut x = 0u32;
        while x < w && col_idx < cols as usize {
            let p = rgb.get_pixel(x, y);
            let lum = 0.299 * f64::from(p[0]) + 0.587 * f64::from(p[1]) + 0.114 * f64::from(p[2]);
            sum += lum;
            lums.push(lum);
            if let Some(pl) = prev_x_lum {
                comparisons += 1;
                if (lum - pl).abs() > 28.0 {
                    strong_edges += 1;
                }
            }
            if let Some(&up_lum) = prev_row.get(col_idx) {
                comparisons += 1;
                if (lum - up_lum).abs() > 28.0 {
                    strong_edges += 1;
                }
            }
            prev_x_lum = Some(lum);
            cur_row.push(lum);
            x = x.saturating_add(step_x);
            col_idx += 1;
        }
        prev_row = cur_row;
        y = y.saturating_add(step_y);
        row_idx += 1;
    }

    if lums.is_empty() || comparisons == 0 {
        return false;
    }
    let mean = sum / (lums.len() as f64);
    let variance = lums
        .iter()
        .map(|v| {
            let d = v - mean;
            d * d
        })
        .sum::<f64>()
        / (lums.len() as f64);
    let stddev = variance.sqrt();
    let edge_ratio = (strong_edges as f64) / (comparisons as f64);

    stddev < 6.5 && edge_ratio < 0.002
}

pub fn is_textless_uniform_page(rgb: &RgbImage) -> bool {
    is_textless_uniform_region(rgb, 0, rgb.height())
}

/// Result of cropping and encoding a user-selected sub-region of a manga page.
#[derive(Debug, Clone)]
pub struct PreparedRegion {
    pub orig_width: u32,
    pub orig_height: u32,
    /// Actual crop rectangle in original image pixel coordinates `(x, y, w, h)`.
    pub crop_x: u32,
    pub crop_y: u32,
    pub crop_w: u32,
    pub crop_h: u32,
    /// Encoded JPEG bytes of the cropped region ready for VLM inference.
    pub jpeg_bytes: Vec<u8>,
    /// Working RGB image in full-page coordinate space for visual border color sampling.
    pub sampling_rgb: Option<RgbImage>,
}

/// Decodes a manga page, crops the normalized `box_2d = [ymin, xmin, ymax, xmax]` (`0..=1000`)
/// region with ~4% safety context padding (clamped to image bounds), scales if needed, and
/// encodes the cropped region as JPEG.
pub fn prepare_region_image(
    page_bytes: &[u8],
    box_2d: [u16; 4],
    max_image_edge: u32,
) -> Result<PreparedRegion> {
    if page_bytes.is_empty() {
        bail!("page image bytes are empty");
    }

    let (orig_w, orig_h) = ImageReader::new(Cursor::new(page_bytes))
        .with_guessed_format()
        .context("guess manga page image format")?
        .into_dimensions()
        .context("read manga page image dimensions")?;

    if orig_w == 0 || orig_h == 0 {
        bail!("manga page image has zero dimension ({orig_w}x{orig_h})");
    }
    let total_pixels = u64::from(orig_w) * u64::from(orig_h);
    if total_pixels > MAX_IMAGE_PIXELS {
        bail!(
            "manga page image is {orig_w}x{orig_h} ({total_pixels} px), exceeding {MAX_IMAGE_PIXELS} px safety limit"
        );
    }

    let [ymin, xmin, ymax, xmax] = box_2d;
    if ymax <= ymin || xmax <= xmin || ymax > 1000 || xmax > 1000 {
        bail!("invalid region box_2d: {box_2d:?}");
    }

    let decoded = ImageReader::new(Cursor::new(page_bytes))
        .with_guessed_format()
        .context("guess manga page image format")?
        .decode()
        .context("decode manga page image")?;

    let raw_x0 = (f64::from(xmin) / 1000.0) * f64::from(orig_w);
    let raw_y0 = (f64::from(ymin) / 1000.0) * f64::from(orig_h);
    let raw_x1 = (f64::from(xmax) / 1000.0) * f64::from(orig_w);
    let raw_y1 = (f64::from(ymax) / 1000.0) * f64::from(orig_h);

    // ~4% safety context padding around the selected box, clamped inside image bounds.
    let pad_x = ((raw_x1 - raw_x0) * 0.04).max(2.0);
    let pad_y = ((raw_y1 - raw_y0) * 0.04).max(2.0);

    let crop_x0 = (raw_x0 - pad_x).floor().clamp(0.0, f64::from(orig_w - 1)) as u32;
    let crop_y0 = (raw_y0 - pad_y).floor().clamp(0.0, f64::from(orig_h - 1)) as u32;
    let crop_x1 = (raw_x1 + pad_x)
        .ceil()
        .clamp(f64::from(crop_x0 + 1), f64::from(orig_w)) as u32;
    let crop_y1 = (raw_y1 + pad_y)
        .ceil()
        .clamp(f64::from(crop_y0 + 1), f64::from(orig_h)) as u32;

    let crop_w = (crop_x1 - crop_x0).max(1);
    let crop_h = (crop_y1 - crop_y0).max(1);

    let max_edge = if max_image_edge == 0 {
        1600
    } else {
        max_image_edge.clamp(512, 4096)
    };

    let cropped = decoded.crop_imm(crop_x0, crop_y0, crop_w, crop_h);
    let ready = if crop_w.max(crop_h) > max_edge {
        cropped.resize(max_edge, max_edge, FilterType::Lanczos3)
    } else {
        cropped
    };
    let jpeg_bytes = encode_jpeg(&ready, JPEG_QUALITY)?;

    let sampling_full = if orig_w.max(orig_h) > max_edge {
        decoded.resize(max_edge, max_edge, FilterType::Lanczos3)
    } else {
        decoded
    };
    let sampling_rgb = Some(to_rgb8_on_white(&sampling_full));

    Ok(PreparedRegion {
        orig_width: orig_w,
        orig_height: orig_h,
        crop_x: crop_x0,
        crop_y: crop_y0,
        crop_w,
        crop_h,
        jpeg_bytes,
        sampling_rgb,
    })
}

/// Maps a region-local normalized `box_2d = [ymin, xmin, ymax, xmax]` (`0..=1000`)
/// back onto the full image's `0..=1000` normalized coordinate system.
pub fn map_region_box_to_full(
    crop_x: u32,
    crop_y: u32,
    crop_w: u32,
    crop_h: u32,
    full_w: u32,
    full_h: u32,
    local_box: [u16; 4],
) -> [u16; 4] {
    if full_w == 0 || full_h == 0 || crop_w == 0 || crop_h == 0 {
        let [ymin, xmin, ymax, xmax] = local_box;
        let cy0 = ymin.min(1000);
        let cx0 = xmin.min(1000);
        return [cy0, cx0, ymax.min(1000).max(cy0), xmax.min(1000).max(cx0)];
    }

    let [ymin, xmin, ymax, xmax] = local_box;
    let px_ymin = f64::from(crop_y) + (f64::from(ymin.min(1000)) / 1000.0) * f64::from(crop_h);
    let px_xmin = f64::from(crop_x) + (f64::from(xmin.min(1000)) / 1000.0) * f64::from(crop_w);
    let px_ymax = f64::from(crop_y) + (f64::from(ymax.min(1000)) / 1000.0) * f64::from(crop_h);
    let px_xmax = f64::from(crop_x) + (f64::from(xmax.min(1000)) / 1000.0) * f64::from(crop_w);

    let full_ymin = ((px_ymin / f64::from(full_h)) * 1000.0)
        .round()
        .clamp(0.0, 1000.0) as u16;
    let full_xmin = ((px_xmin / f64::from(full_w)) * 1000.0)
        .round()
        .clamp(0.0, 1000.0) as u16;
    let full_ymax = ((px_ymax / f64::from(full_h)) * 1000.0)
        .round()
        .clamp(0.0, 1000.0)
        .max(f64::from(full_ymin)) as u16;
    let full_xmax = ((px_xmax / f64::from(full_w)) * 1000.0)
        .round()
        .clamp(0.0, 1000.0)
        .max(f64::from(full_xmin)) as u16;

    [full_ymin, full_xmin, full_ymax, full_xmax]
}

/// A bubble mapped to full-page `0..=1000` coordinates together with slice metadata
/// used to pick the sharpest, least-clipped candidate in overlap bands.
#[derive(Debug, Clone)]
pub struct SlicedBubble {
    pub bubble: BubbleTranslation,
    pub slice_index: usize,
    /// Original `0..=1000` coordinates inside the slice before mapping to full page.
    pub slice_local_box: [u16; 4],
    /// `0.0` at slice top/bottom border ..= `1.0` at exact vertical center of slice.
    pub slice_center_closeness: f32,
    /// True if the bubble touches an interior cut seam between slices.
    pub touches_interior_seam: bool,
}

/// Decodes, validates, scales, and (for tall vertical strips) slices a manga page.
pub fn prepare_page_images(
    page_bytes: &[u8],
    max_image_edge: u32,
    strip_aspect_threshold: f32,
) -> Result<PreparedPage> {
    if page_bytes.is_empty() {
        bail!("page image bytes are empty");
    }

    let (orig_w, orig_h) = ImageReader::new(Cursor::new(page_bytes))
        .with_guessed_format()
        .context("guess manga page image format")?
        .into_dimensions()
        .context("read manga page image dimensions")?;

    if orig_w == 0 || orig_h == 0 {
        bail!("manga page image has zero dimension ({orig_w}x{orig_h})");
    }
    let total_pixels = u64::from(orig_w) * u64::from(orig_h);
    if total_pixels > MAX_IMAGE_PIXELS {
        bail!(
            "manga page image is {orig_w}x{orig_h} ({total_pixels} px), exceeding {MAX_IMAGE_PIXELS} px safety limit"
        );
    }

    let decoded = ImageReader::new(Cursor::new(page_bytes))
        .with_guessed_format()
        .context("guess manga page image format")?
        .decode()
        .context("decode manga page image")?;

    let max_edge = if max_image_edge == 0 {
        1600
    } else {
        max_image_edge.clamp(512, 4096)
    };
    let aspect_threshold = if !strip_aspect_threshold.is_finite() || strip_aspect_threshold < 1.2 {
        2.4
    } else {
        strip_aspect_threshold
    };

    let aspect_ratio = orig_h as f32 / orig_w as f32;
    let is_strip = aspect_ratio > aspect_threshold && orig_h > DEFAULT_STRIP_WINDOW_HEIGHT;

    if !is_strip {
        let resized = if orig_w.max(orig_h) > max_edge {
            decoded.resize(max_edge, max_edge, FilterType::Lanczos3)
        } else {
            decoded
        };
        let (enc_w, enc_h) = resized.dimensions();
        let sampling_rgb = to_rgb8_on_white(&resized);
        let jpeg_bytes = encode_rgb_jpeg(&sampling_rgb, JPEG_QUALITY)?;
        let slice = ImageSlice {
            index: 0,
            total_slices: 1,
            y_offset: 0,
            slice_height: orig_h,
            full_width: orig_w,
            full_height: orig_h,
            encoded_width: enc_w,
            encoded_height: enc_h,
            jpeg_bytes,
            is_strip_slice: false,
        };
        return Ok(PreparedPage {
            orig_width: orig_w,
            orig_height: orig_h,
            is_strip: false,
            slices: vec![slice],
            sampling_rgb: Some(sampling_rgb),
        });
    }

    // Long vertical strip: keep width within max_edge while preserving aspect ratio.
    let working = if orig_w > max_edge {
        let scale = f64::from(max_edge) / f64::from(orig_w);
        let target_h = ((f64::from(orig_h) * scale).round() as u32).max(1);
        decoded.resize_exact(max_edge, target_h, FilterType::Lanczos3)
    } else {
        decoded
    };
    let sampling_rgb = to_rgb8_on_white(&working);
    let (full_w, full_h) = sampling_rgb.dimensions();

    let windows = compute_smart_strip_windows(
        &sampling_rgb,
        DEFAULT_STRIP_WINDOW_HEIGHT,
        DEFAULT_STRIP_OVERLAP,
    );
    let total_slices = windows.len();
    let mut slices = Vec::with_capacity(total_slices);

    for (index, (y_offset, slice_height)) in windows.into_iter().enumerate() {
        let cropped = working.crop_imm(0, y_offset, full_w, slice_height);
        let ready = if full_w.max(slice_height) > max_edge {
            cropped.resize(max_edge, max_edge, FilterType::Lanczos3)
        } else {
            cropped
        };
        let (enc_w, enc_h) = ready.dimensions();
        let jpeg_bytes = encode_jpeg(&ready, JPEG_QUALITY)?;
        slices.push(ImageSlice {
            index,
            total_slices,
            y_offset,
            slice_height,
            full_width: full_w,
            full_height: full_h,
            encoded_width: enc_w,
            encoded_height: enc_h,
            jpeg_bytes,
            is_strip_slice: true,
        });
    }

    Ok(PreparedPage {
        orig_width: orig_w,
        orig_height: orig_h,
        is_strip: true,
        slices,
        sampling_rgb: Some(sampling_rgb),
    })
}

/// Computes `(y_offset, slice_height)` windows covering `[0, full_height)` with overlap.
pub fn compute_strip_windows(
    full_height: u32,
    window_height: u32,
    overlap: u32,
) -> Vec<(u32, u32)> {
    if full_height == 0 {
        return Vec::new();
    }
    let mut win_h = window_height.max(256);
    let ov = overlap.min(win_h / 2);

    if full_height <= win_h {
        return vec![(0, full_height)];
    }

    // Ensure slice count stays within MAX_STRIP_SLICES for extreme webtoon canvases.
    let mut step = win_h.saturating_sub(ov).max(1);
    let est_slices = (full_height.saturating_sub(ov) + step - 1) / step;
    if est_slices as usize > MAX_STRIP_SLICES {
        let needed_step = ((full_height.saturating_sub(ov)) as usize + MAX_STRIP_SLICES - 1)
            / MAX_STRIP_SLICES;
        step = (needed_step as u32).max(1);
        win_h = step.saturating_add(ov);
    }

    let min_tail = (ov.saturating_mul(2)).min(win_h);
    let mut windows = Vec::new();
    let mut y: u32 = 0;

    while y < full_height {
        if y.saturating_add(win_h) >= full_height {
            let remaining = full_height - y;
            let (start_y, slice_h) = if remaining < min_tail && full_height > min_tail {
                let pulled = full_height - min_tail;
                (pulled, full_height - pulled)
            } else {
                (y, remaining)
            };
            // Avoid emitting an identical duplicate of the previous window.
            if windows
                .last()
                .map(|&(prev_y, prev_h)| prev_y == start_y && prev_h == slice_h)
                .unwrap_or(false)
            {
                break;
            }
            windows.push((start_y, slice_h));
            break;
        }
        windows.push((y, win_h));
        y = y.saturating_add(step);
    }

    windows
}

/// Computes content-aware `(y_offset, slice_height)` windows for long webtoon strips by
/// locating the lowest-energy horizontal gutter band near each target cut boundary.
///
/// On uniform canvases where all candidate rows tie at zero energy, tie-breaking prefers
/// the exact nominal target boundary so behavior remains deterministic.
pub fn compute_smart_strip_windows(
    img: &RgbImage,
    window_height: u32,
    overlap: u32,
) -> Vec<(u32, u32)> {
    let (full_w, full_h) = img.dimensions();
    if full_w == 0 || full_h == 0 {
        return Vec::new();
    }

    let mut win_h = window_height.max(256);
    let ov = overlap.min(win_h / 2);
    if full_h <= win_h {
        return vec![(0, full_h)];
    }

    // Ensure extreme canvases respect MAX_STRIP_SLICES.
    let mut step = win_h.saturating_sub(ov).max(1);
    let est_slices = (full_h.saturating_sub(ov) + step - 1) / step;
    if est_slices as usize > MAX_STRIP_SLICES {
        let needed_step =
            ((full_h.saturating_sub(ov)) as usize + MAX_STRIP_SLICES - 1) / MAX_STRIP_SLICES;
        step = (needed_step as u32).max(1);
        win_h = step.saturating_add(ov);
    }

    let energy = compute_row_energy_profile(img);
    let band_energy = smooth_energy_bands(&energy, 6);

    let min_tail = (ov.saturating_mul(2)).min(win_h);
    let search_back = 260u32.min(win_h / 3);
    let search_fwd = 160u32.min(win_h / 4);
    let min_advance = (ov + 128).min(win_h.saturating_sub(ov).max(128));

    let mut windows: Vec<(u32, u32)> = Vec::new();
    let mut y: u32 = 0;

    while y < full_h {
        if windows.len() + 1 >= MAX_STRIP_SLICES {
            windows.push((y, full_h - y));
            break;
        }

        let nominal_end = y.saturating_add(win_h);
        if nominal_end >= full_h {
            let remaining = full_h - y;
            let (start_y, slice_h) = if remaining < min_tail && full_h > min_tail {
                let pulled = full_h - min_tail;
                (pulled, full_h - pulled)
            } else {
                (y, remaining)
            };
            if windows
                .last()
                .map(|&(prev_y, prev_h)| prev_y == start_y && prev_h == slice_h)
                .unwrap_or(false)
            {
                break;
            }
            windows.push((start_y, slice_h));
            break;
        }

        // Keep enough budget for remaining slices so we never run out of MAX_STRIP_SLICES.
        let remaining_budget = MAX_STRIP_SLICES.saturating_sub(windows.len() + 1).max(1) as u32;
        let max_remaining_after_cut = remaining_budget.saturating_mul(step);
        let min_cut_for_budget = full_h.saturating_sub(max_remaining_after_cut);

        let search_lo = nominal_end
            .saturating_sub(search_back)
            .max(y.saturating_add(min_advance))
            .max(min_cut_for_budget);
        let search_hi = nominal_end
            .saturating_add(search_fwd)
            .min(full_h.saturating_sub(1));

        let cut_y = if search_lo < search_hi {
            let mut best_y = nominal_end.clamp(search_lo, search_hi);
            let mut best_cost = f32::INFINITY;
            for cand_y in search_lo..=search_hi {
                let dist = (cand_y as i64 - nominal_end as i64).abs() as f32;
                let cost = band_energy[cand_y as usize] + dist * 0.002;
                if cost < best_cost {
                    best_cost = cost;
                    best_y = cand_y;
                }
            }
            best_y
        } else {
            nominal_end
        };

        let slice_h = cut_y.saturating_sub(y).max(1);
        windows.push((y, slice_h));

        let next_y = cut_y.saturating_sub(ov);
        if next_y <= y {
            y = cut_y;
        } else {
            y = next_y;
        }
    }

    windows
}

fn compute_row_energy_profile(img: &RgbImage) -> Vec<f32> {
    let (w, h) = img.dimensions();
    let step_x = (w / 160).max(1);
    let mut energy = vec![0.0f32; h as usize];
    let mut prev_row_luma: Vec<f32> = Vec::new();

    for y in 0..h {
        let mut lumas = Vec::with_capacity(((w + step_x - 1) / step_x) as usize);
        let mut x = 0;
        while x < w {
            let [r, g, b] = img.get_pixel(x, y).0;
            let luma = 0.299 * f32::from(r) + 0.587 * f32::from(g) + 0.114 * f32::from(b);
            lumas.push(luma);
            x += step_x;
        }

        let n = lumas.len();
        if n == 0 {
            continue;
        }
        let mean = lumas.iter().sum::<f32>() / n as f32;
        let mad = lumas.iter().map(|&v| (v - mean).abs()).sum::<f32>() / n as f32;

        let h_grad = if n > 1 {
            lumas
                .windows(2)
                .map(|pair| (pair[1] - pair[0]).abs())
                .sum::<f32>()
                / (n - 1) as f32
        } else {
            0.0
        };

        let v_grad = if prev_row_luma.len() == n {
            lumas
                .iter()
                .zip(prev_row_luma.iter())
                .map(|(a, b)| (a - b).abs())
                .sum::<f32>()
                / n as f32
        } else {
            0.0
        };

        energy[y as usize] = h_grad * 1.4 + mad * 0.9 + v_grad * 0.4;
        prev_row_luma = lumas;
    }

    energy
}

fn smooth_energy_bands(energy: &[f32], half_window: usize) -> Vec<f32> {
    let n = energy.len();
    if n == 0 {
        return Vec::new();
    }
    let mut prefix = vec![0.0f64; n + 1];
    for (i, &val) in energy.iter().enumerate() {
        prefix[i + 1] = prefix[i] + f64::from(val);
    }
    let mut out = vec![0.0f32; n];
    for i in 0..n {
        let lo = i.saturating_sub(half_window);
        let hi = (i + half_window + 1).min(n);
        let sum = prefix[hi] - prefix[lo];
        out[i] = (sum / (hi - lo) as f64) as f32;
    }
    out
}

/// Maps a slice-local normalized `box_2d = [ymin, xmin, ymax, xmax]` (`0..=1000`)
/// back onto the full image's `0..=1000` normalized coordinate system.
pub fn map_slice_box_to_full(slice: &ImageSlice, box_2d: [u16; 4]) -> [u16; 4] {
    let [ymin, xmin, ymax, xmax] = box_2d;
    let clamped_xmin = xmin.min(1000);
    let clamped_xmax = xmax.min(1000).max(clamped_xmin);

    if !slice.is_strip_slice || slice.full_height == 0 || slice.slice_height == 0 {
        let clamped_ymin = ymin.min(1000);
        let clamped_ymax = ymax.min(1000).max(clamped_ymin);
        return [clamped_ymin, clamped_xmin, clamped_ymax, clamped_xmax];
    }

    let full_h = f64::from(slice.full_height);
    let slice_h = f64::from(slice.slice_height);
    let y_off = f64::from(slice.y_offset);

    let px_ymin = y_off + (f64::from(ymin.min(1000)) / 1000.0) * slice_h;
    let px_ymax = y_off + (f64::from(ymax.min(1000)) / 1000.0) * slice_h;

    let mut full_ymin = ((px_ymin / full_h) * 1000.0).round().clamp(0.0, 1000.0) as u16;
    let mut full_ymax = ((px_ymax / full_h) * 1000.0).round().clamp(0.0, 1000.0) as u16;

    if full_ymax <= full_ymin {
        if full_ymin < 1000 {
            full_ymax = full_ymin + 1;
        } else {
            full_ymin = full_ymax.saturating_sub(1);
        }
    }

    let mut out_xmin = clamped_xmin;
    let mut out_xmax = clamped_xmax;
    if out_xmax <= out_xmin {
        if out_xmin < 1000 {
            out_xmax = out_xmin + 1;
        } else {
            out_xmin = out_xmax.saturating_sub(1);
        }
    }

    [full_ymin, out_xmin, full_ymax, out_xmax]
}

/// Wraps a slice-local `BubbleTranslation` into a `SlicedBubble` with mapped full-page coordinates
/// and vertical center-closeness metadata for overlap deduplication.
pub fn make_sliced_bubble(slice: &ImageSlice, mut bubble: BubbleTranslation) -> SlicedBubble {
    let slice_local_box = bubble.box_2d;
    let center_y = (f32::from(slice_local_box[0]) + f32::from(slice_local_box[2])) * 0.5;
    let dist_from_center = (center_y - 500.0).abs() / 500.0;
    let slice_center_closeness = (1.0 - dist_from_center).clamp(0.0, 1.0);

    let touches_top_seam = slice.index > 0 && slice_local_box[0] <= 10;
    let touches_bottom_seam =
        slice.index + 1 < slice.total_slices && slice_local_box[2] >= 990;
    let touches_interior_seam = touches_top_seam || touches_bottom_seam;

    bubble.box_2d = map_slice_box_to_full(slice, slice_local_box);

    SlicedBubble {
        bubble,
        slice_index: slice.index,
        slice_local_box,
        slice_center_closeness,
        touches_interior_seam,
    }
}

/// Computes Intersection over Union (IoU) for two `[ymin, xmin, ymax, xmax]` boxes.
pub fn box_iou(a: [u16; 4], b: [u16; 4]) -> f32 {
    let inter = intersection_area(a, b);
    if inter <= 0.0 {
        return 0.0;
    }
    let area_a = box_area(a);
    let area_b = box_area(b);
    let union = area_a + area_b - inter;
    if union <= 0.0 {
        0.0
    } else {
        (inter / union).clamp(0.0, 1.0)
    }
}

/// Computes `intersection_area / min(area_a, area_b)` to detect seam-truncated fragments.
pub fn box_overlap_over_min(a: [u16; 4], b: [u16; 4]) -> f32 {
    let inter = intersection_area(a, b);
    if inter <= 0.0 {
        return 0.0;
    }
    let min_area = box_area(a).min(box_area(b));
    if min_area <= 0.0 {
        0.0
    } else {
        (inter / min_area).clamp(0.0, 1.0)
    }
}

fn box_area(b: [u16; 4]) -> f32 {
    let h = f32::from(b[2].saturating_sub(b[0]));
    let w = f32::from(b[3].saturating_sub(b[1]));
    h * w
}

fn intersection_area(a: [u16; 4], b: [u16; 4]) -> f32 {
    let y1 = a[0].max(b[0]);
    let x1 = a[1].max(b[1]);
    let y2 = a[2].min(b[2]);
    let x2 = a[3].min(b[3]);
    if y2 <= y1 || x2 <= x1 {
        return 0.0;
    }
    f32::from(y2 - y1) * f32::from(x2 - x1)
}

fn candidate_priority_score(c: &SlicedBubble) -> f32 {
    let conf = if c.bubble.confidence.is_finite() {
        c.bubble.confidence.clamp(0.0, 1.0)
    } else {
        0.5
    };
    let seam_penalty = if c.touches_interior_seam { 0.25 } else { 0.0 };
    conf * 0.65 + c.slice_center_closeness * 0.35 - seam_penalty
}

/// Deduplicates and merges bubbles produced across overlapping strip slices.
///
/// Prefers candidates with higher confidence and closer to their slice's vertical center
/// (and not clipped by an interior cut seam). Any cross-slice pair with IoU > 0.45
/// (or a seam-clipped fragment with > 0.80 containment inside a complete bubble) is merged.
pub fn deduplicate_slice_bubbles(candidates: Vec<SlicedBubble>) -> Vec<BubbleTranslation> {
    if candidates.is_empty() {
        return Vec::new();
    }

    let mut ranked: Vec<(usize, f32, SlicedBubble)> = candidates
        .into_iter()
        .enumerate()
        .map(|(orig_idx, c)| {
            let score = candidate_priority_score(&c);
            (orig_idx, score, c)
        })
        .collect();

    // Highest score first; deterministic tie-breakers.
    ranked.sort_by(|a, b| {
        b.1.total_cmp(&a.1)
            .then_with(|| b.2.bubble.confidence.total_cmp(&a.2.bubble.confidence))
            .then_with(|| {
                b.2.slice_center_closeness
                    .total_cmp(&a.2.slice_center_closeness)
            })
            .then_with(|| a.0.cmp(&b.0))
    });

    let mut kept: Vec<SlicedBubble> = Vec::with_capacity(ranked.len());
    for (_, _, cand) in ranked {
        let mut merged_into: Option<usize> = None;
        for (idx, existing) in kept.iter().enumerate() {
            let iou = box_iou(cand.bubble.box_2d, existing.bubble.box_2d);
            let is_dup = if cand.slice_index != existing.slice_index {
                iou > OVERLAP_IOU_THRESHOLD
                    || ((cand.touches_interior_seam || existing.touches_interior_seam)
                        && box_overlap_over_min(cand.bubble.box_2d, existing.bubble.box_2d) > 0.80)
            } else {
                iou > SAME_SLICE_DUPLICATE_IOU_THRESHOLD
            };
            if is_dup {
                merged_into = Some(idx);
                break;
            }
        }

        if let Some(idx) = merged_into {
            // Preserve helpful translator notes if the winning bubble lacked them.
            if kept[idx].bubble.notes.trim().is_empty() && !cand.bubble.notes.trim().is_empty() {
                kept[idx].bubble.notes = cand.bubble.notes;
            }
        } else {
            kept.push(cand);
        }
    }

    // Order top-to-bottom across the strip, then right-to-left for same-row vertical dialogue
    // or left-to-right otherwise.
    kept.sort_by(|a, b| {
        let dy = (i32::from(a.bubble.box_2d[0]) - i32::from(b.bubble.box_2d[0])).abs();
        if dy <= 12 {
            a.bubble.box_2d[1].cmp(&b.bubble.box_2d[1])
        } else {
            a.bubble.box_2d[0].cmp(&b.bubble.box_2d[0])
        }
    });

    let mut out: Vec<BubbleTranslation> = kept.into_iter().map(|c| c.bubble).collect();
    normalize_unique_bubble_ids(&mut out, true);
    out
}

/// Suppresses near-identical duplicate boxes (`IoU > 0.85`) on a single non-strip page
/// while preserving the VLM's natural reading order and unique bubble IDs.
pub fn deduplicate_single_page_bubbles(bubbles: Vec<BubbleTranslation>) -> Vec<BubbleTranslation> {
    if bubbles.len() <= 1 {
        let mut out = bubbles;
        normalize_unique_bubble_ids(&mut out, false);
        return out;
    }

    let mut kept: Vec<BubbleTranslation> = Vec::with_capacity(bubbles.len());
    for cand in bubbles {
        if let Some(pos) = kept.iter().position(|existing| {
            box_iou(cand.box_2d, existing.box_2d) > SAME_SLICE_DUPLICATE_IOU_THRESHOLD
        }) {
            if cand.confidence > kept[pos].confidence {
                kept[pos] = cand;
            }
        } else {
            kept.push(cand);
        }
    }
    normalize_unique_bubble_ids(&mut kept, false);
    kept
}

fn normalize_unique_bubble_ids(bubbles: &mut [BubbleTranslation], force_sequential: bool) {
    if force_sequential {
        for (i, b) in bubbles.iter_mut().enumerate() {
            b.id = format!("b{}", i + 1);
        }
        return;
    }
    let mut seen = HashSet::with_capacity(bubbles.len());
    for (i, b) in bubbles.iter_mut().enumerate() {
        let trimmed = b.id.trim().to_string();
        if trimmed.is_empty() || !seen.insert(trimmed.clone()) {
            let mut n = i + 1;
            let mut candidate = format!("b{n}");
            while !seen.insert(candidate.clone()) {
                n += 1;
                candidate = format!("b{n}");
            }
            b.id = candidate;
        } else {
            b.id = trimmed;
        }
    }
}

fn encode_jpeg(img: &DynamicImage, quality: u8) -> Result<Vec<u8>> {
    let rgb = to_rgb8_on_white(img);
    encode_rgb_jpeg(&rgb, quality)
}

fn encode_rgb_jpeg(rgb: &RgbImage, quality: u8) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, quality)
        .encode_image(&DynamicImage::ImageRgb8(rgb.clone()))
        .context("encode preprocessed manga slice to JPEG")?;
    Ok(out)
}

/// Converts any decoded image to RGB8, compositing alpha transparency over white paper.
fn to_rgb8_on_white(img: &DynamicImage) -> RgbImage {
    match img {
        DynamicImage::ImageRgb8(rgb) => rgb.clone(),
        DynamicImage::ImageLuma8(_) => img.to_rgb8(),
        _ => {
            let rgba = img.to_rgba8();
            let (w, h) = rgba.dimensions();
            let mut out = RgbImage::new(w, h);
            for (x, y, px) in rgba.enumerate_pixels() {
                let [r, g, b, a] = px.0;
                if a == 255 {
                    out.put_pixel(x, y, Rgb([r, g, b]));
                } else {
                    let af = f32::from(a) / 255.0;
                    let inv = 1.0 - af;
                    let rr = (f32::from(r) * af + 255.0 * inv).round().clamp(0.0, 255.0) as u8;
                    let gg = (f32::from(g) * af + 255.0 * inv).round().clamp(0.0, 255.0) as u8;
                    let bb = (f32::from(b) * af + 255.0 * inv).round().clamp(0.0, 255.0) as u8;
                    out.put_pixel(x, y, Rgb([rr, gg, bb]));
                }
            }
            out
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_png(width: u32, height: u32) -> Vec<u8> {
        let img = RgbImage::from_pixel(width, height, Rgb([245, 242, 236]));
        let mut buf = Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(img)
            .write_to(&mut buf, image::ImageFormat::Png)
            .unwrap();
        buf.into_inner()
    }

    fn dummy_bubble(id: &str, box_2d: [u16; 4], translated: &str, confidence: f32) -> BubbleTranslation {
        BubbleTranslation {
            id: id.to_string(),
            box_2d,
            kind: "dialogue".to_string(),
            direction: "vertical".to_string(),
            original: "orig".to_string(),
            translated: translated.to_string(),
            notes: String::new(),
            bg_color: "#FFFFFF".to_string(),
            text_color: "#111111".to_string(),
            confidence,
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
    fn regular_page_scales_down_to_max_edge() {
        let png = make_png(2400, 1600);
        let prepared = prepare_page_images(&png, 1600, 2.4).unwrap();
        assert!(!prepared.is_strip);
        assert_eq!(prepared.slices.len(), 1);
        let s = &prepared.slices[0];
        assert_eq!(s.encoded_width, 1600);
        assert!(s.encoded_height <= 1068 && s.encoded_height >= 1066);
        assert!(!s.jpeg_bytes.is_empty());
    }

    #[test]
    fn long_strip_slices_with_exact_overlap_and_maps_coordinates() {
        let png = make_png(400, 3200);
        let prepared = prepare_page_images(&png, 1600, 2.4).unwrap();
        assert!(prepared.is_strip);
        assert_eq!(prepared.slices.len(), 3);
        assert_eq!(prepared.slices[0].y_offset, 0);
        assert_eq!(prepared.slices[0].slice_height, 1400);
        assert_eq!(prepared.slices[1].y_offset, 1220);
        assert_eq!(prepared.slices[1].slice_height, 1400);
        assert_eq!(prepared.slices[2].y_offset, 2440);
        assert_eq!(prepared.slices[2].slice_height, 760);

        // Middle of slice 1: pixel y = 1220 + 0.5*1400 = 1920 -> 1920/3200*1000 = 600
        let mapped = map_slice_box_to_full(&prepared.slices[1], [500, 100, 600, 500]);
        assert_eq!(mapped, [600, 100, 644, 500]);
    }

    #[test]
    fn overlap_deduplication_prefers_centered_high_confidence_bubble() {
        let slice0 = ImageSlice {
            index: 0,
            total_slices: 2,
            y_offset: 0,
            slice_height: 1400,
            full_width: 400,
            full_height: 2620,
            encoded_width: 400,
            encoded_height: 1400,
            jpeg_bytes: Vec::new(),
            is_strip_slice: true,
        };
        let slice1 = ImageSlice {
            index: 1,
            total_slices: 2,
            y_offset: 1220,
            slice_height: 1400,
            full_width: 400,
            full_height: 2620,
            encoded_width: 400,
            encoded_height: 1400,
            jpeg_bytes: Vec::new(),
            is_strip_slice: true,
        };

        // Same real bubble at y=[1260..1360] in full image:
        // In slice 0: [900..971] (near bottom edge, lower confidence)
        // In slice 1: [29..100] (higher confidence, not clipped)
        let b0 = make_sliced_bubble(&slice0, dummy_bubble("b1", [900, 200, 995, 600], "边缘裁切版", 0.85));
        let b1 = make_sliced_bubble(&slice1, dummy_bubble("b1", [29, 200, 100, 600], "完整清晰版", 0.96));
        let b2 = make_sliced_bubble(&slice1, dummy_bubble("b2", [500, 150, 650, 550], "下半页对话", 0.95));

        assert!(box_iou(b0.bubble.box_2d, b1.bubble.box_2d) > OVERLAP_IOU_THRESHOLD);

        let merged = deduplicate_slice_bubbles(vec![b0, b1, b2]);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].translated, "完整清晰版");
        assert_eq!(merged[0].id, "b1");
        assert_eq!(merged[1].translated, "下半页对话");
        assert_eq!(merged[1].id, "b2");
    }

    #[test]
    fn smart_strip_windows_shifts_cut_into_clean_gutter_avoiding_bubble() {
        // 400x3000 strip with dense high-contrast "speech bubble text" across y=1320..1490
        // and a clean white gutter across y=1210..1290.
        let mut img = RgbImage::from_pixel(400, 3000, Rgb([250, 250, 250]));
        for y in 0..3000u32 {
            // Draw panel art everywhere EXCEPT the clean white gutter [1210..1290] and [2500..2580].
            let in_clean_gutter = (1210..=1290).contains(&y) || (2500..=2580).contains(&y);
            if !in_clean_gutter {
                for x in 30..370u32 {
                    let ink = ((x / 6) + (y / 8)) % 2 == 0;
                    img.put_pixel(
                        x,
                        y,
                        if ink { Rgb([20, 20, 20]) } else { Rgb([242, 242, 242]) },
                    );
                }
            }
        }

        let windows = compute_smart_strip_windows(&img, 1400, 180);
        assert!(windows.len() >= 2);
        let first_cut = windows[0].0 + windows[0].1;
        assert!(
            (1210..=1290).contains(&first_cut),
            "expected first cut inside clean gutter [1210..=1290], got {first_cut}"
        );
        // Full strip coverage check
        let last = windows.last().unwrap();
        assert_eq!(last.0 + last.1, 3000);
    }

    #[test]
    fn textless_uniform_prefilter_skips_blank_pages_and_keeps_inked_pages() {
        let blank_white = RgbImage::from_pixel(400, 600, Rgb([250, 248, 242]));
        assert!(is_textless_uniform_page(&blank_white));

        let blank_black = RgbImage::from_pixel(400, 600, Rgb([14, 14, 16]));
        assert!(is_textless_uniform_page(&blank_black));

        // Even a small speech bubble / ink block must NEVER be skipped
        let mut with_text = blank_white.clone();
        for y in 120..220 {
            for x in 100..220 {
                if (x + y) % 5 == 0 {
                    with_text.put_pixel(x, y, Rgb([18, 18, 18]));
                }
            }
        }
        assert!(!is_textless_uniform_page(&with_text));
    }
}
