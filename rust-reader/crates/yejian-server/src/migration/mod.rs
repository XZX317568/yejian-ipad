//! Import the library portion of Android backups. Never restore app settings,
//! install extensions or send exported data to a remote API.
mod aidoku;
mod komikku;
mod metadata;
/// Reuse the exact import filter when projecting a stored cover for display.
pub(crate) fn public_cover(raw: &str) -> String { metadata::cover(raw) }
mod store;
mod venera;

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::path::Path;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, ensure};
use bytes::Bytes;
use flate2::bufread::GzDecoder;
use http::{Method, Request, Response, StatusCode};
use hyper::body::Incoming;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::sync::atomic::Ordering;

use crate::http_util::{ServerBody, error_response, ok_json, read_body_limited, read_json_body};
use crate::state::AppState;

const MAX_FILE: usize = 128 * 1024 * 1024;
const PROTO_LIMIT: u64 = 64 * 1024 * 1024;
const PREVIEW_TTL: Duration = Duration::from_secs(15 * 60);
const MAX_STAGED: usize = 160 * 1024 * 1024;
const MAX_FILES: usize = 4;
const MAX_RECEIPTS: usize = 32;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Entry {
    title: String,
    key: String,
    source: String,
    source_id: String,
    url: String,
    cover: String,
    viewer: String,
    authors: Vec<String>,
    categories: Vec<String>,
    favorite: bool,
    chapters: Vec<Chapter>,
    updated_ms: i64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Chapter {
    key: String,
    title: String,
    number: Option<f64>,
    volume: Option<f64>,
    page: usize,
    total: usize,
    read: bool,
    bookmarked: bool,
    updated_ms: i64,
    // Import-only evidence. Device requests cannot assert backup provenance.
    #[serde(skip)]
    visited: bool,
}

struct Preview {
    format: &'static str,
    books: Vec<Entry>,
    hints: metadata::Hints,
    bytes: usize,
    created: Instant,
    digest: [u8; 32],
}

impl Preview {
    fn summary(&self, id: &str) -> Value {
        let examples: Vec<_> = self.books.iter().take(4).map(|e| e.title.chars().take(120).collect::<String>()).collect();
        json!({"id":id,"format":self.format,"works":self.books.len(),
            "favorites":self.books.iter().filter(|e| e.favorite).count(),
            "chapters": self.books.iter().map(|e| e.chapters.len()).sum::<usize>(),
            "source_count":self.books.iter().map(|e| &e.source_id).filter(|s| !s.is_empty()).collect::<HashSet<_>>().len(),
            "cover_count":self.books.iter().filter(|e| !e.cover.is_empty()).count(),
            "viewer_count":self.books.iter().filter(|e| !e.viewer.is_empty()).count(),
            "repo_hints":self.hints.repos, "viewer_hint":self.hints.viewer,
            "examples":examples})
    }
}

struct Receipt {
    ids: Vec<String>,
    result: Value,
    created: Instant,
}

#[derive(Default)]
struct Tickets {
    previews: HashMap<String, Preview>,
    receipts: VecDeque<Receipt>,
}

impl Tickets {
    fn expire(&mut self) {
        self.previews.retain(|_, entry| entry.created.elapsed() < PREVIEW_TTL);
        self.receipts.retain(|entry| entry.created.elapsed() < PREVIEW_TTL);
    }
}

#[derive(Default)]
pub(crate) struct Importer {
    // Server-local tickets. Completed batches keep only their IDs and counts.
    tickets: Mutex<Tickets>,
    upload: tokio::sync::Mutex<()>,
}

// The first tag of a raw .tachibk can be 0x0a; only treat whitespace
// followed by a JSON object as the old Aidoku dialect, not as a general file type.
fn aidoku_payload(bytes: &[u8]) -> bool {
    bytes.starts_with(b"bplist00") || bytes.trim_ascii_start().strip_prefix(b"{")
        .is_some_and(|tail| tail.trim_ascii_start().starts_with(b"\""))
}

fn parse(bytes: &[u8], dir: &Path, hints: &mut metadata::Hints) -> Result<(&'static str, Vec<Entry>)> {
    ensure!(!bytes.is_empty() && bytes.len() <= MAX_FILE, "invalid size");
    if bytes.starts_with(b"PK\x03\x04") {
        let scratch = tempfile::Builder::new().prefix("shelf-import-").tempdir_in(dir)?;
        return Ok(("VeneraNext", venera::parse_with_hints(bytes, scratch.path(), hints)?));
    }
    if aidoku_payload(bytes) {
        ensure!(bytes.len() <= PROTO_LIMIT as usize, "Aidoku backup exceeds the size limit");
        return Ok(("Aidoku", aidoku::parse(bytes)?));
    }
    // Mihon v0.21.3 and Komikku share this protobuf layout. Keep the
    // established internal family name so old bindings remain stable.
    let books = if bytes.starts_with(&[0x1f, 0x8b]) {
        let mut decoded = Vec::new();
        let mut gzip = GzDecoder::new(bytes);
        gzip.by_ref().take(PROTO_LIMIT + 1).read_to_end(&mut decoded)?;
        ensure!(decoded.len() <= PROTO_LIMIT as usize && gzip.into_inner().is_empty(), "invalid gzip size or tail");
        komikku::parse_with_hints(&decoded, hints)?
    } else {
        komikku::parse_with_hints(bytes, hints)?
    };
    Ok(("Komikku", books))
}

fn estimate(books: &[Entry]) -> usize {
    books.iter().map(|b| {
        size_of::<Entry>() + b.title.capacity() + b.key.capacity() + b.source.capacity()
            + b.source_id.capacity() + b.url.capacity() + b.cover.capacity() + b.viewer.capacity()
            + (b.categories.capacity()+b.authors.capacity()) * size_of::<String>()
            + b.categories.iter().chain(&b.authors).map(String::capacity).sum::<usize>()
            + b.chapters.capacity()*size_of::<Chapter>()
            + b.chapters.iter().map(|c| c.title.capacity()+c.key.capacity()).sum::<usize>()
    }).sum()
}

impl Importer {
    pub(crate) fn expire(&self) {
        if let Some(mut tickets) = self.tickets.try_lock() {
            tickets.expire();
        }
    }

    fn preview(&self, dir: &Path, bytes: Bytes) -> Result<Value> {
        let digest: [u8; 32] = Sha256::digest(&bytes).into();
        {
            let mut tickets = self.tickets.lock();
            tickets.expire();
            if let Some((id, item)) = tickets.previews.iter_mut().find(|(_,p)| p.digest == digest) {
                item.created = Instant::now();
                return Ok(item.summary(id));
            }
        }
        let mut hints = metadata::Hints::default();
        let (format, books) = parse(&bytes, dir, &mut hints)?;
        drop(bytes);
        ensure!(!books.is_empty() && books.iter().all(|b| !b.title.trim().is_empty() && !b.key.trim().is_empty()), "empty or invalid library");
        let size = estimate(&books) + hints.repos.iter().map(String::capacity).sum::<usize>();
        ensure!(size <= MAX_STAGED, "oversize preview");
        let item = Preview { format, books, hints, bytes:size, created:Instant::now(), digest };
        let id = hex::encode(rand::random::<[u8; 16]>());
        let summary = item.summary(&id);
        let mut tickets = self.tickets.lock();
        let pending = &mut tickets.previews;
        while pending.len() >= MAX_FILES || pending.values().map(|p| p.bytes).sum::<usize>() + size > MAX_STAGED {
            let first = pending.iter().min_by_key(|(_,p)| p.created).map(|(id,_)|id.clone()).context("oversize preview")?;
            pending.remove(&first);
        }
        pending.insert(id, item);
        Ok(summary)
    }

    fn commit(&self, dir: &Path, ids: &[String]) -> Result<Value> {
        self.apply(dir, ids, false)
    }

    fn apply(&self, dir: &Path, ids: &[String], preview_only: bool) -> Result<Value> {
        ensure!((1..=MAX_FILES).contains(&ids.len()), "invalid batch");
        let mut batch = ids.to_vec();
        batch.sort_unstable();
        ensure!(batch.windows(2).all(|pair| pair[0] != pair[1]), "invalid batch");
        let mut tickets = self.tickets.lock();
        tickets.expire();
        if let Some(receipt) = tickets.receipts.iter().find(|entry| entry.ids == batch) {
            return Ok(if preview_only {
                json!({"committed": receipt.result})
            } else {
                receipt.result.clone()
            });
        }
        // Validate the complete set before opening the write transaction.
        let inputs = ids.iter().map(|id| {
            let p = tickets.previews.get(id).context("preview expired")?;
            Ok((p.format, p.books.as_slice()))
        }).collect::<Result<Vec<_>>>()?;
        if preview_only {
            return store::forecast(dir, &inputs);
        }
        let summary = store::merge(dir, &inputs)?;
        // Publish only after SQLite commits, while rechecks and replays are still locked out.
        for id in ids { tickets.previews.remove(id); }
        tickets.receipts.push_back(Receipt { ids: batch, result: summary.clone(), created: Instant::now() });
        if tickets.receipts.len() > MAX_RECEIPTS {
            tickets.receipts.pop_front();
        }
        Ok(summary)
    }
}

#[derive(Deserialize)]
struct Commit { ids: Vec<String> }
#[derive(Deserialize)]
struct Progress {
    chapter: Chapter,
    source_id: String,
    manga_key: String,
    #[serde(default)]
    keep_position: bool,
}

async fn run(f: impl FnOnce() -> Result<Value> + Send + 'static, failure: &'static str) -> Response<ServerBody> {
    match tokio::task::spawn_blocking(f).await {
        Ok(Ok(data)) => ok_json(&data),
        // Don't reflect archive contents, paths, DB queries or parser errors back into the UI.
        _ => error_response(StatusCode::UNPROCESSABLE_ENTITY, "migration_failed", failure),
    }
}

pub(crate) async fn handle(state: Arc<AppState>, method: Method, segments: &[&str], req: Request<Incoming>) -> Response<ServerBody> {
    match (method,segments) {
        (Method::GET, ["updates"]) => store::watch::list(state).await,
        (method, ["library", id, "watch", rest @ ..]) => {
            store::watch::handle(state, id.to_string(), method, rest, req).await
        }
        (Method::POST,["preview"]) => {
            let Ok(_permit) = state.migrations.upload.try_lock() else {
                return error_response(StatusCode::CONFLICT, "migration_busy", "另一份备份正在解析，请稍后重试");
            };
            let data = match read_body_limited(req,MAX_FILE).await {
                Ok(data) => data,
                Err(e) => return e,
            };
            if data.starts_with(b"PK\x03\x04") && data.len() > 96 * 1024 * 1024 {
                return error_response(StatusCode::PAYLOAD_TOO_LARGE,"migration_archive_size","VeneraNext 备份超过 96 MiB，请导出不含下载内容的备份。");
            }
            let failure = if data.starts_with(b"PK\x03\x04") {
                "无法读取 VeneraNext 书架。请选取未加密的完整 .venera 备份，确认包含收藏或历史数据库，且单个数据库不超过 32 MiB。"
            } else if aidoku_payload(&data) {
                "无法读取 Aidoku 备份。请选择包含作品信息的原始 .aib 或旧版 JSON，文件须在 64 MiB 内。"
            } else if data.starts_with(&[0x1f,0x8b]) {
                "无法读取 Mihon / Komikku 备份。请选含漫画的 .tachibk 或 .proto.gz 文件，解压后须在 64 MiB 内。"
            } else {
                "未识别到可迁入的数据。请选择 Aidoku、Mihon、Komikku 或 VeneraNext 的原始备份。"
            };
            let guard = state.clone();
            run(move || guard.migrations.preview(&guard.data_dir, data),failure).await
        }
        (Method::POST,["forecast"]) => {
            let body = match read_json_body::<Commit>(req).await { Ok(v) => v, Err(e) => return e };
            run(move || state.migrations.apply(&state.data_dir,&body.ids,true),
                "未能核对这批备份。预览或合并结果可能已过期，请重选文件或分批导入。").await
        }
        (Method::POST,["commit"]) => {
            let body = match read_json_body::<Commit>(req).await { Ok(v) => v, Err(e) => return e };
            run(move || state.migrations.commit(&state.data_dir,&body.ids),
              "未能确认合并结果。请重新核对，或重选备份并检查存储空间。").await
        }
        (Method::GET,["overview"]) => run(move || store::overview(&state.data_dir),"无法读取迁入书架摘要").await,
        (Method::GET,["library"]) => run(move || store::list(&state.data_dir),"无法读取迁入书架").await,
        (Method::GET,["library",id]) => {
            let id = id.to_string();
            run(move || store::get(&state.data_dir,&id),"未找到这部迁入作品").await
        }
        (Method::POST,["library",id,"progress"]) => {
            if state.incognito.load(Ordering::Acquire) { return ok_json(&json!({"ok":true,"skipped":true})); }
            let id = id.to_string();
            let body = match read_json_body::<Progress>(req).await { Ok(v) => v, Err(e) => return e };
            run(move || {
                ensure!(body.source_id.len() <= 1024 && body.manga_key.len() <= 16384 && body.chapter.title.len() <= 16384 && body.chapter.key.len() <= 16384, "oversize locator");
                ensure!(body.chapter.total == 0 || body.chapter.page < body.chapter.total, "invalid page");
                store::progress(&state.data_dir, &id, &body.chapter, &body.source_id, &body.manga_key, body.keep_position)?;
                Ok(json!({"ok":true}))
            },"无法保存迁入作品的续读位置").await
        }
        _ => error_response(StatusCode::NOT_FOUND,"migration_not_found","无此迁入操作"),
    }
}

#[cfg(test)]
mod tests;
