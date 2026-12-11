//! Thread-safe `TranslatorService` orchestrating image preprocessing, glossary context,
//! VLM provider calls, SQLite caching, manual-edit preservation, and generation-guarded
//! background prefetch scheduling.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow};
use chrono::Utc;
use parking_lot::{Mutex, RwLock};
use tokio::sync::{Notify, Semaphore};

use crate::cache::TranslationCache;
use crate::glossary::{
    SlicePromptHint, build_compact_retranslate_prompts, build_explain_bubble_prompts,
    build_region_translation_prompts, build_translation_prompts_with_context,
    build_work_recap_prompts, compute_context_hash_with_style_and_options,
};
use crate::hanzi_skip::apply_hanzi_equivalence_skip;
use crate::models::{
    BubbleExplainRequest, BubbleExplanation, BubblePatch, BubbleTranslation, CharacterProfile,
    CompactBubbleRequest, DialogueTurn, GlossaryEntry, PageTranslationResult,
    RegionTranslationResult, TranslationStats, TranslatorConfig, WorkRecapRequest, WorkRecapResult,
    compute_page_hash, extract_recent_dialogues, validate_region_box,
};
use crate::preprocess::{
    SlicedBubble, box_iou, deduplicate_single_page_bubbles, deduplicate_slice_bubbles,
    make_sliced_bubble, map_region_box_to_full, prepare_page_images, prepare_region_image,
};
use crate::provider::{
    call_provider_compact_bubbles, call_provider_explain_bubble, call_provider_test_connection,
    call_provider_translate_slice, call_provider_work_recap,
};
use crate::visual::refine_bubbles_visually;

/// One queued page item passed to `TranslatorService::schedule_prefetch`.
#[derive(Debug, Clone)]
pub struct PrefetchPageItem {
    pub page_index: usize,
    pub page_bytes: Vec<u8>,
}

/// Event emitted as each prefetched page completes or fails in the background.
#[derive(Debug, Clone)]
pub enum PrefetchEvent {
    Done {
        work_id: String,
        page_index: usize,
        result: PageTranslationResult,
    },
    Failed {
        work_id: String,
        page_index: usize,
        error: String,
    },
}

/// Typed error returned by `TranslatorService::compact_bubbles` so HTTP handlers
/// can distinguish client input errors (`400`), missing cache (`404`), and upstream failures (`502`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompactError {
    BadRequest(String),
    NotFound(String),
}

impl std::fmt::Display for CompactError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::BadRequest(msg) | Self::NotFound(msg) => f.write_str(msg),
        }
    }
}

impl std::error::Error for CompactError {}

/// Internal cancellation sentinel used to short-circuit superseded prefetch work.
#[derive(Debug)]
struct PrefetchCancelled;

impl std::fmt::Display for PrefetchCancelled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("prefetch task cancelled by newer generation")
    }
}

impl std::error::Error for PrefetchCancelled {}

struct TranslatorInner {
    cache: TranslationCache,
    config: RwLock<TranslatorConfig>,
    work_generations: Mutex<HashMap<String, Arc<AtomicU64>>>,
    active_foreground: AtomicUsize,
    foreground_notify: Notify,
    prefetch_semaphore: Arc<Semaphore>,
}

/// RAII guard tracking an active foreground `translate_page` request so background
/// prefetch tasks yield immediately to the page the user is actively viewing.
struct ForegroundGuard {
    inner: Arc<TranslatorInner>,
}

impl ForegroundGuard {
    fn enter(inner: &Arc<TranslatorInner>) -> Self {
        inner.active_foreground.fetch_add(1, Ordering::AcqRel);
        Self {
            inner: Arc::clone(inner),
        }
    }
}

impl Drop for ForegroundGuard {
    fn drop(&mut self) {
        let prev = self.inner.active_foreground.fetch_sub(1, Ordering::AcqRel);
        if prev <= 1 {
            self.inner.foreground_notify.notify_waiters();
        }
    }
}

/// Thread-safe, cheaply cloneable multimodal manga translation engine.
#[derive(Clone)]
pub struct TranslatorService {
    inner: Arc<TranslatorInner>,
}

impl TranslatorService {
    /// Opens or creates the translation service backed by `data_dir/translations.sqlite3`.
    pub fn open(data_dir: &Path) -> Result<Self> {
        let cache = TranslationCache::open(data_dir)?;
        let initial_config = cache.load_config();
        Ok(Self {
            inner: Arc::new(TranslatorInner {
                cache,
                config: RwLock::new(initial_config),
                work_generations: Mutex::new(HashMap::new()),
                active_foreground: AtomicUsize::new(0),
                foreground_notify: Notify::new(),
                prefetch_semaphore: Arc::new(Semaphore::new(1)),
            }),
        })
    }

    /// Returns the filesystem path to `translations.sqlite3`.
    pub fn db_path(&self) -> PathBuf {
        self.inner.cache.db_path().to_path_buf()
    }

    /// Returns true if translation is enabled and properly configured to handle requests.
    pub fn is_ready(&self) -> bool {
        self.get_config().is_ready()
    }

    /// Returns a snapshot of the current translator configuration.
    pub fn get_config(&self) -> TranslatorConfig {
        self.inner.config.read().clone()
    }

    /// Persists translator configuration, automatically preserving the existing API key
    /// when `cfg.api_key` is empty or a masked placeholder returned by the UI.
    pub fn save_config(&self, cfg: TranslatorConfig) -> Result<()> {
        self.save_config_with_options(cfg, true)
    }

    /// Persists translator configuration with explicit control over empty/masked key preservation.
    pub fn save_config_with_options(
        &self,
        cfg: TranslatorConfig,
        preserve_existing_key: bool,
    ) -> Result<()> {
        let effective = self.inner.cache.save_config(cfg, preserve_existing_key)?;
        *self.inner.config.write() = effective;
        Ok(())
    }

    /// Runs a minimal probe request against the given config (or the saved config when `None`)
    /// to verify endpoint, API key, and model availability.
    pub async fn test_connection(&self, cfg: Option<TranslatorConfig>) -> Result<serde_json::Value> {
        let effective_cfg = match cfg {
            Some(mut override_cfg) => {
                if override_cfg.api_key.trim().is_empty()
                    || TranslatorConfig::is_masked_placeholder(&override_cfg.api_key)
                {
                    let stored = self.get_config();
                    if stored.has_api_key() {
                        override_cfg.api_key = stored.api_key;
                    }
                }
                override_cfg
            }
            None => self.get_config(),
        };
        call_provider_test_connection(&effective_cfg).await
    }

    /// Translates a single manga page with full caching, long-strip tiling, glossary context,
    /// and manual-edit protection.
    ///
    /// Foreground calls preempt background prefetch work automatically.
    pub async fn translate_page(
        &self,
        work_id: &str,
        page_bytes: &[u8],
        prev_summaries: &[String],
        force: bool,
    ) -> Result<PageTranslationResult> {
        self.translate_page_with_context(work_id, page_bytes, prev_summaries, &[], force)
            .await
    }

    /// Translates a single manga page with full caching, character persona memory,
    /// recent dialogue sliding window, visual border color sampling, and Hanzi auto-skip.
    pub async fn translate_page_with_context(
        &self,
        work_id: &str,
        page_bytes: &[u8],
        prev_summaries: &[String],
        prev_dialogues: &[DialogueTurn],
        force: bool,
    ) -> Result<PageTranslationResult> {
        let _fg_guard = ForegroundGuard::enter(&self.inner);
        self.translate_page_inner(
            work_id,
            page_bytes,
            prev_summaries,
            prev_dialogues,
            force,
            None,
        )
        .await
    }

    /// Translates a user-selected normalized `box_2d = [ymin, xmin, ymax, xmax]` (`0..=1000`)
    /// sub-region of a manga page, inverse-maps detected bubbles back to full-page coordinates,
    /// merges them into `translations.sqlite3` without overwriting existing bubbles or
    /// `user_edited` flags, and accumulates real token usage.
    pub async fn translate_region(
        &self,
        work_id: &str,
        page_bytes: &[u8],
        box_2d: [i32; 4],
    ) -> Result<RegionTranslationResult> {
        let validated_box = validate_region_box(box_2d)
            .map_err(|err| anyhow::Error::new(CompactError::BadRequest(err.to_string())))?;

        let _fg_guard = ForegroundGuard::enter(&self.inner);
        let page_hash = compute_page_hash(page_bytes);
        let cfg = self.get_config();
        let provider = cfg.provider;
        let model = cfg.effective_model();
        let target_lang = cfg.effective_target_lang();
        let source_lang = cfg.effective_source_lang();

        let trimmed_work_id = work_id.trim();
        let glossary = if trimmed_work_id.is_empty() {
            Vec::new()
        } else {
            self.inner.cache.get_glossary(trimmed_work_id)?
        };
        let characters = if trimmed_work_id.is_empty() {
            Vec::new()
        } else {
            self.inner.cache.get_characters(trimmed_work_id)?
        };
        let context_hash = compute_context_hash_with_style_and_options(
            &glossary,
            &characters,
            &cfg.style_prompt,
            &source_lang,
            cfg.effective_style_preset(),
            cfg.skip_readable_hanzi,
            cfg.smart_sfx_style,
        );

        let bytes_owned = page_bytes.to_vec();
        let max_edge = cfg.effective_max_image_edge();
        let prepared = tokio::task::spawn_blocking(move || {
            prepare_region_image(&bytes_owned, validated_box, max_edge)
        })
        .await
        .context("join region image cropping task")??;

        let started = Instant::now();
        let prompts = build_region_translation_prompts(&cfg, &glossary, &characters);
        let output = call_provider_translate_slice(&cfg, &prepared.jpeg_bytes, &prompts).await?;

        let now_ms = Utc::now().timestamp_millis();
        let mut added_bubbles = deduplicate_single_page_bubbles(output.bubbles);
        for (i, bubble) in added_bubbles.iter_mut().enumerate() {
            bubble.id = format!("reg_{now_ms}_{i}");
            bubble.box_2d = map_region_box_to_full(
                prepared.crop_x,
                prepared.crop_y,
                prepared.crop_w,
                prepared.crop_h,
                prepared.orig_width,
                prepared.orig_height,
                bubble.box_2d,
            );
            bubble.user_edited = false;
        }

        apply_hanzi_equivalence_skip(&mut added_bubbles, &target_lang, cfg.skip_readable_hanzi);
        if let Some(ref sampling_rgb) = prepared.sampling_rgb {
            refine_bubbles_visually(sampling_rgb, &mut added_bubbles, cfg.smart_sfx_style);
        }

        let scoped_wid = (!trimmed_work_id.is_empty()).then_some(trimmed_work_id);
        let existing_cached = self.inner.cache.get_cached_by_hash_with_context_for_work(
            &page_hash,
            scoped_wid,
            Some((provider, &model, &target_lang)),
            Some(&context_hash),
        )?;

        let mut page = match existing_cached {
            Some(mut cached) => {
                cached.bubbles.extend(added_bubbles.iter().cloned());
                cached.prompt_tokens = cached.prompt_tokens.saturating_add(output.prompt_tokens);
                cached.completion_tokens = cached
                    .completion_tokens
                    .saturating_add(output.completion_tokens);
                cached.recent_dialogues = extract_recent_dialogues(&cached.bubbles, 8);
                cached.from_cache = false;
                cached.latency_ms = started.elapsed().as_millis() as u64;
                cached.created_at = now_ms;
                cached
            }
            None => PageTranslationResult {
                page_hash: page_hash.clone(),
                provider,
                model,
                target_lang,
                page_summary: output.page_summary.trim().to_string(),
                bubbles: added_bubbles.clone(),
                suggested_glossary: deduplicate_suggested_glossary(&glossary, output.new_glossary),
                suggested_characters: deduplicate_suggested_characters(
                    &characters,
                    output.new_characters,
                ),
                recent_dialogues: extract_recent_dialogues(&added_bubbles, 8),
                from_cache: false,
                prompt_tokens: output.prompt_tokens,
                completion_tokens: output.completion_tokens,
                latency_ms: started.elapsed().as_millis() as u64,
                created_at: now_ms,
            },
        };

        self.inner
            .cache
            .put_translation_for_work(trimmed_work_id, &context_hash, &page)?;
        page.from_cache = false;

        let total_bubbles = page.bubbles.len();
        Ok(RegionTranslationResult {
            page_hash,
            added_bubbles,
            total_bubbles,
            page,
        })
    }

    /// Resolves the active `(work_id, context_hash)` for a cached page given the current
    /// translator config, locked glossary, and locked character profiles.
    fn resolve_active_context_for_page(
        &self,
        page_hash: &str,
        work_id: Option<&str>,
        cfg: &TranslatorConfig,
    ) -> Result<(String, String)> {
        let model = cfg.effective_model();
        let target_lang = cfg.effective_target_lang();
        let source_lang = cfg.effective_source_lang();

        let resolved_work_id = match work_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(wid) => wid.to_string(),
            None => self
                .inner
                .cache
                .resolve_work_id_for_hash(page_hash, Some((cfg.provider, &model, &target_lang)))?
                .unwrap_or_default(),
        };

        let glossary = if resolved_work_id.is_empty() {
            Vec::new()
        } else {
            self.inner.cache.get_glossary(&resolved_work_id)?
        };
        let characters = if resolved_work_id.is_empty() {
            Vec::new()
        } else {
            self.inner.cache.get_characters(&resolved_work_id)?
        };

        let context_hash = compute_context_hash_with_style_and_options(
            &glossary,
            &characters,
            &cfg.style_prompt,
            &source_lang,
            cfg.effective_style_preset(),
            cfg.skip_readable_hanzi,
            cfg.smart_sfx_style,
        );
        Ok((resolved_work_id, context_hash))
    }

    /// Looks up a cached translation result by raw page SHA-256 hash, prioritizing the active
    /// context hash (current switches, locked glossary, and locked characters).
    pub fn get_cached(&self, page_hash: &str) -> Result<Option<PageTranslationResult>> {
        self.get_cached_for_work(page_hash, None)
    }

    /// Looks up a cached translation result by raw page SHA-256 hash scoped to an optional
    /// `work_id`, prioritizing the active context hash before falling back to latest profile row
    /// owned by the same work (or legacy unowned rows).
    pub fn get_cached_for_work(
        &self,
        page_hash: &str,
        work_id: Option<&str>,
    ) -> Result<Option<PageTranslationResult>> {
        let cfg = self.get_config();
        let model = cfg.effective_model();
        let target_lang = cfg.effective_target_lang();
        let (resolved_wid, active_hash) =
            self.resolve_active_context_for_page(page_hash, work_id, &cfg)?;
        let scoped_wid = (!resolved_wid.is_empty()).then_some(resolved_wid.as_str());
        self.inner.cache.get_cached_by_hash_with_context_for_work(
            page_hash,
            scoped_wid,
            Some((cfg.provider, &model, &target_lang)),
            Some(&active_hash),
        )
    }

    /// Updates a single bubble's translation (and optional notes), marking `user_edited = true`
    /// and persisting immediately to SQLite on the active context hash row.
    pub fn update_bubble(
        &self,
        page_hash: &str,
        bubble_id: &str,
        translated: &str,
        notes: Option<&str>,
    ) -> Result<PageTranslationResult> {
        let cfg = self.get_config();
        let model = cfg.effective_model();
        let target_lang = cfg.effective_target_lang();
        let (resolved_wid, active_hash) =
            self.resolve_active_context_for_page(page_hash, None, &cfg)?;
        let scoped_wid = (!resolved_wid.is_empty()).then_some(resolved_wid.as_str());
        self.inner.cache.update_bubble_with_context_for_work(
            page_hash,
            bubble_id,
            translated,
            notes,
            scoped_wid,
            Some((cfg.provider, &model, &target_lang)),
            Some(&active_hash),
        )
    }

    /// Applies a partial edit patch (text, notes, `keep_original`, `render_style`) onto
    /// a single bubble and persists immediately to SQLite. Text/notes edits mark
    /// `user_edited = true`; pure display-style toggles preserve `user_edited` untouched.
    pub fn patch_bubble(
        &self,
        page_hash: &str,
        bubble_id: &str,
        patch: BubblePatch,
    ) -> Result<PageTranslationResult> {
        self.patch_bubble_for_work(page_hash, bubble_id, patch, None)
    }

    /// Applies a partial edit patch targeting the active context hash row for `work_id`
    /// (falling back to the stored `work_id` for `page_hash` when omitted).
    pub fn patch_bubble_for_work(
        &self,
        page_hash: &str,
        bubble_id: &str,
        patch: BubblePatch,
        work_id: Option<&str>,
    ) -> Result<PageTranslationResult> {
        let cfg = self.get_config();
        let model = cfg.effective_model();
        let target_lang = cfg.effective_target_lang();
        let (resolved_wid, active_hash) =
            self.resolve_active_context_for_page(page_hash, work_id, &cfg)?;
        let scoped_wid = (!resolved_wid.is_empty()).then_some(resolved_wid.as_str());
        self.inner.cache.patch_bubble_with_context_for_work(
            page_hash,
            bubble_id,
            &patch,
            true,
            scoped_wid,
            Some((cfg.provider, &model, &target_lang)),
            Some(&active_hash),
        )
    }

    /// Runs image-free, text-only compact retranslation for overflowing bubbles on a cached page,
    /// updates SQLite (`compacted = true`, never overwriting `user_edited`), and returns the
    /// refreshed page translation result.
    ///
    /// Validates cache presence and pre-filters out non-existent or `user_edited` bubbles BEFORE
    /// invoking any upstream VLM so zero API quota is ever wasted.
    pub async fn compact_bubbles(
        &self,
        work_id: &str,
        page_hash: &str,
        items: Vec<CompactBubbleRequest>,
    ) -> Result<PageTranslationResult> {
        let valid_items: Vec<CompactBubbleRequest> = items
            .into_iter()
            .filter(|it| !it.id.trim().is_empty() && it.target_max_chars > 0)
            .collect();
        if valid_items.is_empty() {
            return Err(anyhow::Error::new(CompactError::BadRequest(
                "精简重译清单为空或参数非法".to_string(),
            )));
        }

        let cfg = self.get_config();
        let model = cfg.effective_model();
        let target_lang = cfg.effective_target_lang();
        let (effective_work_id, active_hash) =
            self.resolve_active_context_for_page(page_hash, Some(work_id), &cfg)?;
        let scoped_wid = (!effective_work_id.is_empty()).then_some(effective_work_id.as_str());

        // 1. Check active context cache FIRST before spending any upstream VLM call.
        let Some(cached) = self.inner.cache.get_cached_by_hash_with_context_for_work(
            page_hash,
            scoped_wid,
            Some((cfg.provider, &model, &target_lang)),
            Some(&active_hash),
        )? else {
            return Err(anyhow::Error::new(CompactError::NotFound(format!(
                "未找到页面 {page_hash} 的翻译缓存，无法精简气泡"
            ))));
        };

        // 2. Keep only existing, non-user_edited bubbles (deduplicated by bubble id).
        let mut seen_ids: HashSet<String> = HashSet::new();
        let mut eligible_items: Vec<CompactBubbleRequest> = Vec::new();
        for mut item in valid_items {
            let trimmed_id = item.id.trim().to_string();
            if !seen_ids.insert(trimmed_id.clone()) {
                continue;
            }
            let Some(existing) = cached.bubbles.iter().find(|b| b.id == trimmed_id) else {
                continue;
            };
            if existing.user_edited {
                continue;
            }
            item.id = trimmed_id;
            if item.original.trim().is_empty() {
                item.original = existing.original.clone();
            }
            if item.translated.trim().is_empty() {
                item.translated = existing.translated.clone();
            }
            if item.direction.trim().is_empty() {
                item.direction = existing.direction.clone();
            }
            eligible_items.push(item);
        }

        // If every requested bubble is already manually edited or not on this page,
        // return the cached page immediately with ZERO upstream VLM calls.
        if eligible_items.is_empty() {
            return Ok(cached);
        }

        let glossary = if effective_work_id.is_empty() {
            Vec::new()
        } else {
            self.inner.cache.get_glossary(&effective_work_id)?
        };
        let characters = if effective_work_id.is_empty() {
            Vec::new()
        } else {
            self.inner.cache.get_characters(&effective_work_id)?
        };

        let prompts =
            build_compact_retranslate_prompts(&cfg, &eligible_items, &glossary, &characters);
        let output = call_provider_compact_bubbles(&cfg, &prompts).await?;

        self.inner
            .cache
            .apply_compacted_bubbles_with_usage_for_work(
                page_hash,
                &output.items,
                scoped_wid,
                Some((cfg.provider, &model, &target_lang)),
                Some(&active_hash),
                output.prompt_tokens,
                output.completion_tokens,
            )
    }

    /// Runs an image-free, text-only deep explanation for a single manga speech bubble,
    /// recording real upstream token usage into `translations.sqlite3`.
    pub async fn explain_bubble(&self, req: &BubbleExplainRequest) -> Result<BubbleExplanation> {
        if req.original.trim().is_empty() && req.translated.trim().is_empty() {
            return Err(anyhow::Error::new(CompactError::BadRequest(
                "original 和 translated 不能同时为空".to_string(),
            )));
        }
        let cfg = self.get_config();
        let prompts = build_explain_bubble_prompts(&cfg, req);
        let output = call_provider_explain_bubble(&cfg, &prompts).await?;

        let _ = self.inner.cache.record_extra_token_usage(
            "explain",
            req.work_id.as_deref().unwrap_or(""),
            req.page_hash.as_deref().unwrap_or(""),
            output.prompt_tokens,
            output.completion_tokens,
        );
        Ok(output.explanation)
    }

    /// Generates a strictly spoiler-free story recap and character relationship overview
    /// from already-read cached page summaries, saved glossary terms, and character profiles.
    ///
    /// When the work has neither cached page summaries nor glossary/character entries,
    /// returns `has_data: false` immediately without calling any upstream LLM.
    pub async fn generate_work_recap(&self, req: &WorkRecapRequest) -> Result<WorkRecapResult> {
        let work_id = req.work_id.trim();
        if work_id.is_empty() {
            return Err(anyhow::Error::new(CompactError::BadRequest(
                "work_id is required".to_string(),
            )));
        }

        let limit = req.read_summary_limit.unwrap_or(12).clamp(1, 50);
        let summaries = self
            .inner
            .cache
            .list_recent_work_page_summaries(work_id, limit)?;
        let glossary = self.inner.cache.get_glossary(work_id)?;
        let characters = self.inner.cache.get_characters(work_id)?;

        if summaries.is_empty() && glossary.is_empty() && characters.is_empty() {
            return Ok(WorkRecapResult {
                has_data: false,
                story_recap: String::new(),
                key_events: Vec::new(),
                characters: Vec::new(),
                last_cliffhanger: String::new(),
                message: Some(
                    "暂无已读翻译记录，阅读并翻译几页后即可生成防剧透前情提要。".to_string(),
                ),
            });
        }

        let cfg = self.get_config();
        let prompts = build_work_recap_prompts(
            &cfg,
            req.work_title.as_deref(),
            &summaries,
            &glossary,
            &characters,
        );
        let output = call_provider_work_recap(&cfg, &prompts).await?;

        let _ = self.inner.cache.record_extra_token_usage(
            "recap",
            work_id,
            "",
            output.prompt_tokens,
            output.completion_tokens,
        );
        Ok(output.recap)
    }

    /// Returns all glossary terms saved for `work_id` (locked terms first).
    pub fn get_glossary(&self, work_id: &str) -> Result<Vec<GlossaryEntry>> {
        self.inner.cache.get_glossary(work_id)
    }

    /// Replaces the glossary for `work_id`.
    ///
    /// Updating locked terms changes `glossary_hash`, naturally invalidating stale caches
    /// on subsequent translations while preserving `user_edited = true` bubbles.
    pub fn save_glossary(&self, work_id: &str, entries: Vec<GlossaryEntry>) -> Result<()> {
        self.inner.cache.save_glossary(work_id, &entries)
    }

    /// Returns all character persona profiles saved for `work_id` (locked profiles first).
    pub fn get_characters(&self, work_id: &str) -> Result<Vec<CharacterProfile>> {
        self.inner.cache.get_characters(work_id)
    }

    /// Replaces all character persona profiles for `work_id`.
    ///
    /// Updating locked profiles changes the context hash, invalidating stale caches
    /// while preserving manually edited bubbles.
    pub fn save_characters(&self, work_id: &str, entries: Vec<CharacterProfile>) -> Result<()> {
        self.inner.cache.save_characters(work_id, &entries)
    }

    /// Clears all cached page translations (keeps config and work glossaries).
    pub fn clear_cache(&self) -> Result<u64> {
        self.inner.cache.clear_cache()
    }

    /// Returns aggregate cache count, token usage, and manually edited bubble count.
    pub fn stats(&self) -> Result<TranslationStats> {
        self.inner.cache.stats()
    }

    /// Returns the current prefetch cancellation generation counter for `work_id`.
    pub fn current_work_generation(&self, work_id: &str) -> u64 {
        let counter = self.generation_counter(work_id);
        counter.load(Ordering::Acquire)
    }

    /// Immediately cancels all queued or in-flight background prefetch tasks for `work_id`.
    pub fn cancel_work_prefetch(&self, work_id: &str) {
        let counter = self.generation_counter(work_id);
        counter.fetch_add(1, Ordering::AcqRel);
        self.inner.foreground_notify.notify_waiters();
    }

    /// Schedules silent background prefetch translation for upcoming pages of `work_id`.
    ///
    /// Automatically supersedes any earlier prefetch batch for the same `work_id` using an
    /// atomic generation guard, yields to foreground `translate_page` calls, chains each
    /// page's `page_summary` into the next page's context, and never panics on error.
    ///
    /// Returns the newly assigned generation number for `work_id`.
    pub fn schedule_prefetch<F>(
        &self,
        work_id: String,
        pages: Vec<PrefetchPageItem>,
        initial_summaries: Vec<String>,
        on_event: F,
    ) -> u64
    where
        F: Fn(PrefetchEvent) + Send + Sync + 'static,
    {
        self.schedule_prefetch_with_context(
            work_id,
            pages,
            initial_summaries,
            Vec::new(),
            on_event,
        )
    }

    /// Schedules silent background prefetch translation seeded with both preceding page
    /// summaries and recent dialogue turns so prefetched pages inherit the full cross-page
    /// sliding conversation window.
    pub fn schedule_prefetch_with_context<F>(
        &self,
        work_id: String,
        pages: Vec<PrefetchPageItem>,
        initial_summaries: Vec<String>,
        initial_dialogues: Vec<DialogueTurn>,
        on_event: F,
    ) -> u64
    where
        F: Fn(PrefetchEvent) + Send + Sync + 'static,
    {
        let gen_counter = self.generation_counter(&work_id);
        let generation = gen_counter.fetch_add(1, Ordering::AcqRel) + 1;
        self.inner.foreground_notify.notify_waiters();

        let cfg = self.get_config();
        if pages.is_empty() || !cfg.is_ready() || cfg.prefetch_ahead == 0 {
            return generation;
        }

        let max_items = cfg.prefetch_ahead;
        let queued: Vec<PrefetchPageItem> = pages.into_iter().take(max_items).collect();
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return generation;
        };

        let service = self.clone();
        handle.spawn(async move {
            let mut rolling_summaries: Vec<String> = initial_summaries
                .into_iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if rolling_summaries.len() > 2 {
                let drop_n = rolling_summaries.len() - 2;
                rolling_summaries.drain(0..drop_n);
            }
            let mut rolling_dialogues: Vec<DialogueTurn> = initial_dialogues
                .into_iter()
                .filter(|d| !d.translated.trim().is_empty())
                .collect();
            if rolling_dialogues.len() > 8 {
                let drop_n = rolling_dialogues.len() - 8;
                rolling_dialogues.drain(0..drop_n);
            }

            for item in queued {
                if gen_counter.load(Ordering::Acquire) != generation {
                    break;
                }

                // Yield while any foreground current-page translation is active.
                while service.inner.active_foreground.load(Ordering::Acquire) > 0 {
                    if gen_counter.load(Ordering::Acquire) != generation {
                        return;
                    }
                    let _ = tokio::time::timeout(
                        Duration::from_millis(150),
                        service.inner.foreground_notify.notified(),
                    )
                    .await;
                }

                if gen_counter.load(Ordering::Acquire) != generation {
                    break;
                }

                let Ok(_permit) = service.inner.prefetch_semaphore.acquire().await else {
                    break;
                };

                if gen_counter.load(Ordering::Acquire) != generation {
                    break;
                }

                let outcome = service
                    .translate_page_inner(
                        &work_id,
                        &item.page_bytes,
                        &rolling_summaries,
                        &rolling_dialogues,
                        false,
                        Some((&gen_counter, generation)),
                    )
                    .await;

                match outcome {
                    Ok(result) => {
                        if gen_counter.load(Ordering::Acquire) != generation {
                            break;
                        }
                        let summary = result.page_summary.trim();
                        if !summary.is_empty() {
                            rolling_summaries.push(summary.to_string());
                            if rolling_summaries.len() > 2 {
                                let drop_n = rolling_summaries.len() - 2;
                                rolling_summaries.drain(0..drop_n);
                            }
                        }
                        if !result.recent_dialogues.is_empty() {
                            rolling_dialogues.extend(result.recent_dialogues.iter().cloned());
                            if rolling_dialogues.len() > 8 {
                                let drop_n = rolling_dialogues.len() - 8;
                                rolling_dialogues.drain(0..drop_n);
                            }
                        }
                        on_event(PrefetchEvent::Done {
                            work_id: work_id.clone(),
                            page_index: item.page_index,
                            result,
                        });
                    }
                    Err(err) => {
                        if err.downcast_ref::<PrefetchCancelled>().is_some()
                            || gen_counter.load(Ordering::Acquire) != generation
                        {
                            break;
                        }
                        on_event(PrefetchEvent::Failed {
                            work_id: work_id.clone(),
                            page_index: item.page_index,
                            error: err.to_string(),
                        });
                    }
                }
            }
        });

        generation
    }

    fn generation_counter(&self, work_id: &str) -> Arc<AtomicU64> {
        let mut map = self.inner.work_generations.lock();
        Arc::clone(
            map.entry(work_id.to_string())
                .or_insert_with(|| Arc::new(AtomicU64::new(0))),
        )
    }

    async fn translate_page_inner(
        &self,
        work_id: &str,
        page_bytes: &[u8],
        prev_summaries: &[String],
        prev_dialogues: &[DialogueTurn],
        force: bool,
        cancel_guard: Option<(&AtomicU64, u64)>,
    ) -> Result<PageTranslationResult> {
        check_not_cancelled(cancel_guard)?;

        let page_hash = compute_page_hash(page_bytes);
        let cfg = self.get_config();
        let provider = cfg.provider;
        let model = cfg.effective_model();
        let target_lang = cfg.effective_target_lang();
        let source_lang = cfg.effective_source_lang();

        let glossary = self.inner.cache.get_glossary(work_id)?;
        let characters = self.inner.cache.get_characters(work_id)?;
        let context_hash = compute_context_hash_with_style_and_options(
            &glossary,
            &characters,
            &cfg.style_prompt,
            &source_lang,
            cfg.effective_style_preset(),
            cfg.skip_readable_hanzi,
            cfg.smart_sfx_style,
        );

        // 1. Exact cache lookup unless forced (strictly work-scoped, falling back only to legacy
        //    unowned rows where `work_id = ''`).
        if !force {
            if let Some(cached) = self.inner.cache.get_exact_for_work(
                &page_hash,
                work_id.trim(),
                provider,
                &model,
                &target_lang,
                &context_hash,
            )? {
                let _ = self.inner.cache.backfill_work_id(
                    &page_hash,
                    provider,
                    &model,
                    &target_lang,
                    &context_hash,
                    work_id.trim(),
                );
                return Ok(cached);
            }
        }

        // 2. Load any prior manually edited bubbles for THIS work so normal glossary/character-triggered
        //    re-translation never silently overwrites user-curated edits, while never leaking edits
        //    across distinct works that happen to share identical image bytes.
        let prior_edited = if !force {
            self.inner.cache.get_latest_edited_for_profile_for_work(
                &page_hash,
                work_id.trim(),
                provider,
                &model,
                &target_lang,
            )?
        } else {
            None
        };

        check_not_cancelled(cancel_guard)?;

        // 3. Decode, scale, and (if long vertical strip) slice the image on a blocking worker.
        let bytes_owned = page_bytes.to_vec();
        let max_edge = cfg.effective_max_image_edge();
        let aspect_threshold = cfg.effective_strip_aspect_threshold();
        let prepared = tokio::task::spawn_blocking(move || {
            prepare_page_images(&bytes_owned, max_edge, aspect_threshold)
        })
        .await
        .context("join image preprocessing task")??;

        let started = Instant::now();
        let mut total_prompt_tokens: u64 = 0;
        let mut total_completion_tokens: u64 = 0;
        let mut slice_summaries: Vec<String> = Vec::new();
        let mut raw_suggested: Vec<GlossaryEntry> = Vec::new();
        let mut raw_suggested_characters: Vec<CharacterProfile> = Vec::new();
        let mut rolling_summaries: Vec<String> = prev_summaries.to_vec();
        let mut rolling_dialogues: Vec<DialogueTurn> = prev_dialogues.to_vec();
        let mut rolling_glossary: Vec<GlossaryEntry> = glossary.clone();
        let mut rolling_characters: Vec<CharacterProfile> = characters.clone();

        let mut bubbles = if !prepared.is_strip {
            check_not_cancelled(cancel_guard)?;
            let slice = prepared
                .slices
                .first()
                .ok_or_else(|| anyhow!("image preprocessor returned zero slices"))?;
            let prompts = build_translation_prompts_with_context(
                &cfg,
                &rolling_glossary,
                &rolling_characters,
                &rolling_summaries,
                &rolling_dialogues,
                None,
            );
            let output = call_provider_translate_slice(&cfg, &slice.jpeg_bytes, &prompts).await?;
            check_not_cancelled(cancel_guard)?;

            total_prompt_tokens = total_prompt_tokens.saturating_add(output.prompt_tokens);
            total_completion_tokens =
                total_completion_tokens.saturating_add(output.completion_tokens);
            if !output.page_summary.trim().is_empty() {
                slice_summaries.push(output.page_summary);
            }
            raw_suggested.extend(output.new_glossary);
            raw_suggested_characters.extend(output.new_characters);
            deduplicate_single_page_bubbles(output.bubbles)
        } else {
            let strip_has_artwork = prepared
                .sampling_rgb
                .as_ref()
                .is_some_and(|rgb| !crate::preprocess::is_textless_uniform_page(rgb));
            let mut sliced_candidates: Vec<SlicedBubble> = Vec::new();
            for slice in &prepared.slices {
                check_not_cancelled(cancel_guard)?;

                // Skip completely blank/solid vertical transition slices inside real webtoons
                // (when the strip overall contains artwork) to save 20-30% VLM cost & latency.
                if !force
                    && strip_has_artwork
                    && let Some(ref sampling_rgb) = prepared.sampling_rgb
                    && crate::preprocess::is_textless_uniform_region(
                        sampling_rgb,
                        slice.y_offset,
                        slice.slice_height,
                    )
                {
                    continue;
                }

                let prompts = build_translation_prompts_with_context(
                    &cfg,
                    &rolling_glossary,
                    &rolling_characters,
                    &rolling_summaries,
                    &rolling_dialogues,
                    Some(SlicePromptHint {
                        index: slice.index,
                        total_slices: slice.total_slices,
                    }),
                );
                let output =
                    call_provider_translate_slice(&cfg, &slice.jpeg_bytes, &prompts).await?;
                check_not_cancelled(cancel_guard)?;

                total_prompt_tokens = total_prompt_tokens.saturating_add(output.prompt_tokens);
                total_completion_tokens =
                    total_completion_tokens.saturating_add(output.completion_tokens);

                let trimmed_summary = output.page_summary.trim();
                if !trimmed_summary.is_empty() {
                    slice_summaries.push(trimmed_summary.to_string());
                    rolling_summaries.push(trimmed_summary.to_string());
                    if rolling_summaries.len() > 2 {
                        let drop_n = rolling_summaries.len() - 2;
                        rolling_summaries.drain(0..drop_n);
                    }
                }
                let slice_turns = extract_recent_dialogues(&output.bubbles, 6);
                if !slice_turns.is_empty() {
                    rolling_dialogues.extend(slice_turns);
                    if rolling_dialogues.len() > 8 {
                        let drop_n = rolling_dialogues.len() - 8;
                        rolling_dialogues.drain(0..drop_n);
                    }
                }
                // Incrementally propagate newly discovered terms & character personas into
                // subsequent slices of the same long strip for cross-slice consistency.
                for g in &output.new_glossary {
                    let src = g.source.trim();
                    if !src.is_empty()
                        && !rolling_glossary
                            .iter()
                            .any(|e| e.source.trim().eq_ignore_ascii_case(src))
                    {
                        rolling_glossary.push(g.clone());
                    }
                }
                for ch in &output.new_characters {
                    let cname = ch.name.trim();
                    if !cname.is_empty()
                        && !rolling_characters
                            .iter()
                            .any(|c| c.name.trim().eq_ignore_ascii_case(cname))
                    {
                        rolling_characters.push(ch.clone());
                    }
                }
                raw_suggested.extend(output.new_glossary);
                raw_suggested_characters.extend(output.new_characters);

                for bubble in output.bubbles {
                    sliced_candidates.push(make_sliced_bubble(slice, bubble));
                }
            }
            deduplicate_slice_bubbles(sliced_candidates)
        };

        // 4. Conservative Hanzi/numeric equivalence auto-skip (never hides false friends).
        apply_hanzi_equivalence_skip(&mut bubbles, &target_lang, cfg.skip_readable_hanzi);

        // 5. Pixel-level border sampling, uniformity analysis, and smart SFX/sign style assignment.
        if let Some(ref sampling_rgb) = prepared.sampling_rgb {
            refine_bubbles_visually(sampling_rgb, &mut bubbles, cfg.smart_sfx_style);
        }

        // 6. Preserve any manually edited bubbles from prior translations on normal re-translation.
        if let Some(prev_res) = prior_edited {
            bubbles = merge_preserved_edited_bubbles(bubbles, &prev_res.bubbles);
        }

        // 7. Deduplicate suggested glossary & character personas and extract recent dialogue turns.
        let suggested_glossary = deduplicate_suggested_glossary(&glossary, raw_suggested);
        let suggested_characters =
            deduplicate_suggested_characters(&characters, raw_suggested_characters);
        let recent_dialogues = extract_recent_dialogues(&bubbles, 8);
        let page_summary = join_unique_summaries(&slice_summaries);

        let result = PageTranslationResult {
            page_hash,
            provider,
            model,
            target_lang,
            page_summary,
            bubbles,
            suggested_glossary,
            suggested_characters,
            recent_dialogues,
            from_cache: false,
            prompt_tokens: total_prompt_tokens,
            completion_tokens: total_completion_tokens,
            latency_ms: started.elapsed().as_millis() as u64,
            created_at: Utc::now().timestamp_millis(),
        };

        check_not_cancelled(cancel_guard)?;

        // 8. Persist result cache & merge newly discovered unlocked glossary/character entries.
        self.inner
            .cache
            .put_translation_for_work(work_id.trim(), &context_hash, &result)?;
        if !work_id.trim().is_empty() && !result.suggested_glossary.is_empty() {
            self.inner
                .cache
                .merge_suggested_glossary(work_id, &result.suggested_glossary)?;
        }
        if !work_id.trim().is_empty() && !result.suggested_characters.is_empty() {
            self.inner
                .cache
                .merge_suggested_characters(work_id, &result.suggested_characters)?;
        }

        Ok(result)
    }
}

fn check_not_cancelled(cancel_guard: Option<(&AtomicU64, u64)>) -> Result<()> {
    if let Some((counter, expected)) = cancel_guard {
        if counter.load(Ordering::Acquire) != expected {
            return Err(anyhow::Error::new(PrefetchCancelled));
        }
    }
    Ok(())
}

fn merge_preserved_edited_bubbles(
    mut fresh: Vec<BubbleTranslation>,
    previous: &[BubbleTranslation],
) -> Vec<BubbleTranslation> {
    let edited_prev: Vec<&BubbleTranslation> = previous
        .iter()
        .filter(|b| b.user_edited || b.keep_original_overridden)
        .collect();
    if edited_prev.is_empty() {
        return fresh;
    }

    let mut matched_fresh = vec![false; fresh.len()];
    let mut unmatched_edited = Vec::new();

    for prev in edited_prev {
        let id_match = fresh
            .iter()
            .enumerate()
            .find(|(idx, f)| {
                !matched_fresh[*idx] && f.id == prev.id && box_iou(f.box_2d, prev.box_2d) >= 0.25
            })
            .map(|(idx, _)| idx);

        let target_idx = id_match.or_else(|| {
            fresh
                .iter()
                .enumerate()
                .filter(|(idx, _)| !matched_fresh[*idx])
                .map(|(idx, f)| (idx, box_iou(f.box_2d, prev.box_2d)))
                .filter(|(_, iou)| *iou > 0.45)
                .max_by(|a, b| a.1.total_cmp(&b.1))
                .map(|(idx, _)| idx)
        });

        if let Some(idx) = target_idx {
            matched_fresh[idx] = true;
            if prev.user_edited {
                fresh[idx].translated = prev.translated.clone();
                fresh[idx].notes = prev.notes.clone();
                fresh[idx].user_edited = true;
            }
            if prev.keep_original_overridden {
                fresh[idx].keep_original = prev.keep_original;
                if prev.render_style.is_some() {
                    fresh[idx].render_style = prev.render_style.clone();
                }
                if prev.prev_render_style.is_some() {
                    fresh[idx].prev_render_style = prev.prev_render_style.clone();
                }
                fresh[idx].keep_original_overridden = true;
            }
        } else if prev.user_edited {
            unmatched_edited.push(prev.clone());
        }
    }

    fresh.extend(unmatched_edited);
    fresh
}

fn deduplicate_suggested_glossary(
    existing: &[GlossaryEntry],
    raw_suggested: Vec<GlossaryEntry>,
) -> Vec<GlossaryEntry> {
    let mut seen: HashSet<String> = existing
        .iter()
        .map(|e| e.source.trim().to_lowercase())
        .collect();
    let mut out = Vec::new();
    for entry in raw_suggested {
        let src = entry.source.trim();
        let tgt = entry.target.trim();
        if src.is_empty() || tgt.is_empty() {
            continue;
        }
        if seen.insert(src.to_lowercase()) {
            out.push(GlossaryEntry {
                source: src.to_string(),
                target: tgt.to_string(),
                note: entry.note.trim().to_string(),
                locked: false,
            });
        }
    }
    out
}

fn deduplicate_suggested_characters(
    existing: &[CharacterProfile],
    raw_suggested: Vec<CharacterProfile>,
) -> Vec<CharacterProfile> {
    let mut seen: HashSet<String> = existing
        .iter()
        .map(|c| c.name.trim().to_lowercase())
        .collect();
    let mut out = Vec::new();
    for ch in raw_suggested {
        let name = ch.name.trim();
        if name.is_empty() {
            continue;
        }
        if seen.insert(name.to_lowercase()) {
            let mut aliases: Vec<String> = ch
                .aliases
                .iter()
                .map(|a| a.trim().to_string())
                .filter(|a| !a.is_empty() && !a.eq_ignore_ascii_case(name))
                .collect();
            aliases.sort();
            aliases.dedup();
            out.push(CharacterProfile {
                name: name.to_string(),
                aliases,
                first_person: ch.first_person.trim().to_string(),
                speech_style: ch.speech_style.trim().to_string(),
                relations: ch.relations.trim().to_string(),
                locked: false,
            });
        }
    }
    out
}

fn join_unique_summaries(summaries: &[String]) -> String {
    let mut seen = HashSet::new();
    let mut parts = Vec::new();
    for s in summaries {
        let trimmed = s.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            parts.push(trimmed);
        }
    }
    parts.join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_bubble(id: &str, box_2d: [u16; 4], translated: &str, edited: bool) -> BubbleTranslation {
        BubbleTranslation {
            id: id.to_string(),
            box_2d,
            kind: "dialogue".to_string(),
            direction: "vertical".to_string(),
            original: "orig".to_string(),
            translated: translated.to_string(),
            notes: if edited {
                "人工笔记".to_string()
            } else {
                String::new()
            },
            bg_color: "#FFFFFF".to_string(),
            text_color: "#111111".to_string(),
            confidence: 0.9,
            user_edited: edited,
            bg_uniformity: None,
            render_style: None,
            patch_shape: None,
            keep_original: false,
            compacted: false,
            prev_render_style: None,
            keep_original_overridden: false,
        }
    }

    #[test]
    fn merge_preserved_edited_bubbles_keeps_manual_edits_and_updates_others() {
        let prev = vec![
            make_bubble("b1", [100, 100, 300, 300], "人工精校台词", true),
            make_bubble("b2", [500, 100, 700, 300], "旧机翻", false),
        ];
        let fresh = vec![
            make_bubble("b1", [105, 102, 298, 296], "新机翻不应覆盖", false),
            make_bubble("b2", [500, 100, 700, 300], "新术语译文", false),
        ];
        let merged = merge_preserved_edited_bubbles(fresh, &prev);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].translated, "人工精校台词");
        assert_eq!(merged[0].notes, "人工笔记");
        assert!(merged[0].user_edited);
        assert_eq!(merged[1].translated, "新术语译文");
        assert!(!merged[1].user_edited);
    }
}
