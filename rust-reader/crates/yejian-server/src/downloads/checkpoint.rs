//! Resumable bytes are useful only if both the transfer and the current page
//! agree. The proof is task-local; neither headers, URLs nor WASM state go to disk.
use super::{image_ext_for_bytes, validate_page_bytes};
use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

type Stamp = [u8; 32];

pub(super) struct SavedPage {
    pub index: usize,
    pub path: PathBuf,
    scope: Stamp,
    seal: Stamp,
}

pub(super) struct DecodedPage(Vec<u8>);

impl DecodedPage {
    pub(super) fn new(bytes: Vec<u8>) -> Result<Self> {
        validate_page_bytes(&bytes)?;
        Ok(Self(bytes))
    }
}

fn seal(scope: Stamp, bytes: &[u8]) -> Stamp {
    Sha256::new()
        // Old receipts without a decode check cannot certify a page.
        .chain_update(b"decoded-page-v1\0")
        .chain_update(scope)
        .chain_update(bytes)
        .finalize()
        .into()
}

fn publish(path: &Path, bytes: &[u8]) -> Result<()> {
    let part = path.with_extension("part");
    fs::write(&part, bytes)?;
    fs::rename(part, path)?;
    Ok(())
}

impl SavedPage {
    pub fn save(dir: &Path, index: usize, scope: Stamp, page: &DecodedPage) -> Result<Self> {
        let bytes = &page.0;
        let ext = image_ext_for_bytes(bytes);
        let path = dir.join(format!("page_{index:05}.{ext}"));
        let seal = seal(scope, bytes);
        // Publish the proof last. If interrupted between renames, no stale
        // proof can match a different image or a different manifest entry.
        publish(&path, bytes).context("保存下载页失败")?;
        publish(&path.with_extension("ok"), &seal).context("保存续传校验记录失败")?;
        Ok(Self {
            index,
            path,
            scope,
            seal,
        })
    }

    pub fn load(dir: &Path, index: usize, scope: Stamp) -> Option<Self> {
        let base = dir.join(format!("page_{index:05}.ok"));
        let proof: Stamp = fs::read(&base).ok()?.try_into().ok()?;
        for ext in ["jpg", "png", "webp"] {
            let path = base.with_extension(ext);
            let Ok(bytes) = fs::read(&path) else { continue };
            if seal(scope, &bytes) == proof && image_ext_for_bytes(&bytes) == ext {
                return Some(Self {
                    index,
                    path,
                    scope,
                    seal: proof,
                });
            }
        }
        // Unsealed legacy files, truncated files and changed inputs are misses.
        None
    }

    pub fn read(&self) -> Result<Vec<u8>> {
        let bytes = fs::read(&self.path)?;
        ensure!(
            seal(self.scope, &bytes) == self.seal,
            "第 {} 页校验失败，请重试",
            self.index + 1
        );
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_current_complete_bytes_survive_restart() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path();
        let mut out = std::io::Cursor::new(vec![]);
        image::RgbImage::new(2, 3).write_to(&mut out, image::ImageFormat::Png)?;
        let bytes = out.into_inner();
        let stamp = [1; 32];
        assert!(validate_page_bytes(&bytes[..32]).is_err());
        let no_pixels = [&bytes[..33], &bytes[bytes.len() - 12..]].concat();
        assert!(DecodedPage::new(no_pixels).is_err());
        let decoded = DecodedPage::new(bytes.clone())?;
        // Legacy and interrupted writes have no matching proof.
        fs::write(path.join("page_00001.png"), &bytes)?;
        assert!(SavedPage::load(path, 1, stamp).is_none());
        let saved = SavedPage::save(path, 1, stamp, &decoded)?;
        assert_eq!(SavedPage::load(path, 1, stamp).unwrap().read()?, bytes);
        assert!(SavedPage::load(path, 1, [2; 32]).is_none());
        fs::write(&saved.path, &bytes[..32])?;
        assert!(SavedPage::load(path, 1, stamp).is_none());
        assert!(saved.read().is_err());
        let mut changed = bytes.clone();
        changed[26] ^= 1;
        fs::write(&saved.path, &changed)?;
        assert!(SavedPage::load(path, 1, stamp).is_none());
        SavedPage::save(path, 1, stamp, &decoded)?;
        assert_eq!(SavedPage::load(path, 1, stamp).unwrap().read()?, bytes);
        Ok(())
    }
}
