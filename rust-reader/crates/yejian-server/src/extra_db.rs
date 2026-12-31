//! Supplementary v6 SQLite database (`data_dir/yejian_v6.sqlite3`) and
//! schema-safe helpers for `library.sqlite3` (never altering `yejian-core` schema 4).
//!
//! Stores:
//! - Bookmarks & excerpts
//! - Book extended metadata (favorite, independent completed / explicitly_unread flags [E04/E07], soft-delete timestamp)
//! - Four-tier reading preference overrides (`user_default` / `source` / `book`)
//! - Application appearance & behavior settings (separating day theme from temporary night mode [E22])
//! - Persistent download queue tasks
//! - Grouped follow / updates records per work
//! - Independent per-chapter read states (completed vs in-progress vs explicitly unread)
//! - Tracker configurations (AniList / Kitsu)

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use yejian_core::Book;

use crate::http_util::now_millis;

/// Extended per-book state stored in `yejian_v6.sqlite3`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BookExtra {
    pub book_id: String,
    pub favorite: bool,
    pub completed: bool,
    pub explicitly_unread: bool,
    pub deleted_at: Option<i64>,
    pub updated_at: i64,
}

/// One reader bookmark / excerpt entry.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BookmarkRecord {
    pub id: String,
    pub book_id: String,
    pub page: usize,
    pub note: String,
    pub excerpt: String,
    pub created_at: i64,
}

/// Application settings with strict separation between day theme and temporary night mode (E22).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppSettings {
    /// Day / primary visual theme: `"pure_white"` | `"warm_paper"` | `"soft_gray"` | `"oled_black"`.
    pub theme: String,
    /// Temporary night reading switch; toggling this off restores `theme` untouched (E22).
    pub night_mode_override: bool,
    /// Auto update check interval in hours (0 disables automatic polling).
    pub auto_update_interval_hours: u32,
    /// Default AI translation overlay mode: `"original"` | `"translated"` | `"bilingual"`.
    pub default_translate_mode: String,
    /// Keep screen awake while reading.
    pub keep_screen_awake: bool,
    /// Show subtle page counter in reader.
    pub show_page_number: bool,
    /// Limit automatic downloads to Wi-Fi / LAN.
    pub wifi_only_download: bool,
    /// Maximum concurrent page download workers.
    pub max_concurrent_downloads: usize,
    /// Library view style: `"grid"` | `"list"`.
    pub library_view: String,
    /// Default library sort order: `"recent"` | `"updated"` | `"title"` | `"unread"`.
    pub library_sort: String,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: "warm_paper".to_string(),
            night_mode_override: false,
            auto_update_interval_hours: 12,
            default_translate_mode: "original".to_string(),
            keep_screen_awake: true,
            show_page_number: true,
            wifi_only_download: false,
            max_concurrent_downloads: 2,
            library_view: "grid".to_string(),
            library_sort: "recent".to_string(),
        }
    }
}

/// Persistent download queue task record.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadTaskRecord {
    pub id: String,
    pub source_id: String,
    pub manga_key: String,
    pub manga_title: String,
    pub chapter_key: String,
    pub chapter_title: String,
    pub chapter_number: Option<f64>,
    pub volume_number: Option<f64>,
    /// `"queued"` | `"downloading"` | `"paused"` | `"completed"` | `"failed"` | `"cancelled"`
    pub status: String,
    /// Higher value executes sooner; `priority_read` / `prioritize` boosts this to top.
    pub priority: i64,
    pub total_pages: usize,
    pub completed_pages: usize,
    pub failed_pages: usize,
    pub error: Option<String>,
    pub book_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Per-work grouped update tracking record.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FollowedWorkRecord {
    pub work_key: String,
    pub source_id: String,
    pub manga_key: String,
    pub title: String,
    pub cover_url: Option<String>,
    pub unread_count: usize,
    pub latest_chapter: Option<String>,
    pub latest_chapter_key: Option<String>,
    pub known_chapter_keys: Vec<String>,
    pub updated_at: i64,
    pub last_checked_at: Option<i64>,
    pub health: String,
    pub last_error: Option<String>,
}

/// Independent chapter reading state (prevents E04 half-read -> read bugs and E07 decimal extra overwrite).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChapterReadState {
    pub work_key: String,
    pub chapter_key: String,
    pub current_page: usize,
    pub page_count: usize,
    pub completed: bool,
    pub explicitly_unread: bool,
    pub updated_at: i64,
}

/// Single external tracker provider configuration (AniList or Kitsu).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct TrackerProviderConfig {
    pub enabled: bool,
    pub username: String,
    /// Stored internally; masked before returning to UI.
    #[serde(default)]
    pub access_token: String,
    pub auto_sync: bool,
    /// Do not mark decimal extras (e.g. 12.5) read from integer tracker progress (E07).
    pub skip_decimal_extras: bool,
    pub last_sync_at: Option<i64>,
}

impl Default for TrackerProviderConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            username: String::new(),
            access_token: String::new(),
            auto_sync: false,
            skip_decimal_extras: true,
            last_sync_at: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrackerMapping {
    pub work_key: String,
    pub provider: String,
    pub remote_id: String,
    pub remote_title: String,
    pub last_synced_chapter: Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct TrackersConfig {
    pub anilist: TrackerProviderConfig,
    pub kitsu: TrackerProviderConfig,
    pub mappings: Vec<TrackerMapping>,
}

impl TrackersConfig {
    /// Returns a UI-safe copy with secrets redacted and `has_token` indicators included.
    pub fn to_sanitized_json(&self) -> serde_json::Value {
        fn redact(p: &TrackerProviderConfig) -> serde_json::Value {
            serde_json::json!({
                "enabled": p.enabled,
                "username": p.username,
                "has_token": !p.access_token.trim().is_empty(),
                "access_token_masked": mask_secret(&p.access_token),
                "auto_sync": p.auto_sync,
                "skip_decimal_extras": p.skip_decimal_extras,
                "last_sync_at": p.last_sync_at,
            })
        }
        serde_json::json!({
            "anilist": redact(&self.anilist),
            "kitsu": redact(&self.kitsu),
            "mappings": self.mappings,
        })
    }
}

pub fn mask_secret(secret: &str) -> String {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 8 {
        return "••••••••".to_string();
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}••••{tail}")
}

/// Supplementary v6 state database handle.
pub struct ExtraDb {
    data_dir: PathBuf,
    conn: Mutex<Connection>,
}

impl ExtraDb {
    pub fn open(data_dir: &Path) -> Result<Self> {
        std::fs::create_dir_all(data_dir)
            .with_context(|| format!("create data dir {}", data_dir.display()))?;
        let db_path = data_dir.join("yejian_v6.sqlite3");
        let conn = Connection::open(&db_path)
            .with_context(|| format!("open v6 extra db {}", db_path.display()))?;
        conn.busy_timeout(Duration::from_secs(10))
            .context("set v6 extra db busy timeout")?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS book_extras (
                 book_id TEXT PRIMARY KEY,
                 favorite INTEGER NOT NULL DEFAULT 0,
                 completed INTEGER NOT NULL DEFAULT 0,
                 explicitly_unread INTEGER NOT NULL DEFAULT 0,
                 deleted_at INTEGER,
                 updated_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS bookmarks (
                 id TEXT PRIMARY KEY,
                 book_id TEXT NOT NULL,
                 page INTEGER NOT NULL,
                 note TEXT NOT NULL DEFAULT '',
                 excerpt TEXT NOT NULL DEFAULT '',
                 created_at INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_bookmarks_book ON bookmarks(book_id, page);
             CREATE TABLE IF NOT EXISTS reading_prefs (
                 scope TEXT NOT NULL,
                 scope_id TEXT NOT NULL,
                 prefs_json TEXT NOT NULL,
                 updated_at INTEGER NOT NULL,
                 PRIMARY KEY (scope, scope_id)
             );
             CREATE TABLE IF NOT EXISTS kv_store (
                 key TEXT PRIMARY KEY,
                 value TEXT NOT NULL,
                 updated_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS download_tasks (
                 id TEXT PRIMARY KEY,
                 source_id TEXT NOT NULL,
                 manga_key TEXT NOT NULL,
                 manga_title TEXT NOT NULL,
                 chapter_key TEXT NOT NULL,
                 chapter_title TEXT NOT NULL,
                 chapter_number REAL,
                 volume_number REAL,
                 status TEXT NOT NULL,
                 priority INTEGER NOT NULL DEFAULT 0,
                 total_pages INTEGER NOT NULL DEFAULT 0,
                 completed_pages INTEGER NOT NULL DEFAULT 0,
                 failed_pages INTEGER NOT NULL DEFAULT 0,
                 error TEXT,
                 book_id TEXT,
                 created_at INTEGER NOT NULL,
                 updated_at INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_download_queue
                 ON download_tasks(status, priority DESC, created_at ASC);
             CREATE TABLE IF NOT EXISTS followed_works (
                 work_key TEXT PRIMARY KEY,
                 source_id TEXT NOT NULL,
                 manga_key TEXT NOT NULL,
                 title TEXT NOT NULL,
                 cover_url TEXT,
                 unread_count INTEGER NOT NULL DEFAULT 0,
                 latest_chapter TEXT,
                 latest_chapter_key TEXT,
                 known_chapters_json TEXT NOT NULL DEFAULT '[]',
                 updated_at INTEGER NOT NULL,
                 last_checked_at INTEGER,
                 health TEXT NOT NULL DEFAULT 'healthy',
                 last_error TEXT
             );
             CREATE TABLE IF NOT EXISTS chapter_read_states (
                 work_key TEXT NOT NULL,
                 chapter_key TEXT NOT NULL,
                 current_page INTEGER NOT NULL DEFAULT 0,
                 page_count INTEGER NOT NULL DEFAULT 0,
                 completed INTEGER NOT NULL DEFAULT 0,
                 explicitly_unread INTEGER NOT NULL DEFAULT 0,
                 updated_at INTEGER NOT NULL,
                 PRIMARY KEY (work_key, chapter_key)
             );",
        )
        .context("initialize yejian_v6.sqlite3 schema")?;

        crate::online_shelf::init_online_works_schema(&conn)?;
        crate::editions::init(&conn)?;
        crate::chapter_positions::init(&conn)?;

        // Any download that was mid-flight when the process previously exited returns to queued.
        let _ = conn.execute(
            "UPDATE download_tasks SET status = 'queued', updated_at = ?1 WHERE status = 'downloading'",
            params![now_millis()],
        );

        Ok(Self {
            data_dir: data_dir.to_path_buf(),
            conn: Mutex::new(conn),
        })
    }

    pub(crate) fn lock_conn(&self) -> Result<std::sync::MutexGuard<'_, Connection>> {
        self.lock()
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|_| anyhow::anyhow!("extra_db mutex poisoned"))
    }

    // -------------------------------------------------------------------------
    // Book extras (favorite, completed, explicitly_unread, soft-delete metadata)
    // -------------------------------------------------------------------------

    pub fn get_book_extra(&self, book_id: &str) -> Result<BookExtra> {
        let conn = self.lock()?;
        let found = conn
            .query_row(
                "SELECT book_id, favorite, completed, explicitly_unread, deleted_at, updated_at
                 FROM book_extras WHERE book_id = ?1",
                params![book_id],
                |row| {
                    Ok(BookExtra {
                        book_id: row.get(0)?,
                        favorite: row.get::<_, i64>(1)? != 0,
                        completed: row.get::<_, i64>(2)? != 0,
                        explicitly_unread: row.get::<_, i64>(3)? != 0,
                        deleted_at: row.get(4)?,
                        updated_at: row.get(5)?,
                    })
                },
            )
            .optional()?;
        Ok(found.unwrap_or_else(|| BookExtra {
            book_id: book_id.to_string(),
            ..Default::default()
        }))
    }

    pub fn list_all_book_extras(&self) -> Result<HashMap<String, BookExtra>> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT book_id, favorite, completed, explicitly_unread, deleted_at, updated_at
             FROM book_extras",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(BookExtra {
                    book_id: row.get(0)?,
                    favorite: row.get::<_, i64>(1)? != 0,
                    completed: row.get::<_, i64>(2)? != 0,
                    explicitly_unread: row.get::<_, i64>(3)? != 0,
                    deleted_at: row.get(4)?,
                    updated_at: row.get(5)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut map = HashMap::with_capacity(rows.len());
        for item in rows {
            map.insert(item.book_id.clone(), item);
        }
        Ok(map)
    }

    pub fn upsert_book_extra(&self, extra: &BookExtra) -> Result<()> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO book_extras(book_id, favorite, completed, explicitly_unread, deleted_at, updated_at)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(book_id) DO UPDATE SET
                 favorite = excluded.favorite,
                 completed = excluded.completed,
                 explicitly_unread = excluded.explicitly_unread,
                 deleted_at = excluded.deleted_at,
                 updated_at = excluded.updated_at",
            params![
                extra.book_id,
                if extra.favorite { 1 } else { 0 },
                if extra.completed { 1 } else { 0 },
                if extra.explicitly_unread { 1 } else { 0 },
                extra.deleted_at,
                now_millis(),
            ],
        )?;
        Ok(())
    }

    pub fn delete_book_extra_and_bookmarks(&self, book_id: &str) -> Result<()> {
        let conn = self.lock()?;
        conn.execute("DELETE FROM book_extras WHERE book_id = ?1", params![book_id])?;
        conn.execute("DELETE FROM bookmarks WHERE book_id = ?1", params![book_id])?;
        conn.execute(
            "DELETE FROM reading_prefs WHERE scope = 'book' AND scope_id = ?1",
            params![book_id],
        )?;
        Ok(())
    }

    // -------------------------------------------------------------------------
    // Bookmarks & excerpts
    // -------------------------------------------------------------------------

    pub fn list_bookmarks(&self, book_id: Option<&str>) -> Result<Vec<BookmarkRecord>> {
        let conn = self.lock()?;
        let rows = if let Some(bid) = book_id {
            let mut stmt = conn.prepare(
                "SELECT id, book_id, page, note, excerpt, created_at
                 FROM bookmarks WHERE book_id = ?1
                 ORDER BY page ASC, created_at DESC",
            )?;
            let r = stmt
                .query_map(params![bid], map_bookmark)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            r
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, book_id, page, note, excerpt, created_at
                 FROM bookmarks
                 ORDER BY created_at DESC",
            )?;
            let r = stmt
                .query_map([], map_bookmark)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            r
        };
        Ok(rows)
    }

    pub fn add_bookmark(
        &self,
        book_id: &str,
        page: usize,
        note: &str,
        excerpt: &str,
    ) -> Result<BookmarkRecord> {
        let id = format!("bm_{}_{:08x}", now_millis(), rand::random::<u32>());
        let created_at = now_millis();
        let rec = BookmarkRecord {
            id: id.clone(),
            book_id: book_id.to_string(),
            page,
            note: note.trim().to_string(),
            excerpt: excerpt.trim().to_string(),
            created_at,
        };
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO bookmarks(id, book_id, page, note, excerpt, created_at)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                rec.id,
                rec.book_id,
                rec.page as i64,
                rec.note,
                rec.excerpt,
                rec.created_at
            ],
        )?;
        Ok(rec)
    }

    pub fn delete_bookmark(&self, id: &str) -> Result<bool> {
        let conn = self.lock()?;
        let changed = conn.execute("DELETE FROM bookmarks WHERE id = ?1", params![id])?;
        Ok(changed > 0)
    }

    // -------------------------------------------------------------------------
    // Reading preferences layers
    // -------------------------------------------------------------------------

    pub fn get_prefs_layer(
        &self,
        scope: &str,
        scope_id: &str,
    ) -> Result<Option<serde_json::Value>> {
        let conn = self.lock()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT prefs_json FROM reading_prefs WHERE scope = ?1 AND scope_id = ?2",
                params![scope, scope_id],
                |row| row.get(0),
            )
            .optional()?;
        match raw {
            Some(s) => Ok(Some(serde_json::from_str(&s).unwrap_or(serde_json::json!({})))),
            None => Ok(None),
        }
    }

    pub fn save_prefs_layer(
        &self,
        scope: &str,
        scope_id: &str,
        value: &serde_json::Value,
    ) -> Result<()> {
        let conn = self.lock()?;
        let json_str = serde_json::to_string(value)?;
        conn.execute(
            "INSERT INTO reading_prefs(scope, scope_id, prefs_json, updated_at)
             VALUES(?1, ?2, ?3, ?4)
             ON CONFLICT(scope, scope_id) DO UPDATE SET
                 prefs_json = excluded.prefs_json,
                 updated_at = excluded.updated_at",
            params![scope, scope_id, json_str, now_millis()],
        )?;
        Ok(())
    }

    pub fn clear_prefs_layer(&self, scope: &str, scope_id: &str) -> Result<()> {
        let conn = self.lock()?;
        conn.execute(
            "DELETE FROM reading_prefs WHERE scope = ?1 AND scope_id = ?2",
            params![scope, scope_id],
        )?;
        Ok(())
    }

    // -------------------------------------------------------------------------
    // App settings & trackers (kv_store)
    // -------------------------------------------------------------------------

    pub fn get_app_settings(&self) -> Result<AppSettings> {
        let conn = self.lock()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM kv_store WHERE key = 'app_settings'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        match raw {
            Some(s) => Ok(serde_json::from_str(&s).unwrap_or_default()),
            None => Ok(AppSettings::default()),
        }
    }

    pub fn save_app_settings(&self, settings: &AppSettings) -> Result<()> {
        let conn = self.lock()?;
        let json_str = serde_json::to_string(settings)?;
        conn.execute(
            "INSERT INTO kv_store(key, value, updated_at) VALUES('app_settings', ?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![json_str, now_millis()],
        )?;
        Ok(())
    }

    pub fn get_trackers_config(&self) -> Result<TrackersConfig> {
        let conn = self.lock()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM kv_store WHERE key = 'trackers'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        match raw {
            Some(s) => Ok(serde_json::from_str(&s).unwrap_or_default()),
            None => Ok(TrackersConfig::default()),
        }
    }

    pub fn save_trackers_config(&self, cfg: &TrackersConfig) -> Result<()> {
        let conn = self.lock()?;
        let json_str = serde_json::to_string(cfg)?;
        conn.execute(
            "INSERT INTO kv_store(key, value, updated_at) VALUES('trackers', ?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![json_str, now_millis()],
        )?;
        Ok(())
    }

    // -------------------------------------------------------------------------
    // Download queue persistence
    // -------------------------------------------------------------------------

    pub fn insert_download_task(&self, task: &DownloadTaskRecord) -> Result<()> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO download_tasks(
                id, source_id, manga_key, manga_title, chapter_key, chapter_title,
                chapter_number, volume_number, status, priority,
                total_pages, completed_pages, failed_pages, error, book_id,
                created_at, updated_at
             ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)",
            params![
                task.id,
                task.source_id,
                task.manga_key,
                task.manga_title,
                task.chapter_key,
                task.chapter_title,
                task.chapter_number,
                task.volume_number,
                task.status,
                task.priority,
                task.total_pages as i64,
                task.completed_pages as i64,
                task.failed_pages as i64,
                task.error,
                task.book_id,
                task.created_at,
                task.updated_at,
            ],
        )?;
        Ok(())
    }

    pub fn update_download_task(&self, task: &DownloadTaskRecord) -> Result<()> {
        let conn = self.lock()?;
        conn.execute(
            "UPDATE download_tasks SET
                 status = ?1, priority = ?2, total_pages = ?3, completed_pages = ?4,
                 failed_pages = ?5, error = ?6, book_id = ?7, updated_at = ?8
             WHERE id = ?9",
            params![
                task.status,
                task.priority,
                task.total_pages as i64,
                task.completed_pages as i64,
                task.failed_pages as i64,
                task.error,
                task.book_id,
                task.updated_at,
                task.id,
            ],
        )?;
        Ok(())
    }

    pub fn get_download_task(&self, id: &str) -> Result<Option<DownloadTaskRecord>> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT id, source_id, manga_key, manga_title, chapter_key, chapter_title,
                    chapter_number, volume_number, status, priority,
                    total_pages, completed_pages, failed_pages, error, book_id,
                    created_at, updated_at
             FROM download_tasks WHERE id = ?1",
            params![id],
            map_download_task,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn list_download_tasks(&self) -> Result<Vec<DownloadTaskRecord>> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, source_id, manga_key, manga_title, chapter_key, chapter_title,
                    chapter_number, volume_number, status, priority,
                    total_pages, completed_pages, failed_pages, error, book_id,
                    created_at, updated_at
             FROM download_tasks
             ORDER BY
                CASE status
                    WHEN 'downloading' THEN 0
                    WHEN 'queued' THEN 1
                    WHEN 'paused' THEN 2
                    WHEN 'failed' THEN 3
                    WHEN 'completed' THEN 4
                    ELSE 5
                END ASC,
                priority DESC,
                created_at ASC",
        )?;
        let rows = stmt
            .query_map([], map_download_task)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn next_queued_download(&self) -> Result<Option<DownloadTaskRecord>> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT id, source_id, manga_key, manga_title, chapter_key, chapter_title,
                    chapter_number, volume_number, status, priority,
                    total_pages, completed_pages, failed_pages, error, book_id,
                    created_at, updated_at
             FROM download_tasks
             WHERE status = 'queued'
             ORDER BY priority DESC, created_at ASC
             LIMIT 1",
            [],
            map_download_task,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn delete_download_task(&self, id: &str) -> Result<bool> {
        let conn = self.lock()?;
        let changed = conn.execute("DELETE FROM download_tasks WHERE id = ?1", params![id])?;
        Ok(changed > 0)
    }

    pub fn max_download_priority(&self) -> Result<i64> {
        let conn = self.lock()?;
        let max_p: Option<i64> = conn.query_row(
            "SELECT MAX(priority) FROM download_tasks WHERE status IN ('queued', 'downloading', 'paused')",
            [],
            |row| row.get(0),
        )?;
        Ok(max_p.unwrap_or(0))
    }

    // -------------------------------------------------------------------------
    // Followed works & per-chapter read states (updates & migration)
    // -------------------------------------------------------------------------

    pub fn get_followed_work(&self, work_key: &str) -> Result<Option<FollowedWorkRecord>> {
        Self::read_followed_conn(&*self.lock()?, work_key)
    }

    pub(crate) fn read_followed_conn(
        conn: &Connection,
        work_key: &str,
    ) -> Result<Option<FollowedWorkRecord>> {
        conn.query_row(
            "SELECT work_key, source_id, manga_key, title, cover_url, unread_count,
                    latest_chapter, latest_chapter_key, known_chapters_json,
                    updated_at, last_checked_at, health, last_error
             FROM followed_works WHERE work_key = ?1",
            params![work_key],
            |row| {
                let known_raw: String = row.get(8)?;
                let known_chapter_keys: Vec<String> =
                    serde_json::from_str(&known_raw).unwrap_or_default();
                Ok(FollowedWorkRecord {
                    work_key: row.get(0)?,
                    source_id: row.get(1)?,
                    manga_key: row.get(2)?,
                    title: row.get(3)?,
                    cover_url: row.get(4)?,
                    unread_count: row.get::<_, i64>(5)?.max(0) as usize,
                    latest_chapter: row.get(6)?,
                    latest_chapter_key: row.get(7)?,
                    known_chapter_keys,
                    updated_at: row.get(9)?,
                    last_checked_at: row.get(10)?,
                    health: row.get(11)?,
                    last_error: row.get(12)?,
                })
            },
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn delete_followed_work(&self, work_key: &str) -> Result<bool> {
        let conn = self.lock()?;
        let changed = conn.execute(
            "DELETE FROM followed_works WHERE work_key = ?1",
            params![work_key],
        )?;
        Ok(changed > 0)
    }

    pub fn list_followed_works(&self) -> Result<Vec<FollowedWorkRecord>> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT work_key, source_id, manga_key, title, cover_url, unread_count,
                    latest_chapter, latest_chapter_key, known_chapters_json,
                    updated_at, last_checked_at, health, last_error
             FROM followed_works
             ORDER BY updated_at DESC, title COLLATE NOCASE ASC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                let known_raw: String = row.get(8)?;
                let known_chapter_keys: Vec<String> =
                    serde_json::from_str(&known_raw).unwrap_or_default();
                Ok(FollowedWorkRecord {
                    work_key: row.get(0)?,
                    source_id: row.get(1)?,
                    manga_key: row.get(2)?,
                    title: row.get(3)?,
                    cover_url: row.get(4)?,
                    unread_count: row.get::<_, i64>(5)?.max(0) as usize,
                    latest_chapter: row.get(6)?,
                    latest_chapter_key: row.get(7)?,
                    known_chapter_keys,
                    updated_at: row.get(9)?,
                    last_checked_at: row.get(10)?,
                    health: row.get(11)?,
                    last_error: row.get(12)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn upsert_followed_work(&self, work: &FollowedWorkRecord) -> Result<()> {
        Self::write_followed_conn(&*self.lock()?, work)
    }

    pub(crate) fn write_followed_conn(conn: &Connection, work: &FollowedWorkRecord) -> Result<()> {
        let known_json = serde_json::to_string(&work.known_chapter_keys)?;
        conn.execute(
            "INSERT INTO followed_works(
                 work_key, source_id, manga_key, title, cover_url, unread_count,
                 latest_chapter, latest_chapter_key, known_chapters_json,
                 updated_at, last_checked_at, health, last_error
             ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)
             ON CONFLICT(work_key) DO UPDATE SET
                 source_id = excluded.source_id,
                 manga_key = excluded.manga_key,
                 title = excluded.title,
                 cover_url = COALESCE(excluded.cover_url, followed_works.cover_url),
                 unread_count = excluded.unread_count,
                 latest_chapter = excluded.latest_chapter,
                 latest_chapter_key = excluded.latest_chapter_key,
                 known_chapters_json = excluded.known_chapters_json,
                 updated_at = excluded.updated_at,
                 last_checked_at = excluded.last_checked_at,
                 health = excluded.health,
                 last_error = excluded.last_error",
            params![
                work.work_key,
                work.source_id,
                work.manga_key,
                work.title,
                work.cover_url,
                work.unread_count as i64,
                work.latest_chapter,
                work.latest_chapter_key,
                known_json,
                work.updated_at,
                work.last_checked_at,
                work.health,
                work.last_error,
            ],
        )?;
        Ok(())
    }

    pub fn list_chapter_read_states(&self, work_key: &str) -> Result<Vec<ChapterReadState>> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT work_key, chapter_key, current_page, page_count, completed, explicitly_unread, updated_at
             FROM chapter_read_states WHERE work_key = ?1",
        )?;
        let rows = stmt
            .query_map(params![work_key], |row| {
                Ok(ChapterReadState {
                    work_key: row.get(0)?,
                    chapter_key: row.get(1)?,
                    current_page: row.get::<_, i64>(2)?.max(0) as usize,
                    page_count: row.get::<_, i64>(3)?.max(0) as usize,
                    completed: row.get::<_, i64>(4)? != 0,
                    explicitly_unread: row.get::<_, i64>(5)? != 0,
                    updated_at: row.get(6)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn upsert_chapter_read_state(&self, st: &ChapterReadState) -> Result<()> {
        let conn = self.lock()?;
        Self::write_chapter_state(&conn, st)
    }

    pub(crate) fn write_chapter_state(conn: &Connection, st: &ChapterReadState) -> Result<()> {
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
                st.work_key,
                st.chapter_key,
                st.current_page as i64,
                st.page_count as i64,
                if st.completed { 1 } else { 0 },
                if st.explicitly_unread { 1 } else { 0 },
                st.updated_at,
            ],
        )?;
        Ok(())
    }

    // -------------------------------------------------------------------------
    // Schema-safe helpers operating on yejian-core's library.sqlite3 (schema 4)
    // Never modifies schema or PRAGMA user_version.
    // -------------------------------------------------------------------------

    fn open_library_db(&self) -> Result<Connection> {
        let db_path = self.data_dir.join("library.sqlite3");
        let conn = Connection::open(&db_path)
            .with_context(|| format!("open library db {}", db_path.display()))?;
        conn.busy_timeout(Duration::from_secs(10))?;
        conn.execute_batch("PRAGMA foreign_keys = ON;")?;
        Ok(conn)
    }

    /// Lists soft-deleted books (`removed = 1`) from `library.sqlite3`.
    pub fn list_trashed_books(&self) -> Result<Vec<Book>> {
        let conn = self.open_library_db()?;
        let mut stmt = conn.prepare(
            "SELECT id, title, author, archive_path, cover_path, page_count,
                    current_page, page_fraction, updated_at, last_read_at, category
             FROM books
             WHERE removed = 1
             ORDER BY updated_at DESC",
        )?;
        let root = self.data_dir.clone();
        let rows = stmt
            .query_map([], |row| {
                let archive_rel: String = row.get(3)?;
                let cover_rel: Option<String> = row.get(4)?;
                Ok(Book {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    author: row.get(2)?,
                    archive_path: resolve_library_path(&root, &archive_rel),
                    cover_path: cover_rel.map(|c| resolve_library_path(&root, &c)),
                    page_count: row.get::<_, i64>(5)?.max(0) as usize,
                    current_page: row.get::<_, i64>(6)?.max(0) as usize,
                    page_fraction: (row.get::<_, f64>(7)? as f32).clamp(0.0, 1.0),
                    updated_at: row.get(8)?,
                    last_read_at: row.get(9)?,
                    category: row.get(10)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Counts soft-deleted books in `library.sqlite3`.
    pub fn count_trashed_books(&self) -> Result<usize> {
        let conn = self.open_library_db()?;
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM books WHERE removed = 1",
            [],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as usize)
    }

    /// Restores a soft-deleted book (`removed = 0`) without touching its progress.
    pub fn restore_trashed_book(&self, book_id: &str) -> Result<bool> {
        let conn = self.open_library_db()?;
        let changed = conn.execute(
            "UPDATE books SET removed = 0, updated_at = ?1 WHERE id = ?2 AND removed = 1",
            params![now_millis(), book_id],
        )?;
        if changed > 0 {
            let mut extra = self.get_book_extra(book_id)?;
            extra.deleted_at = None;
            let _ = self.upsert_book_extra(&extra);
        }
        Ok(changed > 0)
    }

    /// Updates a visible book's title in `library.sqlite3`.
    pub fn rename_book(&self, book_id: &str, title: &str) -> Result<bool> {
        let trimmed = title.trim();
        if trimmed.is_empty() {
            bail!("title cannot be empty");
        }
        let conn = self.open_library_db()?;
        let changed = conn.execute(
            "UPDATE books SET title = ?1, updated_at = ?2 WHERE id = ?3 AND removed = 0",
            params![trimmed, now_millis(), book_id],
        )?;
        Ok(changed > 0)
    }

    /// Permanently deletes a book row from `library.sqlite3` and safely removes
    /// only files strictly inside `data_dir/archives` and `data_dir/covers`.
    pub fn permanently_delete_book(&self, book_id: &str) -> Result<bool> {
        let conn = self.open_library_db()?;
        let row: Option<(String, Option<String>)> = conn
            .query_row(
                "SELECT archive_path, cover_path FROM books WHERE id = ?1",
                params![book_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((archive_rel, cover_rel)) = row else {
            return Ok(false);
        };

        let archives_dir = self.data_dir.join("archives");
        let covers_dir = self.data_dir.join("covers");
        safe_remove_under(&resolve_library_path(&self.data_dir, &archive_rel), &archives_dir);
        if let Some(c) = cover_rel {
            safe_remove_under(&resolve_library_path(&self.data_dir, &c), &covers_dir);
        }

        let changed = conn.execute("DELETE FROM books WHERE id = ?1", params![book_id])?;
        let _ = self.delete_book_extra_and_bookmarks(book_id);
        Ok(changed > 0)
    }

    /// Returns stored `(page_index, entry_name, size)` rows for a book.
    pub fn list_page_entries(&self, book_id: &str) -> Result<Vec<(usize, String, u64)>> {
        let conn = self.open_library_db()?;
        let mut stmt = conn.prepare(
            "SELECT page_index, entry_name, size
             FROM pages WHERE book_id = ?1
             ORDER BY page_index ASC",
        )?;
        let rows = stmt
            .query_map(params![book_id], |row| {
                Ok((
                    row.get::<_, i64>(0)?.max(0) as usize,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?.max(0) as u64,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }
}

fn map_bookmark(row: &rusqlite::Row<'_>) -> rusqlite::Result<BookmarkRecord> {
    Ok(BookmarkRecord {
        id: row.get(0)?,
        book_id: row.get(1)?,
        page: row.get::<_, i64>(2)?.max(0) as usize,
        note: row.get(3)?,
        excerpt: row.get(4)?,
        created_at: row.get(5)?,
    })
}

fn map_download_task(row: &rusqlite::Row<'_>) -> rusqlite::Result<DownloadTaskRecord> {
    Ok(DownloadTaskRecord {
        id: row.get(0)?,
        source_id: row.get(1)?,
        manga_key: row.get(2)?,
        manga_title: row.get(3)?,
        chapter_key: row.get(4)?,
        chapter_title: row.get(5)?,
        chapter_number: row.get(6)?,
        volume_number: row.get(7)?,
        status: row.get(8)?,
        priority: row.get(9)?,
        total_pages: row.get::<_, i64>(10)?.max(0) as usize,
        completed_pages: row.get::<_, i64>(11)?.max(0) as usize,
        failed_pages: row.get::<_, i64>(12)?.max(0) as usize,
        error: row.get(13)?,
        book_id: row.get(14)?,
        created_at: row.get(15)?,
        updated_at: row.get(16)?,
    })
}

fn resolve_library_path(root: &Path, stored: &str) -> PathBuf {
    if !stored.contains('\\') {
        let mut parts = stored.split('/');
        if matches!(parts.next(), Some("archives" | "covers")) {
            if let Some(file) = parts.next() {
                if !file.is_empty() && file != "." && file != ".." && parts.next().is_none() {
                    let mut p = root.to_path_buf();
                    for seg in stored.split('/') {
                        p.push(seg);
                    }
                    return p;
                }
            }
        }
    }
    PathBuf::from(stored)
}

fn safe_remove_under(target: &Path, allowed_root: &Path) {
    let Ok(canon_root) = allowed_root.canonicalize() else {
        return;
    };
    let Ok(canon_target) = target.canonicalize() else {
        return;
    };
    if !canon_target.starts_with(&canon_root) || canon_target == canon_root {
        return;
    }
    if canon_target.is_dir() {
        let _ = std::fs::remove_dir_all(&canon_target);
    } else if canon_target.is_file() {
        let _ = std::fs::remove_file(&canon_target);
    }
}
