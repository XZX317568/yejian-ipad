//! Aidoku/Aidoku e3593bb988e21d6667f93f1f10eddfbd1af67ae9, Core/Backup:
//! BackupManager.swift:60-62,115-142 writes binary plists; manga and library
//! are exported together, history and chapters independently. Models/Backup.swift:33-38
//! uses Unix seconds for legacy JSON. Only the four tables below are projected.
use std::collections::{HashMap, HashSet};

use anyhow::{Context, Result, ensure};
use serde_json::Value;

use super::{Chapter, Entry, metadata};

mod json;
mod plist;
mod projection;
#[cfg(test)]
mod tests;

const MAX_BYTES: usize = 64 << 20;
const MAX_BOOKS: usize = 25_000;
const MAX_CHAPTERS: usize = 400_000;
const MAX_TEXT: usize = 16 << 10;

pub(super) fn parse(bytes: &[u8]) -> Result<Vec<Entry>> {
    ensure!(
        !bytes.is_empty() && bytes.len() <= MAX_BYTES,
        "invalid Aidoku size"
    );
    let mut shelf = Shelf::default();
    if bytes.starts_with(b"bplist00") {
        plist::decode(bytes, &mut shelf)?;
    } else {
        json::decode(bytes, &mut shelf)?;
    }
    // Without BackupManga there is no title. Do not fabricate a work by
    // matching chapter IDs, display names, or IDs from a different source.
    ensure!(
        !shelf.books.is_empty() && shelf.books.iter().all(|b| !b.title.is_empty()),
        "missing Aidoku manga"
    );
    Ok(shelf.books)
}

#[derive(Clone, Copy)]
enum Table {
    Manga,
    Library,
    Chapters,
    History,
}

#[derive(Default)]
struct Shelf {
    books: Vec<Entry>,
    ids: HashMap<(String, String), usize>,
    chapters: HashMap<(usize, String), Slot>,
}

#[derive(Default)]
struct Slot {
    index: usize,
    has_chapter: bool,
    has_history: bool,
}

fn required<'a>(row: &'a Value, key: &str) -> Result<&'a str> {
    row[key]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .context("missing Aidoku text")
}

fn id<'a>(row: &'a Value, key: &str) -> Result<&'a str> {
    let s = required(row, key)?;
    validate_identifier(s)?;
    Ok(s)
}

pub(super) fn validate_identifier(s: &str) -> Result<()> {
    ensure!(!s.is_empty() && s.len() <= MAX_TEXT, "invalid identifier length");
    ensure!(
        s == s.trim() && !s.contains(char::is_control) && !s.contains('\\'),
        "invalid Aidoku identifier"
    );
    let lower = s.to_ascii_lowercase();
    ensure!(
        ![
            "javascript:",
            "data:",
            "file:",
            "vbscript:",
            "bearer ",
            "basic ",
            "cookie:",
            "authorization:",
            "password=",
            "token=",
            "apikey="
        ]
        .iter()
        .any(|prefix| lower.starts_with(prefix)),
        "unsafe Aidoku identifier"
    );
    // The shelf's locator drops fragments and non-identity query fields.
    // Refuse lossy keys rather than silently merging two different histories.
    ensure!(
        !s.contains(['#', '@']) && !s.starts_with("//"),
        "unsafe Aidoku locator"
    );
    if let Some((path, query)) = s.split_once('?') {
        ensure!(!path.is_empty(), "empty Aidoku locator");
        let mut keys = HashSet::new();
        for part in query.split('&') {
            let (name, value) = part.split_once('=').context("invalid Aidoku query")?;
            ensure!(
                matches!(
                    name,
                    "id" | "mid" | "cid" | "manga_id" | "comic_id" | "chapter_id"
                ) && keys.insert(name)
                    && (1..=20).contains(&value.len())
                    && value.bytes().all(|c| c.is_ascii_digit()),
                "unsafe Aidoku query"
            );
        }
    }
    if s.contains("://") {
        let url = url::Url::parse(s).map_err(|_| anyhow::anyhow!("invalid Aidoku URL"))?;
        ensure!(
            matches!(url.scheme(), "http" | "https") && url.has_host() && url.as_str() == s,
            "ambiguous Aidoku URL"
        );
    }
    Ok(())
}

fn coordinate(value: &Value) -> Result<Option<f64>> {
    if value.is_null() {
        return Ok(None);
    }
    let n = value
        .as_f64()
        .context("invalid Aidoku chapter coordinate")?;
    ensure!(
        n.is_finite() && n.abs() <= f32::MAX as f64,
        "invalid Aidoku coordinate"
    );
    Ok(Some(if n == 0.0 { 0.0 } else { n }))
}

fn timestamp(value: &Value) -> Result<i64> {
    let seconds = value.as_f64().context("missing Aidoku date")?;
    // Includes Foundation's distantPast sentinel. Store uses 0 for no time.
    ensure!(
        (-62_135_769_600.0..253_402_300_800.0).contains(&seconds),
        "invalid Aidoku date"
    );
    Ok((seconds.max(0.0) * 1000.0).round() as i64)
}

impl Shelf {
    // Tables can occur in any order. A slot is filled at most once per table.
    fn add(&mut self, table: Table, row: Value) -> Result<()> {
        let source = id(&row, "sourceId")?;
        ensure!(
            source.len() <= 512
                && source
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c)),
            "invalid Aidoku source ID"
        );
        let manga = id(
            &row,
            if matches!(table, Table::Manga) {
                "id"
            } else {
                "mangaId"
            },
        )?;
        let book_id = *self
            .ids
            .entry((source.into(), manga.into()))
            .or_insert_with(|| {
                let index = self.books.len();
                self.books.push(Entry {
                    source: source.into(),
                    source_id: source.into(),
                    key: manga.into(),
                    ..Default::default()
                });
                index
            });
        ensure!(self.books.len() <= MAX_BOOKS, "too many Aidoku works");
        let book = &mut self.books[book_id];
        match table {
            Table::Manga => {
                ensure!(book.title.is_empty(), "duplicate Aidoku work");
                book.title = required(&row, "title")?.trim().into();
                for field in ["author", "artist"] {
                    if let Some(name) = row[field].as_str().map(str::trim).filter(|s| !s.is_empty())
                        && !book.authors.iter().any(|a| a == name)
                    {
                        book.authors.push(name.into());
                    }
                }
                book.cover = metadata::cover(row["cover"].as_str().unwrap_or_default());
            }
            Table::Library => {
                ensure!(!book.favorite, "duplicate Aidoku library record");
                book.favorite = true;
                let mut seen = HashSet::new();
                if let Some(labels) = row["categories"].as_array() {
                    for label in labels {
                        let name = label.as_str().context("invalid Aidoku category")?.trim();
                        ensure!(!name.is_empty(), "empty Aidoku category");
                        if seen.insert(name) {
                            book.categories.push(name.into());
                        }
                    }
                }
                for field in ["dateAdded", "lastUpdated", "lastOpened", "lastRead"] {
                    if !row[field].is_null() {
                        book.updated_ms = book.updated_ms.max(timestamp(&row[field])?);
                    }
                }
            }
            Table::Chapters | Table::History => {
                let history = matches!(table, Table::History);
                let key = id(&row, if history { "chapterId" } else { "id" })?;
                let slot = self
                    .chapters
                    .entry((book_id, key.into()))
                    .or_insert_with(|| {
                        let index = book.chapters.len();
                        book.chapters.push(Chapter {
                            key: key.into(),
                            ..Default::default()
                        });
                        Slot {
                            index,
                            ..Default::default()
                        }
                    });
                let chapter = &mut book.chapters[slot.index];
                if history {
                    ensure!(!slot.has_history, "duplicate Aidoku history");
                    slot.has_history = true;
                    apply_history(chapter, &row)?;
                    book.updated_ms = book.updated_ms.max(chapter.updated_ms);
                } else {
                    ensure!(!slot.has_chapter, "duplicate Aidoku chapter");
                    slot.has_chapter = true;
                    chapter.title = row["title"].as_str().unwrap_or_default().trim().into();
                    chapter.number = coordinate(&row["chapter"])?;
                    chapter.volume = coordinate(&row["volume"])?;
                }
                ensure!(
                    self.chapters.len() <= MAX_CHAPTERS,
                    "too many Aidoku chapters"
                );
            }
        }
        Ok(())
    }
}

// Features/Reader/ReaderViewController.swift:45,501-534,1134-1139 uses
// one-based currentPage and pages.count. Core/Database/CoreDataManager+History.swift:
// 248-258,269-276 stores both as Int16; marking complete need not set a page.
// Core/Backup/Models/BackupHistory.swift:20-26,35-37 defaults to -1 / 0.
fn apply_history(chapter: &mut Chapter, row: &Value) -> Result<()> {
    let progress = row["progress"].as_i64().unwrap_or(-1);
    let total = row["total"].as_i64().unwrap_or(0);
    ensure!(
        (progress == -1 || (1..=32767).contains(&progress))
            && (0..=32767).contains(&total)
            && (total == 0 || progress <= total),
        "invalid Aidoku page range"
    );
    chapter.updated_ms = timestamp(&row["dateRead"])?;
    chapter.read = row["completed"]
        .as_bool()
        .context("missing Aidoku completion state")?;
    chapter.total = total as usize;
    chapter.page = (progress - 1).max(0) as usize;
    // A completion-only marker must not supersede an actual resume position.
    chapter.visited = progress > 0 || (!chapter.read && chapter.updated_ms > 0);
    Ok(())
}
