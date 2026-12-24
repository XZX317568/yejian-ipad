use anyhow::{Context, Result, ensure};
use std::{
    collections::BTreeMap,
    fs::File,
    io::{self, Cursor, Read, Write},
    path::{Path, PathBuf},
};
use zip::{CompressionMethod, ZipArchive};

const MAX_DB: u64 = 32 * 1024 * 1024;
const MAX_INPUT: usize = 96 * 1024 * 1024;

pub(super) struct Snapshot {
    pub favorites: Option<PathBuf>,
    pub history: Option<PathBuf>,
    pub app: Option<super::settings::AppData>,
    pub sources: BTreeMap<i64, String>,
}

pub(super) fn extract(data: &[u8], scratch: &Path) -> Result<Snapshot> {
    // Bound the directory before ZipArchive allocates its index. The app writes
    // single-disk ZIPs without comments. Reject ZIP64 and ambiguous directories.
    ensure!(
        data.len() <= MAX_INPUT && data.starts_with(b"PK\x03\x04"),
        "Venera: expected application ZIP"
    );
    let end = &data[data.len().saturating_sub(22)..];
    ensure!(
        end.len() == 22 && end.starts_with(b"PK\x05\x06\0\0\0\0") && end[20..] == [0, 0],
        "Venera: invalid ZIP footer"
    );
    let count = usize::from(u16::from_le_bytes([end[10], end[11]]));
    let directory = u32::from_le_bytes(end[12..16].try_into()?) as usize;
    let offset = u32::from_le_bytes(end[16..20].try_into()?) as usize;
    ensure!(
        (1..=2048).contains(&count)
            && end[8..10] == end[10..12]
            && directory <= 2 * 1024 * 1024
            && offset.checked_add(directory) == Some(data.len() - 22),
        "Venera: invalid ZIP directory"
    );
    let mut zip = ZipArchive::new(Cursor::new(data))?;
    ensure!(
        zip.len() == count && zip.offset() == 0 && zip.central_directory_start() == offset as u64,
        "Venera: ambiguous ZIP entries"
    );

    // source_data_journal.dart: $key.data. parser.dart createAndParse:
    // <filename>.js, or <stem>(0).js etc. A script name is only a candidate
    // until its hash matches a DB type. Never open a script or .data member.
    let mut sources = BTreeMap::new();
    for name in zip.file_names() {
        let Some(file) = name.strip_prefix("comic_source/") else {
            continue;
        };
        if let Some(key) = file.strip_suffix(".data") {
            add_source(&mut sources, key);
        } else if let Some(stem) = file.strip_suffix(".js") {
            let key = stem
                .strip_suffix(')')
                .and_then(|s| s.rsplit_once('('))
                .filter(|(_, n)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
                .map_or(stem, |(key, _)| key);
            add_source(&mut sources, key);
        }
    }
    let app = app_data(&mut zip, data).ok();
    let favorites = database(&mut zip, data, scratch, "local_favorite.db")?;
    let history = database(&mut zip, data, scratch, "history.db")?;
    ensure!(
        favorites.is_some() || history.is_some(),
        "Venera: missing databases"
    );
    Ok(Snapshot {
        favorites,
        history,
        sources,
        app,
    })
}

fn member_size(
    zip: &mut ZipArchive<Cursor<&[u8]>>,
    data: &[u8],
    name: &str,
    index: usize,
    range: std::ops::RangeInclusive<u64>,
) -> Result<u64> {
    let central = zip.central_directory_start();
    let raw = zip.by_index_raw(index)?;
    let size = raw.size();
    ensure!(
        raw.is_file()
            && !raw.encrypted()
            && matches!(
                raw.compression(),
                CompressionMethod::Stored | CompressionMethod::Deflated
            )
            && range.contains(&size),
        "Venera: invalid archive member"
    );
    // Check both names: a central directory entry can point at a different
    // local header, or override the original name via Unicode extra fields.
    let header = data
        .get(usize::try_from(raw.header_start())?..)
        .context("Venera: missing member header")?;
    ensure!(
        raw.name_raw() == name.as_bytes()
            && header.starts_with(b"PK\x03\x04")
            && header.get(26..28) == Some((name.len() as u16).to_le_bytes().as_slice())
            && header.get(30..30 + name.len()) == Some(name.as_bytes())
            && raw
                .data_start()
                .and_then(|p| p.checked_add(raw.compressed_size()))
                .is_some_and(|end| end <= central),
        "Venera: invalid member header"
    );
    drop(raw);
    Ok(size)
}

// Apply the same header and CRC checks to the optional JSON, but never
// extract it to scratch. Damage to this sidecar must not block the library.
fn app_data(zip: &mut ZipArchive<Cursor<&[u8]>>, data: &[u8]) -> Result<super::settings::AppData> {
    let name = "appdata.json";
    let index = zip
        .index_for_name(name)
        .context("missing Venera settings")?;
    let size = member_size(zip, data, name, index, 2..=4 * 1024 * 1024)?;
    let mut buffer = Vec::new();
    zip.by_index(index)?
        .take(size + 1)
        .read_to_end(&mut buffer)?;
    ensure!(buffer.len() as u64 == size, "wrong settings length");
    Ok(serde_json::from_slice(&buffer)?)
}

fn database(
    zip: &mut ZipArchive<Cursor<&[u8]>>,
    data: &[u8],
    scratch: &Path,
    name: &str,
) -> Result<Option<PathBuf>> {
    let Some(index) = zip.index_for_name(name) else {
        return Ok(None);
    };
    let size = member_size(zip, data, name, index, 512..=MAX_DB)?;
    let mut input = zip.by_index(index)?.take(size + 1);
    let mut magic = [0; 16];
    input.read_exact(&mut magic)?;
    ensure!(&magic == b"SQLite format 3\0", "Venera: expected SQLite");
    let path = scratch.join(name);
    let mut file = File::create_new(&path)?;
    file.write_all(&magic)?;
    // Drain through EOF (including CRC validation), never trust declared sizes.
    ensure!(
        io::copy(&mut input, &mut file)? + 16 == size,
        "Venera: wrong database length"
    );
    Ok(Some(path))
}

pub(super) fn add_source(sources: &mut BTreeMap<i64, String>, key: &str) {
    // parser.dart _checkKeyValidation. ComicType.fromKey reserves local=0.
    if key == "local"
        || !key.starts_with(|c: char| c == '_' || c.is_ascii_alphabetic())
        || key.len() > 96
        || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return;
    }
    // ComicType.fromKey uses Dart VM String.hashCode (runtime/vm/object.h
    // StringHasher and runtime/vm/hash.h). Ambiguous hashes stay numeric.
    let mut hash = 0u32;
    for unit in key.encode_utf16() {
        hash = hash.wrapping_add(u32::from(unit)).wrapping_mul(1025);
        hash ^= hash >> 6;
    }
    hash = hash.wrapping_mul(9);
    hash ^= hash >> 11;
    let kind = i64::from((hash.wrapping_mul(32769) & 0x3fff_ffff).max(1));
    sources
        .entry(kind)
        .and_modify(|old| {
            if old != key {
                old.clear();
            }
        })
        .or_insert_with(|| key.to_owned());
}
