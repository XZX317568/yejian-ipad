use std::fs::File;
use std::io::{Cursor, Read};

use anyhow::{Result, ensure};
use image::{ImageFormat, RgbImage};
use yejian_core::validate_page_image;

#[test]
fn downloadable_page_formats_decode_with_the_local_reader() -> Result<()> {
    for format in [ImageFormat::Jpeg, ImageFormat::WebP, ImageFormat::Png] {
        let mut out = Cursor::new(Vec::new());
        RgbImage::new(4, 8).write_to(&mut out, format)?;
        let bytes = out.into_inner();
        validate_page_image(&bytes)?;
        assert!(validate_page_image(&bytes[..16]).is_err());
    }
    Ok(())
}

// Recheck a new decoder against captured test volumes, without repeating a
// live download. Accept only explicitly supplied files. Never extract them.
#[test]
#[ignore = "requires YJ_CAPTURED_CBZ pointing to isolated test volumes"]
fn captured_downloads_still_decode() -> Result<()> {
    let files = std::env::var_os("YJ_CAPTURED_CBZ").expect("supply test files");
    let mut total = 0;
    for path in std::env::split_paths(&files) {
        ensure!(path.extension().is_some_and(|ext| ext == "cbz"));
        let mut zip = zip::ZipArchive::new(File::open(path)?)?;
        ensure!(!zip.is_empty());
        let mut formats = std::collections::BTreeMap::new();
        for i in 0..zip.len() {
            let mut bytes = Vec::new();
            zip.by_index(i)?
                .take(64 * 1024 * 1024 + 1)
                .read_to_end(&mut bytes)?;
            validate_page_image(&bytes)?;
            *formats
                .entry(image::guess_format(&bytes)?.to_mime_type())
                .or_insert(0) += 1;
            total += 1;
        }
        println!("decoded {formats:?}");
    }
    ensure!(total > 0);
    println!("all {total} captured pages decoded");
    Ok(())
}
