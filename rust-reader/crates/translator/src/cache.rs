//! SQLite persistence (`data_dir/translations.sqlite3`) for translator configuration,
//! page translation cache, manual bubble edits, work glossaries, and token statistics.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use chrono::Utc;
use parking_lot::Mutex;
use rusqlite::{Connection, OptionalExtension, params};

use crate::models::{
    GlossaryEntry, PageTranslationResult, ProviderKind, TranslationStats, TranslatorConfig,
};

/// Database filename inside `data_dir`.
pub const TRANSLATIONS_DB_FILENAME: &str = "translations.sqlite3";

/// Thread-safe SQLite store backing `TranslatorService`.
pub struct TranslationCache {
    db_path: PathBuf,
    conn: Mutex<Connection>,
}

impl TranslationCache {
    /// Opens or initializes `data_dir/translations.sqlite3` in WAL mode with foreign keys enabled.
    pub fn open(data_dir: &Path) -> Result<Self> {
        if data_dir.exists() && !data_dir.is_dir() {
            bail!(
                "translator data_dir is not a directory: {}",
                data_dir.display()
            );
        }
        std::fs::create_dir_all(data_dir)
            .with_context(|| format!("create translator data_dir {}", data_dir.display()))?;

        let db_path = data_dir.join(TRANSLATIONS_DB_FILENAME);
        let conn = Connection::open(&db_path)
            .with_context(|| format!("open translator database {}", db_path.display()))?;

        conn.busy_timeout(Duration::from_secs(10))
            .context("configure translator SQLite busy timeout")?;

        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;",
        )
        .context("configure translator SQLite pragmas")?;

        init_schema(&conn)?;

        Ok(Self {
            db_path,
            conn: Mutex::new(conn),
        })
    }

    /// Returns the path to `translations.sqlite3`.
    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    /// Loads persisted translator configuration, falling back to `TranslatorConfig::default()`.
    pub fn load_config(&self) -> TranslatorConfig {
        let conn = self.conn.lock();
        let raw: Option<String> = conn
            .query_row(
                "SELECT config_json FROM translator_config WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .optional()
            .ok()
            .flatten();

        match raw {
            Some(json) => serde_json::from_str::<TranslatorConfig>(&json).unwrap_or_default(),
            None => TranslatorConfig::default(),
        }
    }

    /// Persists translator configuration.
    ///
    /// When `preserve_existing_key` is true and `cfg.api_key` is blank or a masked placeholder
    /// (`••••` / `****`), the previously stored `api_key` is preserved so masked UI round-trips
    /// never accidentally wipe the user's secret key.
    pub fn save_config(
        &self,
        mut cfg: TranslatorConfig,
        preserve_existing_key: bool,
    ) -> Result<TranslatorConfig> {
        let conn = self.conn.lock();

        if preserve_existing_key
            && (cfg.api_key.trim().is_empty()
                || TranslatorConfig::is_masked_placeholder(&cfg.api_key))
        {
            let existing: Option<String> = conn
                .query_row(
                    "SELECT config_json FROM translator_config WHERE id = 1",
                    [],
                    |row| row.get(0),
                )
                .optional()
                .context("read existing translator_config")?;

            if let Some(prev_json) = existing {
                if let Ok(prev_cfg) = serde_json::from_str::<TranslatorConfig>(&prev_json) {
                    cfg.api_key = prev_cfg.api_key;
                }
            }
        } else {
            cfg.api_key = cfg.api_key.trim().to_string();
        }

        cfg.base_url = cfg.normalized_base_url();
        cfg.model = cfg.effective_model();
        cfg.target_lang = cfg.effective_target_lang();
        cfg.source_lang = cfg.effective_source_lang();
        cfg.max_image_edge = cfg.effective_max_image_edge();
        cfg.strip_aspect_threshold = cfg.effective_strip_aspect_threshold();
        cfg.timeout_secs = cfg.effective_timeout_secs();

        let serialized =
            serde_json::to_string(&cfg).context("serialize translator_config JSON")?;
        let now_ms = Utc::now().timestamp_millis();

        conn.execute(
            "INSERT INTO translator_config (id, config_json, updated_at)
             VALUES (1, ?1, ?2)
             ON CONFLICT(id) DO UPDATE SET
                 config_json = excluded.config_json,
                 updated_at = excluded.updated_at",
            params![serialized, now_ms],
        )
        .context("persist translator_config")?;

        Ok(cfg)
    }

    /// Looks up an exact cache entry matching `(page_hash, provider, model, target_lang, glossary_hash)`.
    pub fn get_exact(
        &self,
        page_hash: &str,
        provider: ProviderKind,
        model: &str,
        target_lang: &str,
        glossary_hash: &str,
    ) -> Result<Option<PageTranslationResult>> {
        let conn = self.conn.lock();
        let raw: Option<String> = conn
            .query_row(
                "SELECT result_json FROM page_translations
                 WHERE page_hash = ?1
                   AND provider = ?2
                   AND model = ?3
                   AND target_lang = ?4
                   AND glossary_hash = ?5
                 LIMIT 1",
                params![
                    page_hash,
                    provider.as_str(),
                    model,
                    target_lang,
                    glossary_hash
                ],
                |row| row.get(0),
            )
            .optional()
            .context("query exact page translation cache")?;

        match raw {
            Some(json) => {
                let mut result: PageTranslationResult = serde_json::from_str(&json)
                    .context("deserialize cached PageTranslationResult")?;
                result.from_cache = true;
                Ok(Some(result))
            }
            None => Ok(None),
        }
    }

    /// Returns the most recent cached result for `(page_hash, provider, model, target_lang)`
    /// that contains manually edited bubbles (`edited_count > 0`), used to protect manual edits
    /// when a glossary change invalidates the previous cache key.
    pub fn get_latest_edited_for_profile(
        &self,
        page_hash: &str,
        provider: ProviderKind,
        model: &str,
        target_lang: &str,
    ) -> Result<Option<PageTranslationResult>> {
        let conn = self.conn.lock();
        let raw: Option<String> = conn
            .query_row(
                "SELECT result_json FROM page_translations
                 WHERE page_hash = ?1
                   AND provider = ?2
                   AND model = ?3
                   AND target_lang = ?4
                   AND edited_count > 0
                 ORDER BY created_at DESC, id DESC
                 LIMIT 1",
                params![page_hash, provider.as_str(), model, target_lang],
                |row| row.get(0),
            )
            .optional()
            .context("query manually edited page translation history")?;

        match raw {
            Some(json) => {
                let mut result: PageTranslationResult = serde_json::from_str(&json)
                    .context("deserialize manually edited PageTranslationResult")?;
                result.from_cache = true;
                Ok(Some(result))
            }
            None => Ok(None),
        }
    }

    /// Looks up the best cached translation for `page_hash`, preferring the active profile
    /// `(provider, model, target_lang)` when available.
    pub fn get_cached_by_hash(
        &self,
        page_hash: &str,
        preferred_profile: Option<(ProviderKind, &str, &str)>,
    ) -> Result<Option<PageTranslationResult>> {
        let conn = self.conn.lock();

        if let Some((provider, model, target_lang)) = preferred_profile {
            let raw: Option<String> = conn
                .query_row(
                    "SELECT result_json FROM page_translations
                     WHERE page_hash = ?1
                       AND provider = ?2
                       AND model = ?3
                       AND target_lang = ?4
                     ORDER BY created_at DESC, id DESC
                     LIMIT 1",
                    params![page_hash, provider.as_str(), model, target_lang],
                    |row| row.get(0),
                )
                .optional()
                .context("query preferred cached page translation")?;

            if let Some(json) = raw {
                let mut result: PageTranslationResult = serde_json::from_str(&json)
                    .context("deserialize preferred cached PageTranslationResult")?;
                result.from_cache = true;
                return Ok(Some(result));
            }
        }

        let fallback: Option<String> = conn
            .query_row(
                "SELECT result_json FROM page_translations
                 WHERE page_hash = ?1
                 ORDER BY edited_count DESC, created_at DESC, id DESC
                 LIMIT 1",
                params![page_hash],
                |row| row.get(0),
            )
            .optional()
            .context("query fallback cached page translation")?;

        match fallback {
            Some(json) => {
                let mut result: PageTranslationResult = serde_json::from_str(&json)
                    .context("deserialize fallback cached PageTranslationResult")?;
                result.from_cache = true;
                Ok(Some(result))
            }
            None => Ok(None),
        }
    }

    /// Upserts a page translation result into `page_translations`.
    pub fn put_translation(
        &self,
        glossary_hash: &str,
        result: &PageTranslationResult,
    ) -> Result<()> {
        let mut stored = result.clone();
        stored.from_cache = false;
        let edited_count = stored.bubbles.iter().filter(|b| b.user_edited).count() as i64;
        let result_json =
            serde_json::to_string(&stored).context("serialize PageTranslationResult JSON")?;

        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO page_translations (
                 page_hash, provider, model, target_lang, glossary_hash,
                 result_json, prompt_tokens, completion_tokens, edited_count, created_at
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(page_hash, provider, model, target_lang, glossary_hash) DO UPDATE SET
                 result_json = excluded.result_json,
                 prompt_tokens = excluded.prompt_tokens,
                 completion_tokens = excluded.completion_tokens,
                 edited_count = excluded.edited_count,
                 created_at = excluded.created_at",
            params![
                stored.page_hash,
                stored.provider.as_str(),
                stored.model,
                stored.target_lang,
                glossary_hash,
                result_json,
                stored.prompt_tokens as i64,
                stored.completion_tokens as i64,
                edited_count,
                stored.created_at
            ],
        )
        .context("upsert page_translations row")?;

        Ok(())
    }

    /// Edits one bubble's translated text (and optional notes) on a cached page,
    /// marks `user_edited = true`, updates `edited_count`, and persists back to SQLite.
    pub fn update_bubble(
        &self,
        page_hash: &str,
        bubble_id: &str,
        translated: &str,
        notes: Option<&str>,
        preferred_profile: Option<(ProviderKind, &str, &str)>,
    ) -> Result<PageTranslationResult> {
        let conn = self.conn.lock();

        let target_row: Option<(i64, String)> = if let Some((provider, model, target_lang)) =
            preferred_profile
        {
            conn.query_row(
                "SELECT id, result_json FROM page_translations
                 WHERE page_hash = ?1
                   AND provider = ?2
                   AND model = ?3
                   AND target_lang = ?4
                 ORDER BY created_at DESC, id DESC
                 LIMIT 1",
                params![page_hash, provider.as_str(), model, target_lang],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .context("locate preferred cached page for bubble edit")?
        } else {
            None
        };

        let (row_id, result_json) = match target_row {
            Some(found) => found,
            None => conn
                .query_row(
                    "SELECT id, result_json FROM page_translations
                     WHERE page_hash = ?1
                     ORDER BY edited_count DESC, created_at DESC, id DESC
                     LIMIT 1",
                    params![page_hash],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .context("locate cached page for bubble edit")?
                .ok_or_else(|| anyhow!("未找到页面 {page_hash} 的翻译缓存，无法微调气泡"))?,
        };

        let mut result: PageTranslationResult = serde_json::from_str(&result_json)
            .context("deserialize cached PageTranslationResult for bubble edit")?;

        let bubble = result
            .bubbles
            .iter_mut()
            .find(|b| b.id == bubble_id)
            .ok_or_else(|| anyhow!("页面 {page_hash} 中不存在气泡 ID `{bubble_id}`"))?;

        bubble.translated = translated.to_string();
        if let Some(n) = notes {
            bubble.notes = n.to_string();
        }
        bubble.user_edited = true;

        let edited_count = result.bubbles.iter().filter(|b| b.user_edited).count() as i64;
        result.from_cache = false;
        let updated_json =
            serde_json::to_string(&result).context("serialize updated PageTranslationResult")?;

        conn.execute(
            "UPDATE page_translations
             SET result_json = ?1, edited_count = ?2
             WHERE id = ?3",
            params![updated_json, edited_count, row_id],
        )
        .context("persist edited bubble to page_translations")?;

        result.from_cache = true;
        Ok(result)
    }

    /// Reads all glossary entries for `work_id`, ordered with locked entries first.
    pub fn get_glossary(&self, work_id: &str) -> Result<Vec<GlossaryEntry>> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(
                "SELECT source, target, note, locked
                 FROM work_glossary
                 WHERE work_id = ?1
                 ORDER BY locked DESC, source ASC",
            )
            .context("prepare work_glossary query")?;

        let rows = stmt
            .query_map(params![work_id], |row| {
                let locked_int: i64 = row.get(3)?;
                Ok(GlossaryEntry {
                    source: row.get(0)?,
                    target: row.get(1)?,
                    note: row.get(2)?,
                    locked: locked_int != 0,
                })
            })
            .context("execute work_glossary query")?;

        let mut entries = Vec::new();
        for row in rows {
            entries.push(row.context("decode work_glossary row")?);
        }
        Ok(entries)
    }

    /// Replaces the entire glossary for `work_id` atomically inside a transaction.
    pub fn save_glossary(&self, work_id: &str, entries: &[GlossaryEntry]) -> Result<()> {
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction()
            .context("begin save_glossary transaction")?;

        tx.execute(
            "DELETE FROM work_glossary WHERE work_id = ?1",
            params![work_id],
        )
        .context("clear existing work_glossary entries")?;

        // Deduplicate by trimmed source while preferring locked entries on collision.
        let mut deduped: HashMap<String, GlossaryEntry> = HashMap::new();
        for entry in entries {
            let src = entry.source.trim();
            let tgt = entry.target.trim();
            if src.is_empty() || tgt.is_empty() {
                continue;
            }
            let normalized = GlossaryEntry {
                source: src.to_string(),
                target: tgt.to_string(),
                note: entry.note.trim().to_string(),
                locked: entry.locked,
            };
            match deduped.get(src) {
                Some(prev) if prev.locked && !normalized.locked => {}
                _ => {
                    deduped.insert(src.to_string(), normalized);
                }
            }
        }

        let now_ms = Utc::now().timestamp_millis();
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO work_glossary (work_id, source, target, note, locked, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                )
                .context("prepare work_glossary insert")?;

            for entry in deduped.values() {
                stmt.execute(params![
                    work_id,
                    entry.source,
                    entry.target,
                    entry.note,
                    if entry.locked { 1i64 } else { 0i64 },
                    now_ms
                ])
                .context("insert work_glossary entry")?;
            }
        }

        tx.commit().context("commit save_glossary transaction")?;
        Ok(())
    }

    /// Inserts newly discovered unlocked glossary terms without overwriting existing entries.
    pub fn merge_suggested_glossary(
        &self,
        work_id: &str,
        suggested: &[GlossaryEntry],
    ) -> Result<()> {
        if work_id.trim().is_empty() || suggested.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction()
            .context("begin merge_suggested_glossary transaction")?;
        let now_ms = Utc::now().timestamp_millis();
        {
            let mut stmt = tx
                .prepare(
                    "INSERT OR IGNORE INTO work_glossary (work_id, source, target, note, locked, updated_at)
                     VALUES (?1, ?2, ?3, ?4, 0, ?5)",
                )
                .context("prepare merge_suggested_glossary insert")?;

            for entry in suggested {
                let src = entry.source.trim();
                let tgt = entry.target.trim();
                if src.is_empty() || tgt.is_empty() {
                    continue;
                }
                stmt.execute(params![work_id, src, tgt, entry.note.trim(), now_ms])
                    .context("insert suggested glossary entry")?;
            }
        }
        tx.commit()
            .context("commit merge_suggested_glossary transaction")?;
        Ok(())
    }

    /// Deletes all cached page translations (preserving config and glossaries).
    /// Returns the number of cleared page rows.
    pub fn clear_cache(&self) -> Result<u64> {
        let conn = self.conn.lock();
        let removed = conn
            .execute("DELETE FROM page_translations", [])
            .context("clear page_translations cache")?;
        Ok(removed as u64)
    }

    /// Computes aggregate translation cache and token usage statistics.
    pub fn stats(&self) -> Result<TranslationStats> {
        let conn = self.conn.lock();
        conn.query_row(
            "SELECT
                 COUNT(*),
                 COALESCE(SUM(prompt_tokens), 0),
                 COALESCE(SUM(completion_tokens), 0),
                 COALESCE(SUM(edited_count), 0)
             FROM page_translations",
            [],
            |row| {
                let cached_pages: i64 = row.get(0)?;
                let prompt: i64 = row.get(1)?;
                let completion: i64 = row.get(2)?;
                let edited: i64 = row.get(3)?;
                Ok(TranslationStats {
                    cached_pages: cached_pages.max(0) as u64,
                    total_prompt_tokens: prompt.max(0) as u64,
                    total_completion_tokens: completion.max(0) as u64,
                    edited_bubbles: edited.max(0) as u64,
                })
            },
        )
        .context("query page_translations statistics")
    }
}

fn init_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS translator_config (
             id INTEGER PRIMARY KEY CHECK (id = 1),
             config_json TEXT NOT NULL,
             updated_at INTEGER NOT NULL
         );

         CREATE TABLE IF NOT EXISTS page_translations (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             page_hash TEXT NOT NULL,
             provider TEXT NOT NULL,
             model TEXT NOT NULL,
             target_lang TEXT NOT NULL,
             glossary_hash TEXT NOT NULL,
             result_json TEXT NOT NULL,
             prompt_tokens INTEGER NOT NULL DEFAULT 0,
             completion_tokens INTEGER NOT NULL DEFAULT 0,
             edited_count INTEGER NOT NULL DEFAULT 0,
             created_at INTEGER NOT NULL,
             UNIQUE(page_hash, provider, model, target_lang, glossary_hash)
         );

         CREATE INDEX IF NOT EXISTS idx_page_translations_hash
             ON page_translations(page_hash, created_at DESC);

         CREATE INDEX IF NOT EXISTS idx_page_translations_profile
             ON page_translations(page_hash, provider, model, target_lang, created_at DESC);

         CREATE TABLE IF NOT EXISTS work_glossary (
             work_id TEXT NOT NULL,
             source TEXT NOT NULL,
             target TEXT NOT NULL,
             note TEXT NOT NULL DEFAULT '',
             locked INTEGER NOT NULL DEFAULT 0,
             updated_at INTEGER NOT NULL,
             PRIMARY KEY (work_id, source)
         );

         CREATE INDEX IF NOT EXISTS idx_work_glossary_work
             ON work_glossary(work_id, locked DESC, source ASC);",
    )
    .context("initialize translator SQLite schema")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::BubbleTranslation;

    #[test]
    fn config_preserves_existing_key_when_blank_or_masked() {
        let dir = tempfile::tempdir().unwrap();
        let cache = TranslationCache::open(dir.path()).unwrap();

        let mut cfg = TranslatorConfig::default();
        cfg.enabled = true;
        cfg.api_key = "secret-test-token-9999".to_string();
        let saved = cache.save_config(cfg, true).unwrap();
        assert_eq!(saved.api_key, "secret-test-token-9999");

        // Blank key preserves existing secret.
        let mut update_blank = saved.clone();
        update_blank.api_key = String::new();
        update_blank.model = "gemini-2.5-pro".to_string();
        let after_blank = cache.save_config(update_blank, true).unwrap();
        assert_eq!(after_blank.api_key, "secret-test-token-9999");
        assert_eq!(after_blank.model, "gemini-2.5-pro");

        // Masked placeholder returned by UI also preserves existing secret.
        let mut update_masked = after_blank.clone();
        update_masked.api_key = after_blank.masked_api_key();
        let after_masked = cache.save_config(update_masked, true).unwrap();
        assert_eq!(after_masked.api_key, "secret-test-token-9999");

        // Explicit new key replaces it.
        let mut update_new = after_masked.clone();
        update_new.api_key = "brand-new-token-7777".to_string();
        let after_new = cache.save_config(update_new, true).unwrap();
        assert_eq!(after_new.api_key, "brand-new-token-7777");
    }

    #[test]
    fn bubble_edit_and_stats_persist_across_reopen() {
        let dir = tempfile::tempdir().unwrap();
        {
            let cache = TranslationCache::open(dir.path()).unwrap();
            let res = PageTranslationResult {
                page_hash: "abc123".to_string(),
                provider: ProviderKind::GeminiNative,
                model: "gemini-2.5-flash".to_string(),
                target_lang: "zh-CN".to_string(),
                page_summary: "测试摘要".to_string(),
                bubbles: vec![BubbleTranslation {
                    id: "b1".to_string(),
                    box_2d: [100, 100, 250, 300],
                    kind: "dialogue".to_string(),
                    direction: "vertical".to_string(),
                    original: "すごい".to_string(),
                    translated: "好厉害".to_string(),
                    notes: String::new(),
                    bg_color: "#FFFFFF".to_string(),
                    text_color: "#111111".to_string(),
                    confidence: 0.94,
                    user_edited: false,
                }],
                suggested_glossary: Vec::new(),
                from_cache: false,
                prompt_tokens: 1200,
                completion_tokens: 340,
                latency_ms: 420,
                created_at: 1_700_000_000_000,
            };
            cache.put_translation("ghash-1", &res).unwrap();

            let edited = cache
                .update_bubble("abc123", "b1", "太强了吧！", Some("口语化精校"), None)
                .unwrap();
            assert!(edited.from_cache);
            assert!(edited.bubbles[0].user_edited);
            assert_eq!(edited.bubbles[0].translated, "太强了吧！");
            assert_eq!(edited.bubbles[0].notes, "口语化精校");
        }

        // Reopen from disk and verify durability.
        let cache = TranslationCache::open(dir.path()).unwrap();
        let loaded = cache.get_cached_by_hash("abc123", None).unwrap().unwrap();
        assert!(loaded.from_cache);
        assert!(loaded.bubbles[0].user_edited);
        assert_eq!(loaded.bubbles[0].translated, "太强了吧！");

        let stats = cache.stats().unwrap();
        assert_eq!(stats.cached_pages, 1);
        assert_eq!(stats.total_prompt_tokens, 1200);
        assert_eq!(stats.total_completion_tokens, 340);
        assert_eq!(stats.edited_bubbles, 1);

        let cleared = cache.clear_cache().unwrap();
        assert_eq!(cleared, 1);
        assert_eq!(cache.stats().unwrap().cached_pages, 0);
    }
}
