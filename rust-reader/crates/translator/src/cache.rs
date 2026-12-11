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
    BubblePatch, BubbleTranslation, CharacterProfile, GlossaryEntry, PageTranslationResult,
    ProviderKind, TranslationStats, TranslatorConfig, extract_recent_dialogues,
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
        cfg.style_preset = cfg.effective_style_preset().to_string();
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
        self.get_exact_for_work(page_hash, "", provider, model, target_lang, glossary_hash)
    }

    /// Looks up an exact cache entry scoped to `work_id` (falling back only to legacy
    /// unowned rows where `work_id = ''`, never crossing into a different non-empty work).
    pub fn get_exact_for_work(
        &self,
        page_hash: &str,
        work_id: &str,
        provider: ProviderKind,
        model: &str,
        target_lang: &str,
        glossary_hash: &str,
    ) -> Result<Option<PageTranslationResult>> {
        let conn = self.conn.lock();
        let trimmed_work_id = work_id.trim();
        let raw: Option<String> = if !trimmed_work_id.is_empty() {
            conn.query_row(
                "SELECT result_json FROM page_translations
                 WHERE page_hash = ?1
                   AND provider = ?2
                   AND model = ?3
                   AND target_lang = ?4
                   AND glossary_hash = ?5
                   AND (work_id = ?6 OR work_id = '')
                 ORDER BY CASE WHEN work_id = ?6 THEN 0 ELSE 1 END ASC, created_at DESC, id DESC
                 LIMIT 1",
                params![
                    page_hash,
                    provider.as_str(),
                    model,
                    target_lang,
                    glossary_hash,
                    trimmed_work_id
                ],
                |row| row.get(0),
            )
            .optional()
            .context("query work-scoped exact page translation cache")?
        } else {
            conn.query_row(
                "SELECT result_json FROM page_translations
                 WHERE page_hash = ?1
                   AND provider = ?2
                   AND model = ?3
                   AND target_lang = ?4
                   AND glossary_hash = ?5
                 ORDER BY CASE WHEN work_id = '' THEN 0 ELSE 1 END ASC, created_at DESC, id DESC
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
            .context("query exact page translation cache")?
        };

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
    /// that contains manually edited bubbles (`edited_count > 0`) or explicit display-style
    /// overrides (`keep_original_overridden`), used to protect user adjustments when a glossary
    /// or settings change invalidates the previous cache key.
    pub fn get_latest_edited_for_profile(
        &self,
        page_hash: &str,
        provider: ProviderKind,
        model: &str,
        target_lang: &str,
    ) -> Result<Option<PageTranslationResult>> {
        self.get_latest_edited_for_profile_for_work(page_hash, "", provider, model, target_lang)
    }

    /// Work-scoped variant of `get_latest_edited_for_profile`: when `work_id` is non-empty,
    /// only inherits manual edits or display-style overrides belonging to the same `work_id`
    /// (falling back to legacy unowned `work_id = ''` rows ONLY before `work_id` owns any row
    /// for this `(page_hash, provider, model, target_lang)` profile), strictly preventing
    /// cross-work leakage on shared image hashes.
    pub fn get_latest_edited_for_profile_for_work(
        &self,
        page_hash: &str,
        work_id: &str,
        provider: ProviderKind,
        model: &str,
        target_lang: &str,
    ) -> Result<Option<PageTranslationResult>> {
        let conn = self.conn.lock();
        let trimmed_work_id = work_id.trim();
        let raw: Option<String> = if !trimmed_work_id.is_empty() {
            conn.query_row(
                "SELECT result_json FROM page_translations
                 WHERE page_hash = ?1
                   AND provider = ?2
                   AND model = ?3
                   AND target_lang = ?4
                   AND (
                       work_id = ?5
                       OR (
                           work_id = ''
                           AND NOT EXISTS (
                               SELECT 1 FROM page_translations
                               WHERE page_hash = ?1
                                 AND provider = ?2
                                 AND model = ?3
                                 AND target_lang = ?4
                                 AND work_id = ?5
                           )
                       )
                   )
                   AND (edited_count > 0 OR instr(result_json, '\"keep_original_overridden\":true') > 0)
                 ORDER BY CASE WHEN work_id = ?5 THEN 0 ELSE 1 END ASC, created_at DESC, id DESC
                 LIMIT 1",
                params![
                    page_hash,
                    provider.as_str(),
                    model,
                    target_lang,
                    trimmed_work_id
                ],
                |row| row.get(0),
            )
            .optional()
            .context("query work-scoped manually edited page translation history")?
        } else {
            conn.query_row(
                "SELECT result_json FROM page_translations
                 WHERE page_hash = ?1
                   AND provider = ?2
                   AND model = ?3
                   AND target_lang = ?4
                   AND (edited_count > 0 OR instr(result_json, '\"keep_original_overridden\":true') > 0)
                 ORDER BY created_at DESC, id DESC
                 LIMIT 1",
                params![page_hash, provider.as_str(), model, target_lang],
                |row| row.get(0),
            )
            .optional()
            .context("query manually edited page translation history")?
        };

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

    /// Lazily clones a legacy unowned (`work_id = ''`) exact cache row into an owned row for
    /// `work_id` via Copy-on-Write (`INSERT OR IGNORE`), leaving the legacy `work_id = ''` row
    /// intact as a read-only historical baseline so concurrent or subsequent works sharing the
    /// same `page_hash` never hijack each other's ownership. Token columns on the clone are set
    /// to `0` so aggregate token stats are never double-counted.
    pub fn backfill_work_id(
        &self,
        page_hash: &str,
        provider: ProviderKind,
        model: &str,
        target_lang: &str,
        glossary_hash: &str,
        work_id: &str,
    ) -> Result<()> {
        let trimmed = work_id.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        let conn = self.conn.lock();
        conn.execute(
            "INSERT OR IGNORE INTO page_translations (
                 page_hash, work_id, provider, model, target_lang, glossary_hash,
                 result_json, prompt_tokens, completion_tokens, edited_count, created_at
             )
             SELECT
                 page_hash, ?6, provider, model, target_lang, glossary_hash,
                 result_json, 0, 0, edited_count, created_at
             FROM page_translations
             WHERE page_hash = ?1
               AND provider = ?2
               AND model = ?3
               AND target_lang = ?4
               AND glossary_hash = ?5
               AND work_id = ''
             LIMIT 1",
            params![
                page_hash,
                provider.as_str(),
                model,
                target_lang,
                glossary_hash,
                trimmed
            ],
        )
        .context("copy-on-write clone legacy page_translations row for work_id")?;
        Ok(())
    }

    /// Resolves the most recently recorded non-empty `work_id` for `page_hash`, preferring the
    /// active profile `(provider, model, target_lang)` when available.
    pub fn resolve_work_id_for_hash(
        &self,
        page_hash: &str,
        preferred_profile: Option<(ProviderKind, &str, &str)>,
    ) -> Result<Option<String>> {
        let conn = self.conn.lock();
        if let Some((provider, model, target_lang)) = preferred_profile {
            let scoped: Option<String> = conn
                .query_row(
                    "SELECT work_id FROM page_translations
                     WHERE page_hash = ?1
                       AND provider = ?2
                       AND model = ?3
                       AND target_lang = ?4
                       AND work_id != ''
                     ORDER BY created_at DESC, id DESC
                     LIMIT 1",
                    params![page_hash, provider.as_str(), model, target_lang],
                    |row| row.get(0),
                )
                .optional()
                .context("resolve profile-scoped work_id for page_hash")?;
            if let Some(wid) = scoped.filter(|s| !s.trim().is_empty()) {
                return Ok(Some(wid));
            }
        }

        let fallback: Option<String> = conn
            .query_row(
                "SELECT work_id FROM page_translations
                 WHERE page_hash = ?1
                   AND work_id != ''
                 ORDER BY created_at DESC, id DESC
                 LIMIT 1",
                params![page_hash],
                |row| row.get(0),
            )
            .optional()
            .context("resolve fallback work_id for page_hash")?;
        Ok(fallback.filter(|s| !s.trim().is_empty()))
    }

    /// Looks up the best cached translation for `page_hash`, preferring the active profile
    /// `(provider, model, target_lang)` when available.
    pub fn get_cached_by_hash(
        &self,
        page_hash: &str,
        preferred_profile: Option<(ProviderKind, &str, &str)>,
    ) -> Result<Option<PageTranslationResult>> {
        self.get_cached_by_hash_with_context(page_hash, preferred_profile, None)
    }

    /// Looks up the best cached translation for `page_hash`, prioritizing:
    /// 1. Exact `(page_hash, provider, model, target_lang, glossary_hash)` when `preferred_glossary_hash` is provided
    /// 2. Latest `(page_hash, provider, model, target_lang)`
    /// 3. Fallback across profiles by `(edited_count DESC, created_at DESC, id DESC)`
    pub fn get_cached_by_hash_with_context(
        &self,
        page_hash: &str,
        preferred_profile: Option<(ProviderKind, &str, &str)>,
        preferred_glossary_hash: Option<&str>,
    ) -> Result<Option<PageTranslationResult>> {
        self.get_cached_by_hash_with_context_for_work(
            page_hash,
            None,
            preferred_profile,
            preferred_glossary_hash,
        )
    }

    /// Work-scoped variant of `get_cached_by_hash_with_context`. When `preferred_work_id` is
    /// `Some(non_empty)`, restricts all fallback tiers to `(work_id = wid OR work_id = '')`,
    /// preferring exact `work_id = wid` and never leaking rows owned by a different work.
    pub fn get_cached_by_hash_with_context_for_work(
        &self,
        page_hash: &str,
        preferred_work_id: Option<&str>,
        preferred_profile: Option<(ProviderKind, &str, &str)>,
        preferred_glossary_hash: Option<&str>,
    ) -> Result<Option<PageTranslationResult>> {
        let conn = self.conn.lock();
        let scoped_wid = preferred_work_id.map(str::trim).filter(|s| !s.is_empty());

        if let Some((provider, model, target_lang)) = preferred_profile {
            if let Some(glossary_hash) = preferred_glossary_hash.filter(|h| !h.is_empty()) {
                let exact: Option<String> = if let Some(wid) = scoped_wid {
                    conn.query_row(
                        "SELECT result_json FROM page_translations
                         WHERE page_hash = ?1
                           AND provider = ?2
                           AND model = ?3
                           AND target_lang = ?4
                           AND glossary_hash = ?5
                           AND (work_id = ?6 OR work_id = '')
                         ORDER BY CASE WHEN work_id = ?6 THEN 0 ELSE 1 END ASC, created_at DESC, id DESC
                         LIMIT 1",
                        params![
                            page_hash,
                            provider.as_str(),
                            model,
                            target_lang,
                            glossary_hash,
                            wid
                        ],
                        |row| row.get(0),
                    )
                    .optional()
                    .context("query work-scoped exact context-matched cached page translation")?
                } else {
                    conn.query_row(
                        "SELECT result_json FROM page_translations
                         WHERE page_hash = ?1
                           AND provider = ?2
                           AND model = ?3
                           AND target_lang = ?4
                           AND glossary_hash = ?5
                         ORDER BY created_at DESC, id DESC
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
                    .context("query exact context-matched cached page translation")?
                };

                if let Some(json) = exact {
                    let mut result: PageTranslationResult = serde_json::from_str(&json)
                        .context("deserialize exact context-matched PageTranslationResult")?;
                    result.from_cache = true;
                    return Ok(Some(result));
                }
            }

            let raw: Option<String> = if let Some(wid) = scoped_wid {
                conn.query_row(
                    "SELECT result_json FROM page_translations
                     WHERE page_hash = ?1
                       AND provider = ?2
                       AND model = ?3
                       AND target_lang = ?4
                       AND (work_id = ?5 OR work_id = '')
                     ORDER BY CASE WHEN work_id = ?5 THEN 0 ELSE 1 END ASC, created_at DESC, id DESC
                     LIMIT 1",
                    params![page_hash, provider.as_str(), model, target_lang, wid],
                    |row| row.get(0),
                )
                .optional()
                .context("query work-scoped preferred cached page translation")?
            } else {
                conn.query_row(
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
                .context("query preferred cached page translation")?
            };

            if let Some(json) = raw {
                let mut result: PageTranslationResult = serde_json::from_str(&json)
                    .context("deserialize preferred cached PageTranslationResult")?;
                result.from_cache = true;
                return Ok(Some(result));
            }
        }

        let fallback: Option<String> = if let Some(wid) = scoped_wid {
            conn.query_row(
                "SELECT result_json FROM page_translations
                 WHERE page_hash = ?1
                   AND (work_id = ?2 OR work_id = '')
                 ORDER BY CASE WHEN work_id = ?2 THEN 0 ELSE 1 END ASC, edited_count DESC, created_at DESC, id DESC
                 LIMIT 1",
                params![page_hash, wid],
                |row| row.get(0),
            )
            .optional()
            .context("query work-scoped fallback cached page translation")?
        } else {
            conn.query_row(
                "SELECT result_json FROM page_translations
                 WHERE page_hash = ?1
                 ORDER BY edited_count DESC, created_at DESC, id DESC
                 LIMIT 1",
                params![page_hash],
                |row| row.get(0),
            )
            .optional()
            .context("query fallback cached page translation")?
        };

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
        self.put_translation_for_work("", glossary_hash, result)
    }

    /// Upserts a page translation result together with its owning `work_id`, ensuring the SQL
    /// `created_at` column increases monotonically within `(page_hash, provider, model, target_lang)`
    /// so rapid same-millisecond writes never tie-break out of logical order.
    pub fn put_translation_for_work(
        &self,
        work_id: &str,
        glossary_hash: &str,
        result: &PageTranslationResult,
    ) -> Result<()> {
        let mut stored = result.clone();
        stored.from_cache = false;
        let edited_count = stored.bubbles.iter().filter(|b| b.user_edited).count() as i64;
        let result_json =
            serde_json::to_string(&stored).context("serialize PageTranslationResult JSON")?;
        let trimmed_work_id = work_id.trim();

        let conn = self.conn.lock();
        let effective_created_at = next_monotonic_created_at_for_put(
            &conn,
            &stored.page_hash,
            stored.provider.as_str(),
            &stored.model,
            &stored.target_lang,
            stored.created_at,
        )?;
        conn.execute(
            "INSERT INTO page_translations (
                 page_hash, work_id, provider, model, target_lang, glossary_hash,
                 result_json, prompt_tokens, completion_tokens, edited_count, created_at
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(page_hash, work_id, provider, model, target_lang, glossary_hash) DO UPDATE SET
                 result_json = excluded.result_json,
                 prompt_tokens = excluded.prompt_tokens,
                 completion_tokens = excluded.completion_tokens,
                 edited_count = excluded.edited_count,
                 created_at = excluded.created_at",
            params![
                stored.page_hash,
                trimmed_work_id,
                stored.provider.as_str(),
                stored.model,
                stored.target_lang,
                glossary_hash,
                result_json,
                stored.prompt_tokens as i64,
                stored.completion_tokens as i64,
                edited_count,
                effective_created_at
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
        self.update_bubble_with_context(
            page_hash,
            bubble_id,
            translated,
            notes,
            preferred_profile,
            None,
        )
    }

    /// Edits one bubble's translated text (and optional notes) targeting the active context hash
    /// when available.
    pub fn update_bubble_with_context(
        &self,
        page_hash: &str,
        bubble_id: &str,
        translated: &str,
        notes: Option<&str>,
        preferred_profile: Option<(ProviderKind, &str, &str)>,
        preferred_glossary_hash: Option<&str>,
    ) -> Result<PageTranslationResult> {
        self.update_bubble_with_context_for_work(
            page_hash,
            bubble_id,
            translated,
            notes,
            None,
            preferred_profile,
            preferred_glossary_hash,
        )
    }

    /// Work-scoped variant of `update_bubble_with_context`.
    pub fn update_bubble_with_context_for_work(
        &self,
        page_hash: &str,
        bubble_id: &str,
        translated: &str,
        notes: Option<&str>,
        preferred_work_id: Option<&str>,
        preferred_profile: Option<(ProviderKind, &str, &str)>,
        preferred_glossary_hash: Option<&str>,
    ) -> Result<PageTranslationResult> {
        let patch = BubblePatch {
            translated: Some(translated.to_string()),
            notes: notes.map(ToString::to_string),
            keep_original: None,
            render_style: None,
            compacted: None,
        };
        self.patch_bubble_with_context_for_work(
            page_hash,
            bubble_id,
            &patch,
            true,
            preferred_work_id,
            preferred_profile,
            preferred_glossary_hash,
        )
    }

    /// Applies a partial patch (text, notes, `keep_original`, `render_style`, `compacted`)
    /// to one bubble on a cached page and persists back to SQLite.
    pub fn patch_bubble(
        &self,
        page_hash: &str,
        bubble_id: &str,
        patch: &BubblePatch,
        mark_user_edited: bool,
        preferred_profile: Option<(ProviderKind, &str, &str)>,
    ) -> Result<PageTranslationResult> {
        self.patch_bubble_with_context_for_work(
            page_hash,
            bubble_id,
            patch,
            mark_user_edited,
            None,
            preferred_profile,
            None,
        )
    }

    /// Applies a partial patch to one bubble, targeting the active context hash row first.
    pub fn patch_bubble_with_context(
        &self,
        page_hash: &str,
        bubble_id: &str,
        patch: &BubblePatch,
        mark_user_edited: bool,
        preferred_profile: Option<(ProviderKind, &str, &str)>,
        preferred_glossary_hash: Option<&str>,
    ) -> Result<PageTranslationResult> {
        self.patch_bubble_with_context_for_work(
            page_hash,
            bubble_id,
            patch,
            mark_user_edited,
            None,
            preferred_profile,
            preferred_glossary_hash,
        )
    }

    /// Work-scoped variant of `patch_bubble_with_context`: targets the active context row owned by
    /// `preferred_work_id` (falling back only to legacy `work_id = ''`) and advances `created_at`
    /// strictly past the maximum `created_at` across the entire `(page_hash, provider, model, target_lang)`
    /// profile to eliminate same-millisecond ordering ties.
    pub fn patch_bubble_with_context_for_work(
        &self,
        page_hash: &str,
        bubble_id: &str,
        patch: &BubblePatch,
        mark_user_edited: bool,
        preferred_work_id: Option<&str>,
        preferred_profile: Option<(ProviderKind, &str, &str)>,
        preferred_glossary_hash: Option<&str>,
    ) -> Result<PageTranslationResult> {
        let conn = self.conn.lock();

        let located = locate_cached_page_row(
            &conn,
            page_hash,
            preferred_work_id,
            preferred_profile,
            preferred_glossary_hash,
        )?;
        let row_created_at = located.created_at;

        let mut result: PageTranslationResult = serde_json::from_str(&located.result_json)
            .context("deserialize cached PageTranslationResult for bubble edit")?;

        let bubble = result
            .bubbles
            .iter_mut()
            .find(|b| b.id == bubble_id)
            .ok_or_else(|| anyhow!("页面 {page_hash} 中不存在气泡 ID `{bubble_id}`"))?;

        let text_or_notes_edited = patch.translated.is_some() || patch.notes.is_some();

        if let Some(ref t) = patch.translated {
            bubble.translated = t.clone();
        }
        if let Some(ref n) = patch.notes {
            bubble.notes = n.clone();
        }
        if let Some(keep) = patch.keep_original {
            bubble.keep_original = keep;
            bubble.keep_original_overridden = true;
            if keep {
                if let Some(ref current_style) = bubble.render_style {
                    if current_style != "keep_original" {
                        bubble.prev_render_style = Some(current_style.clone());
                    }
                }
                bubble.render_style = Some("keep_original".to_string());
            } else if patch.render_style.is_none()
                && matches!(bubble.render_style.as_deref(), None | Some("keep_original"))
            {
                let restored = bubble
                    .prev_render_style
                    .take()
                    .filter(|s| {
                        matches!(
                            s.as_str(),
                            "soft_patch" | "outlined_text" | "floating_note"
                        )
                    })
                    .unwrap_or_else(|| infer_fallback_render_style(bubble).to_string());
                bubble.render_style = Some(restored);
            }
        }
        if let Some(ref style) = patch.render_style {
            let trimmed = style.trim().to_ascii_lowercase();
            if matches!(
                trimmed.as_str(),
                "soft_patch" | "outlined_text" | "floating_note" | "keep_original"
            ) {
                bubble.keep_original_overridden = true;
                if trimmed == "keep_original" {
                    if let Some(ref current_style) = bubble.render_style {
                        if current_style != "keep_original" {
                            bubble.prev_render_style = Some(current_style.clone());
                        }
                    }
                    bubble.keep_original = true;
                } else {
                    bubble.keep_original = false;
                    bubble.prev_render_style = None;
                }
                bubble.render_style = Some(trimmed);
            }
        }
        if let Some(compacted) = patch.compacted {
            bubble.compacted = compacted;
        }
        if mark_user_edited && text_or_notes_edited {
            bubble.user_edited = true;
        }

        result.recent_dialogues = extract_recent_dialogues(&result.bubbles, 8);
        let edited_count = result.bubbles.iter().filter(|b| b.user_edited).count() as i64;
        result.from_cache = false;
        let updated_json =
            serde_json::to_string(&result).context("serialize updated PageTranslationResult")?;
        let next_ts = next_monotonic_created_at_for_edit(
            &conn,
            page_hash,
            &located.provider,
            &located.model,
            &located.target_lang,
            row_created_at,
        )?;

        persist_located_row_update(
            &conn,
            page_hash,
            &located,
            preferred_work_id,
            &updated_json,
            edited_count,
            next_ts,
            0,
            0,
        )?;

        result.from_cache = true;
        Ok(result)
    }

    /// Applies batch text-only compacted translations onto a cached page without overwriting
    /// manually edited bubbles, marking updated bubbles `compacted = true`.
    pub fn apply_compacted_bubbles(
        &self,
        page_hash: &str,
        updates: &[(String, String)],
        preferred_profile: Option<(ProviderKind, &str, &str)>,
    ) -> Result<PageTranslationResult> {
        self.apply_compacted_bubbles_with_context_for_work(
            page_hash,
            updates,
            None,
            preferred_profile,
            None,
        )
    }

    /// Applies batch text-only compacted translations targeting the active context hash row first.
    pub fn apply_compacted_bubbles_with_context(
        &self,
        page_hash: &str,
        updates: &[(String, String)],
        preferred_profile: Option<(ProviderKind, &str, &str)>,
        preferred_glossary_hash: Option<&str>,
    ) -> Result<PageTranslationResult> {
        self.apply_compacted_bubbles_with_context_for_work(
            page_hash,
            updates,
            None,
            preferred_profile,
            preferred_glossary_hash,
        )
    }

    /// Work-scoped variant of `apply_compacted_bubbles_with_context`.
    pub fn apply_compacted_bubbles_with_context_for_work(
        &self,
        page_hash: &str,
        updates: &[(String, String)],
        preferred_work_id: Option<&str>,
        preferred_profile: Option<(ProviderKind, &str, &str)>,
        preferred_glossary_hash: Option<&str>,
    ) -> Result<PageTranslationResult> {
        self.apply_compacted_bubbles_with_usage_for_work(
            page_hash,
            updates,
            preferred_work_id,
            preferred_profile,
            preferred_glossary_hash,
            0,
            0,
        )
    }

    /// Work-scoped variant of `apply_compacted_bubbles_with_context` that also accounts for the
    /// real upstream VLM token usage spent by the text-only compaction call.
    pub fn apply_compacted_bubbles_with_usage_for_work(
        &self,
        page_hash: &str,
        updates: &[(String, String)],
        preferred_work_id: Option<&str>,
        preferred_profile: Option<(ProviderKind, &str, &str)>,
        preferred_glossary_hash: Option<&str>,
        delta_prompt_tokens: u64,
        delta_completion_tokens: u64,
    ) -> Result<PageTranslationResult> {
        let conn = self.conn.lock();
        let located = locate_cached_page_row(
            &conn,
            page_hash,
            preferred_work_id,
            preferred_profile,
            preferred_glossary_hash,
        )?;

        let mut result: PageTranslationResult = serde_json::from_str(&located.result_json)
            .context("deserialize cached PageTranslationResult for compact update")?;

        let mut changed = false;
        for (bubble_id, compact_text) in updates {
            let trimmed = compact_text.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Some(bubble) = result.bubbles.iter_mut().find(|b| b.id == *bubble_id) {
                if bubble.user_edited {
                    continue;
                }
                bubble.translated = trimmed.to_string();
                bubble.compacted = true;
                changed = true;
            }
        }

        let delta_p = i64::try_from(delta_prompt_tokens).unwrap_or(i64::MAX);
        let delta_c = i64::try_from(delta_completion_tokens).unwrap_or(i64::MAX);
        let has_token_usage = delta_p > 0 || delta_c > 0;

        if has_token_usage {
            result.prompt_tokens = result.prompt_tokens.saturating_add(delta_prompt_tokens);
            result.completion_tokens = result
                .completion_tokens
                .saturating_add(delta_completion_tokens);
        }

        if changed {
            result.recent_dialogues = extract_recent_dialogues(&result.bubbles, 8);
            let edited_count = result.bubbles.iter().filter(|b| b.user_edited).count() as i64;
            result.from_cache = false;
            let updated_json = serde_json::to_string(&result)
                .context("serialize compacted PageTranslationResult")?;
            let next_ts = next_monotonic_created_at_for_edit(
                &conn,
                page_hash,
                &located.provider,
                &located.model,
                &located.target_lang,
                located.created_at,
            )?;
            persist_located_row_update(
                &conn,
                page_hash,
                &located,
                preferred_work_id,
                &updated_json,
                edited_count,
                next_ts,
                delta_p,
                delta_c,
            )?;
        } else if has_token_usage {
            let scoped_wid = preferred_work_id.map(str::trim).filter(|s| !s.is_empty());
            if located.work_id.is_empty() && scoped_wid.is_some() {
                let edited_count = result.bubbles.iter().filter(|b| b.user_edited).count() as i64;
                persist_located_row_update(
                    &conn,
                    page_hash,
                    &located,
                    preferred_work_id,
                    &located.result_json,
                    edited_count,
                    located.created_at,
                    delta_p,
                    delta_c,
                )?;
            } else {
                conn.execute(
                    "UPDATE page_translations
                     SET prompt_tokens = prompt_tokens + ?1,
                         completion_tokens = completion_tokens + ?2
                     WHERE id = ?3",
                    params![delta_p, delta_c, located.id],
                )
                .context("record compact token usage on unchanged page_translations row")?;
            }
        }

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

    /// Reads all character persona profiles saved for `work_id`, ordered with locked profiles first.
    pub fn get_characters(&self, work_id: &str) -> Result<Vec<CharacterProfile>> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(
                "SELECT name, aliases_json, first_person, speech_style, relations, locked
                 FROM work_characters
                 WHERE work_id = ?1
                 ORDER BY locked DESC, name ASC",
            )
            .context("prepare work_characters query")?;

        let rows = stmt
            .query_map(params![work_id], |row| {
                let aliases_json: String = row.get(1)?;
                let aliases: Vec<String> =
                    serde_json::from_str(&aliases_json).unwrap_or_default();
                let locked_int: i64 = row.get(5)?;
                Ok(CharacterProfile {
                    name: row.get(0)?,
                    aliases,
                    first_person: row.get(2)?,
                    speech_style: row.get(3)?,
                    relations: row.get(4)?,
                    locked: locked_int != 0,
                })
            })
            .context("execute work_characters query")?;

        let mut profiles = Vec::new();
        for row in rows {
            profiles.push(row.context("decode work_characters row")?);
        }
        Ok(profiles)
    }

    /// Replaces all character profiles for `work_id` atomically inside a transaction.
    pub fn save_characters(&self, work_id: &str, entries: &[CharacterProfile]) -> Result<()> {
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction()
            .context("begin save_characters transaction")?;

        tx.execute(
            "DELETE FROM work_characters WHERE work_id = ?1",
            params![work_id],
        )
        .context("clear existing work_characters entries")?;

        let mut deduped: HashMap<String, CharacterProfile> = HashMap::new();
        for entry in entries {
            let name = entry.name.trim();
            if name.is_empty() {
                continue;
            }
            let mut aliases: Vec<String> = entry
                .aliases
                .iter()
                .map(|a| a.trim().to_string())
                .filter(|a| !a.is_empty() && !a.eq_ignore_ascii_case(name))
                .collect();
            aliases.sort();
            aliases.dedup();
            let normalized = CharacterProfile {
                name: name.to_string(),
                aliases,
                first_person: entry.first_person.trim().to_string(),
                speech_style: entry.speech_style.trim().to_string(),
                relations: entry.relations.trim().to_string(),
                locked: entry.locked,
            };
            match deduped.get(name) {
                Some(prev) if prev.locked && !normalized.locked => {}
                _ => {
                    deduped.insert(name.to_string(), normalized);
                }
            }
        }

        let now_ms = Utc::now().timestamp_millis();
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO work_characters (
                         work_id, name, aliases_json, first_person, speech_style, relations, locked, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                )
                .context("prepare work_characters insert")?;

            for ch in deduped.values() {
                let aliases_json =
                    serde_json::to_string(&ch.aliases).unwrap_or_else(|_| "[]".to_string());
                stmt.execute(params![
                    work_id,
                    ch.name,
                    aliases_json,
                    ch.first_person,
                    ch.speech_style,
                    ch.relations,
                    if ch.locked { 1i64 } else { 0i64 },
                    now_ms
                ])
                .context("insert work_characters entry")?;
            }
        }

        tx.commit().context("commit save_characters transaction")?;
        Ok(())
    }

    /// Inserts newly discovered unlocked character profiles without overwriting existing entries.
    pub fn merge_suggested_characters(
        &self,
        work_id: &str,
        suggested: &[CharacterProfile],
    ) -> Result<()> {
        if work_id.trim().is_empty() || suggested.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock();
        let tx = conn
            .transaction()
            .context("begin merge_suggested_characters transaction")?;
        let now_ms = Utc::now().timestamp_millis();
        {
            let mut stmt = tx
                .prepare(
                    "INSERT OR IGNORE INTO work_characters (
                         work_id, name, aliases_json, first_person, speech_style, relations, locked, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7)",
                )
                .context("prepare merge_suggested_characters insert")?;

            for ch in suggested {
                let name = ch.name.trim();
                if name.is_empty() {
                    continue;
                }
                let aliases: Vec<String> = ch
                    .aliases
                    .iter()
                    .map(|a| a.trim().to_string())
                    .filter(|a| !a.is_empty() && !a.eq_ignore_ascii_case(name))
                    .collect();
                let aliases_json =
                    serde_json::to_string(&aliases).unwrap_or_else(|_| "[]".to_string());
                stmt.execute(params![
                    work_id,
                    name,
                    aliases_json,
                    ch.first_person.trim(),
                    ch.speech_style.trim(),
                    ch.relations.trim(),
                    now_ms
                ])
                .context("insert suggested character entry")?;
            }
        }
        tx.commit()
            .context("commit merge_suggested_characters transaction")?;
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

    /// Records standalone non-page token usage (such as text-only bubble deep explanations
    /// or spoiler-free work recaps) into `translations.sqlite3` so aggregate `stats()` stays accurate.
    pub fn record_extra_token_usage(
        &self,
        kind: &str,
        work_id: &str,
        page_hash: &str,
        prompt_tokens: u64,
        completion_tokens: u64,
    ) -> Result<()> {
        if prompt_tokens == 0 && completion_tokens == 0 {
            return Ok(());
        }
        let conn = self.conn.lock();
        let now_ms = Utc::now().timestamp_millis();
        conn.execute(
            "INSERT INTO extra_token_usage (kind, work_id, page_hash, prompt_tokens, completion_tokens, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                kind.trim(),
                work_id.trim(),
                page_hash.trim(),
                i64::try_from(prompt_tokens).unwrap_or(i64::MAX),
                i64::try_from(completion_tokens).unwrap_or(i64::MAX),
                now_ms
            ],
        )
        .context("record extra_token_usage")?;
        Ok(())
    }

    /// Reads up to `limit` most recent non-empty `page_summary` entries from cached
    /// translations owned by `work_id`, deduplicated by `page_hash` (keeping the latest
    /// summary per page) and returned in chronological order (oldest -> newest).
    pub fn list_recent_work_page_summaries(
        &self,
        work_id: &str,
        limit: usize,
    ) -> Result<Vec<String>> {
        let trimmed_work_id = work_id.trim();
        if trimmed_work_id.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(
                "SELECT page_hash, result_json FROM page_translations
                 WHERE work_id = ?1
                 ORDER BY created_at DESC, id DESC",
            )
            .context("prepare list_recent_work_page_summaries query")?;
        let rows = stmt
            .query_map(params![trimmed_work_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .context("query recent work page summaries")?;

        let mut seen_hashes = std::collections::HashSet::new();
        let mut summaries = Vec::new();
        for row in rows {
            let (page_hash, result_json) = row.context("read page_translations summary row")?;
            if !seen_hashes.insert(page_hash) {
                continue;
            }
            if let Ok(parsed) = serde_json::from_str::<PageTranslationResult>(&result_json) {
                let summary = parsed.page_summary.trim();
                if !summary.is_empty() {
                    summaries.push(summary.to_string());
                    if summaries.len() >= limit {
                        break;
                    }
                }
            }
        }
        summaries.reverse();
        Ok(summaries)
    }

    /// Computes aggregate translation cache and token usage statistics.
    ///
    /// Historical `work_id = ''` baseline rows remain read-only after Copy-on-Write / backfill
    /// adoption so their real `prompt_tokens` and `completion_tokens` stay accounted for across
    /// the whole table, while `cached_pages` and `edited_bubbles` exclude any legacy baseline row
    /// that has already been adopted by at least one named `work_id != ''` row for the same
    /// `(page_hash, provider, model, target_lang)` profile (preventing upgrade double-counting).
    pub fn stats(&self) -> Result<TranslationStats> {
        let conn = self.conn.lock();
        let mut stats = conn
            .query_row(
                "SELECT
                     COALESCE(SUM(CASE WHEN p.work_id != '' OR NOT EXISTS (
                         SELECT 1 FROM page_translations p2
                         WHERE p2.page_hash = p.page_hash
                           AND p2.provider = p.provider
                           AND p2.model = p.model
                           AND p2.target_lang = p.target_lang
                           AND p2.work_id != ''
                     ) THEN 1 ELSE 0 END), 0),
                     COALESCE(SUM(p.prompt_tokens), 0),
                     COALESCE(SUM(p.completion_tokens), 0),
                     COALESCE(SUM(CASE WHEN p.work_id != '' OR NOT EXISTS (
                         SELECT 1 FROM page_translations p2
                         WHERE p2.page_hash = p.page_hash
                           AND p2.provider = p.provider
                           AND p2.model = p.model
                           AND p2.target_lang = p.target_lang
                           AND p2.work_id != ''
                     ) THEN p.edited_count ELSE 0 END), 0)
                 FROM page_translations p",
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
            .context("query page_translations statistics")?;

        let (extra_prompt, extra_completion): (i64, i64) = conn
            .query_row(
                "SELECT COALESCE(SUM(prompt_tokens), 0), COALESCE(SUM(completion_tokens), 0)
                 FROM extra_token_usage",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap_or((0, 0));
        stats.total_prompt_tokens = stats
            .total_prompt_tokens
            .saturating_add(extra_prompt.max(0) as u64);
        stats.total_completion_tokens = stats
            .total_completion_tokens
            .saturating_add(extra_completion.max(0) as u64);
        Ok(stats)
    }
}

fn infer_fallback_render_style(bubble: &BubbleTranslation) -> &'static str {
    let uniformity = bubble.bg_uniformity.unwrap_or(1.0);
    match bubble.kind.as_str() {
        "sfx" if uniformity < 0.78 => "outlined_text",
        "sign" if uniformity < 0.72 => "floating_note",
        "dialogue" | "thought" if uniformity < 0.28 => "outlined_text",
        _ => "soft_patch",
    }
}

struct LocatedCachedRow {
    id: i64,
    work_id: String,
    glossary_hash: String,
    created_at: i64,
    provider: String,
    model: String,
    target_lang: String,
    result_json: String,
}

fn persist_located_row_update(
    conn: &Connection,
    page_hash: &str,
    located: &LocatedCachedRow,
    preferred_work_id: Option<&str>,
    updated_json: &str,
    edited_count: i64,
    next_ts: i64,
    delta_prompt_tokens: i64,
    delta_completion_tokens: i64,
) -> Result<()> {
    let delta_p = delta_prompt_tokens.max(0);
    let delta_c = delta_completion_tokens.max(0);
    let scoped_wid = preferred_work_id.map(str::trim).filter(|s| !s.is_empty());
    if let Some(wid) = scoped_wid {
        if located.work_id.is_empty() {
            // Copy-on-Write: keep legacy unowned `work_id = ''` rows strictly read-only
            // and write the caller's mutation into an isolated row owned by `wid`.
            // Only the incremental token spend of THIS operation (`delta_p`/`delta_c`) is
            // recorded on the clone (0 for cache-only edits, real usage for text-only compact),
            // so legacy baseline tokens are never double-counted while compact usage is retained.
            conn.execute(
                "INSERT INTO page_translations (
                     page_hash, work_id, provider, model, target_lang, glossary_hash,
                     result_json, prompt_tokens, completion_tokens, edited_count, created_at
                 )
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                 ON CONFLICT(page_hash, work_id, provider, model, target_lang, glossary_hash) DO UPDATE SET
                     result_json = excluded.result_json,
                     prompt_tokens = page_translations.prompt_tokens + excluded.prompt_tokens,
                     completion_tokens = page_translations.completion_tokens + excluded.completion_tokens,
                     edited_count = excluded.edited_count,
                     created_at = MAX(page_translations.created_at, excluded.created_at)",
                params![
                    page_hash,
                    wid,
                    located.provider,
                    located.model,
                    located.target_lang,
                    located.glossary_hash,
                    updated_json,
                    delta_p,
                    delta_c,
                    edited_count,
                    next_ts
                ],
            )
            .context("copy-on-write persist legacy page_translations mutation for work_id")?;
            return Ok(());
        }
    }

    conn.execute(
        "UPDATE page_translations
         SET result_json = ?1,
             prompt_tokens = prompt_tokens + ?2,
             completion_tokens = completion_tokens + ?3,
             edited_count = ?4,
             created_at = ?5
         WHERE id = ?6",
        params![
            updated_json,
            delta_p,
            delta_c,
            edited_count,
            next_ts,
            located.id
        ],
    )
    .context("persist updated page_translations row")?;
    Ok(())
}

fn next_monotonic_created_at_for_put(
    conn: &Connection,
    page_hash: &str,
    provider: &str,
    model: &str,
    target_lang: &str,
    candidate_ts: i64,
) -> Result<i64> {
    let max_existing: Option<i64> = conn
        .query_row(
            "SELECT MAX(created_at) FROM page_translations
             WHERE page_hash = ?1
               AND provider = ?2
               AND model = ?3
               AND target_lang = ?4",
            params![page_hash, provider, model, target_lang],
            |row| row.get(0),
        )
        .optional()
        .context("query max created_at for page_translations put")?
        .flatten();
    Ok(match max_existing {
        Some(max_ts) => candidate_ts.max(max_ts.saturating_add(1)),
        None => candidate_ts,
    })
}

fn next_monotonic_created_at_for_edit(
    conn: &Connection,
    page_hash: &str,
    provider: &str,
    model: &str,
    target_lang: &str,
    row_created_at: i64,
) -> Result<i64> {
    let max_existing: Option<i64> = conn
        .query_row(
            "SELECT MAX(created_at) FROM page_translations
             WHERE page_hash = ?1
               AND provider = ?2
               AND model = ?3
               AND target_lang = ?4",
            params![page_hash, provider, model, target_lang],
            |row| row.get(0),
        )
        .optional()
        .context("query max created_at for page_translations edit")?
        .flatten();
    let floor = max_existing.unwrap_or(row_created_at).max(row_created_at);
    Ok(Utc::now().timestamp_millis().max(floor.saturating_add(1)))
}

fn locate_cached_page_row(
    conn: &Connection,
    page_hash: &str,
    preferred_work_id: Option<&str>,
    preferred_profile: Option<(ProviderKind, &str, &str)>,
    preferred_glossary_hash: Option<&str>,
) -> Result<LocatedCachedRow> {
    let scoped_wid = preferred_work_id.map(str::trim).filter(|s| !s.is_empty());
    let mut target_row: Option<LocatedCachedRow> = None;

    let map_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<LocatedCachedRow> {
        Ok(LocatedCachedRow {
            id: row.get(0)?,
            work_id: row.get(1)?,
            glossary_hash: row.get(2)?,
            created_at: row.get(3)?,
            provider: row.get(4)?,
            model: row.get(5)?,
            target_lang: row.get(6)?,
            result_json: row.get(7)?,
        })
    };

    if let Some((provider, model, target_lang)) = preferred_profile {
        if let Some(glossary_hash) = preferred_glossary_hash.filter(|h| !h.is_empty()) {
            target_row = if let Some(wid) = scoped_wid {
                conn.query_row(
                    "SELECT id, work_id, glossary_hash, created_at, provider, model, target_lang, result_json
                     FROM page_translations
                     WHERE page_hash = ?1
                       AND provider = ?2
                       AND model = ?3
                       AND target_lang = ?4
                       AND glossary_hash = ?5
                       AND (work_id = ?6 OR work_id = '')
                     ORDER BY CASE WHEN work_id = ?6 THEN 0 ELSE 1 END ASC, created_at DESC, id DESC
                     LIMIT 1",
                    params![
                        page_hash,
                        provider.as_str(),
                        model,
                        target_lang,
                        glossary_hash,
                        wid
                    ],
                    map_row,
                )
                .optional()
                .context("locate work-scoped exact context-matched cached page for bubble edit")?
            } else {
                conn.query_row(
                    "SELECT id, work_id, glossary_hash, created_at, provider, model, target_lang, result_json
                     FROM page_translations
                     WHERE page_hash = ?1
                       AND provider = ?2
                       AND model = ?3
                       AND target_lang = ?4
                       AND glossary_hash = ?5
                     ORDER BY created_at DESC, id DESC
                     LIMIT 1",
                    params![
                        page_hash,
                        provider.as_str(),
                        model,
                        target_lang,
                        glossary_hash
                    ],
                    map_row,
                )
                .optional()
                .context("locate exact context-matched cached page for bubble edit")?
            };
        }

        if target_row.is_none() {
            target_row = if let Some(wid) = scoped_wid {
                conn.query_row(
                    "SELECT id, work_id, glossary_hash, created_at, provider, model, target_lang, result_json
                     FROM page_translations
                     WHERE page_hash = ?1
                       AND provider = ?2
                       AND model = ?3
                       AND target_lang = ?4
                       AND (work_id = ?5 OR work_id = '')
                     ORDER BY CASE WHEN work_id = ?5 THEN 0 ELSE 1 END ASC, created_at DESC, id DESC
                     LIMIT 1",
                    params![page_hash, provider.as_str(), model, target_lang, wid],
                    map_row,
                )
                .optional()
                .context("locate work-scoped preferred cached page for bubble edit")?
            } else {
                conn.query_row(
                    "SELECT id, work_id, glossary_hash, created_at, provider, model, target_lang, result_json
                     FROM page_translations
                     WHERE page_hash = ?1
                       AND provider = ?2
                       AND model = ?3
                       AND target_lang = ?4
                     ORDER BY created_at DESC, id DESC
                     LIMIT 1",
                    params![page_hash, provider.as_str(), model, target_lang],
                    map_row,
                )
                .optional()
                .context("locate preferred cached page for bubble edit")?
            };
        }
    }

    match target_row {
        Some(found) => Ok(found),
        None => {
            let fallback = if let Some(wid) = scoped_wid {
                conn.query_row(
                    "SELECT id, work_id, glossary_hash, created_at, provider, model, target_lang, result_json
                     FROM page_translations
                     WHERE page_hash = ?1
                       AND (work_id = ?2 OR work_id = '')
                     ORDER BY CASE WHEN work_id = ?2 THEN 0 ELSE 1 END ASC, edited_count DESC, created_at DESC, id DESC
                     LIMIT 1",
                    params![page_hash, wid],
                    map_row,
                )
                .optional()
                .context("locate work-scoped cached page for bubble edit")?
            } else {
                conn.query_row(
                    "SELECT id, work_id, glossary_hash, created_at, provider, model, target_lang, result_json
                     FROM page_translations
                     WHERE page_hash = ?1
                     ORDER BY edited_count DESC, created_at DESC, id DESC
                     LIMIT 1",
                    params![page_hash],
                    map_row,
                )
                .optional()
                .context("locate cached page for bubble edit")?
            };
            fallback.ok_or_else(|| anyhow!("未找到页面 {page_hash} 的翻译缓存，无法微调气泡"))
        }
    }
}

fn ensure_column_exists(
    conn: &Connection,
    table: &str,
    column: &str,
    column_def: &str,
) -> Result<()> {
    let pragma_sql = format!("PRAGMA table_info({table})");
    let mut stmt = conn
        .prepare(&pragma_sql)
        .with_context(|| format!("prepare PRAGMA table_info({table})"))?;
    let existing_cols = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .with_context(|| format!("query PRAGMA table_info({table})"))?;
    for col in existing_cols {
        if col.with_context(|| format!("read column name for {table}"))? == column {
            return Ok(());
        }
    }
    let alter_sql = format!("ALTER TABLE {table} ADD COLUMN {column} {column_def}");
    conn.execute(&alter_sql, [])
        .with_context(|| format!("add missing column `{column}` to `{table}`"))?;
    Ok(())
}

fn has_work_scoped_unique_index(conn: &Connection) -> Result<bool> {
    let mut stmt = conn
        .prepare("PRAGMA index_list('page_translations')")
        .context("prepare PRAGMA index_list(page_translations)")?;
    let indexes: Vec<(String, i64, i64)> = stmt
        .query_map([], |row| Ok((row.get(1)?, row.get(2)?, row.get(4)?)))
        .context("query PRAGMA index_list(page_translations)")?
        .collect::<std::result::Result<Vec<_>, _>>()
        .context("read PRAGMA index_list(page_translations)")?;

    let expected = [
        "glossary_hash",
        "model",
        "page_hash",
        "provider",
        "target_lang",
        "work_id",
    ];

    for (idx_name, is_unique, is_partial) in indexes {
        if is_unique == 0 || is_partial != 0 {
            continue;
        }
        let info_sql = format!(
            "PRAGMA index_info(\"{}\")",
            idx_name.replace('"', "\"\"")
        );
        let mut info_stmt = conn
            .prepare(&info_sql)
            .with_context(|| format!("prepare {info_sql}"))?;
        let mut cols: Vec<String> = info_stmt
            .query_map([], |row| row.get::<_, String>(2))
            .with_context(|| format!("query {info_sql}"))?
            .collect::<std::result::Result<Vec<_>, _>>()
            .with_context(|| format!("read {info_sql}"))?;
        cols.sort_unstable();
        if cols.len() == expected.len()
            && cols.iter().map(String::as_str).eq(expected.iter().copied())
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn ensure_work_scoped_unique_constraint(conn: &Connection) -> Result<()> {
    if has_work_scoped_unique_index(conn)? {
        conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_page_translations_work
                 ON page_translations(page_hash, work_id, provider, model, target_lang, created_at DESC);",
        )
        .context("ensure idx_page_translations_work index")?;
        return Ok(());
    }

    let migration_sql = "
        SAVEPOINT migrate_page_translations_work_scope;
        DROP TABLE IF EXISTS page_translations_v2;
        CREATE TABLE page_translations_v2 (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            page_hash TEXT NOT NULL,
            work_id TEXT NOT NULL DEFAULT '',
            provider TEXT NOT NULL,
            model TEXT NOT NULL,
            target_lang TEXT NOT NULL,
            glossary_hash TEXT NOT NULL,
            result_json TEXT NOT NULL,
            prompt_tokens INTEGER NOT NULL DEFAULT 0,
            completion_tokens INTEGER NOT NULL DEFAULT 0,
            edited_count INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            UNIQUE(page_hash, work_id, provider, model, target_lang, glossary_hash)
        );
        INSERT INTO page_translations_v2 (
            id, page_hash, work_id, provider, model, target_lang, glossary_hash,
            result_json, prompt_tokens, completion_tokens, edited_count, created_at
        )
        SELECT
            id, page_hash, COALESCE(work_id, ''), provider, model, target_lang, glossary_hash,
            result_json, prompt_tokens, completion_tokens, edited_count, created_at
        FROM page_translations;
        DROP TABLE page_translations;
        ALTER TABLE page_translations_v2 RENAME TO page_translations;
        CREATE INDEX IF NOT EXISTS idx_page_translations_hash
            ON page_translations(page_hash, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_page_translations_profile
            ON page_translations(page_hash, provider, model, target_lang, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_page_translations_work
            ON page_translations(page_hash, work_id, provider, model, target_lang, created_at DESC);
        RELEASE SAVEPOINT migrate_page_translations_work_scope;
    ";
    if let Err(err) = conn.execute_batch(migration_sql) {
        let _ = conn.execute_batch(
            "ROLLBACK TO SAVEPOINT migrate_page_translations_work_scope;
             RELEASE SAVEPOINT migrate_page_translations_work_scope;",
        );
        return Err(err).context("migrate page_translations to work-scoped unique key");
    }
    Ok(())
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
             work_id TEXT NOT NULL DEFAULT '',
             provider TEXT NOT NULL,
             model TEXT NOT NULL,
             target_lang TEXT NOT NULL,
             glossary_hash TEXT NOT NULL,
             result_json TEXT NOT NULL,
             prompt_tokens INTEGER NOT NULL DEFAULT 0,
             completion_tokens INTEGER NOT NULL DEFAULT 0,
             edited_count INTEGER NOT NULL DEFAULT 0,
             created_at INTEGER NOT NULL,
             UNIQUE(page_hash, work_id, provider, model, target_lang, glossary_hash)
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
             ON work_glossary(work_id, locked DESC, source ASC);

         CREATE TABLE IF NOT EXISTS work_characters (
             work_id TEXT NOT NULL,
             name TEXT NOT NULL,
             aliases_json TEXT NOT NULL DEFAULT '[]',
             first_person TEXT NOT NULL DEFAULT '',
             speech_style TEXT NOT NULL DEFAULT '',
             relations TEXT NOT NULL DEFAULT '',
             locked INTEGER NOT NULL DEFAULT 0,
             updated_at INTEGER NOT NULL,
             PRIMARY KEY (work_id, name)
         );

         CREATE INDEX IF NOT EXISTS idx_work_characters_work
             ON work_characters(work_id, locked DESC, name ASC);

         CREATE TABLE IF NOT EXISTS extra_token_usage (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             kind TEXT NOT NULL,
             work_id TEXT NOT NULL DEFAULT '',
             page_hash TEXT NOT NULL DEFAULT '',
             prompt_tokens INTEGER NOT NULL DEFAULT 0,
             completion_tokens INTEGER NOT NULL DEFAULT 0,
             created_at INTEGER NOT NULL
         );",
    )
    .context("initialize translator SQLite schema")?;

    ensure_column_exists(
        conn,
        "page_translations",
        "work_id",
        "TEXT NOT NULL DEFAULT ''",
    )?;
    ensure_work_scoped_unique_constraint(conn)?;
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
                    bg_uniformity: Some(0.98),
                    render_style: Some("soft_patch".to_string()),
                    patch_shape: Some("ellipse".to_string()),
                    keep_original: false,
                    compacted: false,
                    prev_render_style: None,
                    keep_original_overridden: false,
                }],
                suggested_glossary: Vec::new(),
                suggested_characters: Vec::new(),
                recent_dialogues: Vec::new(),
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
            assert_eq!(edited.recent_dialogues.len(), 1);
            assert_eq!(edited.recent_dialogues[0].translated, "太强了吧！");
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

    #[test]
    fn characters_and_bubble_style_patch_persist_across_reopen() {
        let dir = tempfile::tempdir().unwrap();
        {
            let cache = TranslationCache::open(dir.path()).unwrap();
            cache
                .save_characters(
                    "work-char",
                    &[CharacterProfile {
                        name: "鸣人".to_string(),
                        aliases: vec!["ナルト".to_string()],
                        first_person: "我".to_string(),
                        speech_style: "热血直爽，常带口癖".to_string(),
                        relations: "佐助的挚友".to_string(),
                        locked: true,
                    }],
                )
                .unwrap();

            // Auto-merge must not overwrite locked profile.
            cache
                .merge_suggested_characters(
                    "work-char",
                    &[
                        CharacterProfile {
                            name: "鸣人".to_string(),
                            aliases: vec!["不应该覆盖".to_string()],
                            first_person: "在下".to_string(),
                            speech_style: "文雅".to_string(),
                            relations: String::new(),
                            locked: false,
                        },
                        CharacterProfile {
                            name: "佐助".to_string(),
                            aliases: vec!["サスケ".to_string()],
                            first_person: "我".to_string(),
                            speech_style: "冷峻克制".to_string(),
                            relations: "鸣人的对手兼同伴".to_string(),
                            locked: false,
                        },
                    ],
                )
                .unwrap();

            let res = PageTranslationResult {
                page_hash: "p-style".to_string(),
                provider: ProviderKind::GeminiNative,
                model: "gemini-2.5-flash".to_string(),
                target_lang: "zh-CN".to_string(),
                page_summary: String::new(),
                bubbles: vec![BubbleTranslation {
                    id: "b1".to_string(),
                    box_2d: [100, 100, 220, 320],
                    kind: "sfx".to_string(),
                    direction: "horizontal".to_string(),
                    original: "ドン!".to_string(),
                    translated: "咚！".to_string(),
                    notes: String::new(),
                    bg_color: "#FFFFFF".to_string(),
                    text_color: "#111111".to_string(),
                    confidence: 0.9,
                    user_edited: false,
                    bg_uniformity: Some(0.3),
                    render_style: Some("outlined_text".to_string()),
                    patch_shape: Some("rounded_rect".to_string()),
                    keep_original: false,
                    compacted: false,
                    prev_render_style: None,
                    keep_original_overridden: false,
                }],
                suggested_glossary: Vec::new(),
                suggested_characters: Vec::new(),
                recent_dialogues: Vec::new(),
                from_cache: false,
                prompt_tokens: 100,
                completion_tokens: 20,
                latency_ms: 50,
                created_at: 1_700_000_000_000,
            };
            cache.put_translation("ghash-s", &res).unwrap();

            let patched = cache
                .patch_bubble(
                    "p-style",
                    "b1",
                    &BubblePatch {
                        keep_original: Some(true),
                        ..BubblePatch::default()
                    },
                    true,
                    None,
                )
                .unwrap();
            assert!(patched.bubbles[0].keep_original);
            assert!(patched.bubbles[0].keep_original_overridden);
            assert_eq!(
                patched.bubbles[0].render_style.as_deref(),
                Some("keep_original")
            );
            assert_eq!(
                patched.bubbles[0].prev_render_style.as_deref(),
                Some("outlined_text")
            );
            assert!(
                !patched.bubbles[0].user_edited,
                "toggling keep_original must NOT mark user_edited = true"
            );
        }

        let cache = TranslationCache::open(dir.path()).unwrap();
        let chars = cache.get_characters("work-char").unwrap();
        assert_eq!(chars.len(), 2);
        assert_eq!(chars[0].name, "鸣人");
        assert!(chars[0].locked);
        assert_eq!(chars[0].first_person, "我");
        assert_eq!(chars[1].name, "佐助");
        assert!(!chars[1].locked);

        let loaded = cache.get_cached_by_hash("p-style", None).unwrap().unwrap();
        assert!(loaded.bubbles[0].keep_original);
        assert_eq!(
            loaded.bubbles[0].render_style.as_deref(),
            Some("keep_original")
        );
        assert_eq!(
            loaded.bubbles[0].prev_render_style.as_deref(),
            Some("outlined_text")
        );
        assert!(!loaded.bubbles[0].user_edited);

        // Restoring overlay recovers original `outlined_text` without setting `user_edited`.
        let restored = cache
            .patch_bubble(
                "p-style",
                "b1",
                &BubblePatch {
                    keep_original: Some(false),
                    ..BubblePatch::default()
                },
                true,
                None,
            )
            .unwrap();
        assert!(!restored.bubbles[0].keep_original);
        assert_eq!(
            restored.bubbles[0].render_style.as_deref(),
            Some("outlined_text")
        );
        assert!(!restored.bubbles[0].user_edited);
    }

    #[test]
    fn legacy_db_without_work_id_column_migrates_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join(TRANSLATIONS_DB_FILENAME);

        // Simulate a legacy v6 SQLite database whose page_translations table lacks `work_id`.
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE translator_config (
                     id INTEGER PRIMARY KEY CHECK (id = 1),
                     config_json TEXT NOT NULL,
                     updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE page_translations (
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
                 );",
            )
            .unwrap();
            let legacy_res = PageTranslationResult {
                page_hash: "legacy-page-hash".to_string(),
                provider: ProviderKind::OpenAiCompatible,
                model: "legacy-vlm-1.0".to_string(),
                target_lang: "zh-CN".to_string(),
                page_summary: "旧库历史缓存摘要".to_string(),
                bubbles: Vec::new(),
                suggested_glossary: Vec::new(),
                suggested_characters: Vec::new(),
                recent_dialogues: Vec::new(),
                from_cache: false,
                prompt_tokens: 120,
                completion_tokens: 45,
                latency_ms: 88,
                created_at: 1_700_000_000_000,
            };
            conn.execute(
                "INSERT INTO page_translations (
                     page_hash, provider, model, target_lang, glossary_hash,
                     result_json, prompt_tokens, completion_tokens, edited_count, created_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 120, 45, 0, 1700000000000)",
                params![
                    legacy_res.page_hash,
                    legacy_res.provider.as_str(),
                    legacy_res.model,
                    legacy_res.target_lang,
                    "legacy-ghash",
                    serde_json::to_string(&legacy_res).unwrap()
                ],
            )
            .unwrap();
        }

        // Opening via TranslationCache must add `work_id` without losing existing rows.
        let cache = TranslationCache::open(dir.path()).unwrap();
        let loaded = cache
            .get_cached_by_hash_with_context(
                "legacy-page-hash",
                Some((ProviderKind::OpenAiCompatible, "legacy-vlm-1.0", "zh-CN")),
                Some("new-context-hash-miss"),
            )
            .unwrap()
            .expect("legacy cached page must survive additive migration");
        assert_eq!(loaded.page_summary, "旧库历史缓存摘要");
        assert_eq!(
            cache
                .resolve_work_id_for_hash(
                    "legacy-page-hash",
                    Some((ProviderKind::OpenAiCompatible, "legacy-vlm-1.0", "zh-CN"))
                )
                .unwrap(),
            None
        );

        // Backfilling work_id populates the migrated row.
        cache
            .backfill_work_id(
                "legacy-page-hash",
                ProviderKind::OpenAiCompatible,
                "legacy-vlm-1.0",
                "zh-CN",
                "legacy-ghash",
                "book-legacy",
            )
            .unwrap();
        assert_eq!(
            cache
                .resolve_work_id_for_hash(
                    "legacy-page-hash",
                    Some((ProviderKind::OpenAiCompatible, "legacy-vlm-1.0", "zh-CN"))
                )
                .unwrap()
                .as_deref(),
            Some("book-legacy")
        );

        // Migrated table MUST also enforce work-scoped unique key so two works sharing the
        // exact same `(page_hash, provider, model, target_lang, glossary_hash)` coexist cleanly.
        let mut work_b_res = loaded.clone();
        work_b_res.page_summary = "作品B同图独立缓存".to_string();
        cache
            .put_translation_for_work("book-other", "legacy-ghash", &work_b_res)
            .unwrap();
        let got_legacy = cache
            .get_exact_for_work(
                "legacy-page-hash",
                "book-legacy",
                ProviderKind::OpenAiCompatible,
                "legacy-vlm-1.0",
                "zh-CN",
                "legacy-ghash",
            )
            .unwrap()
            .unwrap();
        let got_other = cache
            .get_exact_for_work(
                "legacy-page-hash",
                "book-other",
                ProviderKind::OpenAiCompatible,
                "legacy-vlm-1.0",
                "zh-CN",
                "legacy-ghash",
            )
            .unwrap()
            .unwrap();
        assert_eq!(got_legacy.page_summary, "旧库历史缓存摘要");
        assert_eq!(got_other.page_summary, "作品B同图独立缓存");
    }

    #[test]
    fn cross_work_shared_page_hash_isolates_cache_edits_and_same_ms_ordering() {
        let dir = tempfile::tempdir().unwrap();
        let cache = TranslationCache::open(dir.path()).unwrap();

        let make_res = |summary: &str, text: &str, ts: i64| PageTranslationResult {
            page_hash: "shared-page-hash".to_string(),
            provider: ProviderKind::OpenAiCompatible,
            model: "gpt-4o-mini".to_string(),
            target_lang: "zh-CN".to_string(),
            page_summary: summary.to_string(),
            bubbles: vec![BubbleTranslation {
                id: "b1".to_string(),
                box_2d: [100, 100, 300, 400],
                kind: "dialogue".to_string(),
                direction: "vertical".to_string(),
                original: "最強の剣士".to_string(),
                translated: text.to_string(),
                bg_color: "#FFFFFF".to_string(),
                text_color: "#111111".to_string(),
                confidence: 0.95,
                notes: String::new(),
                user_edited: false,
                render_style: Some("soft_patch".to_string()),
                prev_render_style: None,
                patch_shape: Some("ellipse".to_string()),
                bg_uniformity: Some(0.95),
                keep_original: false,
                keep_original_overridden: false,
                compacted: false,
            }],
            suggested_glossary: Vec::new(),
            suggested_characters: Vec::new(),
            recent_dialogues: Vec::new(),
            from_cache: false,
            prompt_tokens: 50,
            completion_tokens: 20,
            latency_ms: 15,
            created_at: ts,
        };

        // 1. Two works sharing identical `(page_hash, glossary_hash)` (e.g. empty glossaries).
        let base_ts = 9_999_999_999_000_i64; // Far future to deterministically exercise same-ms ties.
        cache
            .put_translation_for_work("work-a", "h-shared", &make_res("A摘要", "作品A初始译文", base_ts))
            .unwrap();
        cache
            .put_translation_for_work("work-b", "h-shared", &make_res("B摘要", "作品B初始译文", base_ts))
            .unwrap();

        // Edit work-a ONLY.
        let edited_a = cache
            .update_bubble_with_context_for_work(
                "shared-page-hash",
                "b1",
                "作品A人工精校剑圣！",
                None,
                Some("work-a"),
                Some((ProviderKind::OpenAiCompatible, "gpt-4o-mini", "zh-CN")),
                Some("h-shared"),
            )
            .unwrap();
        assert_eq!(edited_a.bubbles[0].translated, "作品A人工精校剑圣！");
        assert!(edited_a.bubbles[0].user_edited);

        // work-b must stay untouched; work-c (untranslated) must see None.
        let got_b = cache
            .get_cached_by_hash_with_context_for_work(
                "shared-page-hash",
                Some("work-b"),
                Some((ProviderKind::OpenAiCompatible, "gpt-4o-mini", "zh-CN")),
                Some("h-shared"),
            )
            .unwrap()
            .unwrap();
        assert_eq!(got_b.bubbles[0].translated, "作品B初始译文");
        assert!(!got_b.bubbles[0].user_edited);

        assert!(
            cache
                .get_cached_by_hash_with_context_for_work(
                    "shared-page-hash",
                    Some("work-c"),
                    Some((ProviderKind::OpenAiCompatible, "gpt-4o-mini", "zh-CN")),
                    Some("h-shared"),
                )
                .unwrap()
                .is_none(),
            "untranslated work-c must never receive work-a/work-b cached rows"
        );

        // R3-P1: get_latest_edited_for_profile_for_work must NOT leak work-a's edits into work-b or work-c.
        assert!(
            cache
                .get_latest_edited_for_profile_for_work(
                    "shared-page-hash",
                    "work-b",
                    ProviderKind::OpenAiCompatible,
                    "gpt-4o-mini",
                    "zh-CN",
                )
                .unwrap()
                .is_none()
        );
        assert!(
            cache
                .get_latest_edited_for_profile_for_work(
                    "shared-page-hash",
                    "work-c",
                    ProviderKind::OpenAiCompatible,
                    "gpt-4o-mini",
                    "zh-CN",
                )
                .unwrap()
                .is_none()
        );
        let edited_for_a = cache
            .get_latest_edited_for_profile_for_work(
                "shared-page-hash",
                "work-a",
                ProviderKind::OpenAiCompatible,
                "gpt-4o-mini",
                "zh-CN",
            )
            .unwrap()
            .unwrap();
        assert_eq!(edited_for_a.bubbles[0].translated, "作品A人工精校剑圣！");

        // R3-P2: Same-millisecond ordering tie test — insert newer H2 at the SAME future timestamp,
        // edit H2, then edit older-id H1 at the exact same wall clock; H1 MUST win over higher-id H2!
        cache
            .put_translation_for_work("work-a", "h-second", &make_res("A2摘要", "H2初始", base_ts))
            .unwrap();
        cache
            .update_bubble_with_context_for_work(
                "shared-page-hash",
                "b1",
                "H2稍早人工精校",
                None,
                Some("work-a"),
                Some((ProviderKind::OpenAiCompatible, "gpt-4o-mini", "zh-CN")),
                Some("h-second"),
            )
            .unwrap();
        // Now edit older-id H1 ("h-shared") while Utc::now() << base_ts!
        cache
            .update_bubble_with_context_for_work(
                "shared-page-hash",
                "b1",
                "H1同毫秒后手精校胜出",
                None,
                Some("work-a"),
                Some((ProviderKind::OpenAiCompatible, "gpt-4o-mini", "zh-CN")),
                Some("h-shared"),
            )
            .unwrap();

        let latest_edited = cache
            .get_latest_edited_for_profile_for_work(
                "shared-page-hash",
                "work-a",
                ProviderKind::OpenAiCompatible,
                "gpt-4o-mini",
                "zh-CN",
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            latest_edited.bubbles[0].translated, "H1同毫秒后手精校胜出",
            "older-id H1 edited after H2 in same ms must strictly beat higher-id H2"
        );
    }

    #[test]
    fn legacy_unowned_row_uses_copy_on_write_and_compact_advances_created_at() {
        let dir = tempfile::tempdir().unwrap();
        let cache = TranslationCache::open(dir.path()).unwrap();

        let make_res = |page_hash: &str, text: &str, ts: i64| PageTranslationResult {
            page_hash: page_hash.to_string(),
            provider: ProviderKind::OpenAiCompatible,
            model: "gpt-4o-mini".to_string(),
            target_lang: "zh-CN".to_string(),
            page_summary: format!("摘要:{text}"),
            bubbles: vec![BubbleTranslation {
                id: "lb1".to_string(),
                box_2d: [100, 100, 300, 400],
                kind: "dialogue".to_string(),
                direction: "vertical".to_string(),
                original: "おはよう".to_string(),
                translated: text.to_string(),
                bg_color: "#FFFFFF".to_string(),
                text_color: "#111111".to_string(),
                confidence: 0.95,
                notes: String::new(),
                user_edited: false,
                render_style: Some("soft_patch".to_string()),
                prev_render_style: None,
                patch_shape: Some("ellipse".to_string()),
                bg_uniformity: Some(0.95),
                keep_original: false,
                keep_original_overridden: false,
                compacted: false,
            }],
            suggested_glossary: Vec::new(),
            suggested_characters: Vec::new(),
            recent_dialogues: Vec::new(),
            from_cache: false,
            prompt_tokens: 120,
            completion_tokens: 45,
            latency_ms: 15,
            created_at: ts,
        };

        let profile = Some((ProviderKind::OpenAiCompatible, "gpt-4o-mini", "zh-CN"));

        // Seed a legacy unowned row (`work_id = ""`) simulating v5->v6 migration.
        cache
            .put_translation_for_work("", "legacy-ctx", &make_res("legacy-h1", "旧库原始译文", 1_700_000_000_000))
            .unwrap();
        let stats_before = cache.stats().unwrap();
        assert_eq!(stats_before.total_prompt_tokens, 120);
        assert_eq!(stats_before.total_completion_tokens, 45);
        assert_eq!(stats_before.edited_bubbles, 0);

        // R4-H3a: work-a edits the legacy unowned row -> Copy-on-Write creates work-a's row
        // and leaves the legacy `work_id = ''` row completely read-only and untouched.
        let edited_a = cache
            .update_bubble_with_context_for_work(
                "legacy-h1",
                "lb1",
                "作品A人工精校旧库！",
                None,
                Some("work-a"),
                profile,
                Some("legacy-ctx"),
            )
            .unwrap();
        assert_eq!(edited_a.bubbles[0].translated, "作品A人工精校旧库！");
        assert!(edited_a.bubbles[0].user_edited);

        // Token totals must NOT be double-counted by the CoW clone; edited_bubbles must be 1.
        let stats_after_cow = cache.stats().unwrap();
        assert_eq!(stats_after_cow.total_prompt_tokens, 120);
        assert_eq!(stats_after_cow.total_completion_tokens, 45);
        assert_eq!(stats_after_cow.edited_bubbles, 1);

        // work-b reading legacy-h1 must see the untouched legacy baseline, NEVER work-a's edit.
        let got_b = cache
            .get_cached_by_hash_with_context_for_work("legacy-h1", Some("work-b"), profile, Some("legacy-ctx"))
            .unwrap()
            .unwrap();
        assert_eq!(got_b.bubbles[0].translated, "旧库原始译文");
        assert!(!got_b.bubbles[0].user_edited);

        // R4-H3b: work-b hitting exact cache & calling backfill_work_id clones into work-b
        // without hijacking the legacy row or losing work-a's edited row.
        cache
            .backfill_work_id(
                "legacy-h1",
                ProviderKind::OpenAiCompatible,
                "gpt-4o-mini",
                "zh-CN",
                "legacy-ctx",
                "work-b",
            )
            .unwrap();
        let got_a_after_backfill = cache
            .get_cached_by_hash_with_context_for_work("legacy-h1", Some("work-a"), profile, Some("legacy-ctx"))
            .unwrap()
            .unwrap();
        assert_eq!(got_a_after_backfill.bubbles[0].translated, "作品A人工精校旧库！");
        assert!(got_a_after_backfill.bubbles[0].user_edited);
        let got_c_after_backfill = cache
            .get_cached_by_hash_with_context_for_work("legacy-h1", Some("work-c"), profile, Some("legacy-ctx"))
            .unwrap()
            .unwrap();
        assert_eq!(got_c_after_backfill.bubbles[0].translated, "旧库原始译文");

        // R4-H3c: brand-new work-d with a different context must NEVER inherit work-a's CoW edit.
        assert!(
            cache
                .get_latest_edited_for_profile_for_work(
                    "legacy-h1",
                    "work-d",
                    ProviderKind::OpenAiCompatible,
                    "gpt-4o-mini",
                    "zh-CN",
                )
                .unwrap()
                .is_none()
        );
        // Meanwhile work-a itself still preserves its own CoW edit on glossary change!
        let own_edited_a = cache
            .get_latest_edited_for_profile_for_work(
                "legacy-h1",
                "work-a",
                ProviderKind::OpenAiCompatible,
                "gpt-4o-mini",
                "zh-CN",
            )
            .unwrap()
            .unwrap();
        assert_eq!(own_edited_a.bubbles[0].translated, "作品A人工精校旧库！");

        // R4-H3d: compacting a legacy unowned row for compact-a must CoW-clone and leave
        // compact-b seeing the original uncompacted baseline.
        cache
            .put_translation_for_work(
                "",
                "legacy-compact-ctx",
                &make_res("legacy-compact", "这是一句需要精简的旧库超长译文", 1_700_000_000_020),
            )
            .unwrap();
        let compacted_a = cache
            .apply_compacted_bubbles_with_context_for_work(
                "legacy-compact",
                &[("lb1".to_string(), "旧库精简A！".to_string())],
                Some("compact-a"),
                profile,
                Some("legacy-compact-ctx"),
            )
            .unwrap();
        assert_eq!(compacted_a.bubbles[0].translated, "旧库精简A！");
        assert!(compacted_a.bubbles[0].compacted);

        let compact_b_view = cache
            .get_cached_by_hash_with_context_for_work(
                "legacy-compact",
                Some("compact-b"),
                profile,
                Some("legacy-compact-ctx"),
            )
            .unwrap()
            .unwrap();
        assert_eq!(compact_b_view.bubbles[0].translated, "这是一句需要精简的旧库超长译文");
        assert!(!compact_b_view.bubbles[0].compacted);

        // R4-I2b: compacting older-id H1 must advance created_at strictly past newer-id H2
        // so an uncached H3 tier-2 fallback returns freshly compacted H1 instead of stale H2.
        let future_ts = 9_999_999_999_100_i64;
        cache
            .put_translation_for_work(
                "work-order",
                "ctx-h1",
                &make_res("order-hash", "H1初始长句", future_ts),
            )
            .unwrap();
        cache
            .put_translation_for_work(
                "work-order",
                "ctx-h2",
                &make_res("order-hash", "H2陈旧译文", future_ts),
            )
            .unwrap();
        cache
            .apply_compacted_bubbles_with_context_for_work(
                "order-hash",
                &[("lb1".to_string(), "H1精简定稿！".to_string())],
                Some("work-order"),
                profile,
                Some("ctx-h1"),
            )
            .unwrap();
        let h3_fallback = cache
            .get_cached_by_hash_with_context_for_work(
                "order-hash",
                Some("work-order"),
                profile,
                Some("ctx-h3-uncached"),
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            h3_fallback.bubbles[0].translated, "H1精简定稿！",
            "compacting H1 must advance created_at past H2 for tier-2 fallback"
        );
        assert!(h3_fallback.bubbles[0].compacted);
    }

    #[test]
    fn compact_usage_tokens_and_stats_dedup_legacy_baseline() {
        let dir = tempfile::tempdir().unwrap();
        let cache = TranslationCache::open(dir.path()).unwrap();

        let make_res = |hash: &str, text: &str, edited: bool, prompt: u64, completion: u64, ts: i64| {
            PageTranslationResult {
                page_hash: hash.to_string(),
                provider: ProviderKind::OpenAiCompatible,
                model: "gpt-4o-mini".to_string(),
                target_lang: "zh-CN".to_string(),
                page_summary: format!("摘要:{text}"),
                bubbles: vec![BubbleTranslation {
                    id: "b1".to_string(),
                    box_2d: [80, 80, 260, 400],
                    kind: "dialogue".to_string(),
                    direction: "vertical".to_string(),
                    original: "長いセリフ".to_string(),
                    translated: text.to_string(),
                    bg_color: "#FFFFFF".to_string(),
                    text_color: "#111111".to_string(),
                    bg_uniformity: Some(0.95),
                    patch_shape: Some("ellipse".to_string()),
                    render_style: Some("soft_patch".to_string()),
                    prev_render_style: None,
                    confidence: 0.96,
                    notes: String::new(),
                    user_edited: edited,
                    keep_original: false,
                    keep_original_overridden: false,
                    compacted: false,
                }],
                suggested_glossary: Vec::new(),
                suggested_characters: Vec::new(),
                recent_dialogues: Vec::new(),
                from_cache: false,
                prompt_tokens: prompt,
                completion_tokens: completion,
                latency_ms: 12,
                created_at: ts,
            }
        };

        let profile = Some((ProviderKind::OpenAiCompatible, "gpt-4o-mini", "zh-CN"));

        // Seed 1 legacy unowned edited row (J2 scenario) + 1 legacy unowned unedited row (J1 scenario).
        cache
            .put_translation_for_work(
                "",
                "ctx-0",
                &make_res("hash-j2", "v5旧人工精校", true, 100, 30, 1_730_000_000_001),
            )
            .unwrap();
        cache
            .put_translation_for_work(
                "",
                "ctx-0",
                &make_res("hash-j1", "待精简旧库长台词", false, 100, 30, 1_730_000_000_002),
            )
            .unwrap();

        let s0 = cache.stats().unwrap();
        assert_eq!(s0.cached_pages, 2);
        assert_eq!(s0.total_prompt_tokens, 200);
        assert_eq!(s0.total_completion_tokens, 60);
        assert_eq!(s0.edited_bubbles, 1);

        // R5-P2-2: read-only cache hit backfill for `work-y` on edited legacy row MUST NOT
        // double `cached_pages` or `edited_bubbles`, while keeping historical 100/30 tokens intact.
        cache
            .backfill_work_id(
                "hash-j2",
                ProviderKind::OpenAiCompatible,
                "gpt-4o-mini",
                "zh-CN",
                "ctx-0",
                "work-y",
            )
            .unwrap();
        let s1 = cache.stats().unwrap();
        assert_eq!(s1.cached_pages, 2, "legacy baseline row must be shadowed once adopted");
        assert_eq!(s1.edited_bubbles, 1, "read-only backfill must NOT double edited_bubbles");
        assert_eq!(s1.total_prompt_tokens, 200);
        assert_eq!(s1.total_completion_tokens, 60);

        // R5-P2-1: compacting legacy `hash-j1` for `work-c` via CoW MUST persist real compact tokens
        // (20/10) without double-counting the legacy 100/30 or inflating cached_pages past 2.
        let cmp1 = cache
            .apply_compacted_bubbles_with_usage_for_work(
                "hash-j1",
                &[("b1".to_string(), "精简定稿1".to_string())],
                Some("work-c"),
                profile,
                Some("ctx-0"),
                20,
                10,
            )
            .unwrap();
        assert_eq!(cmp1.bubbles[0].translated, "精简定稿1");
        let s2 = cache.stats().unwrap();
        assert_eq!(s2.cached_pages, 2);
        assert_eq!(s2.edited_bubbles, 1);
        assert_eq!(s2.total_prompt_tokens, 220);
        assert_eq!(s2.total_completion_tokens, 70);

        // Second compact on `work-c`'s owned row MUST accumulate tokens (+15 / +7 -> 235 / 77).
        cache
            .apply_compacted_bubbles_with_usage_for_work(
                "hash-j1",
                &[("b1".to_string(), "精简定稿2".to_string())],
                Some("work-c"),
                profile,
                Some("ctx-0"),
                15,
                7,
            )
            .unwrap();
        let s3 = cache.stats().unwrap();
        assert_eq!(s3.total_prompt_tokens, 235);
        assert_eq!(s3.total_completion_tokens, 77);

        // Even when upstream compact returns no matching/changed bubble items, real token usage
        // (+5 / +3 -> 240 / 80) MUST still be recorded.
        cache
            .apply_compacted_bubbles_with_usage_for_work(
                "hash-j1",
                &[],
                Some("work-c"),
                profile,
                Some("ctx-0"),
                5,
                3,
            )
            .unwrap();
        let s4 = cache.stats().unwrap();
        assert_eq!(s4.total_prompt_tokens, 240);
        assert_eq!(s4.total_completion_tokens, 80);

        // Single-work `force: true` wipe on a dedicated edited legacy page drops edited_bubbles to 0
        // while preserving cumulative tokens (100 + 150 = 250).
        let dir2 = tempfile::tempdir().unwrap();
        let cache2 = TranslationCache::open(dir2.path()).unwrap();
        cache2
            .put_translation_for_work(
                "",
                "ctx-0",
                &make_res("hash-wipe", "旧精校", true, 100, 30, 1_730_000_000_001),
            )
            .unwrap();
        assert_eq!(cache2.stats().unwrap().edited_bubbles, 1);
        cache2
            .put_translation_for_work(
                "work-only",
                "ctx-0",
                &make_res("hash-wipe", "强制重译清空", false, 150, 50, 1_730_000_000_100),
            )
            .unwrap();
        let sw = cache2.stats().unwrap();
        assert_eq!(sw.cached_pages, 1);
        assert_eq!(sw.edited_bubbles, 0);
        assert_eq!(sw.total_prompt_tokens, 250);
        assert_eq!(sw.total_completion_tokens, 80);
    }
}
