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
use crate::glossary::{SlicePromptHint, build_translation_prompts, compute_glossary_hash};
use crate::models::{
    BubbleTranslation, GlossaryEntry, PageTranslationResult, TranslationStats, TranslatorConfig,
    compute_page_hash,
};
use crate::preprocess::{
    SlicedBubble, box_iou, deduplicate_single_page_bubbles, deduplicate_slice_bubbles,
    make_sliced_bubble, prepare_page_images,
};
use crate::provider::{call_provider_test_connection, call_provider_translate_slice};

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
        let _fg_guard = ForegroundGuard::enter(&self.inner);
        self.translate_page_inner(work_id, page_bytes, prev_summaries, force, None)
            .await
    }

    /// Looks up a cached translation result by raw page SHA-256 hash.
    pub fn get_cached(&self, page_hash: &str) -> Result<Option<PageTranslationResult>> {
        let cfg = self.get_config();
        let model = cfg.effective_model();
        let target_lang = cfg.effective_target_lang();
        self.inner
            .cache
            .get_cached_by_hash(page_hash, Some((cfg.provider, &model, &target_lang)))
    }

    /// Updates a single bubble's translation (and optional notes), marking `user_edited = true`
    /// and persisting immediately to SQLite.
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
        self.inner.cache.update_bubble(
            page_hash,
            bubble_id,
            translated,
            notes,
            Some((cfg.provider, &model, &target_lang)),
        )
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
        let glossary_hash = compute_glossary_hash(&glossary, &cfg.style_prompt, &source_lang);

        // 1. Exact cache lookup unless forced.
        if !force {
            if let Some(cached) = self.inner.cache.get_exact(
                &page_hash,
                provider,
                &model,
                &target_lang,
                &glossary_hash,
            )? {
                return Ok(cached);
            }
        }

        // 2. Load any prior manually edited bubbles so normal glossary-triggered re-translation
        //    never silently overwrites user-curated edits.
        let prior_edited = if !force {
            self.inner
                .cache
                .get_latest_edited_for_profile(&page_hash, provider, &model, &target_lang)?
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
        let mut rolling_summaries: Vec<String> = prev_summaries.to_vec();

        let mut bubbles = if !prepared.is_strip {
            check_not_cancelled(cancel_guard)?;
            let slice = prepared
                .slices
                .first()
                .ok_or_else(|| anyhow!("image preprocessor returned zero slices"))?;
            let prompts = build_translation_prompts(&cfg, &glossary, &rolling_summaries, None);
            let output = call_provider_translate_slice(&cfg, &slice.jpeg_bytes, &prompts).await?;
            check_not_cancelled(cancel_guard)?;

            total_prompt_tokens = total_prompt_tokens.saturating_add(output.prompt_tokens);
            total_completion_tokens =
                total_completion_tokens.saturating_add(output.completion_tokens);
            if !output.page_summary.trim().is_empty() {
                slice_summaries.push(output.page_summary);
            }
            raw_suggested.extend(output.new_glossary);
            deduplicate_single_page_bubbles(output.bubbles)
        } else {
            let mut sliced_candidates: Vec<SlicedBubble> = Vec::new();
            for slice in &prepared.slices {
                check_not_cancelled(cancel_guard)?;
                let prompts = build_translation_prompts(
                    &cfg,
                    &glossary,
                    &rolling_summaries,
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
                raw_suggested.extend(output.new_glossary);

                for bubble in output.bubbles {
                    sliced_candidates.push(make_sliced_bubble(slice, bubble));
                }
            }
            deduplicate_slice_bubbles(sliced_candidates)
        };

        // 4. Preserve any manually edited bubbles from prior translations on normal re-translation.
        if let Some(prev_res) = prior_edited {
            bubbles = merge_preserved_edited_bubbles(bubbles, &prev_res.bubbles);
        }

        // 5. Deduplicate suggested glossary against existing glossary & across slices.
        let suggested_glossary = deduplicate_suggested_glossary(&glossary, raw_suggested);
        let page_summary = join_unique_summaries(&slice_summaries);

        let result = PageTranslationResult {
            page_hash,
            provider,
            model,
            target_lang,
            page_summary,
            bubbles,
            suggested_glossary,
            from_cache: false,
            prompt_tokens: total_prompt_tokens,
            completion_tokens: total_completion_tokens,
            latency_ms: started.elapsed().as_millis() as u64,
            created_at: Utc::now().timestamp_millis(),
        };

        check_not_cancelled(cancel_guard)?;

        // 6. Persist result cache & merge newly discovered unlocked glossary terms.
        self.inner.cache.put_translation(&glossary_hash, &result)?;
        if !work_id.trim().is_empty() && !result.suggested_glossary.is_empty() {
            self.inner
                .cache
                .merge_suggested_glossary(work_id, &result.suggested_glossary)?;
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
    let edited_prev: Vec<&BubbleTranslation> =
        previous.iter().filter(|b| b.user_edited).collect();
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
            fresh[idx].translated = prev.translated.clone();
            fresh[idx].notes = prev.notes.clone();
            fresh[idx].user_edited = true;
        } else {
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
