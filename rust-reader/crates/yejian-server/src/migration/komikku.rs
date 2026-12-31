//! Android Mihon / Komikku, after gzip decompression (.tachibk, .proto.gz) or raw protobuf.
//! Mihon v0.21.3 models/Backup{,Manga,History,Chapter,Source,Category}.kt:
//! common field numbers, including i64 sourceId and seconds in favoriteModifiedAt.
//! Neither wire format has a mandatory application discriminator.
//! https://github.com/komikku-app/komikku/tree/d8119342ea88d3f6fc3269d6e90460c4c40f1dfc/app/src/main/java/eu/kanade/tachiyomi/data/backup
//! See models/Backup*.kt, create/creators/MangaBackupCreator.kt and BackupDecoder.kt.
//! Only the default reading mode and extension index URLs are preview hints.
//! Ignore source preferences, trackers, feeds, notes and opaque metadata.

use std::collections::{HashMap, HashSet};

use anyhow::{Context, Result, bail, ensure};

use super::{Chapter, Entry, metadata};

const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_TEXT: usize = 16 * 1024;
const MAX_MANGA: usize = 25_000;
const MAX_LABELS: usize = 16_384;
const MAX_CATEGORIES_PER_MANGA: usize = 256;
const MAX_CHAPTERS: usize = 400_000;
const MAX_HISTORY: usize = 400_000;

// A length-delimited field borrows the input. A declared length never controls
// an allocation, and the schema fixes the maximum nesting depth at three.
struct Wire<'a>(&'a [u8]);

enum Value<'a> {
    Int(u64),
    Bytes(&'a [u8]),
    Fixed32([u8; 4]),
    Fixed64,
}

impl<'a> Wire<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let (head, tail) = self.0.split_at_checked(n).context("truncated protobuf")?;
        self.0 = tail;
        Ok(head)
    }

    fn varint(&mut self) -> Result<u64> {
        let mut value = 0;
        for shift in (0..=63).step_by(7) {
            let byte = self.take(1)?[0];
            ensure!(shift < 63 || byte <= 1, "protobuf varint overflow");
            value |= u64::from(byte & 127) << shift;
            if byte < 128 {
                ensure!(shift == 0 || byte != 0, "overlong protobuf varint");
                return Ok(value);
            }
        }
        bail!("invalid protobuf varint")
    }

    fn next(&mut self) -> Result<Option<(u32, Value<'a>)>> {
        if self.0.is_empty() {
            return Ok(None);
        }
        let tag = u32::try_from(self.varint()?).context("invalid protobuf tag")?;
        ensure!(tag >> 3 != 0, "invalid protobuf field number");
        let value = match tag & 7 {
            0 => Value::Int(self.varint()?),
            1 => {
                self.take(8)?;
                Value::Fixed64
            }
            2 => {
                let len = usize::try_from(self.varint()?)?;
                Value::Bytes(self.take(len)?)
            }
            5 => Value::Fixed32(self.take(4)?.try_into()?),
            _ => bail!("unsupported protobuf wire type"),
        };
        Ok(Some((tag >> 3, value)))
    }
}

impl<'a> Value<'a> {
    fn bytes(self) -> Result<&'a [u8]> {
        match self {
            Self::Bytes(b) => Ok(b),
            _ => bail!("expected protobuf bytes"),
        }
    }

    fn text(self) -> Result<&'a str> {
        let b = self.bytes()?;
        ensure!(b.len() <= MAX_TEXT, "Komikku text too long");
        let s = std::str::from_utf8(b)?;
        ensure!(!s.contains('\0'), "invalid Komikku text");
        Ok(s)
    }

    fn long(self) -> Result<i64> {
        match self {
            // Kotlin Long uses ordinary two's-complement varints, not zigzag.
            Self::Int(n) => Ok(n as i64),
            _ => bail!("expected protobuf integer"),
        }
    }

    fn boolean(self) -> Result<bool> {
        match self.long()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => bail!("invalid Komikku boolean"),
        }
    }

    fn modified_ms(self) -> Result<i64> {
        // chapters.sq and mangas.sq triggers use strftime('%s', 'now').
        // dateAdded and BackupHistory.lastRead are already milliseconds.
        self.long()?.checked_mul(1000).context("invalid timestamp")
    }
}

#[derive(Default)]
struct Library<'a> {
    sources: HashMap<i64, &'a str>,
    categories: HashMap<i64, &'a str>,
    chapters: usize,
    histories: usize,
    label_bytes: usize,
}

#[cfg(test)]
fn parse(data: &[u8]) -> Result<Vec<Entry>> {
    parse_with_hints(data, &mut metadata::Hints::default())
}

pub(super) fn parse_with_hints(data: &[u8], hints: &mut metadata::Hints) -> Result<Vec<Entry>> {
    ensure!(data.len() <= MAX_BYTES, "Komikku backup too large");
    ensure!(
        !data.starts_with(&[0x1f, 0x8b]) && !data.starts_with(b"PK\x03\x04"),
        "expected decompressed Komikku backup"
    );
    ensure!(
        !matches!(data.first(), Some(b'{' | b'[')),
        "Komikku JSON backups are unsupported"
    );
    let mut library = Library::default();
    let mut records = Vec::new();
    let mut root = Wire(data);
    let mut global = None;
    // BackupCreator usually writes the lookup tables *after* the manga.
    while let Some((field, value)) = root.next()? {
        match field {
            1 => {
                ensure!(records.len() < MAX_MANGA, "too many Komikku manga");
                records.push(value.bytes()?);
            }
            2 | 101 => {
                let (id, name) = label(value.bytes()?, field == 101)?;
                let table = if field == 101 {
                    &mut library.sources
                } else {
                    &mut library.categories
                };
                ensure!(table.len() < MAX_LABELS, "too many Komikku labels");
                ensure!(table.insert(id, name).is_none(), "ambiguous Komikku label");
            }
            // Backup.kt: optional messages can be absent or unreadable without
            // invalidating the library. Never scan arbitrary fields for URLs.
            106 => {
                if let Value::Bytes(data) = value {
                    if let Some(index) = unique(data, 1).and_then(|v| v.text().ok()) {
                        hints.add_repo(index);
                    }
                }
            }
            104 => {
                if let Value::Bytes(data) = value {
                    if let Some(mode) = default_mode(data) {
                        global = Some(if global.is_some_and(|old| old != mode) {
                            ""
                        } else {
                            mode
                        });
                    }
                }
            }
            _ => {}
        }
    }
    hints.viewer = global.unwrap_or_default();
    ensure!(!records.is_empty(), "no Komikku manga in backup");
    records.into_iter().map(|b| library.manga(b)).collect()
}

// Singular fields in optional hint records must occur exactly once.
fn unique(data: &[u8], tag: u32) -> Option<Value<'_>> {
    let mut wire = Wire(data);
    let mut found = None;
    while let Some((field, value)) = wire.next().ok()? {
        if field == tag && found.replace(value).is_some() {
            return None;
        }
    }
    found
}

// BackupPreference.kt, PreferenceBackupCreator.kt, ReaderPreferences.kt.
// kotlinx.serialization SealedClassSerializer writes type=1 and value=2,
// then IntPreferenceValue.value=1 (descriptor index + 1).
fn default_mode(data: &[u8]) -> Option<&'static str> {
    if unique(data, 1)?.text().ok()? != "pref_default_reading_mode_key" {
        return None;
    }
    let pref = unique(data, 2)?.bytes().ok()?;
    if unique(pref, 1)?.text().ok()? != "eu.kanade.tachiyomi.data.backup.models.IntPreferenceValue"
    {
        return None;
    }
    let int = unique(pref, 2)?.bytes().ok()?;
    Some(reading_mode(unique(int, 1)?.long().ok()?))
}

// ui/reader/setting/ReadingMode.kt. 0 is DEFAULT, 6 and 7 are unknown.
fn reading_mode(n: i64) -> &'static str {
    match n {
        1 => "ltr",
        2 => "rtl",
        3..=5 => "vertical",
        _ => "",
    }
}

// BackupSource.sourceId is required. BackupCategory.order defaults to 0 and
// is what MangaBackupCreator stores in categories, irrespective of category.id.
fn label(data: &[u8], source: bool) -> Result<(i64, &str)> {
    let mut wire = Wire(data);
    let (mut id, mut name) = (None, "");
    while let Some((field, value)) = wire.next()? {
        match field {
            1 => name = value.text()?.trim(),
            2 => id = Some(value.long()?),
            _ => {}
        }
    }
    if source {
        Ok((id.context("missing Komikku source ID")?, name))
    } else {
        ensure!(!name.is_empty(), "missing Komikku category name");
        Ok((id.unwrap_or_default(), name))
    }
}

impl Library<'_> {
    // Unlike direct fields, a single source/category name may be copied into
    // thousands of entries. Limit the expanded size in addition to input size.
    fn copy_label(&mut self, name: &str) -> Result<String> {
        // Include the Vec<String> element so short labels are bounded too.
        self.label_bytes += name.len() + size_of::<String>();
        ensure!(self.label_bytes <= MAX_BYTES, "Komikku labels too large");
        Ok(name.to_owned())
    }

    fn manga(&mut self, data: &[u8]) -> Result<Entry> {
        let mut wire = Wire(data);
        let mut entry = Entry {
            favorite: true,
            ..Default::default()
        };
        let mut source = None;
        let mut mode = None;
        let mut orders = Vec::new();
        let mut history = HashMap::<&str, i64>::new();
        let (mut title, mut author, mut artist, mut cover) = ("", "", "", "");
        let (mut custom_title, mut custom_author, mut custom_artist, mut custom_cover) =
            ("", "", "", "");
        while let Some((field, value)) = wire.next()? {
            match field {
                1 => source = Some(value.long()?),
                2 => entry.key = value.text()?.to_owned(),
                3 => title = value.text()?,
                4 => artist = value.text()?,
                5 => author = value.text()?,
                9 => cover = value.text()?,
                13 => entry.updated_ms = entry.updated_ms.max(value.long()?),
                // MangaBackupCreator writes viewer = viewer_flags & MASK.
                // A disagreement (including repeated fields) stays unresolved.
                14 | 103 => {
                    let next = match value.long().ok().and_then(|v| i32::try_from(v).ok()) {
                        Some(n) if field == 103 => n & 7,
                        Some(n) if (0..=5).contains(&n) => n,
                        _ => -1,
                    };
                    mode = Some(if mode.is_some_and(|old| old != next) {
                        -1
                    } else {
                        next
                    });
                }
                16 => {
                    self.chapters += 1;
                    ensure!(self.chapters <= MAX_CHAPTERS, "too many Komikku chapters");
                    entry.chapters.push(chapter(value.bytes()?)?);
                }
                17 => category_orders(value, &mut orders)?,
                100 => entry.favorite = value.boolean()?,
                104 => {
                    self.histories += 1;
                    ensure!(self.histories <= MAX_HISTORY, "too much Komikku history");
                    let (key, time) = last_read(value.bytes()?)?;
                    if time > 0 {
                        let latest = history.entry(key).or_default();
                        *latest = (*latest).max(time);
                    }
                }
                106 | 107 => entry.updated_ms = entry.updated_ms.max(value.modified_ms()?),
                603 => custom_cover = value.text()?,
                800 => custom_title = value.text()?,
                801 => custom_artist = value.text()?,
                802 => custom_author = value.text()?,
                _ => {}
            }
        }
        let id = source.context("missing Komikku manga source")?;
        entry.source_id = id.to_string();
        if let Some(&name) = self.sources.get(&id) {
            entry.source = self.copy_label(name)?;
        }
        entry.title = prefer(custom_title, title).to_owned();
        ensure!(
            !entry.key.trim().is_empty() && !entry.title.is_empty(),
            "missing Komikku manga URL or title"
        );
        entry.url = entry.key.clone();
        entry.viewer = reading_mode(i64::from(mode.unwrap_or_default())).into();
        entry.cover = metadata::cover(custom_cover);
        if entry.cover.is_empty() {
            entry.cover = metadata::cover(cover);
        }
        for name in [prefer(custom_author, author), prefer(custom_artist, artist)] {
            if !name.is_empty() && !entry.authors.iter().any(|a| a == name) {
                entry.authors.push(name.to_owned());
            }
        }
        let mut seen = HashSet::new();
        for order in orders {
            // Do not repeatedly hash potentially long strings on duplicate IDs.
            if seen.insert(order) {
                if let Some(&name) = self.categories.get(&order) {
                    entry.categories.push(self.copy_label(name)?);
                }
            }
        }
        // History is optional and independent of the chapters export option.
        // Opening a chapter does not mean finishing it or reading any set page.
        for chapter in &mut entry.chapters {
            entry.updated_ms = entry.updated_ms.max(chapter.updated_ms);
            if let Some(time) = history.remove(chapter.key.as_str()) {
                // Changing a bookmark updates lastModifiedAt, not lastRead.
                // A matched history row also proves a visit at page index zero.
                chapter.visited = true;
                chapter.updated_ms = time;
                entry.updated_ms = entry.updated_ms.max(time);
            }
        }
        let mut unmatched: Vec<_> = history.into_iter().collect();
        unmatched.sort_unstable_by_key(|&(key, time)| (time, key));
        for (key, time) in unmatched {
            self.chapters += 1;
            ensure!(self.chapters <= MAX_CHAPTERS, "too many Komikku chapters");
            entry.updated_ms = entry.updated_ms.max(time);
            entry.chapters.push(Chapter {
                key: key.to_owned(),
                updated_ms: time,
                visited: true,
                ..Default::default()
            });
        }
        Ok(entry)
    }
}

fn prefer<'a>(custom: &'a str, original: &'a str) -> &'a str {
    if custom.trim().is_empty() {
        original.trim()
    } else {
        custom.trim()
    }
}

fn category_orders(value: Value<'_>, orders: &mut Vec<i64>) -> Result<()> {
    let mut push = |order| {
        ensure!(
            orders.len() < MAX_CATEGORIES_PER_MANGA,
            "too many categories"
        );
        orders.push(order);
        Ok(())
    };
    if let Value::Bytes(bytes) = value {
        let mut packed = Wire(bytes);
        while !packed.0.is_empty() {
            push(packed.varint()? as i64)?;
        }
    } else {
        push(value.long()?)?;
    }
    Ok(())
}

fn chapter(data: &[u8]) -> Result<Chapter> {
    let mut wire = Wire(data);
    let mut chapter = Chapter {
        number: Some(0.0), // BackupChapter.chapterNumber defaults to 0F.
        ..Default::default()
    };
    let mut name = None;
    while let Some((field, value)) = wire.next()? {
        match field {
            1 => chapter.key = value.text()?.to_owned(),
            2 => name = Some(value.text()?),
            4 => chapter.read = value.boolean()?,
            5 => chapter.bookmarked = value.boolean()?,
            6 => {
                // ReaderViewModel writes page.index directly (zero-based).
                let page = value.long()?;
                ensure!((0..=i32::MAX as i64).contains(&page), "invalid page index");
                chapter.page = page as usize;
            }
            9 => {
                let Value::Fixed32(bits) = value else {
                    bail!("expected Komikku chapter float");
                };
                let number = f32::from_le_bytes(bits);
                ensure!(number.is_finite(), "invalid chapter number");
                chapter.number = (number >= 0.0).then_some(f64::from(number));
            }
            11 => chapter.updated_ms = value.modified_ms()?.max(0),
            _ => {}
        }
    }
    ensure!(
        !chapter.key.trim().is_empty(),
        "missing Komikku chapter URL"
    );
    chapter.title = name.context("missing Komikku chapter name")?.to_owned();
    Ok(chapter)
}

fn last_read(data: &[u8]) -> Result<(&str, i64)> {
    let mut wire = Wire(data);
    let (mut key, mut time) = ("", None);
    while let Some((field, value)) = wire.next()? {
        match field {
            1 => key = value.text()?,
            2 => time = Some(value.long()?),
            _ => {}
        }
    }
    ensure!(!key.trim().is_empty(), "missing Komikku history URL");
    Ok((key, time.context("missing Komikku lastRead")?))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Independent fixture writer for the subset of kotlinx.serialization used
    // by BackupCreator. All fixtures are the payload after gzip decompression.
    fn varint(mut n: u64) -> Vec<u8> {
        let mut out = vec![];
        while n >= 128 {
            out.push(n as u8 | 128);
            n >>= 7;
        }
        out.push(n as u8);
        out
    }

    fn int(field: u64, n: i64) -> Vec<u8> {
        [varint(field << 3), varint(n as u64)].concat()
    }

    fn bytes(field: u64, value: &[u8]) -> Vec<u8> {
        let mut result = varint(field << 3 | 2);
        result.extend(varint(value.len() as u64));
        result.extend_from_slice(value);
        result
    }

    fn book() -> Vec<u8> {
        [int(1, -7), bytes(2, b"/book"), bytes(3, b"Title")].concat()
    }

    fn history(url: &[u8], ms: i64) -> Vec<u8> {
        bytes(104, &[bytes(1, url), int(2, ms), int(3, 321)].concat())
    }

    #[test]
    fn android_backup_maps_chapter_and_late_lookup_tables() {
        let ch = [
            bytes(1, b"/c/1"),
            bytes(2, b"One"),
            int(4, 1),
            int(5, 1),
            int(6, 7),
            vec![0x4d, 0, 0, 0xc0, 0x3f], // field 9, Float 1.5
            int(11, 1_700_000_001),
        ]
        .concat();
        let manga = [
            book(),
            bytes(4, b"Artist"),
            bytes(5, b"Author"),
            bytes(9, b"/cover"),
            int(13, 1_600_000_000_000),
            bytes(16, &ch),
            int(17, 4),
            int(17, 9),
            bytes(18, b"ignored"),
            history(b"/c/1", 1_700_000_001_234),
            int(106, 1_700_000_000),
            bytes(110, b"ignored"),
        ]
        .concat();
        let backup = [
            bytes(1, &manga),
            bytes(2, &[bytes(1, b"Shelf"), int(2, 4), int(3, 9)].concat()),
            bytes(101, &[bytes(1, b"Source"), int(2, -7)].concat()),
            bytes(104, &[0xff]), // opaque preference payload
            bytes(105, &[0xff]),
            bytes(106, &[0xff]),
            bytes(610, &[0xff]),
        ]
        .concat();
        let entries = parse(&backup).unwrap();
        assert_eq!(entries.len(), 1);
        let e = &entries[0];
        assert!(e.favorite);
        assert_eq!(e.title, "Title");
        assert_eq!(e.key, "/book");
        assert_eq!(e.url, e.key);
        assert!(e.cover.is_empty());
        assert_eq!(e.authors, ["Author", "Artist"]);
        assert_eq!(e.categories, ["Shelf"]);
        assert_eq!(e.source_id, "-7");
        assert_eq!(e.source, "Source");
        assert_eq!(e.updated_ms, 1_700_000_001_234);
        assert_eq!(e.chapters.len(), 1);
        let c = &e.chapters[0];
        assert_eq!(c.key, "/c/1");
        assert_eq!(c.title, "One");
        assert_eq!(c.number, Some(1.5));
        assert!(c.read && c.bookmarked);
        assert_eq!((c.page, c.total, c.volume), (7, 0, None));
        assert_eq!(c.updated_ms, e.updated_ms);
    }

    #[test]
    fn history_only_does_not_invent_completion_or_pages() {
        let manga = [
            book(),
            bytes(17, &[0, 0]),
            int(100, 0),
            history(b"/a", 500),
            history(b"/a", 100),
            history(b"/b", 0),
            int(107, 3),
            bytes(603, b"cover"),
            bytes(800, "自定义".as_bytes()),
            bytes(801, b"Name"),
            bytes(802, b"Name"),
        ]
        .concat();
        let data = [bytes(1, &manga), bytes(2, &bytes(1, b"First"))].concat();
        let entries = parse(&data).unwrap();
        let e = &entries[0];
        assert_eq!(e.categories, ["First"]);
        assert_eq!(e.title, "自定义");
        assert!(e.cover.is_empty());
        assert_eq!(e.authors, ["Name"]);
        assert!(!e.favorite);
        assert_eq!(e.updated_ms, 3000);
        assert_eq!(e.chapters.len(), 1);
        let c = &e.chapters[0];
        assert_eq!(c.key, "/a");
        assert_eq!(c.updated_ms, 500);
        assert!(!c.read && !c.bookmarked);
        assert_eq!(c.page, 0);
    }

    #[test]
    fn modes_require_agreement_and_ignore_unrelated_flags() {
        for (fields, expected) in [
            (int(14, 1), "ltr"),
            (int(103, 0x102), "rtl"),
            (int(14, 3), "vertical"),
            (int(103, 4), "vertical"),
            ([int(14, 5), int(103, 0x25)].concat(), "vertical"),
            ([int(14, 1), int(103, 2)].concat(), ""),
            ([int(103, 1), int(103, 2), int(103, 1)].concat(), ""),
            (int(14, 9), ""),
            (int(103, 7), ""),
            (int(101, 2), ""),
        ] {
            let data = [
                book(),
                fields,
                bytes(9, b"https://example.org/1.webp"),
                bytes(603, b"https://example.org/custom.jpg?signature=x"),
            ]
            .concat();
            let entries = parse(&bytes(1, &data)).unwrap();
            assert_eq!(entries[0].viewer, expected);
            assert_eq!(entries[0].cover, "https://example.org/1.webp");
        }
    }

    #[test]
    fn literal_protobuf_keeps_zero_source_and_first_page() {
        // Backup -> manga(source=0,url="m",title="t",chapters=[{url="c",
        // name="n",lastModifiedAt=42}]). No optional tables or flags.
        let data = b"\x0a\x13\x08\x00\x12\x01m\x1a\x01t\x82\x01\x08\x0a\x01c\x12\x01n\x58\x2a";
        let entries = parse(data).unwrap();
        assert_eq!(entries[0].source_id, "0");
        let c = &entries[0].chapters[0];
        assert_eq!(c.page, 0);
        assert_eq!(c.updated_ms, 42_000);
        for end in 0..data.len() {
            assert!(parse(&data[..end]).is_err());
        }
    }

    #[test]
    fn malformed_or_unrecognized_payload_fails_the_whole_import() {
        for data in [
            br#"{"backupManga":[]}"#.as_slice(),
            b"\x1f\x8b\x08",
            b"PK\x03\x04",
            b"Salted__opaque",
            b"\x0a\x00",
            b"\x0a\x80\x00",
            b"\x0a\xff\xff\xff\xff\xff\xff\xff\xff\xff\x02",
        ] {
            assert!(parse(data).is_err());
        }
        for invalid in [
            bytes(3, &[0xff]),
            int(100, 2),
            int(16, 1),
            bytes(16, &[bytes(1, b"/c"), bytes(2, b"ch"), int(6, -1)].concat()),
            bytes(16, &[0x4d, 0, 0, 0x80, 0x7f]),
            bytes(17, &[0x80]),
            bytes(104, &bytes(1, b"/a")),
            vec![0],
        ] {
            let data = [bytes(1, &book()), bytes(1, &[book(), invalid].concat())].concat();
            assert!(parse(&data).is_err());
        }
    }

    #[test]
    fn limits_apply_to_strings_lists_and_expanded_labels() {
        let long = bytes(3, &vec![b'x'; MAX_TEXT + 1]);
        let many = bytes(17, &[1; MAX_CATEGORIES_PER_MANGA + 1]);
        for excess in [long, many] {
            assert!(parse(&bytes(1, &[book(), excess].concat())).is_err());
        }
        assert!(parse(&bytes(1, &book()).repeat(MAX_MANGA + 1)).is_err());
        let mut library = Library {
            label_bytes: MAX_BYTES,
            ..Default::default()
        };
        assert!(library.copy_label("x").is_err());
    }
}
