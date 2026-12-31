//! Online manga shelf, chapter-level progress tracking, and reading history
//! stored in `yejian_v6.sqlite3` (`online_works` + existing `followed_works` /
//! `chapter_read_states` tables).
//!
//! Design guarantees:
//! - 100% additive schema (never modifies `yejian-core`'s `library.sqlite3`).
//! - Adding an online work to the shelf automatically registers it in
//!   `followed_works` for identity-preserving checks. Only explicit migration changes source.
//! - Removing an online work from the shelf unfollows it while optionally
//!   preserving reading history and chapter states (zero data loss).
//! - Half-read chapters never get falsely promoted to `completed` (E04).

mod progress_counts;

use std::collections::{HashMap, HashSet};

use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::extra_db::{ChapterReadState, ExtraDb, FollowedWorkRecord};
use crate::http_util::now_millis;

pub const ONLINE_WORKS_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS online_works (
    work_key TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    manga_key TEXT NOT NULL,
    title TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    cover_url TEXT,
    description TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    viewer TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT '',
    in_library INTEGER NOT NULL DEFAULT 0,
    total_chapters INTEGER NOT NULL DEFAULT 0,
    unread_count INTEGER NOT NULL DEFAULT 0,
    latest_chapter TEXT,
    latest_chapter_key TEXT,
    last_chapter_key TEXT,
    last_chapter_title TEXT,
    last_chapter_number REAL,
    last_page INTEGER NOT NULL DEFAULT 0,
    last_page_count INTEGER NOT NULL DEFAULT 0,
    last_page_fraction REAL NOT NULL DEFAULT 0.0,
    last_read_at INTEGER,
    added_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_online_works_library
    ON online_works(in_library, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_online_works_read
    ON online_works(last_read_at DESC);
";

/// Canonical `work_key` for an online manga across shelf, updates, and chapter read states.
pub fn make_work_key(source_id: &str, manga_key: &str) -> String {
    format!("{}::{}", source_id.trim(), manga_key.trim())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OnlineWorkRecord {
    pub work_key: String,
    pub source_id: String,
    pub manga_key: String,
    pub title: String,
    pub author: String,
    pub cover_url: Option<String>,
    pub description: String,
    pub tags: Vec<String>,
    pub viewer: String,
    pub category: String,
    pub in_library: bool,
    pub total_chapters: usize,
    pub unread_count: usize,
    pub latest_chapter: Option<String>,
    pub latest_chapter_key: Option<String>,
    pub last_chapter_key: Option<String>,
    pub last_chapter_title: Option<String>,
    pub last_chapter_number: Option<f64>,
    pub last_page: usize,
    pub last_page_count: usize,
    pub last_page_fraction: f32,
    pub last_read_at: Option<i64>,
    pub added_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct OnlineWorkUpsert {
    pub source_id: String,
    pub manga_key: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub cover_url: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub viewer: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub in_library: Option<bool>,
    #[serde(default)]
    pub total_chapters: Option<usize>,
    #[serde(default)]
    pub latest_chapter: Option<String>,
    #[serde(default)]
    pub latest_chapter_key: Option<String>,
    #[serde(default)]
    pub known_chapter_keys: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct OnlineProgressInput {
    #[serde(default)]
    pub visual_anchor: Option<String>,
    pub source_id: String,
    pub manga_key: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub cover_url: Option<String>,
    #[serde(default)]
    pub viewer: Option<String>,
    pub chapter_key: String,
    #[serde(default)]
    pub chapter_title: Option<String>,
    #[serde(default)]
    pub chapter_number: Option<f64>,
    #[serde(default)]
    pub page: usize,
    #[serde(default)]
    pub page_count: usize,
    #[serde(default)]
    pub page_fraction: f32,
    #[serde(default)]
    pub completed: Option<bool>,
    #[serde(default)]
    pub explicitly_unread: Option<bool>,
    #[serde(default)]
    pub total_chapters: Option<usize>,
    #[serde(default)]
    pub known_chapter_keys: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ChapterMarkItem {
    pub chapter_key: String,
    #[serde(default)]
    pub page_count: Option<usize>,
}

pub fn init_online_works_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(ONLINE_WORKS_SCHEMA)
        .context("initialize online_works table in yejian_v6.sqlite3")
}

fn row_to_online_work(row: &rusqlite::Row<'_>) -> rusqlite::Result<OnlineWorkRecord> {
    let tags_raw: String = row.get(7)?;
    let tags: Vec<String> = serde_json::from_str(&tags_raw).unwrap_or_default();
    Ok(OnlineWorkRecord {
        work_key: row.get(0)?,
        source_id: row.get(1)?,
        manga_key: row.get(2)?,
        title: row.get(3)?,
        author: row.get(4)?,
        cover_url: row.get(5)?,
        description: row.get(6)?,
        tags,
        viewer: row.get(8)?,
        category: row.get(9)?,
        in_library: row.get::<_, i64>(10)? != 0,
        total_chapters: row.get::<_, i64>(11)?.max(0) as usize,
        unread_count: row.get::<_, i64>(12)?.max(0) as usize,
        latest_chapter: row.get(13)?,
        latest_chapter_key: row.get(14)?,
        last_chapter_key: row.get(15)?,
        last_chapter_title: row.get(16)?,
        last_chapter_number: row.get(17)?,
        last_page: row.get::<_, i64>(18)?.max(0) as usize,
        last_page_count: row.get::<_, i64>(19)?.max(0) as usize,
        last_page_fraction: (row.get::<_, f64>(20)? as f32).clamp(0.0, 1.0),
        last_read_at: row.get(21)?,
        added_at: row.get(22)?,
        updated_at: row.get(23)?,
    })
}

const SELECT_ONLINE_WORK_COLS: &str = "
    work_key, source_id, manga_key, title, author, cover_url, description,
    tags_json, viewer, category, in_library, total_chapters, unread_count,
    latest_chapter, latest_chapter_key, last_chapter_key, last_chapter_title,
    last_chapter_number, last_page, last_page_count, last_page_fraction,
    last_read_at, added_at, updated_at
";

pub(crate) fn read_online_work_conn(conn: &Connection, work_key: &str) -> Result<Option<OnlineWorkRecord>> {
    conn.query_row(
        &format!("SELECT {SELECT_ONLINE_WORK_COLS} FROM online_works WHERE work_key = ?1"),
        params![work_key],
        row_to_online_work,
    )
    .optional()
    .map_err(Into::into)
}

fn write_online_work_conn(conn: &Connection, rec: &OnlineWorkRecord) -> Result<()> {
    let tags_json = serde_json::to_string(&rec.tags)?;
    conn.execute(
        "INSERT INTO online_works(
             work_key, source_id, manga_key, title, author, cover_url, description,
             tags_json, viewer, category, in_library, total_chapters, unread_count,
             latest_chapter, latest_chapter_key, last_chapter_key, last_chapter_title,
             last_chapter_number, last_page, last_page_count, last_page_fraction,
             last_read_at, added_at, updated_at
         ) VALUES(
             ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24
         )
         ON CONFLICT(work_key) DO UPDATE SET
             source_id = excluded.source_id,
             manga_key = excluded.manga_key,
             title = excluded.title,
             author = excluded.author,
             cover_url = COALESCE(excluded.cover_url, online_works.cover_url),
             description = excluded.description,
             tags_json = excluded.tags_json,
             viewer = excluded.viewer,
             category = excluded.category,
             in_library = excluded.in_library,
             total_chapters = excluded.total_chapters,
             unread_count = excluded.unread_count,
             latest_chapter = COALESCE(excluded.latest_chapter, online_works.latest_chapter),
             latest_chapter_key = COALESCE(excluded.latest_chapter_key, online_works.latest_chapter_key),
             last_chapter_key = excluded.last_chapter_key,
             last_chapter_title = excluded.last_chapter_title,
             last_chapter_number = excluded.last_chapter_number,
             last_page = excluded.last_page,
             last_page_count = excluded.last_page_count,
             last_page_fraction = excluded.last_page_fraction,
             last_read_at = excluded.last_read_at,
             added_at = excluded.added_at,
             updated_at = excluded.updated_at",
        params![
            rec.work_key,
            rec.source_id,
            rec.manga_key,
            rec.title,
            rec.author,
            rec.cover_url,
            rec.description,
            tags_json,
            rec.viewer,
            rec.category,
            if rec.in_library { 1 } else { 0 },
            rec.total_chapters as i64,
            rec.unread_count as i64,
            rec.latest_chapter,
            rec.latest_chapter_key,
            rec.last_chapter_key,
            rec.last_chapter_title,
            rec.last_chapter_number,
            rec.last_page as i64,
            rec.last_page_count as i64,
            f64::from(rec.last_page_fraction.clamp(0.0, 1.0)),
            rec.last_read_at,
            rec.added_at,
            rec.updated_at,
        ],
    )?;
    Ok(())
}

pub(crate) fn recompute_unread_count_conn(
    conn: &Connection,
    work_key: &str,
    known_keys: &[String],
    fallback_total: usize,
) -> Result<usize> {
    let mut stmt = conn.prepare(
        "SELECT chapter_key, completed, explicitly_unread
         FROM chapter_read_states WHERE work_key = ?1",
    )?;
    let rows = stmt
        .query_map(params![work_key], |row| {
            let key: String = row.get(0)?;
            let completed = row.get::<_, i64>(1)? != 0;
            let explicitly_unread = row.get::<_, i64>(2)? != 0;
            Ok((key, completed && !explicitly_unread))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let completed_set: HashSet<String> = rows
        .into_iter()
        .filter_map(|(k, done)| if done { Some(k) } else { None })
        .collect();

    if !known_keys.is_empty() && known_keys.len() >= fallback_total {
        let unread = known_keys
            .iter()
            .filter(|k| !completed_set.contains(*k))
            .count();
        return Ok(unread);
    }

    if fallback_total > 0 {
        return Ok(fallback_total.saturating_sub(completed_set.len()));
    }

    Ok(0)
}

fn read_followed_known_keys_conn(conn: &Connection, work_key: &str) -> Result<Vec<String>> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT known_chapters_json FROM followed_works WHERE work_key = ?1",
            params![work_key],
            |row| row.get(0),
        )
        .optional()?;
    Ok(raw
        .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default())
}

impl ExtraDb {
    pub fn get_online_work(&self, work_key: &str) -> Result<Option<OnlineWorkRecord>> {
        let conn = self.lock_conn()?;
        read_online_work_conn(&conn, work_key)
    }

    pub fn list_online_works(
        &self,
        only_in_library: bool,
        only_with_history: bool,
        q: &str,
        category: &str,
    ) -> Result<Vec<OnlineWorkRecord>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(&format!(
            "SELECT {SELECT_ONLINE_WORK_COLS}
             FROM online_works
             ORDER BY COALESCE(last_read_at, 0) DESC, updated_at DESC, title COLLATE NOCASE ASC"
        ))?;
        let rows = stmt
            .query_map([], row_to_online_work)?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let q_lower = q.trim().to_ascii_lowercase();
        let cat = category.trim();
        let filtered = rows
            .into_iter()
            .filter(|w| {
                if only_in_library && !w.in_library {
                    return false;
                }
                if only_with_history && w.last_read_at.is_none() && w.last_chapter_key.is_none() {
                    return false;
                }
                if !cat.is_empty() && cat != "all" && cat != "全部" && w.category != cat {
                    return false;
                }
                if !q_lower.is_empty() {
                    let hit_title = w.title.to_ascii_lowercase().contains(&q_lower);
                    let hit_author = w.author.to_ascii_lowercase().contains(&q_lower);
                    let hit_cat = w.category.to_ascii_lowercase().contains(&q_lower);
                    let hit_tag = w
                        .tags
                        .iter()
                        .any(|t| t.to_ascii_lowercase().contains(&q_lower));
                    if !hit_title && !hit_author && !hit_cat && !hit_tag {
                        return false;
                    }
                }
                true
            })
            .collect();
        Ok(filtered)
    }

    /// Adds or updates an online work on the shelf and keeps `followed_works` synchronized.
    pub fn upsert_online_work(&self, patch: OnlineWorkUpsert) -> Result<OnlineWorkRecord> {
        let source_id = patch.source_id.trim().to_string();
        let manga_key = patch.manga_key.trim().to_string();
        if source_id.is_empty() || manga_key.is_empty() {
            bail!("source_id and manga_key must not be empty");
        }
        let work_key = make_work_key(&source_id, &manga_key);
        let now = now_millis();

        let conn = self.lock_conn()?;
        let existing = read_online_work_conn(&conn, &work_key)?;
        let prev_known = read_followed_known_keys_conn(&conn, &work_key)?;
        let known_keys = patch
            .known_chapter_keys
            .filter(|k| !k.is_empty())
            .unwrap_or(prev_known);

        let in_library = patch
            .in_library
            .unwrap_or_else(|| existing.as_ref().map(|e| e.in_library).unwrap_or(true));

        let title = patch
            .title
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| existing.as_ref().map(|e| e.title.clone()))
            .unwrap_or_else(|| manga_key.clone());

        let author = patch
            .author
            .map(|s| s.trim().to_string())
            .or_else(|| existing.as_ref().map(|e| e.author.clone()))
            .unwrap_or_default();

        let cover_url = patch
            .cover_url
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| existing.as_ref().and_then(|e| e.cover_url.clone()));

        let description = patch
            .description
            .map(|s| s.trim().to_string())
            .or_else(|| existing.as_ref().map(|e| e.description.clone()))
            .unwrap_or_default();

        let tags = patch
            .tags
            .or_else(|| existing.as_ref().map(|e| e.tags.clone()))
            .unwrap_or_default();

        let viewer = patch
            .viewer
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| existing.as_ref().map(|e| e.viewer.clone()))
            .unwrap_or_default();

        let category = patch
            .category
            .map(|s| s.trim().to_string())
            .or_else(|| existing.as_ref().map(|e| e.category.clone()))
            .unwrap_or_default();

        let total_chapters = patch
            .total_chapters
            .filter(|n| *n > 0)
            .or_else(|| {
                if !known_keys.is_empty() {
                    Some(known_keys.len())
                } else {
                    existing.as_ref().map(|e| e.total_chapters)
                }
            })
            .unwrap_or(0);

        let unread_count =
            recompute_unread_count_conn(&conn, &work_key, &known_keys, total_chapters)?;

        let latest_chapter = patch
            .latest_chapter
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| existing.as_ref().and_then(|e| e.latest_chapter.clone()));

        let latest_chapter_key = patch
            .latest_chapter_key
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| existing.as_ref().and_then(|e| e.latest_chapter_key.clone()));

        let added_at = if in_library {
            existing
                .as_ref()
                .filter(|e| e.in_library && e.added_at > 0)
                .map(|e| e.added_at)
                .unwrap_or(now)
        } else {
            existing.as_ref().map(|e| e.added_at).unwrap_or(0)
        };

        let rec = OnlineWorkRecord {
            work_key: work_key.clone(),
            source_id: source_id.clone(),
            manga_key: manga_key.clone(),
            title: title.clone(),
            author,
            cover_url: cover_url.clone(),
            description,
            tags,
            viewer,
            category,
            in_library,
            total_chapters,
            unread_count,
            latest_chapter: latest_chapter.clone(),
            latest_chapter_key: latest_chapter_key.clone(),
            last_chapter_key: existing.as_ref().and_then(|e| e.last_chapter_key.clone()),
            last_chapter_title: existing.as_ref().and_then(|e| e.last_chapter_title.clone()),
            last_chapter_number: existing.as_ref().and_then(|e| e.last_chapter_number),
            last_page: existing.as_ref().map(|e| e.last_page).unwrap_or(0),
            last_page_count: existing.as_ref().map(|e| e.last_page_count).unwrap_or(0),
            last_page_fraction: existing
                .as_ref()
                .map(|e| e.last_page_fraction)
                .unwrap_or(0.0),
            last_read_at: existing.as_ref().and_then(|e| e.last_read_at),
            added_at,
            updated_at: now,
        };
        write_online_work_conn(&conn, &rec)?;

        if in_library {
            let known_json = serde_json::to_string(&known_keys)?;
            conn.execute(
                "INSERT INTO followed_works(
                     work_key, source_id, manga_key, title, cover_url, unread_count,
                     latest_chapter, latest_chapter_key, known_chapters_json,
                     updated_at, last_checked_at, health, last_error
                 ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,'healthy',NULL)
                 ON CONFLICT(work_key) DO UPDATE SET
                     source_id = excluded.source_id,
                     manga_key = excluded.manga_key,
                     title = excluded.title,
                     cover_url = COALESCE(excluded.cover_url, followed_works.cover_url),
                     unread_count = excluded.unread_count,
                     latest_chapter = COALESCE(excluded.latest_chapter, followed_works.latest_chapter),
                     latest_chapter_key = COALESCE(excluded.latest_chapter_key, followed_works.latest_chapter_key),
                     known_chapters_json = CASE
                         WHEN excluded.known_chapters_json != '[]' THEN excluded.known_chapters_json
                         ELSE followed_works.known_chapters_json
                     END,
                     updated_at = excluded.updated_at",
                params![
                    work_key,
                    source_id,
                    manga_key,
                    title,
                    cover_url,
                    unread_count as i64,
                    latest_chapter,
                    latest_chapter_key,
                    known_json,
                    now,
                    now,
                ],
            )?;
        } else {
            let _ = conn.execute(
                "DELETE FROM followed_works WHERE work_key = ?1",
                params![work_key],
            );
        }

        Ok(rec)
    }

    /// Records reading progress for an online manga chapter (updating both
    /// `chapter_read_states` and the work's latest resume anchor + history).
    pub fn record_online_progress(
        &self,
        input: OnlineProgressInput,
    ) -> Result<(OnlineWorkRecord, ChapterReadState)> {
        let source_id = input.source_id.trim().to_string();
        let manga_key = input.manga_key.trim().to_string();
        let chapter_key = input.chapter_key.trim().to_string();
        if source_id.is_empty() || manga_key.is_empty() || chapter_key.is_empty() {
            bail!("source_id, manga_key and chapter_key must not be empty");
        }
        if !input.page_fraction.is_finite() {
            bail!("invalid page fraction");
        }
        let work_key = make_work_key(&source_id, &manga_key);
        let now = now_millis();

        let mut guard = self.lock_conn()?;
        let conn = guard.transaction()?;
        let existing = read_online_work_conn(&conn, &work_key)?;
        if existing.as_ref().is_some_and(|w| w.source_id != source_id || w.manga_key != manga_key) {
            bail!("mismatched progress identity");
        }
        let prev_ch: Option<ChapterReadState> = conn
            .query_row(
                "SELECT work_key, chapter_key, current_page, page_count, completed, explicitly_unread, updated_at
                 FROM chapter_read_states WHERE work_key = ?1 AND chapter_key = ?2",
                params![work_key, chapter_key],
                |row| {
                    Ok(ChapterReadState {
                        work_key: row.get(0)?,
                        chapter_key: row.get(1)?,
                        current_page: row.get::<_, i64>(2)?.max(0) as usize,
                        page_count: row.get::<_, i64>(3)?.max(0) as usize,
                        completed: row.get::<_, i64>(4)? != 0,
                        explicitly_unread: row.get::<_, i64>(5)? != 0,
                        updated_at: row.get(6)?,
                    })
                },
            )
            .optional()?;

        let page_count = if input.page_count > 0 {
            input.page_count
        } else {
            prev_ch.as_ref().map(|c| c.page_count).unwrap_or(0)
        };
        let explicitly_unread = input.explicitly_unread.unwrap_or(false);
        let clamped_page = if explicitly_unread {
            0
        } else if page_count > 0 {
            input.page.min(page_count.saturating_sub(1))
        } else {
            input.page
        };

        // Strict E04 rule: half-read pages NEVER mark a chapter completed.
        // Only explicit `completed: true` or reaching the genuine last page does.
        let completed = if explicitly_unread {
            false
        } else {
            let inferred_last = page_count > 0 && clamped_page + 1 >= page_count;
            let requested = input.completed.unwrap_or(inferred_last);
            requested || prev_ch.as_ref().is_some_and(|c| c.completed && !c.explicitly_unread)
        };

        let ch_state = ChapterReadState {
            work_key: work_key.clone(),
            chapter_key: chapter_key.clone(),
            current_page: clamped_page,
            page_count,
            completed,
            explicitly_unread,
            updated_at: now,
        };
        // A clamped page cannot carry the offset/descriptor of the requested page.
        let page_fraction = if explicitly_unread || clamped_page != input.page {
            0.0
        } else {
            input.page_fraction.clamp(0.0, 1.0)
        };

        conn.execute(
            "INSERT INTO chapter_read_states(
                 work_key, chapter_key, current_page, page_count, completed, explicitly_unread, updated_at
             ) VALUES(?1,?2,?3,?4,?5,?6,?7)
             ON CONFLICT(work_key, chapter_key) DO UPDATE SET
                 current_page = excluded.current_page,
                 page_count = excluded.page_count,
                 completed = excluded.completed,
                 explicitly_unread = excluded.explicitly_unread,
                 updated_at = excluded.updated_at",
            params![
                ch_state.work_key,
                ch_state.chapter_key,
                ch_state.current_page as i64,
                ch_state.page_count as i64,
                if ch_state.completed { 1 } else { 0 },
                if ch_state.explicitly_unread { 1 } else { 0 },
                ch_state.updated_at,
            ],
        )?;

        let prev_known = read_followed_known_keys_conn(&conn, &work_key)?;
        let (total_chapters, unread_count) = progress_counts::counts(
            &conn, &work_key, existing.as_ref(), &prev_known,
            input.known_chapter_keys.as_deref(), input.total_chapters,
        )?;

        let title = input
            .title
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| existing.as_ref().map(|e| e.title.clone()))
            .unwrap_or_else(|| manga_key.clone());

        let author = input
            .author
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| existing.as_ref().map(|e| e.author.clone()))
            .unwrap_or_default();

        let cover_url = input
            .cover_url
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| existing.as_ref().and_then(|e| e.cover_url.clone()));

        let viewer = input
            .viewer
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| existing.as_ref().map(|e| e.viewer.clone()))
            .unwrap_or_default();

        let rec = OnlineWorkRecord {
            work_key: work_key.clone(),
            source_id: source_id.clone(),
            manga_key: manga_key.clone(),
            title,
            author,
            cover_url,
            description: existing
                .as_ref()
                .map(|e| e.description.clone())
                .unwrap_or_default(),
            tags: existing.as_ref().map(|e| e.tags.clone()).unwrap_or_default(),
            viewer,
            category: existing
                .as_ref()
                .map(|e| e.category.clone())
                .unwrap_or_default(),
            in_library: existing.as_ref().map(|e| e.in_library).unwrap_or(false),
            total_chapters,
            unread_count,
            latest_chapter: existing.as_ref().and_then(|e| e.latest_chapter.clone()),
            latest_chapter_key: existing.as_ref().and_then(|e| e.latest_chapter_key.clone()),
            last_chapter_key: Some(chapter_key),
            last_chapter_title: input
                .chapter_title
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .or_else(|| existing.as_ref().and_then(|e| e.last_chapter_title.clone())),
            last_chapter_number: input
                .chapter_number
                .or_else(|| existing.as_ref().and_then(|e| e.last_chapter_number)),
            last_page: clamped_page,
            last_page_count: page_count,
            last_page_fraction: page_fraction,
            last_read_at: Some(now),
            added_at: existing.as_ref().map(|e| e.added_at).unwrap_or(0),
            updated_at: now,
        };
        write_online_work_conn(&conn, &rec)?;

        // Sync unread count back to followed_works if currently followed.
        conn.execute(
            "UPDATE followed_works SET unread_count = ?2 WHERE work_key = ?1",
            params![work_key, unread_count as i64],
        )?;

        let descriptor = if clamped_page == input.page { input.visual_anchor.as_deref() } else { None };
        crate::page_anchors::write(&conn, &ch_state, descriptor)?;
        crate::chapter_positions::write(&conn, &ch_state, page_fraction)?;
        conn.commit()?;
        Ok((rec, ch_state))
    }

    /// Batch marks chapters read or explicitly unread for an online work.
    pub fn batch_mark_online_chapters(
        &self,
        source_id: &str,
        manga_key: &str,
        items: &[ChapterMarkItem],
        completed: bool,
        explicitly_unread: bool,
        known_chapter_keys: Option<&[String]>,
    ) -> Result<usize> {
        let work_key = make_work_key(source_id, manga_key);
        let now = now_millis();
        let mut guard = self.lock_conn()?;
        let conn = guard.transaction()?;
        for item in items {
            let ck = item.chapter_key.trim();
            if ck.is_empty() {
                continue;
            }
            let existing_page: Option<(i64, i64)> = conn
                .query_row(
                    "SELECT current_page, page_count FROM chapter_read_states
                     WHERE work_key = ?1 AND chapter_key = ?2",
                    params![work_key, ck],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let (cur_page, cur_total) = existing_page.unwrap_or((0, 0));
            let total = item.page_count.filter(|&v|v>0).map(|v|v as i64).unwrap_or(cur_total);
            if explicitly_unread || (total != cur_total && cur_total > 0) {
                conn.execute("DELETE FROM chapter_anchors WHERE work_key=?1 AND chapter_key=?2",
                    params![work_key,ck])?;
            }
            if explicitly_unread {
                conn.execute("UPDATE online_works SET last_page=0,last_page_fraction=0
                    WHERE work_key=?1 AND last_chapter_key=?2", params![work_key,ck])?;
            }
            let next_page = if explicitly_unread { 0 } else { cur_page };
            let next_completed = if explicitly_unread { false } else { completed };
            conn.execute(
                "INSERT INTO chapter_read_states(
                     work_key, chapter_key, current_page, page_count, completed, explicitly_unread, updated_at
                 ) VALUES(?1,?2,?3,?4,?5,?6,?7)
                 ON CONFLICT(work_key, chapter_key) DO UPDATE SET
                     current_page = excluded.current_page,
                     page_count = excluded.page_count,
                     completed = excluded.completed,
                     explicitly_unread = excluded.explicitly_unread,
                     updated_at = excluded.updated_at",
                params![
                    work_key,
                    ck,
                    next_page,
                    total,
                    if next_completed { 1 } else { 0 },
                    if explicitly_unread { 1 } else { 0 },
                    now,
                ],
            )?;
        }

        let prev_known = read_followed_known_keys_conn(&conn, &work_key)?;
        let existing = read_online_work_conn(&conn, &work_key)?;
        let (_, unread_count) = progress_counts::counts(
            &conn, &work_key, existing.as_ref(), &prev_known, known_chapter_keys, None,
        )?;
        conn.execute(
            "UPDATE online_works SET unread_count = ?2, updated_at = ?3 WHERE work_key = ?1",
            params![work_key, unread_count as i64, now],
        )?;
        conn.execute(
            "UPDATE followed_works SET unread_count = ?2 WHERE work_key = ?1",
            params![work_key, unread_count as i64],
        )?;
        conn.commit()?;
        Ok(unread_count)
    }

    /// Removes an online work from the library shelf (and unfollows it).
    /// When `keep_history` is true, reading history & chapter read states survive.
    pub fn remove_online_work(&self, work_key: &str, keep_history: bool) -> Result<bool> {
        let conn = self.lock_conn()?;
        let _ = conn.execute(
            "DELETE FROM followed_works WHERE work_key = ?1",
            params![work_key],
        );
        if keep_history {
            let changed = conn.execute(
                "UPDATE online_works SET in_library = 0, updated_at = ?2 WHERE work_key = ?1",
                params![work_key, now_millis()],
            )?;
            Ok(changed > 0)
        } else {
            let _ = conn.execute(
                "DELETE FROM chapter_read_states WHERE work_key = ?1",
                params![work_key],
            );
            let changed = conn.execute(
                "DELETE FROM online_works WHERE work_key = ?1",
                params![work_key],
            )?;
            Ok(changed > 0)
        }
    }

    /// Syncs fresh chapter/update metadata discovered by `updates::check_all_updates`
    /// back into `online_works` when present.
    pub fn sync_online_work_from_followed(&self, work: &FollowedWorkRecord) -> Result<()> {
        Self::sync_followed_conn(&*self.lock_conn()?, work)
    }

    pub(crate) fn sync_followed_conn(conn: &Connection, work: &FollowedWorkRecord) -> Result<()> {
        anyhow::ensure!(work.work_key == make_work_key(&work.source_id, &work.manga_key),
            "mismatched follow identity");
        conn.execute(
            "UPDATE online_works
             SET unread_count = ?4,
                 total_chapters = MAX(total_chapters, ?5),
                 latest_chapter = COALESCE(?6, latest_chapter),
                 latest_chapter_key = COALESCE(?7, latest_chapter_key),
                 updated_at = MAX(updated_at, ?8)
             WHERE work_key = ?1 AND source_id = ?2 AND manga_key = ?3 AND total_chapters <= ?5",
            params![
                work.work_key,
                work.source_id,
                work.manga_key,
                work.unread_count as i64,
                work.known_chapter_keys.len() as i64,
                work.latest_chapter,
                work.latest_chapter_key,
                work.updated_at,
            ],
        )?;
        Ok(())
    }

    pub fn map_chapter_read_states(&self, work_key: &str) -> Result<HashMap<String, ChapterReadState>> {
        let list = self.list_chapter_read_states(work_key)?;
        Ok(list
            .into_iter()
            .map(|st| (st.chapter_key.clone(), st))
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mark_unread_clears_paired_anchor_and_keeps_full_catalog() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = ExtraDb::open(dir.path())?;
        let work = db.upsert_online_work(OnlineWorkUpsert {
            source_id: "js:offline".into(), manga_key:"m".into(), title:Some("夜渡".into()),
            total_chapters: Some(9), in_library:Some(true),
            known_chapter_keys:Some(vec!["c1".into(),"c2".into()]),..Default::default()
        })?;
        let (saved,_) = db.record_online_progress(serde_json::from_value(serde_json::json!({
           "source_id":"js:offline","manga_key":"m","chapter_key":"c2","page_count":6,
           "page":4,"page_fraction":0.6,"visual_anchor":"v1.4.6.-.-.-"
        }))?)?;
        assert_eq!(saved.total_chapters,9);
        assert!(db.chapters_with_anchors(&work.work_key)?["c2"]["visual_anchor"].is_string());
        let marked = db.batch_mark_online_chapters("js:offline","m",
            &[ChapterMarkItem{chapter_key:"c2".into(),page_count:None}],false,true,Some(&["c2".into()]))?;
        assert_eq!(marked,9);
        let updated = db.get_online_work(&work.work_key)?.unwrap();
        assert_eq!((updated.last_page,updated.last_page_fraction),(0,0.0));
        let after = db.chapters_with_anchors(&work.work_key)?;
        assert_eq!(after["c2"]["explicitly_unread"],true);
        let n:i64=db.lock_conn()?.query_row("SELECT count(*) FROM chapter_anchors",[],|row|row.get(0))?;
        assert_eq!(n,0);
        Ok(())
    }

    #[test]
    fn add_to_shelf_syncs_followed_and_preserves_history_on_remove() {
        let dir = tempfile::tempdir().unwrap();
        let db = ExtraDb::open(dir.path()).unwrap();

        let saved = db
            .upsert_online_work(OnlineWorkUpsert {
                source_id: "js:demo".into(),
                manga_key: "m-1".into(),
                title: Some("星轨漫游记".into()),
                author: Some("作者A".into()),
                cover_url: Some("https://example.invalid/cover.jpg".into()),
                in_library: Some(true),
                total_chapters: Some(3),
                latest_chapter: Some("第 3 话".into()),
                latest_chapter_key: Some("ch3".into()),
                known_chapter_keys: Some(vec!["ch3".into(), "ch2".into(), "ch1".into()]),
                ..Default::default()
            })
            .unwrap();

        assert!(saved.in_library);
        assert_eq!(saved.unread_count, 3);
        assert!(db.get_followed_work(&saved.work_key).unwrap().is_some());

        // Half-read chapter 1 (page 2 of 10) must NOT mark completed (E04).
        let (after_half, ch1_half) = db
            .record_online_progress(OnlineProgressInput {
                visual_anchor: None,
                source_id: "js:demo".into(),
                manga_key: "m-1".into(),
                title: None,
                author: None,
                cover_url: None,
                viewer: None,
                chapter_key: "ch1".into(),
                chapter_title: Some("第 1 话".into()),
                chapter_number: Some(1.0),
                page: 2,
                page_count: 10,
                page_fraction: 0.25,
                completed: None,
                explicitly_unread: None,
                total_chapters: Some(3),
                known_chapter_keys: None,
            })
            .unwrap();
        assert!(!ch1_half.completed);
        assert_eq!(ch1_half.current_page, 2);
        assert_eq!(after_half.unread_count, 3);
        assert_eq!(after_half.last_chapter_key.as_deref(), Some("ch1"));
        assert!(after_half.last_read_at.is_some());

        // Reaching last page (index 9 of 10) marks completed and reduces unread_count to 2.
        let (after_done, ch1_done) = db
            .record_online_progress(OnlineProgressInput {
                visual_anchor: None,
                source_id: "js:demo".into(),
                manga_key: "m-1".into(),
                title: None,
                author: None,
                cover_url: None,
                viewer: None,
                chapter_key: "ch1".into(),
                chapter_title: Some("第 1 话".into()),
                chapter_number: Some(1.0),
                page: 9,
                page_count: 10,
                page_fraction: 1.0,
                completed: None,
                explicitly_unread: None,
                total_chapters: Some(3),
                known_chapter_keys: None,
            })
            .unwrap();
        assert!(ch1_done.completed);
        assert_eq!(after_done.unread_count, 2);
        assert_eq!(
            db.get_followed_work(&saved.work_key)
                .unwrap()
                .unwrap()
                .unread_count,
            2
        );

        // Removing from shelf with keep_history=true unfollows while keeping reading history.
        assert!(db.remove_online_work(&saved.work_key, true).unwrap());
        assert!(db.get_followed_work(&saved.work_key).unwrap().is_none());
        let shelf = db.list_online_works(true, false, "", "").unwrap();
        assert!(shelf.is_empty());
        let history = db.list_online_works(false, true, "", "").unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].last_chapter_key.as_deref(), Some("ch1"));
        assert!(
            db.map_chapter_read_states(&saved.work_key)
                .unwrap()
                .get("ch1")
                .unwrap()
                .completed
        );
    }
}
