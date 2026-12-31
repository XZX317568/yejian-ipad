//! Exercise the same adapter calls as the reader. A list of sections is never proof.
use std::io::Cursor;
use std::time::{Duration, Instant};
use base64::Engine as _;
use image::{ImageReader, Limits};
use serde_json::{Value, json};
use crate::unified::{SourceDiagnosis, UnifiedPage, UnifiedSourceHub};

#[derive(Default)]
pub(super) struct Target {
    manga: Option<String>,
    chapter: Option<String>,
}

fn ms(start: Instant) -> u64 { start.elapsed().as_millis().max(1) as u64 }

fn decode(bytes: &[u8]) -> Result<(u32, u32), &'static str> {
    if bytes.len() > 16 * 1024 * 1024 { return Err("too_large"); }
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format().map_err(|_| "image")?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(32768);
    limits.max_alloc = Some(64 * 1024 * 1024);
    reader.limits(limits);
    let img = reader.decode().map_err(|_| "image")?;
    if img.width() < 16 || img.height() < 16 { return Err("placeholder"); }
    Ok((img.width(),img.height()))
}

fn image(hub: &UnifiedSourceHub, id: &str, page: &UnifiedPage) -> Result<(u32,u32),String> {
    let bytes = if let Some(encoded) = page.base64_data.as_deref().filter(|v| !v.is_empty()) {
        if encoded.len() > 23 * 1024 * 1024 { return Err("too_large".into()); }
        let data = encoded.split_once(";base64,").map_or(encoded,|(_,b)| b);
        base64::engine::general_purpose::STANDARD.decode(data).map_err(|_| "image")?
    } else if let Some(url) = page.url.as_deref().filter(|v| !v.is_empty()) {
        hub.fetch_page_image(id,url,&page.headers).map_err(diagnose)?.0
    } else { return Err("no_image".into()); };
    decode(&bytes).map_err(str::to_owned)
}

fn diagnose(err: anyhow::Error) -> String {
    // Neither raw errors nor signed URLs should end up in the status UI.
    SourceDiagnosis::from_anyhow(&err).kind
}

pub(super) fn check(hub: &UnifiedSourceHub,id: &str, query: Option<&str>,target: &mut Target) -> Value {
    let start = Instant::now();
    let mut row = json!({"pages_ok":0,"ok":false,"route_used":null,"timings":{},
        "first_page_ms":null,"stage":"browse","health":"degraded"});
    let mut stage = "browse";
    let result = (|| -> Result<(),String> {
        macro_rules! measure {
            ($stage:expr,$call:expr) => {{
                stage = $stage;
                if start.elapsed() > Duration::from_secs(35) {return Err("timeout".into());}
                let before = Instant::now();
                let res = $call;
                row["timings"][stage] = json!(ms(before));
                res?
            }};
        }
        let page = measure!(if query.is_some() {"search"} else {"browse"},hub.browse(id,query,None,Value::Null,1).map_err(diagnose));
        row["entries_count"] = json!(page.entries.len());
        let book = page.entries.iter().find(|m| !m.key.trim().is_empty() && target.manga.as_ref().is_none_or(|k| *k == m.key))
            .ok_or(if target.manga.is_some() {"different_sample"} else {"empty"})?;
        target.manga = Some(book.key.clone());
        let detail = measure!("details",hub.get_manga_details(id,&book.key).map_err(diagnose));
        if detail.title.trim().is_empty() { return Err("empty_details".into()); }
        let chapters = measure!("chapters",hub.get_chapters(id,&book.key).map_err(diagnose));
        row["chapter_count"] = json!(chapters.len());
        row["latest_at"] = json!(chapters.iter().filter_map(|ch|ch.date_uploaded).max());
        let ch = chapters.iter().find(|c| !c.key.trim().is_empty() && target.chapter.as_ref().is_none_or(|k| *k == c.key))
            .ok_or(if target.chapter.is_some() {"different_sample"} else {"no_chapters"})?;
        target.chapter = Some(ch.key.clone());
        let pages = measure!("pages",hub.get_pages(id,&book.key,&ch.key).map_err(diagnose));
        if pages.is_empty() { return Err("no_pages".into()); }
        row["page_count"] = json!(pages.len());
        for (i,page) in pages.iter().take(2).enumerate() {
            let (width,height) = measure!(if i == 0 {"first_page"} else {"next_page"},image(hub,id,page));
            if i == 0 {
                row["width"] = json!(width);
                row["height"] = json!(height);
                row["first_page_ms"] = json!(ms(start));
            }
            row["pages_ok"] = json!(i+1);
        }
        Ok(())
    })();
    row["latency_ms"] = json!(ms(start));
    row["stage"] = json!(stage);
    match result {
        Ok(()) => {
            row["status"] = json!("readable");
            row["ok"] = json!(true);
            row["health"] = json!("healthy");
        }
        Err(kind) => {
            let unknown = matches!(kind.as_str(),"empty"|"different_sample"|"no_chapters"|"no_pages");
            row["status"] = json!(if unknown { "unverified" } else { "failed" });
            row["failed_stage"] = json!(stage);
            row["error_kind"] = json!(kind);
        }
    }
    row
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ignores_html_pixels_and_truncated_images() {
        assert!(decode(b"<html>OK</html>").is_err());
        for (width,height,valid) in [(1,1,false),(160,240,true)] {
            let img=image::RgbImage::new(width,height);
            let mut b=Cursor::new(Vec::new());
            img.write_to(&mut b,image::ImageFormat::Png).unwrap();
            assert_eq!(decode(b.get_ref()).is_ok(),valid);
            assert!(decode(&b.get_ref()[..32]).is_err());
        }
    }
}
