//! Ecosystem 2: Mihon / Tachiyomi integration via Suwayomi-Server.
//!
//! Prioritizes the Suwayomi GraphQL API (`/api/graphql`) and automatically
//! degrades to classic Tachidesk/Suwayomi REST v1 (`/api/v1/...`) when GraphQL
//! is unavailable or unsupported. Supports `none`, `basic`, and `bearer`
//! authentication, image streaming proxy, and structured `SourceDiagnosis`
//! error mapping.

mod filters;
mod library;
mod pages;
pub use library::{LibraryEntry, LibraryPage, LibraryPosition};

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use anyhow::Result;
use base64::Engine as _;
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use serde_json::{Value, json};

use crate::http::{NetRequestData, NetResponseData};

use super::models::{
    SourceDiagnosis, SourceEcosystem, SourceHealthState, SuwayomiExtensionInfo,
    SuwayomiServerConfig, UnifiedChapter, UnifiedFilterSpec, UnifiedListing, UnifiedManga,
    UnifiedMangaPage, UnifiedPage, UnifiedSourceInfo, normalize_status,
};
use super::shared_http;

const DEFAULT_TIMEOUT_MS: u64 = 20_000;

/// A mismatched reply must not be handled like temporary missing metadata.
#[derive(Debug)]
pub struct MangaIdentityMismatch;

impl std::fmt::Display for MangaIdentityMismatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("来源返回的作品与所选作品不符")
    }
}

impl std::error::Error for MangaIdentityMismatch {}

/// Client for a single Suwayomi-Server instance.
#[derive(Debug, Clone)]
pub struct SuwayomiClient {
    config: SuwayomiServerConfig,
    base_url: String,
    prefer_rest: Arc<AtomicBool>,
    graphql_seen: Arc<AtomicBool>,
    no_latest: Arc<parking_lot::RwLock<Vec<String>>>,
}

enum GraphqlOutcome {
    Data(Value),
    FallbackRest,
}

impl SuwayomiClient {
    pub fn new(config: SuwayomiServerConfig) -> Result<Self> {
        let base_url = normalize_base_url(&config.base_url)?;
        Ok(Self {
            config,
            base_url,
            prefer_rest: Arc::new(AtomicBool::new(false)),
            graphql_seen: Arc::new(AtomicBool::new(false)),
            no_latest: Default::default(),
        })
    }

    pub fn config(&self) -> &SuwayomiServerConfig {
        &self.config
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn server_id(&self) -> &str {
        &self.config.id
    }

    /// Probes server connectivity and protocol support (GraphQL vs REST).
    pub fn test_connection(&self) -> Result<Value> {
        let started = Instant::now();
        let query = r#"query AboutServer { aboutServer { name version revision buildType } }"#;

        if !self.prefer_rest.load(Ordering::Relaxed) {
            match self.graphql_request(query, json!({}))? {
                GraphqlOutcome::Data(data) => {
                    if let Some(about) = data.get("aboutServer").filter(|v| v.is_object()) {
                        return Ok(json!({
                            "ok": true,
                            "protocol": "graphql",
                            "server_id": self.config.id,
                            "name": about.get("name").and_then(Value::as_str).unwrap_or("Suwayomi"),
                            "version": about.get("version").and_then(Value::as_str).unwrap_or(""),
                            "revision": about.get("revision").and_then(Value::as_str).unwrap_or(""),
                            "build_type": about.get("buildType").and_then(Value::as_str).unwrap_or(""),
                            "latency_ms": started.elapsed().as_millis() as u64,
                        }));
                    }
                }
                GraphqlOutcome::FallbackRest => {}
            }
        }

        let about = self.rest_get_json("/api/v1/settings/about")?;
        Ok(json!({
            "ok": true,
            "protocol": "rest",
            "server_id": self.config.id,
            "name": about.get("name").and_then(Value::as_str).unwrap_or("Suwayomi"),
            "version": about.get("version").and_then(Value::as_str).unwrap_or(""),
            "revision": about.get("revision").and_then(Value::as_str).unwrap_or(""),
            "build_type": about.get("buildType").and_then(Value::as_str).unwrap_or(""),
            "latency_ms": started.elapsed().as_millis() as u64,
        }))
    }

    /// Lists all sources installed on this Suwayomi server.
    pub fn list_sources(&self) -> Result<Vec<UnifiedSourceInfo>> {
        let query = r#"query Sources {
            sources {
                nodes { id name lang iconUrl isNsfw supportsLatest baseUrl }
            }
        }"#;

        if !self.prefer_rest.load(Ordering::Relaxed) {
            let mut response = self.graphql_request(query, json!({}))?;
            if matches!(response, GraphqlOutcome::FallbackRest)
                && !self.prefer_rest.load(Ordering::Relaxed)
            {
                // Older servers may not expose the upstream URL. Keep their
                // original GraphQL API before falling back to REST.
                response = self.graphql_request(&query.replace(" baseUrl", ""), json!({}))?;
            }
            match response {
                GraphqlOutcome::Data(data) => {
                    let nodes = data
                        .get("sources")
                        .and_then(|s| s.get("nodes").or(Some(s)))
                        .and_then(Value::as_array);
                    if let Some(nodes) = nodes {
                        return self.source_inventory(nodes);
                    }
                    return Err(SourceDiagnosis::broken("Suwayomi 没有返回来源清单").into());
                }
                GraphqlOutcome::FallbackRest => {}
            }
        }

        let val = self.rest_get_json("/api/v1/source/list")?;
        let arr = val.as_array().ok_or_else(|| {
            anyhow::Error::new(SourceDiagnosis::broken(
                "Suwayomi /api/v1/source/list did not return a JSON array",
            ))
        })?;
        self.source_inventory(arr)
    }

    fn source_inventory(&self, entries: &[Value]) -> Result<Vec<UnifiedSourceInfo>> {
        let mut seen = std::collections::HashSet::new();
        let mut unavailable = vec![];
        let mut sources = Vec::with_capacity(entries.len());
        for entry in entries {
            let source = self
                .parse_source_info(entry)
                .filter(|source| seen.insert(source.id.clone()))
                .ok_or_else(|| SourceDiagnosis::broken("Suwayomi 来源清单缺少标识或含有重复项"))?;
            if entry["supportsLatest"] == false {
                unavailable.push(source.id.clone());
            }
            sources.push(source);
        }
        self.set_no_latest(unavailable);
        Ok(sources)
    }

    pub(super) fn set_no_latest(&self, ids: Vec<String>) {
        *self.no_latest.write() = ids;
    }

    pub(super) fn no_latest(&self) -> Vec<String> {
        self.no_latest.read().clone()
    }

    pub fn get_listings(&self, raw_source_id: &str) -> Result<Vec<UnifiedListing>> {
        let mut out = vec![UnifiedListing {
            id: "popular".into(),
            name: "热门".into(),
        }];
        let key = format!("mihon:{}:{}", self.config.id, raw_source_id);
        if !self.no_latest.read().contains(&key) {
            out.push(UnifiedListing {
                id: "latest".into(),
                name: "最新".into(),
            });
        }
        Ok(out)
    }

    /// Fetches dynamic filter definitions for one Suwayomi source.
    pub fn get_filters(&self, raw_source_id: &str) -> Result<Vec<UnifiedFilterSpec>> {
        self.filter_sheet(raw_source_id)
            .map(|(legacy, _, _)| legacy)
    }

    pub(super) fn filter_sheet(
        &self,
        raw_source_id: &str,
    ) -> Result<(Vec<UnifiedFilterSpec>, Option<Vec<Value>>, bool)> {
        let controls = |items: &[Value]| {
            (
                parse_suwayomi_filters(items),
                Some(super::controls::suwayomi_controls(items)),
                false,
            )
        };
        if !self.prefer_rest.load(Ordering::Relaxed)
            && let GraphqlOutcome::Data(data) =
                self.graphql_request(&filters::filter_query(), json!({ "id": raw_source_id }))?
        {
            let rows = data["source"]["filters"]
                .as_array()
                .ok_or_else(|| SourceDiagnosis::broken("来源没有返回有效的筛选列表"))?;
            return Ok(controls(rows));
        }
        let encoded = utf8_percent_encode(raw_source_id, NON_ALPHANUMERIC);
        let path = format!("/api/v1/source/{encoded}/filters");
        match self.rest_get_json(&path) {
            Ok(Value::Array(items)) => Ok(controls(&items)),
            Ok(_) => Err(SourceDiagnosis::broken("旧版服务的筛选列表格式错误").into()),
            Err(err)
                if err
                    .downcast_ref::<SourceDiagnosis>()
                    .is_some_and(|d| d.kind == "not_found") =>
            {
                Ok(controls(&[]))
            }
            Err(err) => Err(err),
        }
    }

    /// Browses popular/latest listings or executes search on one Suwayomi source.
    pub fn browse(
        &self,
        full_source_id: &str,
        raw_source_id: &str,
        query_text: Option<&str>,
        listing_id: Option<&str>,
        filters: &Value,
        page: u32,
    ) -> Result<UnifiedMangaPage> {
        let page = page.max(1);
        let trimmed_query = query_text.map(str::trim).filter(|q| !q.is_empty());
        let choices = filters.as_array().filter(|items| !items.is_empty());
        if filters.as_object().is_some_and(|m| !m.is_empty()) {
            return Err(SourceDiagnosis::broken("筛选格式不正确，请刷新书源后重试").into());
        }
        let mode = if trimmed_query.is_some() || choices.is_some() {
            "SEARCH"
        } else if listing_id.is_some_and(|l| l.eq_ignore_ascii_case("latest")) {
            "LATEST"
        } else {
            "POPULAR"
        };

        let gql = r#"mutation FetchSourceManga($input: FetchSourceMangaInput!) {
            fetchSourceManga(input: $input) {
                hasNextPage
                mangas {
                    id
                    title
                    thumbnailUrl
                    url
                    author
                    artist
                    description
                    genre
                    status
                }
            }
        }"#;

        let mut input = serde_json::Map::new();
        input.insert("source".into(), Value::String(raw_source_id.to_string()));
        input.insert("type".into(), Value::String(mode.into()));
        input.insert("page".into(), json!(page));
        if let Some(q) = trimmed_query {
            input.insert("query".into(), Value::String(q.to_string()));
        }
        if let Some(filter_arr) = filters.as_array()
            && !filter_arr.is_empty()
        {
            input.insert("filters".into(), Value::Array(filter_arr.clone()));
        }

        if !self.prefer_rest.load(Ordering::Relaxed) {
            match self.graphql_request(gql, json!({ "input": Value::Object(input) }))? {
                GraphqlOutcome::Data(data) => {
                    let payload = &data["fetchSourceManga"];
                    if !payload["mangas"].is_array() && !payload["mangaList"].is_array() {
                        return Err(SourceDiagnosis::broken("服务未返回有效的检索结果").into());
                    }
                    return self.parse_manga_page(full_source_id, payload);
                }
                GraphqlOutcome::FallbackRest => {}
            }
        }

        let encoded_src = utf8_percent_encode(raw_source_id, NON_ALPHANUMERIC);
        if let Some(changes) = choices {
            let path = format!("/api/v1/source/{encoded_src}/quick-search?pageNum={page}");
            let changes = changes
                .iter()
                .map(filters::rest_change)
                .collect::<Result<Vec<_>>>()?;
            let body = serde_json::to_vec(
                &json!({"searchTerm": trimmed_query.unwrap_or_default(), "filter":changes}),
            )?;
            let url = format!("{}{}", self.base_url, path);
            let resp = self.send_request(
                "POST",
                &url,
                vec![("Content-Type".into(), "application/json".into())],
                Some(body),
                true,
                DEFAULT_TIMEOUT_MS,
            )?;
            check_http_response(&url, &resp)?;
            let payload: Value = serde_json::from_slice(&resp.body)?;
            if !payload["mangaList"].is_array() && !payload["mangas"].is_array() {
                return Err(SourceDiagnosis::broken("旧版服务未返回筛选结果").into());
            }
            return self.parse_manga_page(full_source_id, &payload);
        }
        let path = match mode {
            "SEARCH" => {
                let q = utf8_percent_encode(trimmed_query.unwrap_or_default(), NON_ALPHANUMERIC);
                format!("/api/v1/source/{encoded_src}/search?searchTerm={q}&pageNum={page}")
            }
            "LATEST" => format!("/api/v1/source/{encoded_src}/latest/{page}"),
            _ => format!("/api/v1/source/{encoded_src}/popular/{page}"),
        };
        let val = self.rest_get_json(&path)?;
        self.parse_manga_page(full_source_id, &val)
    }

    /// Fetches full manga metadata for a Suwayomi manga ID.
    pub fn get_manga_details(&self, full_source_id: &str, manga_key: &str) -> Result<UnifiedManga> {
        let gql = r#"mutation FetchManga($input: FetchMangaInput!) {
            fetchManga(input: $input) {
                manga {
                    id
                    title
                    thumbnailUrl
                    url
                    author
                    artist
                    description
                    genre
                    status
                }
            }
        }"#;
        let id_val = parse_id_value(manga_key);

        if !self.prefer_rest.load(Ordering::Relaxed) {
            match self.graphql_request(gql, json!({ "input": { "id": id_val } }))? {
                GraphqlOutcome::Data(data) => {
                    if let Some(manga_obj) = data
                        .get("fetchManga")
                        .and_then(|v| v.get("manga"))
                        .or_else(|| data.get("manga"))
                        .filter(|v| v.is_object())
                    {
                        return self.checked_details(full_source_id, manga_key, manga_obj);
                    }
                }
                GraphqlOutcome::FallbackRest => {}
            }
        }

        let encoded = utf8_percent_encode(manga_key, NON_ALPHANUMERIC);
        let path = format!("/api/v1/manga/{encoded}/?onlineFetch=true");
        let val = self.rest_get_json(&path)?;
        self.checked_details(full_source_id, manga_key, &val)
    }

    fn checked_details(&self, source: &str, key: &str, item: &Value) -> Result<UnifiedManga> {
        let manga = self.parse_manga(source, item);
        let foreign = item.get("sourceId").and_then(value_to_string).is_some_and(|id| {
            source != format!("mihon:{}:{id}", self.server_id())
        });
        if key.trim().is_empty() || manga.key != key || foreign {
            return Err(MangaIdentityMismatch.into());
        }
        Ok(manga)
    }

    /// Fetches chapter list for a Suwayomi manga ID.
    pub fn get_chapters(&self, manga_key: &str) -> Result<Vec<UnifiedChapter>> {
        let gql = r#"mutation FetchChapters($input: FetchChaptersInput!) {
            fetchChapters(input: $input) {
                chapters {
                    id
                    name
                    chapterNumber
                    uploadDate
                    scanlator
                    url
                }
            }
        }"#;
        let id_val = parse_id_value(manga_key);

        if !self.prefer_rest.load(Ordering::Relaxed) {
            match self.graphql_request(gql, json!({ "input": { "mangaId": id_val } }))? {
                GraphqlOutcome::Data(data) => {
                    if let Some(arr) = data
                        .get("fetchChapters")
                        .and_then(|v| v.get("chapters"))
                        .or_else(|| data.get("chapters").and_then(|c| c.get("nodes")))
                        .and_then(Value::as_array)
                    {
                        return self.chapter_inventory(manga_key, arr, true);
                    }
                    return Err(SourceDiagnosis::broken("Suwayomi 未返回章节列表").into());
                }
                GraphqlOutcome::FallbackRest => {}
            }
        }

        let encoded = utf8_percent_encode(manga_key, NON_ALPHANUMERIC);
        if !self.prefer_rest.load(Ordering::Relaxed) {
            return Err(SourceDiagnosis::broken("服务不支持按章节标识读取目录").into());
        }
        let path = format!("/api/v1/manga/{encoded}/chapters?onlineFetch=true");
        let val = self.rest_get_json(&path)?;
        let arr = val.as_array().ok_or_else(|| {
            anyhow::Error::new(SourceDiagnosis::broken(
                "Suwayomi chapters endpoint did not return a JSON array",
            ))
        })?;
        self.chapter_inventory(manga_key, arr, false)
    }

    fn chapter_inventory(
        &self,
        manga_key: &str,
        entries: &[Value],
        graphql: bool,
    ) -> Result<Vec<UnifiedChapter>> {
        let mut seen = std::collections::HashSet::new();
        entries
            .iter()
            .map(|entry| {
                if entry.get("mangaId").and_then(value_to_string).is_some_and(|id| id != manga_key) {
                    return Err(SourceDiagnosis::broken("章节不属于所选作品").into());
                }
                let chapter = self.parse_chapter(entry, graphql);
                if chapter.key.trim().is_empty()
                    || (graphql && entry.get("id").and_then(value_to_string).is_none())
                    || !seen.insert(chapter.key.clone())
                {
                    return Err(SourceDiagnosis::broken("Suwayomi 章节缺少标识或含有重复项").into());
                }
                Ok(chapter)
            })
            .collect()
    }

    /// Fetches page image URLs for one chapter.
    pub fn get_pages(&self, manga_key: &str, chapter_key: &str) -> Result<Vec<UnifiedPage>> {
        let gql = r#"mutation FetchChapterPages($input: FetchChapterPagesInput!) {
            fetchChapterPages(input: $input) {
                chapter { id mangaId pageCount }
                pages
            }
        }"#;
        let chap_id_val = parse_id_value(chapter_key);

        if !self.prefer_rest.load(Ordering::Relaxed) {
            let input = json!({ "input": { "chapterId": chap_id_val } });
            let mut reply = self.graphql_request(gql, input.clone())?;
            let compatibility = matches!(reply, GraphqlOutcome::FallbackRest)
                && !self.prefer_rest.load(Ordering::Relaxed);
            if compatibility {
                reply = self
                    .graphql_request(&gql.replace("chapter { id mangaId pageCount }", ""), input)?;
            }
            match reply {
                GraphqlOutcome::Data(data) => {
                    let result = &data["fetchChapterPages"];
                    if !compatibility && !result["chapter"].is_object() {
                        return Err(SourceDiagnosis::broken("服务未确认页表所属章节").into());
                    }
                    if let Some(ch) = result.get("chapter") {
                        let id = ch.get("id").and_then(value_to_string);
                        let manga = ch.get("mangaId").and_then(value_to_string);
                        if id.as_deref() != Some(chapter_key)
                            || manga.as_deref() != Some(manga_key)
                            || ch["pageCount"].as_u64()
                                != result["pages"].as_array().map(|a| a.len() as u64)
                        {
                            return Err(
                                SourceDiagnosis::broken("返回的章节与作品或页数不符").into()
                            );
                        }
                    }
                    let arr = result["pages"]
                        .as_array()
                        .ok_or_else(|| SourceDiagnosis::broken("服务未返回有效的页表"))?;
                    return pages::validate(self.pages_from_urls(arr)?, manga_key, None);
                }
                GraphqlOutcome::FallbackRest => {}
            }
        }

        // A GraphQL id is not a REST chapter index. Refuse a partial protocol
        // switch instead of requesting a different chapter by coincidence.
        if !self.prefer_rest.load(Ordering::Relaxed) {
            return Err(
                SourceDiagnosis::broken("该服务不支持按章节标识取页，请刷新来源目录").into(),
            );
        }
        let enc_manga = utf8_percent_encode(manga_key, NON_ALPHANUMERIC);
        let enc_chap = utf8_percent_encode(chapter_key, NON_ALPHANUMERIC);
        let path = format!("/api/v1/manga/{enc_manga}/chapter/{enc_chap}");
        let val = self.rest_get_json(&path)?;

        if let Some(arr) = val.get("pages").and_then(Value::as_array) {
            if val["pageCount"]
                .as_u64()
                .is_some_and(|n| n != arr.len() as u64)
            {
                return Err(SourceDiagnosis::broken("旧版服务的页数与页表不一致").into());
            }
            return pages::validate(self.pages_from_urls(arr)?, manga_key, Some(chapter_key));
        }

        let page_count = val.get("pageCount").and_then(Value::as_u64).unwrap_or(0) as usize;
        if !(1..=100_000).contains(&page_count) {
            return Err(SourceDiagnosis::broken("无效的章节页数").into());
        }
        let mut pages = Vec::with_capacity(page_count);
        for idx in 0..page_count {
            let page_url = format!(
                "{}/api/v1/manga/{enc_manga}/chapter/{enc_chap}/page/{idx}",
                self.base_url
            );
            pages.push(UnifiedPage {
                index: idx,
                url: Some(page_url),
                base64_data: None,
                headers: BTreeMap::new(),
            });
        }
        Ok(pages)
    }

    /// Lists available and installed Mihon/Tachiyomi extensions from Suwayomi.
    pub fn list_extensions(&self) -> Result<Vec<SuwayomiExtensionInfo>> {
        let gql = r#"query Extensions {
            extensions {
                nodes {
                    pkgName
                    name
                    lang
                    versionName
                    versionCode
                    iconUrl
                    isInstalled
                    hasUpdate
                    isObsolete
                    isNsfw
                }
            }
        }"#;

        if !self.prefer_rest.load(Ordering::Relaxed) {
            match self.graphql_request(gql, json!({}))? {
                GraphqlOutcome::Data(data) => {
                    if let Some(arr) = data
                        .get("extensions")
                        .and_then(|e| e.get("nodes").or(Some(e)))
                        .and_then(Value::as_array)
                    {
                        return Ok(arr
                            .iter()
                            .filter_map(|item| self.parse_extension(item))
                            .collect());
                    }
                }
                GraphqlOutcome::FallbackRest => {}
            }
        }

        let val = self.rest_get_json("/api/v1/extension/list")?;
        let arr = val.as_array().ok_or_else(|| {
            anyhow::Error::new(SourceDiagnosis::broken(
                "Suwayomi /api/v1/extension/list did not return a JSON array",
            ))
        })?;
        Ok(arr
            .iter()
            .filter_map(|item| self.parse_extension(item))
            .collect())
    }

    /// Installs or uninstalls an extension package on the Suwayomi server.
    pub fn install_extension(&self, pkg_name: &str, uninstall: bool) -> Result<()> {
        let pkg_name = pkg_name.trim();
        if pkg_name.is_empty() {
            return Err(anyhow::Error::new(SourceDiagnosis::broken(
                "extension package name is empty",
            )));
        }

        // Resolve protocol using a read, never by trying a second write.
        if !self.prefer_rest.load(Ordering::Relaxed) && !self.graphql_seen.load(Ordering::Relaxed) {
            self.list_extensions()?;
        }
        let gql = r#"mutation UpdateExtension($input: UpdateExtensionInput!) {
            updateExtension(input: $input) {
                extension { pkgName isInstalled }
            }
        }"#;
        let patch = if uninstall {
            json!({ "uninstall": true })
        } else {
            json!({ "install": true })
        };

        if !self.prefer_rest.load(Ordering::Relaxed) {
            match self.graphql_exchange(
                gql,
                json!({ "input": { "id": pkg_name, "patch": patch } }),
                true,
            )? {
                GraphqlOutcome::Data(data) => {
                    let extension = &data["updateExtension"]["extension"];
                    if extension["pkgName"].as_str() != Some(pkg_name)
                        || extension["isInstalled"].as_bool() != Some(!uninstall)
                    {
                        return Err(SourceDiagnosis::broken(
                            "Suwayomi 没有确认扩展状态，请刷新列表",
                        )
                        .into());
                    }
                    return Ok(());
                }
                GraphqlOutcome::FallbackRest => {
                    return Err(
                        SourceDiagnosis::broken("扩展请求未确认，请刷新扩展列表核对").into(),
                    );
                }
            }
        }

        let enc_pkg = utf8_percent_encode(pkg_name, NON_ALPHANUMERIC);
        let action = if uninstall { "uninstall" } else { "install" };
        let path = format!("/api/v1/extension/{action}/{enc_pkg}");
        let url = format!("{}{}", self.base_url, path);
        let resp = self.send_mutation("GET", &url, Vec::new(), None)?;
        check_http_response(&url, &resp)?;
        // A generic 200/HTML response does not confirm the remote operation.
        let confirmed = self.list_extensions().ok().is_some_and(|entries| {
            entries
                .iter()
                .any(|ext| ext.pkg_name == pkg_name && ext.is_installed != uninstall)
        });
        if !confirmed {
            return Err(SourceDiagnosis::broken("扩展状态未确认，请刷新扩展列表核对").into());
        }
        Ok(())
    }

    /// Streams/proxies an image from Suwayomi (or an external page URL) with
    /// server authentication applied automatically when targeting the server.
    pub fn fetch_image(
        &self,
        url: &str,
        extra_headers: &BTreeMap<String, String>,
    ) -> Result<(Vec<u8>, String)> {
        self.fetch_image_for(url, extra_headers, false)
    }

    pub(super) fn fetch_image_for(
        &self,
        url: &str,
        extra_headers: &BTreeMap<String, String>,
        page_image: bool,
    ) -> Result<(Vec<u8>, String)> {
        let resolved = self.resolve_url(url).ok_or_else(|| {
            anyhow::Error::new(SourceDiagnosis::broken(format!(
                "invalid image URL \"{url}\""
            )))
        })?;
        let attach_auth = self.is_same_origin(&resolved);
        let headers: Vec<(String, String)> = extra_headers
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let timeout_ms = if page_image {
            pages::image_timeout_ms(&self.base_url, &resolved)
        } else {
            DEFAULT_TIMEOUT_MS
        };
        let resp = self.send_request("GET", &resolved, headers, None, attach_auth, timeout_ms)?;
        if timeout_ms > DEFAULT_TIMEOUT_MS
            && let Some(error) = resp.error.as_deref()
            && error.contains("timed out")
        {
            let message = if error.starts_with("connection timed out") {
                "连接图片服务器超时"
            } else {
                "图片服务器响应超时"
            };
            return Err(SourceDiagnosis::network(message).into());
        }
        check_http_response(&resolved, &resp)?;
        let content_type = resp
            .header("content-type")
            .map(|ct| ct.split(';').next().unwrap_or(ct).trim().to_string())
            .filter(|ct| !ct.is_empty())
            .unwrap_or_else(|| sniff_image_mime(&resp.body).to_string());
        Ok((resp.body, content_type))
    }

    fn graphql_request(&self, query: &str, variables: Value) -> Result<GraphqlOutcome> {
        self.graphql_exchange(query, variables, false)
    }

    fn graphql_exchange(
        &self,
        query: &str,
        variables: Value,
        mutation: bool,
    ) -> Result<GraphqlOutcome> {
        let url = format!("{}/api/graphql", self.base_url);
        let payload = serde_json::to_vec(&json!({
            "query": query,
            "variables": variables,
        }))
        .map_err(|e| anyhow::Error::new(SourceDiagnosis::broken(format!("encode GraphQL: {e}"))))?;

        let headers = vec![
            ("Content-Type".into(), "application/json".into()),
            ("Accept".into(), "application/json".into()),
        ];
        let resp = if mutation {
            self.send_mutation("POST", &url, headers, Some(payload))?
        } else {
            self.send_request("POST", &url, headers, Some(payload), true, DEFAULT_TIMEOUT_MS)?
        };

        if let Some(err) = resp.error.as_deref() {
            return Err(anyhow::Error::new(SourceDiagnosis::network(err)));
        }

        // Auth, Cloudflare, and rate-limit failures must surface immediately
        // instead of silently falling back to REST.
        if super::models::is_cloudflare_response(resp.status_code, &resp.headers, &resp.body)
            || matches!(resp.status_code, 401 | 403 | 429)
        {
            if let Some(diag) =
                SourceDiagnosis::from_http_status(resp.status_code, &url, &resp.headers, &resp.body)
            {
                return Err(anyhow::Error::new(diag));
            }
        }

        if matches!(resp.status_code, 404 | 405 | 501) {
            if mutation || self.graphql_seen.load(Ordering::Relaxed) {
                return Err(
                    SourceDiagnosis::network("Suwayomi GraphQL 暂不可用，请稍后重试").into(),
                );
            }
            // Only a missing endpoint is evidence about the entire server.
            self.prefer_rest.store(true, Ordering::Relaxed);
            return Ok(GraphqlOutcome::FallbackRest);
        }

        if resp.status_code != 400 && !(200..=299).contains(&resp.status_code) {
            if let Some(diag) =
                SourceDiagnosis::from_http_status(resp.status_code, &url, &resp.headers, &resp.body)
            {
                return Err(anyhow::Error::new(diag));
            }
        }

        let Ok(parsed) = serde_json::from_slice::<Value>(&resp.body) else {
            return Err(
                SourceDiagnosis::broken("Suwayomi 没有确认请求结果，请刷新列表核对").into(),
            );
        };

        if let Some(errors) = parsed.get("errors").and_then(Value::as_array)
            && !errors.is_empty()
        {
            let combined = errors
                .iter()
                .filter_map(|e| e.get("message").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("; ");
            let lower = combined.to_ascii_lowercase();
            if lower.contains("unauthorized")
                || lower.contains("forbidden")
                || lower.contains("authentication")
                || errors.iter().any(|e| {
                    matches!(
                        e["extensions"]["code"].as_str(),
                        Some("UNAUTHENTICATED" | "FORBIDDEN")
                    )
                })
            {
                return Err(SourceDiagnosis::auth(
                    "请检查 Suwayomi 登录信息",
                    Some(self.base_url.clone()),
                )
                .into());
            }
            // A resolver failure must not be retried as another REST operation.
            // In particular never treat a partial mutation as success.
            if !mutation
                && parsed.get("data").is_none_or(Value::is_null)
                && errors.iter().all(|error| {
                    if error.get("path").is_some()
                        || error["extensions"]["classification"]
                            .as_str()
                            .is_some_and(|v| v != "ValidationError")
                        || error["extensions"]["code"]
                            .as_str()
                            .is_some_and(|v| v != "GRAPHQL_VALIDATION_FAILED")
                    {
                        return false;
                    }
                    let reason = error["message"].as_str().unwrap_or("").to_ascii_lowercase();
                    matches!(
                        error["extensions"]["code"].as_str(),
                        Some("GRAPHQL_VALIDATION_FAILED")
                    ) || error["extensions"]["classification"] == "ValidationError"
                        || [
                            "cannot query field",
                            "validation error",
                            "unknown type",
                            "unknown argument",
                            "field undefined",
                        ]
                        .iter()
                        .any(|marker| reason.contains(marker))
                })
            {
                return Ok(GraphqlOutcome::FallbackRest);
            }
            return Err(SourceDiagnosis::broken("Suwayomi 无法完成请求，原有数据未被替换").into());
        }

        match parsed.get("data") {
            Some(data) if data.is_object() && resp.status_code != 400 => {
                self.graphql_seen.store(true, Ordering::Relaxed);
                self.prefer_rest.store(false, Ordering::Relaxed);
                Ok(GraphqlOutcome::Data(data.clone()))
            }
            _ => Err(SourceDiagnosis::broken("Suwayomi 返回了无效的数据结构").into()),
        }
    }

    fn rest_get_json(&self, path: &str) -> Result<Value> {
        let url = format!("{}{}", self.base_url, path);
        let headers = vec![("Accept".into(), "application/json".into())];
        let resp = self.send_request("GET", &url, headers, None, true, DEFAULT_TIMEOUT_MS)?;
        check_http_response(&url, &resp)?;
        serde_json::from_slice(&resp.body).map_err(|e| {
            anyhow::Error::new(SourceDiagnosis::broken(format!(
                "invalid JSON from Suwayomi {path}: {e}"
            )))
        })
    }

    fn send_mutation(
        &self,
        method: &str,
        url: &str,
        mut headers: Vec<(String, String)>,
        body: Option<Vec<u8>>,
    ) -> Result<NetResponseData> {
        if let Some(auth) = self.build_auth_header()? {
            headers.push(("Authorization".into(), auth));
        }
        Ok(shared_http()?.send_mutation(NetRequestData {
            method: method.to_string(),
            url: url.to_string(),
            headers,
            body,
            timeout_ms: DEFAULT_TIMEOUT_MS,
        }))
    }

    fn send_request(
        &self,
        method: &str,
        url: &str,
        mut headers: Vec<(String, String)>,
        body: Option<Vec<u8>>,
        attach_auth: bool,
        timeout_ms: u64,
    ) -> Result<NetResponseData> {
        if attach_auth
            && !headers
                .iter()
                .any(|(k, _)| k.eq_ignore_ascii_case("authorization"))
        {
            if let Some(auth_val) = self.build_auth_header()? {
                headers.push(("Authorization".into(), auth_val));
            }
        }
        let http = shared_http()?;
        let request = NetRequestData {
            method: method.to_string(),
            url: url.to_string(),
            headers,
            body,
            timeout_ms,
        };
        if timeout_ms > DEFAULT_TIMEOUT_MS {
            return Ok(http.send_page_image(request, |target| {
                pages::image_timeout_ms(&self.base_url, target)
            }));
        }
        Ok(http.send(request))
    }

    fn build_auth_header(&self) -> Result<Option<String>> {
        match self.config.auth_mode.trim().to_ascii_lowercase().as_str() {
            "" | "none" => Ok(None),
            "basic" => {
                let user = self.config.username.as_deref().unwrap_or("");
                let pass = self.config.password.as_deref().unwrap_or("");
                let encoded =
                    base64::engine::general_purpose::STANDARD.encode(format!("{user}:{pass}"));
                Ok(Some(format!("Basic {encoded}")))
            }
            "bearer" => {
                let token = self.config.token.as_deref().unwrap_or("").trim();
                if token.is_empty() {
                    return Err(anyhow::Error::new(SourceDiagnosis::auth(
                        "Suwayomi auth_mode is \"bearer\" but no token was provided",
                        Some(self.base_url.clone()),
                    )));
                }
                Ok(Some(format!("Bearer {token}")))
            }
            other => Err(anyhow::Error::new(SourceDiagnosis::auth(
                format!("unsupported Suwayomi auth_mode \"{other}\""),
                Some(self.base_url.clone()),
            ))),
        }
    }

    fn resolve_url(&self, raw: &str) -> Option<String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
            return Some(trimmed.to_string());
        }
        if trimmed.starts_with("//") {
            let scheme = url::Url::parse(&self.base_url)
                .ok()
                .map(|u| u.scheme().to_string())
                .unwrap_or_else(|| "http".into());
            return Some(format!("{scheme}:{trimmed}"));
        }
        if trimmed.starts_with('/') {
            return Some(format!("{}{}", self.base_url, trimmed));
        }
        Some(format!("{}/{}", self.base_url, trimmed))
    }

    fn is_same_origin(&self, url: &str) -> bool {
        let (Ok(a), Ok(b)) = (url::Url::parse(&self.base_url), url::Url::parse(url)) else {
            return false;
        };
        a.scheme() == b.scheme()
            && a.host_str() == b.host_str()
            && a.port_or_known_default() == b.port_or_known_default()
    }

    fn parse_source_info(&self, node: &Value) -> Option<UnifiedSourceInfo> {
        let raw_id = value_to_string(node.get("id")?)?;
        if raw_id.trim().is_empty() || raw_id.trim() != raw_id {
            return None;
        }
        let name = node
            .get("name")
            .or_else(|| node.get("displayName"))
            .and_then(Value::as_str)
            .unwrap_or(&raw_id)
            .to_string();
        let lang = node
            .get("lang")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("all")
            .to_string();
        let icon_url = node
            .get("iconUrl")
            .and_then(Value::as_str)
            .and_then(|u| self.resolve_url(u));
        let base_url = node
            .get("baseUrl")
            .or_else(|| node.get("base_url"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| {
                !s.is_empty() && s.trim_end_matches('/') != self.base_url.trim_end_matches('/')
            })
            .map(str::to_string);

        Some(UnifiedSourceInfo {
            id: format!("mihon:{}:{}", self.config.id, raw_id),
            ecosystem: SourceEcosystem::SuwayomiMihon,
            name,
            lang,
            version: "suwayomi".into(),
            icon_url,
            base_url,
            enabled: true,
            supports_filters: true,
            supports_listings: true,
            health: SourceHealthState::Healthy,
            last_error: None,
            js_dialect: None,
            server_id: Some(self.config.id.clone()),
        })
    }

    fn parse_manga_page(&self, full_source_id: &str, payload: &Value) -> Result<UnifiedMangaPage> {
        let has_next_page = payload
            .get("hasNextPage")
            .or_else(|| payload.get("has_next_page"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let list = payload
            .get("mangas")
            .or_else(|| payload.get("mangaList"))
            .or_else(|| payload.get("entries"))
            .and_then(Value::as_array);
        let list = list.ok_or_else(|| SourceDiagnosis::broken("未能读取作品列表"))?;
        let mut entries = Vec::with_capacity(list.len());
        for item in list {
            let manga = self.parse_manga(full_source_id, item);
            if manga.key.trim().is_empty() {
                return Err(SourceDiagnosis::broken("来源返回的作品缺少标识，请重试").into());
            }
            entries.push(manga);
        }
        Ok(UnifiedMangaPage {
            entries,
            has_next_page,
        })
    }

    fn parse_manga(&self, full_source_id: &str, item: &Value) -> UnifiedManga {
        let key = item
            .get("id")
            .and_then(value_to_string)
            .or_else(|| item.get("url").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_default();
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("Untitled")
            .to_string();
        let cover_url = item
            .get("thumbnailUrl")
            .or_else(|| item.get("coverUrl"))
            .and_then(Value::as_str)
            .and_then(|u| self.resolve_url(u));
        let authors = split_people(item.get("author"));
        let artists = split_people(item.get("artist"));
        let description = item
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let tags = item
            .get("genre")
            .or_else(|| item.get("genres"))
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let status = item
            .get("status")
            .and_then(Value::as_str)
            .map(normalize_status)
            .unwrap_or_else(|| "unknown".into());
        let url = item
            .get("realUrl")
            .or_else(|| item.get("url"))
            .and_then(Value::as_str)
            .map(str::to_string);

        UnifiedManga {
            source_id: full_source_id.to_string(),
            key,
            title,
            cover_url,
            authors,
            artists,
            description,
            tags,
            status,
            viewer: "unknown".into(),
            url,
        }
    }

    fn parse_chapter(&self, item: &Value, prefer_id: bool) -> UnifiedChapter {
        let key = if prefer_id {
            item.get("id")
                .and_then(value_to_string)
                .or_else(|| item.get("index").and_then(value_to_string))
        } else {
            item.get("index")
                .and_then(value_to_string)
                .or_else(|| item.get("id").and_then(value_to_string))
        }
        .unwrap_or_default();

        let title = item
            .get("name")
            .or_else(|| item.get("title"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let chapter_number = item
            .get("chapterNumber")
            .or_else(|| item.get("chapter_number"))
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite() && *n >= 0.0);
        let date_uploaded = item
            .get("uploadDate")
            .or_else(|| item.get("date_uploaded"))
            .and_then(parse_timestamp_ms);
        let scanlator = item
            .get("scanlator")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let url = item
            .get("realUrl")
            .or_else(|| item.get("url"))
            .and_then(Value::as_str)
            .map(str::to_string);

        UnifiedChapter {
            key,
            title,
            chapter_number,
            volume_number: None,
            date_uploaded,
            scanlator,
            lang: None,
            url,
        }
    }

    fn pages_from_urls(&self, arr: &[Value]) -> Result<Vec<UnifiedPage>> {
        if arr.is_empty() {
            return Err(SourceDiagnosis::broken("服务返回了空页表").into());
        }
        arr.iter()
            .enumerate()
            .map(|(index, val)| {
                let resolved = val
                    .as_str()
                    .and_then(|s| self.resolve_url(s))
                    .ok_or_else(|| SourceDiagnosis::broken("章节中存在缺失的图片地址"))?;
                Ok(UnifiedPage {
                    index,
                    url: Some(resolved),
                    base64_data: None,
                    headers: BTreeMap::new(),
                })
            })
            .collect()
    }

    fn parse_extension(&self, item: &Value) -> Option<SuwayomiExtensionInfo> {
        let pkg_name = item.get("pkgName").and_then(Value::as_str)?.to_string();
        if pkg_name.is_empty() {
            return None;
        }
        let name = item
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(&pkg_name)
            .to_string();
        let lang = item
            .get("lang")
            .and_then(Value::as_str)
            .unwrap_or("all")
            .to_string();
        let version_name = item
            .get("versionName")
            .and_then(Value::as_str)
            .unwrap_or("0")
            .to_string();
        let version_code = item.get("versionCode").and_then(Value::as_i64).unwrap_or(0);
        let icon_url = item
            .get("iconUrl")
            .and_then(Value::as_str)
            .and_then(|u| self.resolve_url(u));
        let is_installed = item
            .get("isInstalled")
            .or_else(|| item.get("installed"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let has_update = item
            .get("hasUpdate")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let is_obsolete = item
            .get("isObsolete")
            .or_else(|| item.get("obsolete"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let is_nsfw = item.get("isNsfw").and_then(Value::as_bool).unwrap_or(false);

        Some(SuwayomiExtensionInfo {
            pkg_name,
            name,
            lang,
            version_name,
            version_code,
            icon_url,
            is_installed,
            has_update,
            is_obsolete,
            is_nsfw,
        })
    }
}

pub(crate) fn check_http_response(url: &str, resp: &NetResponseData) -> Result<()> {
    if let Some(err) = resp.error.as_deref() {
        return Err(anyhow::Error::new(SourceDiagnosis::network(err)));
    }
    if let Some(diag) =
        SourceDiagnosis::from_http_status(resp.status_code, url, &resp.headers, &resp.body)
    {
        return Err(anyhow::Error::new(diag));
    }
    Ok(())
}

pub(crate) fn sniff_image_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        "image/png"
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        "image/gif"
    } else if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        "image/avif"
    } else {
        "application/octet-stream"
    }
}

fn normalize_base_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = url::Url::parse(trimmed).map_err(|e| {
        anyhow::Error::new(SourceDiagnosis::broken(format!(
            "invalid Suwayomi base_url \"{raw}\": {e}"
        )))
    })?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(anyhow::Error::new(SourceDiagnosis::broken(format!(
            "unsupported Suwayomi URL scheme \"{}\"",
            parsed.scheme()
        ))));
    }
    Ok(trimmed.to_string())
}

fn parse_id_value(raw: &str) -> Value {
    if let Ok(num) = raw.trim().parse::<i64>() {
        json!(num)
    } else {
        Value::String(raw.to_string())
    }
}

fn value_to_string(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn split_people(val: Option<&Value>) -> Vec<String> {
    match val {
        Some(Value::String(s)) => s
            .split([',', ';'])
            .map(str::trim)
            .filter(|part| !part.is_empty())
            .map(str::to_string)
            .collect(),
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|part| !part.is_empty())
            .map(str::to_string)
            .collect(),
        _ => Vec::new(),
    }
}

fn parse_timestamp_ms(val: &Value) -> Option<i64> {
    let raw = match val {
        Value::Number(n) => n.as_i64()?,
        Value::String(s) => s.trim().parse::<i64>().ok()?,
        _ => return None,
    };
    if raw <= 0 {
        return None;
    }
    // Convert epoch seconds (< 1e10) to milliseconds.
    if raw < 10_000_000_000 {
        Some(raw.saturating_mul(1000))
    } else {
        Some(raw)
    }
}

fn parse_suwayomi_filters(arr: &[Value]) -> Vec<UnifiedFilterSpec> {
    let mut out = Vec::new();
    for (idx, item) in arr.iter().enumerate() {
        let type_name = item
            .get("__typename")
            .or_else(|| item.get("type"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let mut legacy = item.get("filter").unwrap_or(item).clone();
        for key in [
            "textDefault",
            "checkDefault",
            "triDefault",
            "sortDefault",
            "selectDefault",
        ] {
            if let Some(value) = legacy.get(key).cloned() {
                legacy["default"] = value;
                break;
            }
        }
        let inner = &legacy;
        let name = inner
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if name.is_empty() {
            continue;
        }
        let id = idx.to_string();
        let lower = type_name.to_ascii_lowercase();
        if lower.contains("text") {
            out.push(UnifiedFilterSpec {
                id,
                name,
                kind: "text".into(),
                options: Vec::new(),
                default_value: inner
                    .get("default")
                    .or_else(|| inner.get("state"))
                    .cloned()
                    .unwrap_or_else(|| Value::String(String::new())),
            });
        } else if lower.contains("select") {
            let options = inner
                .get("values")
                .or_else(|| inner.get("displayValues"))
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            out.push(UnifiedFilterSpec {
                id,
                name,
                kind: "select".into(),
                options,
                default_value: inner
                    .get("default")
                    .or_else(|| inner.get("state"))
                    .cloned()
                    .unwrap_or_else(|| json!(0)),
            });
        } else if lower.contains("sort") {
            let options = inner
                .get("values")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            out.push(UnifiedFilterSpec {
                id,
                name,
                kind: "sort".into(),
                options,
                default_value: inner
                    .get("default")
                    .or_else(|| inner.get("state"))
                    .cloned()
                    .unwrap_or_else(|| json!({ "index": 0, "ascending": false })),
            });
        } else if lower.contains("checkbox") || lower.contains("tristate") {
            out.push(UnifiedFilterSpec {
                id,
                name,
                kind: "toggle".into(),
                options: Vec::new(),
                default_value: inner
                    .get("default")
                    .or_else(|| inner.get("state"))
                    .cloned()
                    .unwrap_or_else(|| json!(false)),
            });
        } else if lower.contains("group") {
            let options = inner
                .get("state")
                .or_else(|| inner.get("filters"))
                .and_then(Value::as_array)
                .map(|children| {
                    children
                        .iter()
                        .filter_map(|c| {
                            c.get("filter")
                                .unwrap_or(c)
                                .get("name")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                        })
                        .collect()
                })
                .unwrap_or_default();
            out.push(UnifiedFilterSpec {
                id,
                name,
                kind: "multi_select".into(),
                options,
                default_value: json!([]),
            });
        }
    }
    out
}
