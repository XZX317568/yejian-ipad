//! Optional native ZIP attachment. This is a portable reading model, not a
//! database dump. Preview and restore share the same validation and merge plan.
mod merge;
mod model;
mod privacy;
pub(crate) use privacy::exclusions;
#[cfg(test)]
mod tests;

use crate::extra_db::ExtraDb;
use anyhow::{Result, ensure};
use model::Reading;
use serde::Serialize;
use std::{fs::File, io::Read, path::Path};
use yejian_core::{BackupReport, Library};
use zip::ZipArchive;

const ENTRY: &str = "folio/reading-v1.json";
const MAX_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Default, Debug, Serialize, PartialEq)]
pub(crate) struct Counts {
    works: usize,
    chapters: usize,
    editions: usize,
    anchors: usize,
    follows: usize,
    pub(crate) skipped: usize,
    unchanged: usize,
    conflicts: usize,
}

pub(crate) fn read_limited(reader: impl Read, limit: u64) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader.take(limit + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= limit, "备份元数据超过大小限制");
    Ok(bytes)
}

pub(crate) fn load(path: &Path) -> Result<Option<Reading>> {
    let mut file = File::open(path)?;
    let mut magic = [0; 2];
    if file.read(&mut magic)? != 2 || &magic != b"PK" {
        return Ok(None);
    }
    let mut zip = ZipArchive::new(file)?;
    ensure!(zip.len() <= 100_000, "备份条目过多");
    ensure!(
        !zip.file_names()
            .any(|s| s.starts_with("folio/reading-") && s != ENTRY),
        "阅读备份版本过新，请先升级页间"
    );
    if zip.index_for_name(ENTRY).is_none() {
        return Ok(None);
    }
    ensure!(
        zip.index_for_name("manifest.json").is_some(),
        "阅读备份缺少原生书库清单"
    );
    let entry = zip.by_name(ENTRY)?;
    ensure!(entry.size() <= MAX_BYTES, "阅读记录过大");
    let bytes = read_limited(entry, MAX_BYTES)?;
    // Don't include data from the backup (including unknown fields) in errors.
    let reading: Reading =
        serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!("阅读记录格式无效"))?;
    reading.validate()?;
    Ok(Some(reading))
}

pub(crate) fn export(
    lib: &Library,
    db: &ExtraDb,
    path: &Path,
    include: bool,
    excluded: Vec<String>,
) -> Result<(BackupReport, Option<Counts>)> {
    let links = lib.list_all_chapter_links()?;
    let (private, reading) = {
        let mut connection = db.lock_conn()?;
        let tx = connection.transaction()?;
        let mut hidden = excluded;
        hidden.extend(crate::vault::protected_ids(&tx)?);
        let private = privacy::exclusions(&tx, &links, hidden)?;
        let reading = include.then(|| Reading::snapshot(&tx)).transpose()?;
        tx.commit()?;
        (private, reading)
    };
    let (bytes, counts) = if let Some(mut reading) = reading {
        // Avoid keeping either database locked while compressing user archives.
        let counts = reading.filter(&private);
        reading.validate()?;
        let bytes = serde_json::to_vec(&reading)?;
        ensure!(bytes.len() as u64 <= MAX_BYTES, "阅读记录过大，未写入备份");
        (Some(bytes), Some(counts))
    } else {
        (None, None)
    };
    let report = lib.export_portable_backup(path, &private, bytes.as_deref(), privacy::safe)?;
    Ok((report, counts))
}
