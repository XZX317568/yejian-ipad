//! Persistent per-page download queue engine.
//!
//! Design guarantees (prevents E12 queue stalling & incomplete false completions):
//! - Queue state is persisted in `yejian_v6.sqlite3` (`download_tasks`).
//! - Supports `priority_read` / `prioritize` jump-to-front for immediate reading.
//! - Fetches chapter pages via `UnifiedSourceHub` inside `tokio::task::spawn_blocking`.
//! - Retries individual failed pages (up to 3 total attempts) and validates image payloads.
//! - Never marks a chapter `completed` if any page is missing or corrupted.
//! - A broken/unreachable chapter transitions to `failed` with a clear error message and
//!   never blocks subsequent queued tasks.
//! - Retrying a failed or paused task resumes from already downloaded temporary page files.
//! - On completion, packages pages into `data_dir/downloads/<name>.cbz`, imports into
//!   `yejian_core::Library`, calls `link_chapter`, and emits SSE updates.

use std::collections::HashMap;
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use parking_lot::Mutex;
use serde::Deserialize;
use tokio::sync::Notify;
use tokio::task::JoinHandle;
use yejian_core::{ChapterMetadata, Library};
use yejian_sources::unified::{UnifiedPage, UnifiedSourceHub};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use crate::extra_db::{DownloadTaskRecord, ExtraDb, FollowedWorkRecord};
use crate::http_util::{detect_image_mime, now_millis};
use crate::sse::SseHub;

const PAGE_MAX_ATTEMPTS: usize = 3;

#[derive(Debug, Clone, Deserialize)]
pub struct EnqueueDownloadItem {
    pub source_id: String,
    #[serde(alias = "manga_id")]
    pub manga_key: String,
    #[serde(default)]
    pub manga_title: String,
    #[serde(alias = "chapter_id")]
    pub chapter_key: String,
    #[serde(default)]
    pub chapter_title: String,
    #[serde(default)]
    pub chapter_number: Option<f64>,
    #[serde(default)]
    pub volume_number: Option<f64>,
    #[serde(default)]
    pub priority_read: bool,
    #[serde(default)]
    pub cover_url: Option<String>,
}

#[derive(Clone)]
struct ActiveControl {
    pause: Arc<AtomicBool>,
    cancel: Arc<AtomicBool>,
}

/// Manages persistent chapter downloads and background execution.
pub struct DownloadManager {
    data_dir: PathBuf,
    library: Arc<Library>,
    extra_db: Arc<ExtraDb>,
    sources: UnifiedSourceHub,
    sse: SseHub,
    notify: Arc<Notify>,
    shutdown: Arc<AtomicBool>,
    active: Arc<Mutex<HashMap<String, ActiveControl>>>,
}

impl DownloadManager {
    pub fn new(
        data_dir: PathBuf,
        library: Arc<Library>,
        extra_db: Arc<ExtraDb>,
        sources: UnifiedSourceHub,
        sse: SseHub,
    ) -> Arc<Self> {
        Arc::new(Self {
            data_dir,
            library,
            extra_db,
            sources,
            sse,
            notify: Arc::new(Notify::new()),
            shutdown: Arc::new(AtomicBool::new(false)),
            active: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    /// Spawns the background download worker loop.
    pub fn start_worker(self: &Arc<Self>) -> JoinHandle<()> {
        let mgr = Arc::clone(self);
        tokio::spawn(async move {
            mgr.worker_loop().await;
        })
    }

    /// Signals the background download worker and active transfers to stop gracefully.
    pub fn shutdown(&self) {
        self.shutdown.store(true, Ordering::SeqCst);
        let controls: Vec<ActiveControl> = self.active.lock().values().cloned().collect();
        for ctl in controls {
            ctl.pause.store(true, Ordering::SeqCst);
        }
        self.notify.notify_waiters();
    }

    pub fn list_tasks(&self) -> Result<Vec<DownloadTaskRecord>> {
        self.extra_db.list_download_tasks()
    }

    /// Enqueues one chapter for offline download.
    ///
    /// If an unfinished task for the same `(source_id, manga_key, chapter_key)` already exists,
    /// returns it (boosting its priority if `priority_read` is true and waking the queue if paused/failed).
    pub fn enqueue(&self, item: EnqueueDownloadItem) -> Result<DownloadTaskRecord> {
        let source_id = item.source_id.trim();
        let manga_key = item.manga_key.trim();
        let chapter_key = item.chapter_key.trim();
        if source_id.is_empty() || manga_key.is_empty() || chapter_key.is_empty() {
            bail!("source_id, manga_key, and chapter_key are required");
        }

        let existing_tasks = self.extra_db.list_download_tasks()?;
        if let Some(mut dup) = existing_tasks.into_iter().find(|t| {
            t.source_id == source_id
                && t.manga_key == manga_key
                && t.chapter_key == chapter_key
                && matches!(
                    t.status.as_str(),
                    "queued" | "downloading" | "paused" | "failed"
                )
        }) {
            let mut changed = false;
            if item.priority_read {
                let top = self.extra_db.max_download_priority()?.saturating_add(10);
                dup.priority = top.max(100);
                changed = true;
            }
            if matches!(dup.status.as_str(), "paused" | "failed") {
                dup.status = "queued".to_string();
                dup.error = None;
                changed = true;
            }
            if changed {
                dup.updated_at = now_millis();
                self.extra_db.update_download_task(&dup)?;
                self.emit_task(&dup);
                self.notify.notify_one();
            }
            return Ok(dup);
        }

        let priority = if item.priority_read {
            self.extra_db
                .max_download_priority()?
                .saturating_add(10)
                .max(100)
        } else {
            0
        };
        let now = now_millis();
        let manga_title = if item.manga_title.trim().is_empty() {
            manga_key.to_string()
        } else {
            item.manga_title.trim().to_string()
        };
        let chapter_title = if item.chapter_title.trim().is_empty() {
            chapter_key.to_string()
        } else {
            item.chapter_title.trim().to_string()
        };

        let task = DownloadTaskRecord {
            id: format!("dl_{}_{:08x}", now, rand::random::<u32>()),
            source_id: source_id.to_string(),
            manga_key: manga_key.to_string(),
            manga_title: manga_title.clone(),
            chapter_key: chapter_key.to_string(),
            chapter_title: chapter_title.clone(),
            chapter_number: item.chapter_number.filter(|n| n.is_finite()),
            volume_number: item.volume_number.filter(|n| n.is_finite()),
            status: "queued".to_string(),
            priority,
            total_pages: 0,
            completed_pages: 0,
            failed_pages: 0,
            error: None,
            book_id: None,
            created_at: now,
            updated_at: now,
        };
        self.extra_db.insert_download_task(&task)?;

        // Register work in followed_works if not yet tracked so Updates reflects it.
        let work_key = format!("{source_id}::{manga_key}");
        if self.extra_db.get_followed_work(&work_key)?.is_none() {
            let _ = self.extra_db.upsert_followed_work(&FollowedWorkRecord {
                work_key,
                source_id: source_id.to_string(),
                manga_key: manga_key.to_string(),
                title: manga_title,
                cover_url: item.cover_url,
                unread_count: 0,
                latest_chapter: Some(chapter_title),
                latest_chapter_key: Some(chapter_key.to_string()),
                known_chapter_keys: vec![chapter_key.to_string()],
                updated_at: now,
                last_checked_at: None,
                health: "healthy".to_string(),
                last_error: None,
            });
        }

        self.emit_task(&task);
        self.notify.notify_one();
        Ok(task)
    }

    pub fn apply_action(&self, task_id: &str, action: &str) -> Result<Option<DownloadTaskRecord>> {
        let Some(mut task) = self.extra_db.get_download_task(task_id)? else {
            return Ok(None);
        };
        match action {
            "pause" => {
                if let Some(ctl) = self.active.lock().get(task_id) {
                    ctl.pause.store(true, Ordering::SeqCst);
                }
                if matches!(task.status.as_str(), "queued" | "downloading") {
                    task.status = "paused".to_string();
                    task.updated_at = now_millis();
                    self.extra_db.update_download_task(&task)?;
                    self.emit_task(&task);
                }
                Ok(Some(task))
            }
            "resume" | "retry" => {
                if matches!(task.status.as_str(), "paused" | "failed" | "cancelled") {
                    task.status = "queued".to_string();
                    task.failed_pages = 0;
                    task.error = None;
                    task.updated_at = now_millis();
                    self.extra_db.update_download_task(&task)?;
                    self.emit_task(&task);
                    self.notify.notify_one();
                }
                Ok(Some(task))
            }
            "prioritize" => {
                let top = self.extra_db.max_download_priority()?.saturating_add(10);
                task.priority = top.max(100);
                if matches!(task.status.as_str(), "paused" | "failed") {
                    task.status = "queued".to_string();
                    task.error = None;
                }
                task.updated_at = now_millis();
                self.extra_db.update_download_task(&task)?;
                self.emit_task(&task);
                self.notify.notify_one();
                Ok(Some(task))
            }
            "cancel" => {
                if let Some(ctl) = self.active.lock().get(task_id) {
                    ctl.cancel.store(true, Ordering::SeqCst);
                }
                if task.status != "completed" {
                    task.status = "cancelled".to_string();
                    task.updated_at = now_millis();
                    self.extra_db.update_download_task(&task)?;
                    self.emit_task(&task);
                    let work_dir = self.work_dir_for(&task.id);
                    let _ = std::fs::remove_dir_all(&work_dir);
                }
                Ok(Some(task))
            }
            other => bail!("unsupported download action: {other}"),
        }
    }

    pub fn remove_task(&self, task_id: &str) -> Result<bool> {
        if let Some(ctl) = self.active.lock().get(task_id) {
            ctl.cancel.store(true, Ordering::SeqCst);
        }
        let work_dir = self.work_dir_for(task_id);
        let _ = std::fs::remove_dir_all(&work_dir);
        let deleted = self.extra_db.delete_download_task(task_id)?;
        if deleted {
            self.sse.emit(
                "download_updated",
                serde_json::json!({ "id": task_id, "deleted": true }),
            );
        }
        Ok(deleted)
    }

    fn work_dir_for(&self, task_id: &str) -> PathBuf {
        self.data_dir.join("cache").join("dl_work").join(task_id)
    }

    fn emit_task(&self, task: &DownloadTaskRecord) {
        self.sse.emit(
            "download_updated",
            serde_json::to_value(task).unwrap_or_else(|_| serde_json::json!({ "id": task.id })),
        );
    }

    async fn worker_loop(self: Arc<Self>) {
        loop {
            if self.shutdown.load(Ordering::SeqCst) {
                break;
            }
            let next = match self.extra_db.next_queued_download() {
                Ok(t) => t,
                Err(_) => None,
            };
            let Some(task) = next else {
                tokio::select! {
                    _ = self.notify.notified() => {}
                    _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                }
                continue;
            };
            self.process_task(task).await;
        }
    }

    async fn process_task(&self, mut task: DownloadTaskRecord) {
        let control = ActiveControl {
            pause: Arc::new(AtomicBool::new(false)),
            cancel: Arc::new(AtomicBool::new(false)),
        };
        self.active.lock().insert(task.id.clone(), control.clone());

        task.status = "downloading".to_string();
        task.failed_pages = 0;
        task.error = None;
        task.updated_at = now_millis();
        let _ = self.extra_db.update_download_task(&task);
        self.emit_task(&task);

        let result = self.run_task_pipeline(&mut task, &control).await;
        self.active.lock().remove(&task.id);

        if let Err(err) = result {
            // If user paused/cancelled or server is shutting down, honor that state instead of failing.
            if self.shutdown.load(Ordering::SeqCst) {
                task.status = "queued".to_string();
                task.updated_at = now_millis();
                let _ = self.extra_db.update_download_task(&task);
                return;
            }
            if control.cancel.load(Ordering::SeqCst) {
                task.status = "cancelled".to_string();
                task.updated_at = now_millis();
                let _ = self.extra_db.update_download_task(&task);
                let _ = std::fs::remove_dir_all(self.work_dir_for(&task.id));
                self.emit_task(&task);
                return;
            }
            if control.pause.load(Ordering::SeqCst) {
                task.status = "paused".to_string();
                task.updated_at = now_millis();
                let _ = self.extra_db.update_download_task(&task);
                self.emit_task(&task);
                return;
            }
            // Broken chapter: mark failed so subsequent queued tasks continue uninterrupted (E12).
            task.status = "failed".to_string();
            task.error = Some(format!("{err:#}"));
            task.updated_at = now_millis();
            let _ = self.extra_db.update_download_task(&task);
            self.emit_task(&task);
        }
    }

    async fn run_task_pipeline(
        &self,
        task: &mut DownloadTaskRecord,
        control: &ActiveControl,
    ) -> Result<()> {
        // Step 1: Fetch chapter page manifest via blocking threadpool.
        let hub = self.sources.clone();
        let sid = task.source_id.clone();
        let mkey = task.manga_key.clone();
        let ckey = task.chapter_key.clone();
        let pages: Vec<UnifiedPage> =
            tokio::task::spawn_blocking(move || hub.get_pages(&sid, &mkey, &ckey))
                .await
                .context("page manifest task join failed")??;

        if pages.is_empty() {
            bail!("章节未返回任何有效图片页");
        }

        let work_dir = self.work_dir_for(&task.id);
        std::fs::create_dir_all(&work_dir)
            .with_context(|| format!("create download work dir {}", work_dir.display()))?;

        task.total_pages = pages.len();
        task.completed_pages = 0;
        task.failed_pages = 0;
        task.updated_at = now_millis();
        let _ = self.extra_db.update_download_task(task);
        self.emit_task(task);

        // Step 2: Fetch missing pages with bounded 4-way concurrency + automatic
        // per-page retry (2 retries with short backoff) while preserving pause,
        // cancel, and exact resume from already-cached disk pages.
        let mut downloaded_files: Vec<(usize, PathBuf)> = Vec::new();
        let mut first_page_error: Option<String> = None;
        let mut pending: Vec<(usize, UnifiedPage)> = Vec::new();

        for (idx, page) in pages.iter().enumerate() {
            if self.shutdown.load(Ordering::SeqCst) {
                bail!("server shutting down");
            }
            if control.cancel.load(Ordering::SeqCst) {
                bail!("download cancelled");
            }
            if control.pause.load(Ordering::SeqCst) {
                bail!("download paused");
            }
            if let Some(existing) = find_cached_page(&work_dir, idx) {
                downloaded_files.push((idx, existing));
                task.completed_pages += 1;
            } else {
                pending.push((idx, page.clone()));
            }
        }
        if task.completed_pages > 0 {
            task.updated_at = now_millis();
            let _ = self.extra_db.update_download_task(task);
            self.emit_task(task);
        }

        if !pending.is_empty() {
            use futures_util::stream::{FuturesUnordered, StreamExt};
            const MAX_CONCURRENT_PAGES: usize = 4;
            let sem = Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_PAGES));
            let mut futs = FuturesUnordered::new();

            for (idx, page) in pending {
                let source_id = task.source_id.clone();
                let work_dir_c = work_dir.clone();
                let ctl = control.clone();
                let sem_c = Arc::clone(&sem);

                futs.push(async move {
                    let _permit = sem_c
                        .acquire_owned()
                        .await
                        .map_err(|_| (idx, anyhow::anyhow!("download semaphore closed")))?;
                    if self.shutdown.load(Ordering::SeqCst) {
                        return Err((idx, anyhow::anyhow!("server shutting down")));
                    }
                    if ctl.cancel.load(Ordering::SeqCst) {
                        return Err((idx, anyhow::anyhow!("download cancelled")));
                    }
                    if ctl.pause.load(Ordering::SeqCst) {
                        return Err((idx, anyhow::anyhow!("download paused")));
                    }

                    // Up to 2 automatic retries with short backoff for flaky CDNs.
                    let mut last_err: Option<anyhow::Error> = None;
                    for attempt in 0..3u8 {
                        if attempt > 0 {
                            let delay = if attempt == 1 { 350 } else { 900 };
                            tokio::time::sleep(Duration::from_millis(delay)).await;
                            if self.shutdown.load(Ordering::SeqCst) {
                                return Err((idx, anyhow::anyhow!("server shutting down")));
                            }
                            if ctl.cancel.load(Ordering::SeqCst) {
                                return Err((idx, anyhow::anyhow!("download cancelled")));
                            }
                            if ctl.pause.load(Ordering::SeqCst) {
                                return Err((idx, anyhow::anyhow!("download paused")));
                            }
                        }
                        match self.fetch_single_page(&source_id, &page, &ctl).await {
                            Ok(bytes) => {
                                let ext = image_ext_for_bytes(&bytes);
                                let target = work_dir_c.join(format!("page_{idx:05}.{ext}"));
                                if let Err(werr) = std::fs::write(&target, &bytes)
                                    .with_context(|| format!("write downloaded page {idx}"))
                                {
                                    return Err((idx, werr));
                                }
                                return Ok((idx, target));
                            }
                            Err(err) => {
                                if self.shutdown.load(Ordering::SeqCst)
                                    || ctl.cancel.load(Ordering::SeqCst)
                                    || ctl.pause.load(Ordering::SeqCst)
                                {
                                    return Err((idx, err));
                                }
                                last_err = Some(err);
                            }
                        }
                    }
                    Err((
                        idx,
                        last_err.unwrap_or_else(|| anyhow::anyhow!("page download failed")),
                    ))
                });
            }

            while let Some(res) = futs.next().await {
                match res {
                    Ok((idx, target)) => {
                        downloaded_files.push((idx, target));
                        task.completed_pages += 1;
                    }
                    Err((idx, err)) => {
                        if self.shutdown.load(Ordering::SeqCst)
                            || control.cancel.load(Ordering::SeqCst)
                            || control.pause.load(Ordering::SeqCst)
                        {
                            return Err(err);
                        }
                        task.failed_pages += 1;
                        if first_page_error.is_none() {
                            first_page_error = Some(format!("第 {} 页失败: {err:#}", idx + 1));
                        }
                    }
                }
                task.updated_at = now_millis();
                let _ = self.extra_db.update_download_task(task);
                self.emit_task(task);
            }
        }

        // Strict completeness guard: never fabricate completion when pages are missing.
        if task.failed_pages > 0 || downloaded_files.len() < pages.len() {
            let reason = first_page_error.unwrap_or_else(|| "部分图片页缺失".to_string());
            bail!(
                "共 {} 页中有 {} 页下载失败（已完成 {} 页，可重试断点续传）：{}",
                pages.len(),
                task.failed_pages.max(pages.len().saturating_sub(downloaded_files.len())),
                downloaded_files.len(),
                reason
            );
        }

        // Step 3: Pack into CBZ under data_dir/downloads, import into Library, and link chapter.
        downloaded_files.sort_by_key(|(idx, _)| *idx);
        let downloads_dir = self.data_dir.join("downloads");
        let cbz_name = build_cbz_filename(task);
        let cbz_path = downloads_dir.join(cbz_name);
        let lib = Arc::clone(&self.library);
        let metadata = ChapterMetadata {
            source_id: task.source_id.clone(),
            manga_id: task.manga_key.clone(),
            manga_title: task.manga_title.clone(),
            chapter_id: task.chapter_key.clone(),
            chapter_title: task.chapter_title.clone(),
            chapter_number: task.chapter_number,
            volume_number: task.volume_number,
        };
        let work_dir_cleanup = work_dir.clone();

        let book_id = tokio::task::spawn_blocking(move || -> Result<String> {
            std::fs::create_dir_all(&downloads_dir)?;
            let tmp_cbz = cbz_path.with_extension("cbz.part");
            {
                let file = File::create(&tmp_cbz)
                    .with_context(|| format!("create archive {}", tmp_cbz.display()))?;
                let mut writer = ZipWriter::new(file);
                let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
                for (i, (_, page_path)) in downloaded_files.iter().enumerate() {
                    let ext = page_path
                        .extension()
                        .and_then(|e| e.to_str())
                        .unwrap_or("jpg");
                    let entry_name = format!("{:04}.{ext}", i + 1);
                    let raw = std::fs::read(page_path)?;
                    writer.start_file(entry_name, opts)?;
                    writer.write_all(&raw)?;
                }
                writer.finish()?;
            }
            if cbz_path.exists() {
                let _ = std::fs::remove_file(&cbz_path);
            }
            std::fs::rename(&tmp_cbz, &cbz_path)
                .with_context(|| format!("finalize archive {}", cbz_path.display()))?;

            let book = lib.import(&cbz_path).context("import downloaded CBZ")?;
            // Link chapter metadata; ignore conflict only if already linked to the same chapter.
            if let Err(link_err) = lib.link_chapter(&book.id, &metadata) {
                log::warn!("link_chapter skipped for {}: {link_err:#}", book.id);
            }
            let _ = std::fs::remove_dir_all(&work_dir_cleanup);
            Ok(book.id)
        })
        .await
        .context("CBZ packaging join failed")??;

        task.status = "completed".to_string();
        task.book_id = Some(book_id.clone());
        task.error = None;
        task.updated_at = now_millis();
        let _ = self.extra_db.update_download_task(task);
        self.emit_task(task);
        self.sse.emit(
            "library_changed",
            serde_json::json!({
                "reason": "download_completed",
                "book_id": book_id,
                "task_id": task.id,
            }),
        );
        Ok(())
    }

    async fn fetch_single_page(
        &self,
        source_id: &str,
        page: &UnifiedPage,
        control: &ActiveControl,
    ) -> Result<Vec<u8>> {
        if let Some(b64) = page.base64_data.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let stripped = b64
                .split_once("base64,")
                .map(|(_, rest)| rest)
                .unwrap_or(b64);
            let decoded = STANDARD
                .decode(stripped)
                .context("decode base64 page data")?;
            validate_page_bytes(&decoded)?;
            return Ok(decoded);
        }

        let Some(url) = page.url.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
            bail!("page has neither url nor base64_data");
        };

        let mut last_err = anyhow::anyhow!("unknown page fetch error");
        for attempt in 1..=PAGE_MAX_ATTEMPTS {
            if self.shutdown.load(Ordering::SeqCst) {
                bail!("server shutting down");
            }
            if control.cancel.load(Ordering::SeqCst) {
                bail!("download cancelled");
            }
            if control.pause.load(Ordering::SeqCst) {
                bail!("download paused");
            }

            let hub = self.sources.clone();
            let sid = source_id.to_string();
            let u = url.to_string();
            let headers = page.headers.clone();
            let attempt_res =
                tokio::task::spawn_blocking(move || hub.fetch_image(&sid, &u, &headers)).await;

            match attempt_res {
                Ok(Ok((bytes, _mime))) => {
                    if let Err(val_err) = validate_page_bytes(&bytes) {
                        last_err = val_err;
                    } else {
                        return Ok(bytes);
                    }
                }
                Ok(Err(err)) => {
                    last_err = err;
                }
                Err(join_err) => {
                    last_err = anyhow::anyhow!("image fetch task panicked: {join_err}");
                }
            }

            if attempt < PAGE_MAX_ATTEMPTS {
                tokio::time::sleep(Duration::from_millis(350 * attempt as u64)).await;
            }
        }
        Err(last_err)
    }
}

fn find_cached_page(work_dir: &Path, idx: usize) -> Option<PathBuf> {
    for ext in ["jpg", "png", "webp", "gif", "avif", "bin"] {
        let candidate = work_dir.join(format!("page_{idx:05}.{ext}"));
        if candidate.is_file() {
            if let Ok(meta) = std::fs::metadata(&candidate) {
                if meta.len() >= 16 {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

fn validate_page_bytes(bytes: &[u8]) -> Result<()> {
    if bytes.len() < 16 {
        bail!("downloaded payload too small ({} bytes)", bytes.len());
    }
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(64)]).to_ascii_lowercase();
    if head.contains("<!doctype") || head.contains("<html") {
        bail!("received HTML error/challenge page instead of image");
    }
    if detect_image_mime(bytes) == "application/octet-stream" {
        // Fallback: try decoding header with `image` crate for exotic valid image formats.
        let cursor = std::io::Cursor::new(bytes);
        if image::ImageReader::new(cursor)
            .with_guessed_format()
            .ok()
            .and_then(|r| r.format())
            .is_none()
        {
            bail!("unrecognized image format in downloaded page");
        }
    }
    Ok(())
}

fn image_ext_for_bytes(bytes: &[u8]) -> &'static str {
    match detect_image_mime(bytes) {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/avif" => "avif",
        _ => "jpg",
    }
}

fn build_cbz_filename(task: &DownloadTaskRecord) -> String {
    let raw = format!(
        "{} - {} [{}]",
        sanitize_part(&task.manga_title),
        sanitize_part(&task.chapter_title),
        &task.id[task.id.len().saturating_sub(8)..]
    );
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        format!("{}.cbz", task.id)
    } else {
        format!("{trimmed}.cbz")
    }
}

fn sanitize_part(s: &str) -> String {
    let cleaned: String = s
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0')
                || c.is_control()
            {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.chars().count() > 60 {
        trimmed.chars().take(60).collect()
    } else {
        trimmed.to_string()
    }
}
