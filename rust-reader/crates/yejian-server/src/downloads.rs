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
//!   `yejian_core::Library`, persists an exact binding and emits SSE updates.

use std::collections::HashMap;
use std::fs::File;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use parking_lot::Mutex;
use serde::Deserialize;
use tokio::sync::Notify;
use tokio::task::JoinHandle;
use yejian_core::Library;
use yejian_sources::unified::{UnifiedPage, UnifiedSourceHub};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use crate::extra_db::{DownloadTaskRecord, ExtraDb, FollowedWorkRecord};
use crate::http_util::{detect_image_mime, now_millis};
use crate::sse::SseHub;

mod checkpoint;
use checkpoint::{DecodedPage, SavedPage};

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
    // Only changed under the active map lock.
    committing: bool,
}

impl ActiveControl {
    fn check(&self) -> Result<()> {
        if self.pause.load(Ordering::SeqCst) || self.cancel.load(Ordering::SeqCst) {
            bail!("下载已中断");
        }
        Ok(())
    }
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
    decoder: Arc<tokio::sync::Mutex<()>>,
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
            decoder: Arc::new(tokio::sync::Mutex::new(())),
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

        let _active = self.active.lock();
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
        let active = self.active.lock();
        let Some(mut task) = self.extra_db.get_download_task(task_id)? else {
            return Ok(None);
        };
        if matches!(action, "pause" | "cancel")
            && task.status == "downloading"
            && active.get(task_id).is_some_and(|ctl| ctl.committing)
        {
            bail!("本话已下载，正在入库");
        }
        match action {
            "pause" => {
                if let Some(ctl) = active.get(task_id) {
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
                if let Some(ctl) = active.get(task_id) {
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
        let active = self.active.lock();
        let Some(task) = self.extra_db.get_download_task(task_id)? else {
            return Ok(false);
        };
        if let Some(ctl) = active.get(task_id) {
            if ctl.committing && task.status == "downloading" {
                bail!("本话正在入库，请稍后再移除记录");
            }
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
            committing: false,
        };
        {
            // Serialize a claim with user actions, not with network or disk I/O.
            let mut active = self.active.lock();
            let Ok(Some(current)) = self.extra_db.get_download_task(&task.id) else {
                return;
            };
            if current.status != "queued" || self.shutdown.load(Ordering::SeqCst) {
                return;
            }
            task = current;
            task.status = "downloading".into();
            task.failed_pages = 0;
            task.error = None;
            task.updated_at = now_millis();
            if self.extra_db.update_download_task(&task).is_err() {
                return;
            }
            active.insert(task.id.clone(), control.clone());
            self.emit_task(&task);
        }

        let result = self.run_task_pipeline(&mut task, &control).await;
        let mut active = self.active.lock();
        active.remove(&task.id);
        if let Err(err) = result {
            // An explicit pause, cancel or immediate resume has already written
            // its own state. A late response must not replace it, even at exit.
            let Ok(Some(current)) = self.extra_db.get_download_task(&task.id) else {
                return;
            };
            if current.status != "downloading" {
                return;
            }
            task.priority = current.priority;
            if self.shutdown.load(Ordering::SeqCst) {
                task.status = "queued".into();
            } else {
                task.status = "failed".into();
                task.error = Some(format!("{err:#}"));
            }
            task.updated_at = now_millis();
            let _ = self.extra_db.update_download_task(&task);
            self.emit_task(&task);
        }
    }

    fn save_progress(&self, task: &mut DownloadTaskRecord, control: &ActiveControl) -> Result<()> {
        let _active = self.active.lock();
        if task.status != "completed" {
            control.check()?;
        }
        let current = self
            .extra_db
            .get_download_task(&task.id)?
            .filter(|t| t.status == "downloading")
            .context("下载状态已变化")?;
        task.priority = current.priority;
        task.updated_at = now_millis();
        self.extra_db.update_download_task(task)?;
        self.emit_task(task);
        Ok(())
    }

    async fn run_task_pipeline(
        &self,
        task: &mut DownloadTaskRecord,
        control: &ActiveControl,
    ) -> Result<()> {
        // Publish a fresh count only after checking the current manifest.
        // If it is unavailable, don't claim last run's bytes are verified.
        task.completed_pages = 0;
        // Step 1: Fetch chapter page manifest via blocking threadpool.
        let hub = self.sources.clone();
        let sid = task.source_id.clone();
        let mkey = task.manga_key.clone();
        let ckey = task.chapter_key.clone();
        let pages = tokio::task::spawn_blocking(move || hub.download_pages(&sid, &mkey, &ckey))
            .await
            .context("page manifest task join failed")??;

        if pages.is_empty() {
            bail!("章节未返回任何有效图片页");
        }

        let work_dir = self.work_dir_for(&task.id);
        control.check()?;
        std::fs::create_dir_all(&work_dir)
            .with_context(|| format!("create download work dir {}", work_dir.display()))?;

        let manifest_len = pages.len();
        task.failed_pages = 0;
        let mut first_page_error: Option<String> = None;
        // Validate receipts off the async runtime. Do not flash 0/N before
        // the recovered count is known, or keep using a changed page by index.
        let dir = work_dir.clone();
        let ctl = control.clone();
        let (mut downloaded_files, pending) = tokio::task::spawn_blocking(move || -> Result<_> {
            let mut ready = Vec::new();
            let mut pending = Vec::new();
            for (idx, (page, stamp)) in pages.into_iter().enumerate() {
                ctl.check()?;
                if let Some(saved) = SavedPage::load(&dir, idx, stamp) {
                    ready.push(saved);
                } else {
                    pending.push((idx, page, stamp));
                }
            }
            Ok((ready, pending))
        })
        .await
        .context("校验下载断点失败")??;
        task.completed_pages = downloaded_files.len();
        if task.total_pages > manifest_len {
            bail!(
                "页表从 {} 页缩短到 {} 页，已保留下载，请稍后重试",
                task.total_pages,
                manifest_len
            );
        }
        task.total_pages = manifest_len;
        self.save_progress(task, control)?;

        if !pending.is_empty() {
            use futures_util::stream::{self, StreamExt};
            const MAX_CONCURRENT_PAGES: usize = 4;
            let source_id = task.source_id.clone();
            let source_id = &source_id;
            let mut transfers = stream::iter(pending)
                .map(|(idx, page, stamp)| async move {
                    let result = self.fetch_single_page(source_id, &page, control).await;
                    (idx, stamp, result)
                })
                .buffer_unordered(MAX_CONCURRENT_PAGES);

            // A dropped stream can detach a network call, never a file
            // writer. An immediate resume cannot race a previous .part.
            while let Some((idx, stamp, result)) = transfers.next().await {
                control.check()?;
                let res = match result {
                    Ok(bytes) => {
                        let dir = work_dir.clone();
                        tokio::task::spawn_blocking(move || {
                            SavedPage::save(&dir, idx, stamp, &bytes)
                        })
                        .await
                        .context("保存下载页失败")?
                    }
                    Err(err) => Err(err),
                };
                match res {
                    Ok(saved) => {
                        downloaded_files.push(saved);
                        task.completed_pages += 1;
                    }
                    Err(err) => {
                        task.failed_pages += 1;
                        if first_page_error.is_none() {
                            first_page_error = Some(format!("第 {} 页失败: {err:#}", idx + 1));
                        }
                    }
                }
                self.save_progress(task, control)?;
            }
        }

        // Strict completeness guard: never fabricate completion when pages are missing.
        if task.failed_pages > 0 || downloaded_files.len() < task.total_pages {
            let reason = first_page_error.unwrap_or_else(|| "部分图片页缺失".to_string());
            bail!(
                "共 {} 页中有 {} 页下载失败（已完成 {} 页，可重试断点续传）：{}",
                task.total_pages,
                task.failed_pages
                    .max(task.total_pages.saturating_sub(downloaded_files.len())),
                downloaded_files.len(),
                reason
            );
        }

        // Step 3: Pack into CBZ under data_dir/downloads, import into Library, and link chapter.
        downloaded_files.sort_by_key(|page| page.index);
        let downloads_dir = self.data_dir.join("downloads");
        let cbz_name = build_cbz_filename(task);
        let cbz_path = downloads_dir.join(cbz_name);
        let lib = Arc::clone(&self.library);
        let metadata = crate::offline::metadata(task);
        let expected_pages = task.total_pages;
        let active = Arc::clone(&self.active);
        let task_id = task.id.clone();
        let ctl = control.clone();
        ctl.check()?;

        let book_id = tokio::task::spawn_blocking(move || -> Result<String> {
            std::fs::create_dir_all(&downloads_dir)?;
            let tmp_cbz = cbz_path.with_extension("cbz.part");
            {
                let file = File::create(&tmp_cbz)
                    .with_context(|| format!("create archive {}", tmp_cbz.display()))?;
                let mut writer = ZipWriter::new(file);
                let opts =
                    SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
                for (i, page) in downloaded_files.iter().enumerate() {
                    ctl.check()?;
                    let ext = page
                        .path
                        .extension()
                        .and_then(|e| e.to_str())
                        .unwrap_or("jpg");
                    let entry_name = format!("{:04}.{ext}", i + 1);
                    let raw = page.read()?;
                    writer.start_file(entry_name, opts)?;
                    writer.write_all(&raw)?;
                }
                writer.finish()?;
            }
            // Pause is available until the last page is packed. Only the
            // final publish and import are indivisible. Release the queue
            // lock before doing any library I/O.
            {
                let mut active = active.lock();
                ctl.check()?;
                active.get_mut(&task_id).context("下载已移除")?.committing = true;
            }
            // A prior attempt may already have imported its archive.
            let cbz_path = if cbz_path.exists() {
                downloads_dir.join(format!("retry-{:016x}.cbz", rand::random::<u64>()))
            } else {
                cbz_path
            };
            std::fs::rename(&tmp_cbz, &cbz_path)
                .with_context(|| format!("finalize archive {}", cbz_path.display()))?;

            let book = lib.import(&cbz_path).context("import downloaded CBZ")?;
            if book.page_count != expected_pages {
                bail!("入库页数与下载目录不一致，未标记完成");
            }
            lib.link_downloaded_chapter(&book.id, &metadata)
                .map_err(|_| anyhow::anyhow!("章节关联冲突，保留已有副本，请核对原卷"))?;
            Ok(book.id)
        })
        .await
        .context("CBZ packaging join failed")??;

        task.status = "completed".to_string();
        task.book_id = Some(book_id.clone());
        task.error = None;
        self.save_progress(task, control)?;
        let _ = std::fs::remove_dir_all(&work_dir);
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

    async fn verify_page(&self, bytes: Vec<u8>) -> Result<DecodedPage> {
        // Four transfers may overlap; only one full bitmap is decoded at a
        // time. Keep the permit even if a pause detaches the blocking job.
        let permit = self.decoder.clone().lock_owned().await;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            DecodedPage::new(bytes)
        })
        .await
        .context("下载页解码任务失败")?
    }

    async fn fetch_single_page(
        &self,
        source_id: &str,
        page: &UnifiedPage,
        control: &ActiveControl,
    ) -> Result<DecodedPage> {
        if let Some(b64) = page
            .base64_data
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let stripped = b64
                .split_once("base64,")
                .map(|(_, rest)| rest)
                .unwrap_or(b64);
            let decoded = STANDARD
                .decode(stripped)
                .context("decode base64 page data")?;
            return self.verify_page(decoded).await;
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
                tokio::task::spawn_blocking(move || hub.fetch_page_image(&sid, &u, &headers)).await;

            match attempt_res {
                Ok(Ok((bytes, _mime))) => match self.verify_page(bytes).await {
                    Ok(page) => return Ok(page),
                    Err(err) => last_err = err,
                },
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

fn validate_page_bytes(bytes: &[u8]) -> Result<()> {
    if bytes.len() < 16 {
        bail!("downloaded payload too small ({} bytes)", bytes.len());
    }
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(64)]).to_ascii_lowercase();
    if head.contains("<!doctype") || head.contains("<html") {
        bail!("received HTML error/challenge page instead of image");
    }
    // A successful HTTP status and a magic prefix do not prove that the
    // response finished. Reject cut-off transfers before sealing them.
    let mime = detect_image_mime(bytes);
    let truncated = match mime {
        "image/png" => !bytes
            .windows(12)
            .rev()
            .any(|part| part == b"\0\0\0\0IEND\xaeB\x60\x82"),
        "image/jpeg" => !bytes.windows(2).rev().any(|part| part == [0xff, 0xd9]),
        "image/webp" => {
            u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize > bytes.len() - 8
        }
        _ => false,
    };
    if truncated {
        bail!("图片传输不完整");
    }
    yejian_core::validate_page_image(bytes).context("本地书库无法解码此页")
}

fn image_ext_for_bytes(bytes: &[u8]) -> &'static str {
    match detect_image_mime(bytes) {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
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
