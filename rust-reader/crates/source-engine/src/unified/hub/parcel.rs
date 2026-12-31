//! A ZIP URL denotes a container, not an image. A slot belongs to exactly one
//! chapter result, even when two different results use the same URL.
use super::*;
use crate::wasm::models::AidokuResponse;
use sha2::{Digest, Sha256};
use std::io::{Cursor, Read};
use std::sync::Weak;
use zip::ZipArchive;

const CACHE_BYTES: usize = 64 * 1024 * 1024;
const MAX_PAGE: u64 = 32 * 1024 * 1024;
const MAX_ENTRIES: usize = 4096;

#[derive(Default)]
pub(super) struct Cache {
    entries: VecDeque<Arc<Bundle>>,
    used: usize,
}

impl Cache {
    pub(super) fn retain(&mut self, bundle: Arc<Bundle>) {
        while self.used + bundle.size > CACHE_BYTES || self.entries.len() >= 4 {
            let Some(old) = self.entries.pop_front() else {
                break;
            };
            self.used -= old.size;
        }
        self.used += bundle.size;
        self.entries.push_back(bundle);
    }
}

#[derive(Default)]
pub(super) struct Slot(Mutex<Transfer>);

// A page list outlives its cache entry. Bind every re-fetch to the same
// bytes or pages from two incomplete editions could form a "complete" book.
#[derive(Default)]
struct Transfer {
    cached: Weak<Bundle>,
    version: Option<[u8; 32]>,
}

type Metadata = Option<AidokuResponse>;

pub(super) struct Bundle {
    zip: Mutex<ZipArchive<Cursor<Vec<u8>>>>,
    meta: Metadata,
    size: usize,
}

fn invalid() -> anyhow::Error {
    SourceDiagnosis::broken("无法读取漫画压缩包，请重新加载章节").into()
}

pub(super) fn valid_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 4096
        && !path.contains(['\\', ':', '\0'])
        && path
            .split('/')
            .all(|s| !s.is_empty() && !matches!(s, "." | ".."))
}

impl Slot {
    pub(super) fn read(
        &self,
        path: &str,
        load: impl FnOnce() -> Result<(Vec<u8>, Metadata)>,
        retain: impl FnOnce(Arc<Bundle>),
    ) -> Result<(Vec<u8>, Metadata)> {
        // Serialize only requests for this particular archive. Never hold
        // the page table lock over network I/O, inflation or a WASM call.
        let mut transfer = self.0.lock();
        let bundle = if let Some(bundle) = transfer.cached.upgrade() {
            bundle
        } else {
            let (bytes, meta) = load()?;
            let size = bytes.len();
            if size > CACHE_BYTES {
                return Err(invalid());
            }
            let version: [u8; 32] = Sha256::digest(&bytes).into();
            if transfer.version.is_some_and(|v| v != version) {
                return Err(SourceDiagnosis::broken("漫画压缩包已更新，请重新加载章节").into());
            }
            let zip = ZipArchive::new(Cursor::new(bytes)).map_err(|_| invalid())?;
            if zip.len() > MAX_ENTRIES {
                return Err(invalid());
            }
            let bundle = Arc::new(Bundle {
                zip: Mutex::new(zip),
                meta,
                size,
            });
            transfer.version = Some(version);
            transfer.cached = Arc::downgrade(&bundle);
            retain(bundle.clone());
            bundle
        };
        drop(transfer);
        let bytes = bundle.member(path)?;
        Ok((bytes, bundle.meta.clone()))
    }
}

impl Bundle {
    fn member(&self, path: &str) -> Result<Vec<u8>> {
        if !valid_path(path) {
            return Err(invalid());
        }
        let mut zip = self.zip.lock();
        let file = zip
            .by_name(path)
            .map_err(|_| SourceDiagnosis::broken("漫画压缩包中没有这一页，或该页无法读取"))?;
        if file.name() != path
            || !file.is_file()
            || file.is_symlink()
            || file.encrypted()
            || file.size() == 0
            || file.size() > MAX_PAGE
        {
            return Err(invalid());
        }
        let expected = file.size();
        let mut bytes = Vec::new();
        file.take(MAX_PAGE + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| invalid())?;
        drop(zip);
        if bytes.len() as u64 != expected {
            return Err(invalid());
        }
        let mut reader = image::ImageReader::new(Cursor::new(&bytes))
            .with_guessed_format()
            .map_err(|_| invalid())?;
        // A recognizable header alone must not turn truncated art into a
        // successful offline page. Keep the original bytes, not a re-encode.
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(32768);
        limits.max_image_height = Some(32768);
        limits.max_alloc = Some(96 * 1024 * 1024);
        reader.limits(limits);
        reader
            .decode()
            .map_err(|_| SourceDiagnosis::broken("压缩包内页损坏、过大或格式不支持"))?;
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

    fn image_bytes(channel: u8) -> Vec<u8> {
        let img = image::RgbImage::from_pixel(32, 64, image::Rgb([10, channel, 220]));
        let mut data = Cursor::new(Vec::new());
        img.write_to(&mut data, image::ImageFormat::Png).unwrap();
        data.into_inner()
    }

    fn archive() -> Vec<u8> {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        let opt = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (name, bytes) in [
            ("夜/01.png", image_bytes(6)),
            ("昼/01.png", image_bytes(255)),
            ("bad.png", image_bytes(14)[..41].to_vec()),
            ("html.png", b"not an image".to_vec()),
        ] {
            writer.start_file(name, opt).unwrap();
            writer.write_all(&bytes).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }
    #[test]
    fn exact_utf8_paths_ignore_archive_order_and_reject_incomplete_art() {
        let slot = Slot::default();
        let mut cache = Cache::default();
        let bytes = slot
            .read("昼/01.png", || Ok((archive(), None)), |b| cache.retain(b))
            .unwrap()
            .0;
        assert_eq!(bytes, image_bytes(255));
        let read = |path| slot.read(path, || panic!("unexpected reload"), |_| unreachable!());
        assert_eq!(read("夜/01.png").unwrap().0, image_bytes(6));
        for bad in [
            "",
            "01.png",
            "/夜/01.png",
            "昼/../夜/01.png",
            "夜//01.png",
            "夜/01.PNG",
            "html.png",
            "bad.png",
            "C:/01.png",
            "夜\\01.png",
        ] {
            assert!(read(bad).is_err());
        }
    }
    #[test]
    fn invalid_zip_retries_and_byte_cache_releases_evicted_chapters() {
        let slot = Slot::default();
        let mut cache = Cache::default();
        assert!(
            slot.read("昼/01.png", || Ok((vec![0; 512], None)), |_| unreachable!())
                .is_err()
        );
        slot.read("昼/01.png", || Ok((archive(), None)), |b| cache.retain(b))
            .unwrap();
        let size = cache.used;
        for _ in 0..4 {
            Slot::default()
                .read("昼/01.png", || Ok((archive(), None)), |b| cache.retain(b))
                .unwrap();
        }
        assert_eq!(cache.used, 4 * size);
        assert!(slot.0.lock().cached.upgrade().is_none());
        let mut replacement = ZipWriter::new(Cursor::new(Vec::new()));
        replacement
            .start_file("夜/01.png", SimpleFileOptions::default())
            .unwrap();
        replacement.write_all(&image_bytes(21)).unwrap();
        let updated = replacement.finish().unwrap().into_inner();
        let reload = |data| slot.read("夜/01.png", || Ok((data, None)), |_| {});
        assert!(reload(updated).is_err());
        assert_eq!(reload(archive()).unwrap().0, image_bytes(6));
    }
}
