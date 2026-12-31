use std::{cmp::Ordering, collections::HashMap};

use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};

use super::{
    Chapter, Work,
    identity::{locator, normalized},
};

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Chapters(Vec<Record>);

#[derive(Serialize)]
pub(super) struct HistoryItem {
    #[serde(flatten)]
    chapter: Chapter,
    has_position: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_read_ms: Option<i64>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Record {
    chapter: Chapter,
    // A read flag from another backup must not turn a metadata timestamp
    // into a reading event. Keep the provenance of the winning position.
    active: bool,
    device: bool,
    #[serde(default)]
    first_page: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    visited: bool,
    aliases: Vec<String>,
    // Present for opaque Aidoku IDs. Never compare these as normalized URLs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    aidoku: Option<(String, String)>,
}

// Only the current Venera history row has a timestamp and a generated
// episode key. Older readEpisode entries have no position. Komikku also
// exports unmatched history without a BackupChapter (no name or number).
// A normal Komikku chapter's modification time alone proves no visit.
fn first_page(format: &str, c: &Chapter) -> bool {
    if c.page != 0 || c.updated_ms <= 0 {
        return false;
    }
    match format {
        "VeneraNext" => {
            let n = c.number.unwrap_or_default();
            let key = c
                .volume
                .map_or_else(|| n.to_string(), |v| format!("{v}-{n}"));
            c.key == key
        }
        "Komikku" => {
            c.title.is_empty() && c.number.is_none() && !c.read && !c.bookmarked && c.total == 0
        }
        _ => false,
    }
}

impl Record {
    fn has_position(&self) -> bool {
        self.device || self.visited || self.first_page || self.chapter.page > 0
    }

    fn rank(&self) -> (bool, bool, bool, bool, i64) {
        (
            self.device,
            self.visited,
            self.has_position(),
            self.active,
            self.chapter.updated_ms,
        )
    }

    fn cmp_position(&self, other: &Self) -> Ordering {
        self.rank()
            .cmp(&other.rank())
            .then_with(|| order(&self.chapter, &other.chapter))
            .then_with(|| self.chapter.page.cmp(&other.chapter.page))
    }

    fn absorb(&mut self, incoming: Self) {
        let wins = (
            incoming.rank(),
            incoming.chapter.page,
            &incoming.chapter.key,
        ) > (self.rank(), self.chapter.page, &self.chapter.key);
        let mut next = incoming.chapter;
        let old = &mut self.chapter;
        old.read |= next.read;
        old.bookmarked |= next.bookmarked;
        // A bound edition owns its page count, even if another edition is longer.
        if wins && incoming.device {
            old.total = next.total;
        } else if !self.device {
            old.total = old.total.max(next.total);
        }
        old.number = old.number.or(next.number);
        old.volume = old.volume.or(next.volume);
        if old.title.is_empty()
            || (!next.title.is_empty()
                && (next.title.len(), &next.title) > (old.title.len(), &old.title))
        {
            old.title = next.title;
        }
        if wins {
            old.updated_ms = next.updated_ms;
            old.page = next.page;
            self.active = incoming.active;
            self.device = incoming.device;
            self.first_page = incoming.first_page;
            self.visited = incoming.visited;
        }
        if (wins || old.key.is_empty()) && !next.key.is_empty() {
            old.key = std::mem::take(&mut next.key);
        }
        if old.total > 0 && old.page >= old.total {
            // A shorter edition cannot establish the length of the longer one.
            old.total = 0;
        }
        for alias in incoming.aliases {
            if !self.aliases.contains(&alias) {
                self.aliases.push(alias);
            }
        }
    }
}

fn order(a: &Chapter, b: &Chapter) -> Ordering {
    a.volume
        .partial_cmp(&b.volume)
        .unwrap_or(Ordering::Equal)
        .then_with(|| a.number.partial_cmp(&b.number).unwrap_or(Ordering::Equal))
        .then_with(|| a.key.cmp(&b.key))
        .then_with(|| a.title.cmp(&b.title))
}

// Numbers are only useful within one volume. Keep unknown volumes separate.
// A duplicated number (e.g. variant chapters) disables that fallback.
type Coordinate = (Option<u64>, u64);
fn coordinate(c: &Chapter) -> Option<Coordinate> {
    c.number
        .filter(|&n| n > 0.0)
        .map(|n| (c.volume.map(f64::to_bits), n.to_bits()))
}

type Alias = (Option<u64>, String);

#[derive(Default)]
struct Index {
    keys: HashMap<Alias, Option<usize>>,
    numbered_keys: HashMap<(Alias, Option<u64>), usize>,
    numbers: HashMap<Coordinate, Option<usize>>,
}

impl Index {
    fn by_key(&self, key: Alias, c: &Chapter, rows: &[Record]) -> Option<usize> {
        // Two catalogues can both use the same key for different episodes.
        // Only accept a numberless fallback when the alias is unambiguous.
        let unique = self.keys.get(&key)?;
        let number = c.number.map(f64::to_bits);
        if let Some(&i) = self.numbered_keys.get(&(key, number)) {
            if rows[i].chapter.number == c.number {
                return Some(i);
            }
        }
        unique.filter(|&i| c.number.is_none() || rows[i].chapter.number.is_none())
    }

    fn insert(&mut self, i: usize, row: &Record) {
        for alias in &row.aliases {
            let key = (row.chapter.volume.map(f64::to_bits), alias.clone());
            self.numbered_keys
                .insert((key.clone(), row.chapter.number.map(f64::to_bits)), i);
            self.keys
                .entry(key)
                .and_modify(|slot| {
                    if *slot != Some(i) {
                        *slot = None;
                    }
                })
                .or_insert(Some(i));
        }
        if let Some(coord) = coordinate(&row.chapter) {
            self.numbers
                .entry(coord)
                .and_modify(|slot| {
                    if *slot != Some(i) {
                        *slot = None;
                    }
                })
                .or_insert(Some(i));
        }
    }
}

impl Chapters {
    // Pre-release rows lack the explicit Aidoku scope. Upgrade only when the
    // original chapter key and its unique source are recoverable. Never try to
    // split a legacy record combining two aliases or guess lost query order.
    pub(super) fn adopt_legacy_aidoku(&mut self, work: &Work) -> Result<bool> {
        let mut originals = work.origins.iter().filter(|o| o.format == "Aidoku");
        let Some(origin) = originals.next() else { return Ok(false) };
        ensure!(originals.next().is_none(), "ambiguous legacy Aidoku origin");
        let mut changed = false;
        let mut seen = std::collections::HashSet::new();
        for row in &mut self.0 {
            if let Some((s, m)) = &row.aidoku {
                if s == &origin.source_id && m == &origin.key {
                    ensure!(seen.insert(&row.chapter.key), "ambiguous Aidoku chapter");
                }
                continue;
            }
            if row.device && !work.binding.as_ref().is_some_and(|b|
                b.source_id.strip_prefix("aidoku:") == Some(&origin.source_id)
                    && b.manga_key == origin.key)
            {
                continue;
            }
            let key = &row.chapter.key;
            ensure!(work.origins.len() == 1 && !key.is_empty()
                && !key.contains('?') && !origin.key.contains('?')
                && row.aliases.len() == 1 && row.aliases[0].strip_prefix("key:") == Some(key)
                && seen.insert(key), "ambiguous legacy Aidoku chapter");
            row.aidoku = Some((origin.source_id.clone(), origin.key.clone()));
            changed = true;
        }
        Ok(changed)
    }

    pub(super) fn latest_device_ms(&self) -> Option<i64> {
        self.0
            .iter()
            .filter(|row| row.device)
            .map(|row| row.chapter.updated_ms)
            .max()
    }

    pub(super) fn add(
        &mut self,
        chapters: &[Chapter],
        format: Option<&str>,
        keep_position: bool,
        aidoku: Option<(&str, &str)>,
    ) -> Result<bool> {
        let device = format.is_none();
        if chapters.is_empty() {
            return Ok(false);
        }
        let mut index = Index::default();
        let mut originals = HashMap::<String, usize>::new();
        for (i, row) in self.0.iter().enumerate() {
            if let Some((source, manga)) = &row.aidoku {
                if aidoku == Some((source.as_str(), manga.as_str())) {
                    ensure!(
                        originals.insert(row.chapter.key.clone(), i).is_none(),
                        "duplicate Aidoku identity"
                    );
                }
            } else if aidoku.is_none() {
                index.insert(i, row);
            }
        }
        let mut counts = HashMap::new();
        for coord in chapters.iter().filter_map(coordinate) {
            *counts.entry(coord).or_insert(0usize) += 1;
        }
        let mut changed = false;
        for input in chapters {
            let mut c = input.clone();
            ensure!(
                c.number.is_none_or(f64::is_finite) && c.volume.is_none_or(f64::is_finite),
                "invalid chapter number"
            );
            if aidoku.is_some() {
                super::super::aidoku::validate_identifier(&c.key)?;
            } else {
                c.key = locator(&c.key);
            }
            c.title = c.title.trim().to_owned();
            c.updated_ms = c.updated_ms.max(0);
            if c.total > 0 {
                c.page = c.page.min(c.total - 1);
            }
            let alias = if !c.key.is_empty() {
                format!("key:{}", c.key)
            } else if let Some(n) = c.number {
                format!("number:{n}:{}", normalized(&c.title))
            } else {
                ensure!(!c.title.is_empty(), "missing chapter identity");
                format!("title:{}", normalized(&c.title))
            };
            let key = (c.volume.map(f64::to_bits), alias.clone());
            let matched = if aidoku.is_some() {
                let found = originals.get(&c.key).copied();
                if let Some(i) = found {
                    let old = &self.0[i].chapter;
                    ensure!(
                        old.volume.zip(c.volume).is_none_or(|(a, b)| a == b)
                            && old.number.zip(c.number).is_none_or(|(a, b)| a == b),
                        "conflicting Aidoku chapter metadata"
                    );
                }
                found
            } else {
                index.by_key(key, &c, &self.0).or_else(|| {
                    let coord = coordinate(&c)?;
                    if counts[&coord] != 1 {
                        return None;
                    }
                    index.numbers.get(&coord).copied().flatten()
                })
            };
            // Preserve the winning timestamp's provenance in the stored record,
            // including after a replay of an older, metadata-only backup.
            let visited = std::mem::take(&mut c.visited)
                || (format == Some("VeneraNext")
                    && c.updated_ms > 0
                    && (c.page > 0 || first_page("VeneraNext", &c)));
            let first_page =
                (visited && c.page == 0) || format.is_some_and(|name| first_page(name, &c));
            let incoming = Record {
                active: device || first_page || c.read || c.page > 0,
                first_page,
                visited,
                chapter: c,
                device,
                aliases: vec![alias],
                aidoku: aidoku.map(|(s, m)| (s.to_owned(), m.to_owned())),
            };
            if let Some(i) = matched {
                let row = &mut self.0[i];
                // Landing on page one while changing chapters is a look, not a reread.
                // Use the same identity match as a normal write, inside its transaction.
                if keep_position && device && incoming.chapter.page == 0 && row.chapter.page > 0 {
                    continue;
                }
                let before = row.clone();
                row.absorb(incoming);
                if *row != before {
                    if aidoku.is_none() {
                        index.insert(i, row);
                    }
                    changed = true;
                }
            } else {
                if aidoku.is_some() {
                    originals.insert(incoming.chapter.key.clone(), self.0.len());
                } else {
                    index.insert(self.0.len(), &incoming);
                }
                self.0.push(incoming);
                changed = true;
            }
        }
        Ok(changed)
    }

    pub(super) fn summarize(&mut self, work: &mut Work) {
        self.0
            .sort_unstable_by(|a, b| order(&a.chapter, &b.chapter));
        work.chapter_count = self.0.len();
        work.read_count = self.0.iter().filter(|r| r.chapter.read).count();
        work.bookmark_count = self.0.iter().filter(|r| r.chapter.bookmarked).count();
        work.progress = self
            .0
            .iter()
            .filter(|r| r.active)
            .max_by(|a, b| a.cmp_position(b))
            .map(|row| row.chapter.clone());
        for r in &self.0 {
            work.updated_ms = work.updated_ms.max(r.chapter.updated_ms);
        }
    }

    pub(super) fn into_history(self) -> Vec<HistoryItem> {
        self.0
            .into_iter()
            .map(|row| HistoryItem {
                has_position: row.has_position(),
                last_read_ms: ((row.device || row.visited || row.first_page)
                    && row.chapter.updated_ms > 0)
                    .then_some(row.chapter.updated_ms),
                chapter: row.chapter,
            })
            .collect()
    }
}
