use super::Counts;
use super::privacy::{safe, valid_identity, valid_key};
use anyhow::{Result, ensure};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

// These column lists are the entire wire contract. In particular: no cover
// URLs, descriptions, errors, health checks, opaque preferences or scripts.
// Only static identifiers defined below can become part of a SQL statement.
macro_rules! reading_table {
    ($name:ident, $table:literal, $($col:ident : $ty:ty),+ $(,)?) => {
        #[derive(Debug, PartialEq, Serialize, Deserialize)]
        #[serde(deny_unknown_fields)]
        pub(super) struct $name { $(pub(super) $col: $ty),+ }
        impl $name {
            const FIELDS: &'static [&'static str] = &[$(stringify!($col)),+];
            fn all(conn: &Connection) -> Result<Vec<Self>> {
                let sql = format!("SELECT {} FROM {} ORDER BY work_key", Self::FIELDS.join(","), $table);
                let mut stmt = conn.prepare(&sql)?;
                let rows = stmt.query_map([], |row| Ok(Self { $($col: row.get(stringify!($col))?),+ }))?;
                Ok(rows.collect::<rusqlite::Result<_>>()?)
            }
            pub(super) fn insert(&self, conn: &Connection) -> Result<()> {
                let sql = format!("INSERT INTO {} ({}) VALUES ({})", $table, Self::FIELDS.join(","),
                    vec!["?"; Self::FIELDS.len()].join(","));
                conn.prepare_cached(&sql)?.execute(params![$(self.$col),+])?;
                Ok(())
            }
        }
    }
}

reading_table!(Work, "online_works",
    work_key: String, source_id: String, manga_key: String, title: String, author: String,
    viewer: String, category: String, in_library: bool, total_chapters: u32, unread_count: u32,
    latest_chapter: Option<String>, latest_chapter_key: Option<String>,
    last_chapter_key: Option<String>, last_chapter_title: Option<String>, last_chapter_number: Option<f64>,
    last_page: u32, last_page_count: u32, last_page_fraction: f64,
    last_read_at: Option<i64>, added_at: i64, updated_at: i64,
);
reading_table!(Follow, "followed_works",
    work_key: String, source_id: String, manga_key: String, title: String, unread_count: u32,
    latest_chapter: Option<String>, latest_chapter_key: Option<String>, known_chapters_json: String, updated_at: i64,
);
reading_table!(Chapter, "chapter_read_states",
    work_key: String, chapter_key: String, current_page: u32, page_count: u32, completed: bool,
    explicitly_unread: bool, updated_at: i64,
);
reading_table!(Anchor, "chapter_anchors",
    work_key: String, chapter_key: String, page: u32, page_count: u32, visual_anchor: String,
);
reading_table!(Edition, "online_editions",
    work_key: String, stable_key: String, source_id: String, manga_key: String,
    title: String, source_name: String, active: bool,
);

fn optional(value: &Option<String>) -> bool {
    value.as_deref().is_none_or(safe)
}
fn valid_position(page: u32, count: u32) -> bool {
    page < count || (page == 0 && count == 0)
}

impl Work {
    fn valid(&self) -> bool {
        valid_identity(&self.work_key, &self.source_id, &self.manga_key)
            && [&self.title, &self.author, &self.viewer, &self.category]
                .into_iter()
                .all(|s| safe(s))
            && [
                &self.latest_chapter,
                &self.latest_chapter_key,
                &self.last_chapter_key,
                &self.last_chapter_title,
            ]
            .into_iter()
            .all(optional)
            && valid_position(self.last_page, self.last_page_count)
            && (0.0..=1.0).contains(&self.last_page_fraction)
            && self.last_chapter_number.is_none_or(f64::is_finite)
            && self.last_read_at.is_none_or(|t| t >= 0)
            && self.updated_at >= 0
            && self.added_at >= 0
    }
}

impl Follow {
    fn valid(&self) -> bool {
        valid_identity(&self.work_key, &self.source_id, &self.manga_key)
            && safe(&self.title)
            && optional(&self.latest_chapter)
            && optional(&self.latest_chapter_key)
            && self.updated_at >= 0
            && serde_json::from_str::<Vec<String>>(&self.known_chapters_json)
                .is_ok_and(|keys| keys.iter().all(|s| !s.is_empty() && safe(s)))
    }
}

impl Edition {
    fn valid(&self) -> bool {
        valid_identity(&self.work_key, &self.source_id, &self.manga_key)
            && valid_key(&self.stable_key)
            && !self.title.trim().is_empty()
            && safe(&self.title)
            && safe(&self.source_name)
    }
}

impl Chapter {
    pub(super) fn key(&self) -> (&str, &str) {
        (&self.work_key, &self.chapter_key)
    }
    fn valid(&self) -> bool {
        valid_key(&self.work_key)
            && !self.chapter_key.trim().is_empty()
            && safe(&self.chapter_key)
            && valid_position(self.current_page, self.page_count)
            && self.updated_at >= 0
            && !(self.completed && self.explicitly_unread)
    }
}
impl Anchor {
    pub(super) fn key(&self) -> (&str, &str) {
        (&self.work_key, &self.chapter_key)
    }
    pub(super) fn matches(&self, chapter: &Chapter) -> bool {
        !chapter.explicitly_unread
            && self.page_count > 0
            && self.page_count == chapter.page_count
            && self.page == chapter.current_page
    }
    fn valid(&self, chapters: &HashMap<(&str, &str), &Chapter>) -> bool {
        if self.visual_anchor.len() > 256
            || !chapters.get(&self.key()).is_some_and(|c| self.matches(c))
        {
            return false;
        }
        let Some(features) = self
            .visual_anchor
            .strip_prefix(&format!("v1.{}.{}.", self.page, self.page_count))
        else {
            return false;
        };
        let parts: Vec<_> = features.split('.').collect();
        parts.len() == 3
            && parts.iter().all(|s| {
                *s == "-"
                    || (s.len() == 64
                        && s.bytes()
                            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f')))
            })
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Reading {
    version: u8,
    pub(super) works: Vec<Work>,
    pub(super) chapters: Vec<Chapter>,
    pub(super) editions: Vec<Edition>,
    pub(super) anchors: Vec<Anchor>,
    pub(super) follows: Vec<Follow>,
}

impl Reading {
    pub(super) fn snapshot(conn: &Connection) -> Result<Self> {
        Ok(Self {
            version: 1,
            works: Work::all(conn)?,
            chapters: Chapter::all(conn)?,
            editions: Edition::all(conn)?,
            anchors: Anchor::all(conn)?,
            follows: Follow::all(conn)?,
        })
    }

    pub(super) fn filter(&mut self, private: &HashSet<String>) -> Counts {
        self.works.retain(|r| !private.contains(&r.work_key));
        self.chapters.retain(|r| !private.contains(&r.work_key));
        self.follows.retain(|r| !private.contains(&r.work_key));
        self.anchors.retain(|r| !private.contains(&r.work_key));
        self.editions
            .retain(|r| !private.contains(&r.work_key) && !private.contains(&r.stable_key));
        let before = self.len();
        // Never export half of a relationship whose origin is unsafe.
        let blocked: HashSet<_> = self
            .editions
            .iter()
            .filter(|e| !e.valid())
            .map(|e| e.stable_key.clone())
            .collect();
        self.editions.retain(|r| !blocked.contains(&r.stable_key));
        self.works.retain(Work::valid);
        self.chapters.retain(Chapter::valid);
        self.follows.retain(Follow::valid);
        let chapters = self.chapters.iter().map(|c| (c.key(), c)).collect();
        self.anchors.retain(|r| r.valid(&chapters));
        Counts {
            works: self.works.len(),
            chapters: self.chapters.len(),
            editions: self.editions.len(),
            anchors: self.anchors.len(),
            follows: self.follows.len(),
            skipped: before - self.len(),
            unchanged: 0,
            conflicts: 0,
        }
    }

    fn len(&self) -> usize {
        self.works.len()
            + self.follows.len()
            + self.chapters.len()
            + self.anchors.len()
            + self.editions.len()
    }
    pub(super) fn validate(&self) -> Result<()> {
        ensure!(
            self.version == 1 && self.len() <= 250_000,
            "阅读备份版本或数量不受支持"
        );
        let mut works = HashSet::new();
        let mut follows = HashSet::new();
        let mut anchors = HashSet::new();
        let mut chapters = HashMap::new();
        let mut editions = HashMap::new();
        let mut active = HashSet::new();
        ensure!(
            self.works
                .iter()
                .all(|w| w.valid() && works.insert(&w.work_key)),
            "在线作品无效或重复"
        );
        ensure!(
            self.follows
                .iter()
                .all(|f| f.valid() && follows.insert(&f.work_key)),
            "追更记录无效或重复"
        );
        ensure!(
            self.chapters
                .iter()
                .all(|c| c.valid() && chapters.insert(c.key(), c).is_none()),
            "章节状态无效或重复"
        );
        ensure!(
            self.anchors
                .iter()
                .all(|a| a.valid(&chapters) && anchors.insert(a.key())),
            "画面特征与章节不匹配"
        );
        for e in &self.editions {
            ensure!(
                e.valid()
                    && editions.insert(&e.work_key, &e.stable_key).is_none()
                    && (!e.active || active.insert(&e.stable_key)),
                "版本记录无效或重复"
            );
        }
        ensure!(
            editions
                .values()
                .all(|root| editions.get(root) == Some(root)),
            "版本缺少原始作品"
        );
        Ok(())
    }
}
