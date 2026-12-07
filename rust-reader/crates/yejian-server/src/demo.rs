//! Optional `--seed-demo` comic generator creating 3 original, clean CBZ volumes
//! (classic manga panels, vertical webtoon strip, and wide spread artbook)
//! for out-of-the-box evaluation and end-to-end verification.

use std::fs::File;
use std::io::{Cursor, Write};
use std::path::Path;

use anyhow::{Context, Result};
use image::{ImageFormat, Rgb, RgbImage};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use yejian_core::Library;

/// Seeds 3 demo CBZ volumes if the library currently has no visible books.
pub fn seed_demo_books_if_empty(library: &Library) -> Result<usize> {
    if !library.list_books("")?.is_empty() {
        return Ok(0);
    }

    let tmp_dir = library.root().join(".demo-seed-tmp");
    std::fs::create_dir_all(&tmp_dir)?;

    let mut imported = 0usize;
    let specs: &[(&str, &str, DemoStyle)] = &[
        ("海风驿站 Vol.01.cbz", "日漫连载", DemoStyle::MangaPanels),
        ("星轨漫游记 第1话.cbz", "条漫精选", DemoStyle::WebtoonStrip),
        ("静默书房手记.cbz", "短篇精选", DemoStyle::ArtbookSpread),
    ];

    for (filename, category, style) in specs {
        let cbz_path = tmp_dir.join(filename);
        build_demo_cbz(&cbz_path, *style)
            .with_context(|| format!("build demo cbz {filename}"))?;
        let book = library.import(&cbz_path)?;
        let _ = library.set_category(&book.id, category);
        let _ = std::fs::remove_file(&cbz_path);
        imported += 1;
    }

    let _ = std::fs::remove_dir_all(&tmp_dir);
    Ok(imported)
}

#[derive(Clone, Copy)]
enum DemoStyle {
    MangaPanels,
    WebtoonStrip,
    ArtbookSpread,
}

fn build_demo_cbz(path: &Path, style: DemoStyle) -> Result<()> {
    let file = File::create(path)?;
    let mut writer = ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

    match style {
        DemoStyle::MangaPanels => {
            for idx in 1..=6u32 {
                let img = render_manga_page(760, 1080, idx);
                let png = encode_png(&img)?;
                writer.start_file(format!("{idx:02}.png"), opts)?;
                writer.write_all(&png)?;
            }
        }
        DemoStyle::WebtoonStrip => {
            for idx in 1..=4u32 {
                let img = render_webtoon_page(680, 1920, idx);
                let png = encode_png(&img)?;
                writer.start_file(format!("{idx:02}.png"), opts)?;
                writer.write_all(&png)?;
            }
        }
        DemoStyle::ArtbookSpread => {
            for idx in 1..=5u32 {
                let (w, h) = if idx == 3 { (1520, 1080) } else { (760, 1080) };
                let img = render_artbook_page(w, h, idx);
                let png = encode_png(&img)?;
                writer.start_file(format!("{idx:02}.png"), opts)?;
                writer.write_all(&png)?;
            }
        }
    }

    writer.finish()?;
    Ok(())
}

fn encode_png(img: &RgbImage) -> Result<Vec<u8>> {
    let mut cur = Cursor::new(Vec::new());
    img.write_to(&mut cur, ImageFormat::Png)?;
    Ok(cur.into_inner())
}

fn render_manga_page(w: u32, h: u32, page: u32) -> RgbImage {
    let paper = Rgb([249, 246, 239]);
    let ink = Rgb([34, 34, 38]);
    let mut img = RgbImage::from_pixel(w, h, paper);

    // Outer page margin and classic 3-row manga panel layout.
    let m = 34u32;
    let gap = 18u32;
    let inner_w = w - m * 2;
    let top_h = (h - m * 2 - gap * 2) * 38 / 100;
    let mid_h = (h - m * 2 - gap * 2) * 30 / 100;
    let bot_h = h - m * 2 - gap * 2 - top_h - mid_h;

    let sky_tint = [
        Rgb([214, 228, 240]),
        Rgb([238, 225, 210]),
        Rgb([220, 232, 224]),
        Rgb([232, 224, 238]),
    ][(page as usize) % 4];

    // Panel 1 (top wide scenic panel with subtle gradient + horizon + sun/moon)
    fill_gradient(&mut img, m, m, inner_w, top_h, sky_tint, Rgb([246, 242, 235]));
    draw_circle(&mut img, m + inner_w * 3 / 4, m + top_h / 3, 46, Rgb([252, 244, 222]));
    draw_rect_border(&mut img, m, m, inner_w, top_h, 4, ink);
    // Speech bubble inside panel 1
    draw_bubble(&mut img, m + 115, m + 110, 82, 56, Rgb([255, 255, 255]), ink);

    // Panel 2 & 3 (middle split)
    let y2 = m + top_h + gap;
    let left_w = inner_w * 46 / 100;
    let right_w = inner_w - left_w - gap;
    fill_gradient(&mut img, m, y2, left_w, mid_h, Rgb([236, 234, 229]), Rgb([218, 216, 212]));
    draw_rect_border(&mut img, m, y2, left_w, mid_h, 4, ink);
    fill_gradient(
        &mut img,
        m + left_w + gap,
        y2,
        right_w,
        mid_h,
        Rgb([228, 234, 238]),
        Rgb([244, 241, 236]),
    );
    draw_rect_border(&mut img, m + left_w + gap, y2, right_w, mid_h, 4, ink);
    draw_bubble(
        &mut img,
        m + left_w + gap + right_w - 92,
        y2 + 95,
        66,
        74,
        Rgb([255, 255, 255]),
        ink,
    );

    // Panel 4 (bottom wide panel)
    let y3 = y2 + mid_h + gap;
    fill_gradient(&mut img, m, y3, inner_w, bot_h, Rgb([232, 228, 220]), Rgb([208, 215, 224]));
    draw_rect_border(&mut img, m, y3, inner_w, bot_h, 4, ink);
    draw_bubble(&mut img, m + inner_w / 2, y3 + bot_h / 2, 110, 62, Rgb([255, 255, 255]), ink);

    img
}

fn render_webtoon_page(w: u32, h: u32, page: u32) -> RgbImage {
    let mut img = RgbImage::from_pixel(w, h, Rgb([250, 249, 247]));
    let top_color = [
        Rgb([34, 52, 82]),
        Rgb([56, 44, 78]),
        Rgb([32, 68, 72]),
        Rgb([78, 56, 46]),
    ][(page as usize) % 4];
    let bot_color = Rgb([236, 228, 218]);

    fill_gradient(&mut img, 24, 40, w - 48, 760, top_color, bot_color);
    draw_circle(&mut img, w / 2, 290, 96, Rgb([250, 238, 214]));
    draw_bubble(&mut img, w - 165, 620, 108, 66, Rgb([255, 255, 255]), Rgb([36, 36, 42]));

    fill_gradient(
        &mut img,
        24,
        920,
        w - 48,
        880,
        Rgb([232, 236, 242]),
        Rgb([214, 222, 232]),
    );
    draw_rect_border(&mut img, 24, 920, w - 48, 880, 3, Rgb([48, 52, 60]));
    draw_bubble(&mut img, 185, 1340, 118, 74, Rgb([255, 255, 255]), Rgb([36, 36, 42]));
    img
}

fn render_artbook_page(w: u32, h: u32, page: u32) -> RgbImage {
    let mut img = RgbImage::from_pixel(w, h, Rgb([247, 243, 235]));
    let accent = [
        Rgb([178, 134, 104]),
        Rgb([112, 146, 142]),
        Rgb([124, 136, 168]),
        Rgb([164, 138, 122]),
        Rgb([132, 152, 126]),
    ][(page as usize) % 5];
    let m = 56u32;
    fill_gradient(&mut img, m, m, w - m * 2, h - m * 2, accent, Rgb([242, 237, 227]));
    draw_rect_border(&mut img, m, m, w - m * 2, h - m * 2, 3, Rgb([58, 52, 46]));
    draw_circle(&mut img, w / 2, h * 42 / 100, (w.min(h)) / 6, Rgb([250, 246, 238]));
    img
}

fn fill_gradient(img: &mut RgbImage, x0: u32, y0: u32, w: u32, h: u32, top: Rgb<u8>, bot: Rgb<u8>) {
    let max_x = (x0 + w).min(img.width());
    let max_y = (y0 + h).min(img.height());
    let denom = h.max(1) as f32;
    for y in y0..max_y {
        let t = (y - y0) as f32 / denom;
        let r = (top[0] as f32 * (1.0 - t) + bot[0] as f32 * t) as u8;
        let g = (top[1] as f32 * (1.0 - t) + bot[1] as f32 * t) as u8;
        let b = (top[2] as f32 * (1.0 - t) + bot[2] as f32 * t) as u8;
        let px = Rgb([r, g, b]);
        for x in x0..max_x {
            img.put_pixel(x, y, px);
        }
    }
}

fn draw_rect_border(img: &mut RgbImage, x0: u32, y0: u32, w: u32, h: u32, thick: u32, color: Rgb<u8>) {
    let max_x = (x0 + w).min(img.width());
    let max_y = (y0 + h).min(img.height());
    for y in y0..max_y {
        for x in x0..max_x {
            let edge = x < x0 + thick
                || x + thick >= max_x
                || y < y0 + thick
                || y + thick >= max_y;
            if edge {
                img.put_pixel(x, y, color);
            }
        }
    }
}

fn draw_circle(img: &mut RgbImage, cx: u32, cy: u32, radius: u32, color: Rgb<u8>) {
    let r2 = (radius as i64) * (radius as i64);
    let x0 = cx.saturating_sub(radius);
    let y0 = cy.saturating_sub(radius);
    let x1 = (cx + radius).min(img.width());
    let y1 = (cy + radius).min(img.height());
    for y in y0..y1 {
        let dy = y as i64 - cy as i64;
        for x in x0..x1 {
            let dx = x as i64 - cx as i64;
            if dx * dx + dy * dy <= r2 {
                img.put_pixel(x, y, color);
            }
        }
    }
}

fn draw_bubble(
    img: &mut RgbImage,
    cx: u32,
    cy: u32,
    rx: u32,
    ry: u32,
    fill: Rgb<u8>,
    border: Rgb<u8>,
) {
    let x0 = cx.saturating_sub(rx + 2);
    let y0 = cy.saturating_sub(ry + 2);
    let x1 = (cx + rx + 2).min(img.width());
    let y1 = (cy + ry + 2).min(img.height());
    let rxf = rx.max(1) as f32;
    let ryf = ry.max(1) as f32;
    for y in y0..y1 {
        let ny = (y as f32 - cy as f32) / ryf;
        for x in x0..x1 {
            let nx = (x as f32 - cx as f32) / rxf;
            let d = nx * nx + ny * ny;
            if d <= 0.88 {
                img.put_pixel(x, y, fill);
            } else if d <= 1.0 {
                img.put_pixel(x, y, border);
            }
        }
    }
}
