//! The joined shelf owns its database. Never open a backup as a writable DB.
use std::{collections::BTreeSet, path::Path, time::Duration};

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{Chapter, Entry, metadata};
use chapters::Chapters;
use identity::{Identity, locator};

mod chapters;
mod identity;
pub(super) mod watch;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
struct Origin {
    format: String,
    source: String,
    source_id: String,
    key: String,
    url: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Binding {
    source_id: String,
    manga_key: String,
}

#[derive(Default, Debug, PartialEq, Serialize, Deserialize)]
struct Work {
    id: String,
    title: String,
    authors: BTreeSet<String>,
    categories: BTreeSet<String>,
    favorite: bool,
    origins: BTreeSet<Origin>,
    chapter_count: usize,
    read_count: usize,
    bookmark_count: usize,
    progress: Option<Chapter>,
    updated_ms: i64,
    binding: Option<Binding>,
    #[serde(default)]
    cover: String,
    #[serde(default)]
    viewer: String,
    #[serde(default)]
    viewer_conflict: bool,
}

impl Work {
    fn public(mut self) -> Result<Value> {
        // Use the same projection for old rows, list and detail. Never expose
        // internal conflict state, even after a progress-only save.
        self.cover = metadata::cover(&self.cover);
        self.viewer = if self.viewer_conflict {
            String::new()
        } else {
            metadata::viewer(&self.viewer).into()
        };
        let mut value = serde_json::to_value(self)?;
        if let Some(object) = value.as_object_mut() {
            object.remove("viewer_conflict");
        }
        Ok(value)
    }

    fn add_metadata(&mut self, entry: &Entry) -> bool {
        let mut changed = false;
        if self.cover.is_empty() {
            self.cover = metadata::cover(&entry.cover);
            changed |= !self.cover.is_empty();
        }
        let mode = metadata::viewer(&entry.viewer);
        if !self.viewer_conflict && !mode.is_empty() && mode != self.viewer {
            if self.viewer.is_empty() {
                self.viewer = mode.into();
            } else {
                // Sticky across imports: replaying either side must be a no-op.
                self.viewer.clear();
                self.viewer_conflict = true;
            }
            changed = true;
        }
        changed
    }

    fn add_origin(&mut self, origin: Origin) -> bool {
        // A later snapshot may identify a previously numeric source. Replace
        // only that placeholder, keeping every distinct public locator intact.
        if origin.format == "VeneraNext" && !origin.source_id.is_empty() {
            let fallback = format!("Venera/{}", origin.source_id);
            let same = |old: &Origin| {
                old.format == origin.format
                    && old.source_id == origin.source_id
                    && old.key == origin.key
                    && old.url == origin.url
            };
            if origin.source == fallback {
                if self
                    .origins
                    .iter()
                    .any(|old| same(old) && old.source != fallback)
                {
                    return false;
                }
            } else if !origin.source.is_empty() {
                let removed = self.origins.remove(&Origin {
                    source: fallback,
                    ..origin.clone()
                });
                return self.origins.insert(origin) || removed;
            }
        }
        self.origins.insert(origin)
    }
}

const SHELF: &str = "joined-shelf.sqlite3";

fn connect(dir: &Path, preview: bool) -> Result<Connection> {
    let path = dir.join(SHELF);
    let db = if !preview {
        std::fs::create_dir_all(dir)?;
        Connection::open(path)?
    } else if path.try_exists()? {
        Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?
    } else {
        Connection::open_in_memory()?
    };
    db.busy_timeout(Duration::from_secs(5))?;
    Ok(db)
}

fn init(db: &Connection, copy_shelf: bool) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS works (
             id TEXT PRIMARY KEY, updated_ms INTEGER NOT NULL, summary TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS details (id TEXT PRIMARY KEY, chapters TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS aliases (
             token TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(token,id)
         ) WITHOUT ROWID;"
    )?;
    if copy_shelf {
        for table in ["works", "details", "aliases"] {
            let exists: bool = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM original.sqlite_schema WHERE type='table' AND name=?1)",
                [table],
                |r| r.get(0),
            )?;
            if exists {
                db.execute_batch(&format!(
                    "INSERT INTO main.{table} SELECT * FROM original.{table}"
                ))?;
            }
        }
    }
    Ok(())
}

fn open(dir: &Path) -> Result<Connection> {
    let db = connect(dir, false)?;
    init(&db, false)?;
    Ok(db)
}

fn load(db: &Connection, id: &str) -> Result<(Work, Chapters)> {
    let (summary, chapters): (String, String) = db
        .prepare_cached("SELECT summary,chapters FROM works JOIN details USING(id) WHERE id=?1")?
        .query_row([id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?
        .context("joined work not found")?;
    Ok((
        serde_json::from_str(&summary)?,
        serde_json::from_str(&chapters)?,
    ))
}

fn save(db: &Connection, work: &mut Work, chapters: &mut Chapters) -> Result<()> {
    chapters.summarize(work);
    db.prepare_cached(
        "INSERT INTO works VALUES (?1,?2,?3) ON CONFLICT(id) DO UPDATE SET
         updated_ms=excluded.updated_ms, summary=excluded.summary",
    )?
    .execute(params![
        work.id,
        work.updated_ms,
        serde_json::to_string(work)?
    ])?;
    db.prepare_cached(
        "INSERT INTO details VALUES (?1,?2) ON CONFLICT(id) DO UPDATE SET chapters=excluded.chapters",
    )?
    .execute(params![work.id, serde_json::to_string(chapters)?])?;
    Ok(())
}

pub(super) fn forecast(dir: &Path, batches: &[(&str, &[Entry])]) -> anyhow::Result<Value> {
    apply(dir, batches, true)
}

pub(super) fn merge(dir: &Path, batches: &[(&str, &[Entry])]) -> anyhow::Result<Value> {
    apply(dir, batches, false)
}

// Counts refer to input entries. A replay contributes only to unchanged.
fn apply(dir: &Path, batches: &[(&str, &[Entry])], preview: bool) -> Result<Value> {
    let (mut imported, mut merged, mut unchanged) = (0usize, 0usize, 0usize);
    let mut examples = Vec::<(String, String)>::new();
    let mut inputs = Vec::new();
    for &(format, entries) in batches {
        ensure!(
            matches!(format, "Komikku" | "VeneraNext" | "Aidoku"),
            "unknown backup format"
        );
        inputs.extend(entries.iter().map(|entry| (format, entry)));
    }
    // Keep initial IDs and conflict resolution independent of backup ordering.
    inputs.sort_unstable_by_key(|&(format, e)| {
        (format, &e.source_id, &e.key, &e.title, e.updated_ms)
    });
    let prepared = Identity::prepare(inputs)?;
    // SQLite TEMP tables start failing only when a large preview spills to a
    // non-writable OS temp directory. Rehearse in an app-private disposable DB
    // instead. Drop the connection before its directory, including on error.
    let scratch = if preview && dir.is_dir() {
        Some(tempfile::Builder::new().prefix("shelf-preview-").tempdir_in(dir)?)
    } else {
        None
    };
    let mut db = if let Some(scratch) = &scratch {
        connect(scratch.path(), false)?
    } else {
        connect(dir, preview)?
    };
    let copy_shelf = preview && dir.join(SHELF).try_exists()?;
    if copy_shelf {
        let mut uri = url::Url::from_file_path(dir.join(SHELF).canonicalize()?)
            .map_err(|_| anyhow::anyhow!("invalid shelf path"))?;
        uri.set_query(Some("mode=ro"));
        db.execute("ATTACH DATABASE ?1 AS original", [uri.as_str()])?;
    }
    let tx = db.transaction_with_behavior(if preview {
        TransactionBehavior::Deferred
    } else {
        TransactionBehavior::Immediate
    })?;
    init(&tx, copy_shelf)?;
    let before: usize = tx.query_row("SELECT count(*) FROM works", [], |r| r.get(0))?;
    for (identity, entry) in prepared {
        let existing = identity.find(&tx)?;
        let (mut work, mut chapters) = match &existing {
            Some(id) => load(&tx, id)?,
            None => (
                Work {
                    id: identity.id.clone(),
                    ..Work::default()
                },
                Chapters::default(),
            ),
        };
        let mut changed = identity.register(&tx, &work.id)?;
        changed |= chapters.adopt_legacy_aidoku(&work)?;
        let origin = &identity.origin;
        let scope = (origin.format == "Aidoku")
            .then_some((origin.source_id.as_str(), origin.key.as_str()));
        changed |= chapters.add(&entry.chapters, Some(&origin.format), false, scope)?;
        changed |= work.add_origin(identity.origin);
        changed |= work.add_metadata(entry);
        let title = entry.title.trim();
        if work.title.is_empty() || title < work.title.as_str() {
            work.title = title.to_owned();
            changed = true;
        }
        for (set, values) in [
            (&mut work.authors, &entry.authors),
            (&mut work.categories, &entry.categories),
        ] {
            let before = set.len();
            set.extend(
                values
                    .iter()
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned),
            );
            changed |= before != set.len();
        }
        changed |= entry.favorite && !work.favorite || entry.updated_ms > work.updated_ms;
        work.favorite |= entry.favorite;
        work.updated_ms = work.updated_ms.max(entry.updated_ms);
        if changed {
            save(&tx, &mut work, &mut chapters)?;
            if existing.is_some() {
                merged += 1;
                if preview {
                    if let Some((_, title)) = examples.iter_mut().find(|(id, _)| id == &work.id) {
                        title.clone_from(&work.title);
                    } else if examples.len() < 5 {
                        examples.push((work.id, work.title));
                    }
                }
            } else {
                imported += 1;
            }
        } else {
            unchanged += 1;
        }
    }
    let mut result = json!({"imported": imported, "merged": merged, "unchanged": unchanged,
        "total": before + imported});
    if preview {
        tx.rollback()?;
        result["existing"] = json!(before);
        result["examples"] = Value::Array(
            examples
                .into_iter()
                .map(|(_, title)| Value::String(title))
                .collect(),
        );
    } else {
        tx.commit()?;
    }
    Ok(result)
}

// A shelf-only reader should never need a full catalogue fetch at startup.
// Binding is evidence of a visit in Sumi, independent of the backup's clock.
pub(super) fn overview(dir: &Path) -> Result<Value> {
    let db = connect(dir, true)?;
    let exists: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='works')", [], |r| r.get(0),
    )?;
    if !exists {
        return Ok(json!({"total":0,"recent":null}));
    }
    let tx = db.unchecked_transaction()?;
    let total: usize = tx.query_row("SELECT count(*) FROM works", [], |r| r.get(0))?;
    let recent: Option<String> = tx.query_row(
        "SELECT summary FROM works WHERE json_extract(summary,'$.progress') IS NOT NULL
         ORDER BY json_extract(summary,'$.binding') IS NOT NULL DESC,
                  json_extract(summary,'$.progress.updated_ms') DESC, id LIMIT 1", [], |r| r.get(0),
    ).optional()?;
    let recent = recent.map(|s| -> Result<Value> {
        let work: Work = serde_json::from_str(&s)?;
        Ok(json!({"id":work.id, "title":work.title, "progress":work.progress}))
    }).transpose()?;
    Ok(json!({"total":total, "recent":recent}))
}

pub(super) fn list(dir: &Path) -> anyhow::Result<Value> {
    let db = open(dir)?;
    // Sort already-loaded summaries, not a second SQLite TEMP copy of all JSON.
    let mut query = db.prepare("SELECT summary FROM works")?;
    let mut rows = query.query([])?;
    let mut works = Vec::<Work>::new();
    while let Some(row) = rows.next()? {
        works.push(serde_json::from_str(row.get_ref(0)?.as_str()?)?);
    }
    works.sort_unstable_by(|a,b| b.updated_ms.cmp(&a.updated_ms).then_with(|| a.id.cmp(&b.id)));
    let mut result = json!({});
    result["works"] = Value::Array(works.into_iter().map(Work::public).collect::<Result<_>>()?);
    Ok(result)
}

pub(super) fn get(dir: &Path, id: &str) -> anyhow::Result<Value> {
    let (work, chapters) = load(&open(dir)?, id)?;
    let mut value = work.public()?;
    value["chapters"] = serde_json::to_value(chapters.into_history())?;
    Ok(json!({"work": value}))
}

pub(super) fn progress(
    dir: &Path,
    id: &str,
    chapter: &Chapter,
    source_id: &str,
    manga_key: &str,
    keep_position: bool,
) -> anyhow::Result<()> {
    let scope = source_id.strip_prefix("aidoku:").map(|s| (s, manga_key));
    if scope.is_some() { super::aidoku::validate_identifier(manga_key)?; }
    let binding = Binding {
        source_id: locator(source_id),
        manga_key: if scope.is_some() { manga_key.into() } else { locator(manga_key) },
    };
    ensure!(
        !binding.source_id.is_empty() && !binding.manga_key.is_empty(),
        "missing shelf binding"
    );
    let mut db = open(dir)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (mut work, mut chapters) = load(&tx, id)?;
    chapters.adopt_legacy_aidoku(&work)?;
    let mut position = chapter.clone();
    if position.updated_ms <= 0 {
        position.updated_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_millis()
            .try_into()?;
    }
    // Compare across chapters inside the same write transaction as the binding.
    // Backup clocks (including work.updated_ms) cannot order device requests.
    if chapters
        .latest_device_ms()
        .is_some_and(|last| last >= position.updated_ms)
    {
        return Ok(());
    }
    if !chapters.add(std::slice::from_ref(&position), None, keep_position, scope)? {
        return Ok(());
    }
    if work.binding.as_ref() != Some(&binding) {
        watch::binding_changed(&tx, id)?;
    }
    work.binding = Some(binding);
    save(&tx, &mut work, &mut chapters)?;
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod regression;

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    pub(super) fn book(key: &str, author: &str) -> Entry {
        Entry {
            title: "星海 １".into(),
            key: key.into(),
            source_id: "42".into(),
            authors: vec![author.into()],
            ..Default::default()
        }
    }

    pub(super) fn chapter(number: u32, page: usize, updated_ms: i64) -> Chapter {
        Chapter {
            key: format!("/chapter/{number}"),
            number: Some(number.into()),
            page,
            updated_ms,
            ..Default::default()
        }
    }

    #[test]
    fn joins_both_backups_and_replays_in_either_order() -> Result<()> {
        let a = [Entry {
            categories: vec!["A".into()],
            chapters: vec![
                Chapter {
                    read: true,
                    ..chapter(1, 0, 12)
                },
                Chapter {
                    bookmarked: true,
                    ..chapter(3, 4, 24)
                },
            ],
            ..book("/comic/a", "Bob")
        }];
        let b = [Entry {
            title: "星海1".into(),
            favorite: true,
            categories: vec!["A".into(), "B".into()],
            chapters: vec![
                Chapter {
                    read: true,
                    ..chapter(2, 0, 18)
                },
                Chapter {
                    key: "3".into(),
                    total: 17,
                    ..chapter(3, 6, 27)
                },
                chapter(4, 0, 100),
            ],
            ..book("17", "ＢＯＢ")
        }];
        let dir = tempdir()?;
        let path = dir.path();
        let mut batches = [("Komikku", &a[..]), ("VeneraNext", &b[..])];
        let first = merge(path, &batches)?;
        assert_eq!(
            first,
            json!({"imported":1,"merged":1,"unchanged":0,"total":1})
        );
        let shelf = list(path)?;
        let work = &shelf["works"][0];
        assert_eq!(work["origins"].as_array().unwrap().len(), 2);
        assert_eq!(work["favorite"], true);
        assert_eq!(work["categories"], json!(["A", "B"]));
        assert_eq!(work["chapter_count"], 4);
        assert_eq!(work["read_count"], 2);
        assert_eq!(work["bookmark_count"], 1);
        assert_eq!(work["progress"]["bookmarked"], true);
        assert_eq!(work["progress"]["page"], 6);
        assert_eq!(work["progress"]["total"], 17);
        assert_eq!(work["progress"]["updated_ms"], 27);
        assert!(work["binding"].is_null());
        assert!(work.get("chapters").is_none());
        let id = work["id"].as_str().unwrap();
        let detail = get(path, id)?;
        let current = &detail["work"]["chapters"][2];
        assert_eq!(current["has_position"], true);
        assert_eq!(current["last_read_ms"], 27);
        assert_eq!(serde_json::from_value::<Chapter>(current.clone())?,
                   serde_json::from_value::<Chapter>(work["progress"].clone())?);
        batches.reverse();
        assert_eq!(
            merge(path, &batches)?,
            json!({"imported":0,"merged":0,"unchanged":2,"total":1})
        );
        assert_eq!(get(path, id)?, detail);
        let second = tempdir()?;
        assert_eq!(merge(second.path(), &batches)?, first);
        assert_eq!(get(second.path(), id)?, detail);
        Ok(())
    }

    #[test]
    fn separates_authors_volumes_missing_evidence_and_ambiguous_titles() -> Result<()> {
        let dir = tempdir()?;
        let path = dir.path();
        let one = [
            book("1", "甲"),
            book("2", "乙"),
            book("3", "乙"),
            book("4", ""),
        ];
        let two = [
            book("1", "丙"),
            book("2", "乙"),
            book("4", ""),
            Entry {
                title: "星海 ２".into(),
                ..book("5", "甲")
            },
        ];
        assert_eq!(
            merge(path, &[("Komikku", &one), ("VeneraNext", &two)])?["total"],
            8
        );
        assert_eq!(
            merge(path, &[("VeneraNext", &two), ("Komikku", &one)])?["unchanged"],
            8
        );
        Ok(())
    }

    #[test]
    fn ambiguity_in_the_second_batch_is_detected_before_merging() -> Result<()> {
        let dir = tempdir()?;
        let a = [book("1", "甲")];
        let b = [book("2", "甲"), book("3", "甲")];
        let batches = [("Komikku", &a[..]), ("VeneraNext", &b[..])];
        assert_eq!(merge(dir.path(), &batches)?["total"], 3);
        assert_eq!(merge(dir.path(), &batches[..1])?["unchanged"], 1);
        Ok(())
    }

    #[test]
    fn read_flag_without_page_does_not_reset_a_position() -> Result<()> {
        let a = [Entry {
            chapters: vec![chapter(1, 5, 20)],
            ..book("1", "甲")
        }];
        let b = [Entry {
            chapters: vec![Chapter {
                read: true,
                ..chapter(1, 0, 50)
            }],
            ..book("2", "甲")
        }];
        let left = ("Komikku", &a[..]);
        let right = ("VeneraNext", &b[..]);
        for (first, second) in [(left, right), (right, left)] {
            let dir = tempdir()?;
            merge(dir.path(), &[first])?;
            merge(dir.path(), &[second])?;
            let shelf = list(dir.path())?;
            let position = &shelf["works"][0]["progress"];
            assert_eq!(position["page"], 5);
            assert_eq!(position["read"], true);
            assert_eq!(position["updated_ms"], 20);
            assert_eq!(merge(dir.path(), &[first, second])?["unchanged"], 2);
        }
        Ok(())
    }

    #[test]
    fn site_path_trumps_display_name_and_drops_credentials() -> Result<()> {
        let dir = tempdir()?;
        let path = dir.path();
        let a = [Entry {
            url: "https://user:SECRET@EXAMPLE.org/book/5/?token=SECRET#SECRET".into(),
            cover: "https://example.org/SECRET".into(),
            chapters: vec![Chapter {
                key: "/c?id=1&access_token=SECRET".into(),
                ..chapter(1, 2, 1)
            }],
            ..book("/book/5?cookie=SECRET", "")
        }];
        let b = [Entry {
            title: "Other title".into(),
            ..book("http://example.org/book/5", "")
        }];
        assert_eq!(
            merge(path, &[("Komikku", &a), ("VeneraNext", &b)])?["total"],
            1
        );
        let shelf = list(path)?;
        let detail = get(path, shelf["works"][0]["id"].as_str().unwrap())?;
        assert!(!detail.to_string().contains("SECRET"));
        assert_eq!(detail["work"]["progress"]["key"], "/c?id=1");
        let bytes = std::fs::read(path.join("joined-shelf.sqlite3"))?;
        assert!(!bytes.windows(6).any(|w| w == b"SECRET"));
        Ok(())
    }

    #[test]
    fn same_site_conflicting_paths_are_not_text_matches() -> Result<()> {
        let dir = tempdir()?;
        let a = [book("https://example.org/volume/1", "小林")];
        let b = [book("https://example.org/volume/2", "小林")];
        assert_eq!(
            merge(dir.path(), &[("Komikku", &a), ("VeneraNext", &b)])?["total"],
            2
        );
        Ok(())
    }

    #[test]
    fn preserves_volume_boundaries_and_zero_based_pages() -> Result<()> {
        let dir = tempdir()?;
        let path = dir.path();
        let a = [Entry {
            chapters: vec![
                Chapter {
                    volume: Some(1.),
                    total: 8,
                    ..chapter(1, 8, 23)
                },
                Chapter {
                    volume: Some(2.),
                    read: true,
                    ..chapter(1, 0, 12)
                },
                chapter(1, 0, 55),
            ],
            ..book("/a", "甲")
        }];
        merge(path, &[("Komikku", &a)])?;
        let shelf = list(path)?;
        let work = &shelf["works"][0];
        assert_eq!(work["chapter_count"], 3);
        assert_eq!(work["progress"]["page"], 7);
        assert_eq!(work["progress"]["read"], false);
        assert_eq!(work["read_count"], 1);
        Ok(())
    }

    #[test]
    fn device_resume_survives_older_and_empty_imports() -> Result<()> {
        let dir = tempdir()?;
        let path = dir.path();
        let mut a = [Entry {
            chapters: vec![chapter(3, 8, 20)],
            ..book("/a", "A")
        }];
        merge(path, &[("Komikku", &a)])?;
        let shelf = list(path)?;
        let id = shelf["works"][0]["id"].as_str().unwrap();
        let local = Chapter {
            key: "local-3".into(),
            total: 12,
            ..chapter(3, 9, 25)
        };
        progress(path, id, &local, "device", "manga", false)?;
        assert_eq!(merge(path, &[("Komikku", &a)])?["unchanged"], 1);
        a[0].chapters = vec![
            Chapter {
                bookmarked: true,
                ..chapter(3, 0, 50)
            },
            chapter(7, 0, 100),
        ];
        merge(path, &[("Komikku", &a)])?;
        let work = &get(path, id)?["work"];
        assert_eq!(
            work["binding"],
            json!({"source_id":"device","manga_key":"manga"})
        );
        assert_eq!(work["progress"]["page"], 9);
        assert_eq!(work["progress"]["key"], "local-3");
        assert_eq!(work["progress"]["updated_ms"], 25);
        assert_eq!(work["progress"]["bookmarked"], true);
        progress(path, id, &chapter(4, 0, 60), "device", "manga", false)?;
        assert_eq!(get(path, id)?["work"]["progress"]["key"], "/chapter/4");
        assert!(progress(path, "missing", &local, "device", "manga", false).is_err());
        Ok(())
    }

    #[test]
    fn failed_second_batch_rolls_back_inserts_updates_and_aliases() -> Result<()> {
        let dir = tempdir()?;
        let path = dir.path();
        let mut a = [book("/a", "A"), book("/b", "B")];
        merge(path, &[("Komikku", &a[..1])])?;
        let before = list(path)?;
        a[0].favorite = true;
        let mut b = [Entry {
            chapters: vec![chapter(1, 0, 0)],
            ..book("/c", "C")
        }];
        b[0].chapters[0].number = Some(f64::NAN);
        assert!(merge(path, &[("Komikku", &a), ("VeneraNext", &b)]).is_err());
        assert_eq!(list(path)?, before);
        assert_eq!(merge(path, &[("Komikku", &a)])?["imported"], 1);
        Ok(())
    }
}
