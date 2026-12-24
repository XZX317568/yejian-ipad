//! Ecosystem 2: Mihon / Tachiyomi integration via Suwayomi-Server.
//!
//! Prioritizes the Suwayomi GraphQL API (`/api/graphql`) and automatically
//! degrades to classic Tachidesk/Suwayomi REST v1 (`/api/v1/...`) when GraphQL
//! is unavailable or unsupported. Supports `none`, `basic`, and `bearer`
//! authentication, image streaming proxy, and structured `SourceDiagnosis`
//! error mapping.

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

/// Client for a single Suwayomi-Server instance.
#[derive(Debug, Clone)]
pub struct SuwayomiClient {
    config: SuwayomiServerConfig,
    base_url: String,
    prefer_rest: Arc<AtomicBool>,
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
                GraphqlOutcome::FallbackRest => {
                    self.prefer_rest.store(true, Ordering::Relaxed);
                }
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
            if matches!(response, GraphqlOutcome::FallbackRest) {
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
                        return Ok(nodes
                            .iter()
                            .filter_map(|node| self.parse_source_info(node))
                            .collect());
                    }
                }
                GraphqlOutcome::FallbackRest => {
                    self.prefer_rest.store(true, Ordering::Relaxed);
                }
            }
        }

        let val = self.rest_get_json("/api/v1/source/list")?;
        let arr = val.as_array().ok_or_else(|| {
            anyhow::Error::new(SourceDiagnosis::broken(
                "Suwayomi /api/v1/source/list did not return a JSON array",
            ))
        })?;
        Ok(arr
            .iter()
            .filter_map(|node| self.parse_source_info(node))
            .collect())
    }

    /// Standard Mihon/Suwayomi source listings.
    pub fn get_listings(&self, _raw_source_id: &str) -> Result<Vec<UnifiedListing>> {
        Ok(vec![
            UnifiedListing {
                id: "popular".into(),
                name: "Popular".into(),
            },
            UnifiedListing {
                id: "latest".into(),
                name: "Latest".into(),
            },
        ])
    }

    /// Fetches dynamic filter definitions for one Suwayomi source.
    pub fn get_filters(&self, raw_source_id: &str) -> Result<Vec<UnifiedFilterSpec>> {
        let query = r#"query SourceFilters($id: LongString!) {
            source(id: $id) {
                id
                filters {
                    __typename
                    ... on TextFilter { name default }
                    ... on CheckBoxFilter { name default }
                    ... on TriStateFilter { name default }
                    ... on SelectFilter { name values default }
                    ... on SortFilter { name values default { index ascending } }
                }
            }
        }"#;

        if !self.prefer_rest.load(Ordering::Relaxed) {
            match self.graphql_request(query, json!({ "id": raw_source_id }))? {
                GraphqlOutcome::Data(data) => {
                    if let Some(arr) = data
                        .get("source")
                        .and_then(|s| s.get("filters"))
                        .and_then(Value::as_array)
                    {
                        return Ok(parse_suwayomi_filters(arr));
                    }
                }
                GraphqlOutcome::FallbackRest => {
                    self.prefer_rest.store(true, Ordering::Relaxed);
                }
            }
        }

        let encoded = utf8_percent_encode(raw_source_id, NON_ALPHANUMERIC);
        let path = format!("/api/v1/source/{encoded}/filters");
        match self.rest_get_json(&path) {
            Ok(Value::Array(arr)) => Ok(parse_suwayomi_filters(&arr)),
            Ok(_) => Ok(Vec::new()),
            Err(err) => {
                // Some Suwayomi versions return 404 when a source exposes no filters.
                if err
                    .downcast_ref::<SourceDiagnosis>()
                    .is_some_and(|d| d.kind == "not_found")
                {
                    Ok(Vec::new())
                } else {
                    Err(err)
                }
            }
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
        let mode = if trimmed_query.is_some() {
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
                    if let Some(payload) = data.get("fetchSourceManga") {
                        return Ok(self.parse_manga_page(full_source_id, payload));
                    }
                }
                GraphqlOutcome::FallbackRest => {
                    self.prefer_rest.store(true, Ordering::Relaxed);
                }
            }
        }

        let encoded_src = utf8_percent_encode(raw_source_id, NON_ALPHANUMERIC);
        let path = match mode {
            "SEARCH" => {
                let q = utf8_percent_encode(trimmed_query.unwrap_or_default(), NON_ALPHANUMERIC);
                format!("/api/v1/source/{encoded_src}/search?searchTerm={q}&pageNum={page}")
            }
            "LATEST" => format!("/api/v1/source/{encoded_src}/latest/{page}"),
            _ => format!("/api/v1/source/{encoded_src}/popular/{page}"),
        };
        let val = self.rest_get_json(&path)?;
        Ok(self.parse_manga_page(full_source_id, &val))
    }

    /// Fetches full manga metadata for a Suwayomi manga ID.
    pub fn get_manga_details(
        &self,
        full_source_id: &str,
        manga_key: &str,
    ) -> Result<UnifiedManga> {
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
                        return Ok(self.parse_manga(full_source_id, manga_obj));
                    }
                }
                GraphqlOutcome::FallbackRest => {
                    self.prefer_rest.store(true, Ordering::Relaxed);
                }
            }
        }

        let encoded = utf8_percent_encode(manga_key, NON_ALPHANUMERIC);
        let path = format!("/api/v1/manga/{encoded}/?onlineFetch=true");
        let val = self.rest_get_json(&path)?;
        Ok(self.parse_manga(full_source_id, &val))
    }

    /// Fetches chapter list for a Suwayomi manga ID.
    pub fn get_chapters(&self, manga_key: &str) -> Result<Vec<UnifiedChapter>> {
        let gql = r#"mutation FetchChapters($input: FetchChaptersInput!) {
            fetchChapters(input: $input) {
                chapters {
                    id
                    index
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
                        return Ok(arr
                            .iter()
                            .map(|c| self.parse_chapter(c, true))
                            .collect());
                    }
                }
                GraphqlOutcome::FallbackRest => {
                    self.prefer_rest.store(true, Ordering::Relaxed);
                }
            }
        }

        let encoded = utf8_percent_encode(manga_key, NON_ALPHANUMERIC);
        let path = format!("/api/v1/manga/{encoded}/chapters?onlineFetch=true");
        let val = self.rest_get_json(&path)?;
        let arr = val.as_array().ok_or_else(|| {
            anyhow::Error::new(SourceDiagnosis::broken(
                "Suwayomi chapters endpoint did not return a JSON array",
            ))
        })?;
        Ok(arr.iter().map(|c| self.parse_chapter(c, false)).collect())
    }

    /// Fetches page image URLs for one chapter.
    pub fn get_pages(&self, manga_key: &str, chapter_key: &str) -> Result<Vec<UnifiedPage>> {
        let gql = r#"mutation FetchChapterPages($input: FetchChapterPagesInput!) {
            fetchChapterPages(input: $input) {
                pages
            }
        }"#;
        let chap_id_val = parse_id_value(chapter_key);

        if !self.prefer_rest.load(Ordering::Relaxed) {
            match self.graphql_request(gql, json!({ "input": { "chapterId": chap_id_val } }))? {
                GraphqlOutcome::Data(data) => {
                    if let Some(arr) = data
                        .get("fetchChapterPages")
                        .and_then(|v| v.get("pages"))
                        .and_then(Value::as_array)
                    {
                        return Ok(self.pages_from_urls(arr));
                    }
                }
                GraphqlOutcome::FallbackRest => {
                    self.prefer_rest.store(true, Ordering::Relaxed);
                }
            }
        }

        let enc_manga = utf8_percent_encode(manga_key, NON_ALPHANUMERIC);
        let enc_chap = utf8_percent_encode(chapter_key, NON_ALPHANUMERIC);
        let path = format!("/api/v1/manga/{enc_manga}/chapter/{enc_chap}");
        let val = self.rest_get_json(&path)?;

        if let Some(arr) = val.get("pages").and_then(Value::as_array) {
            return Ok(self.pages_from_urls(arr));
        }

        let page_count = val
            .get("pageCount")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize;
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
                GraphqlOutcome::FallbackRest => {
                    self.prefer_rest.store(true, Ordering::Relaxed);
                }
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
            match self.graphql_request(gql, json!({ "input": { "id": pkg_name, "patch": patch } }))? {
                GraphqlOutcome::Data(data) => {
                    if data.get("updateExtension").is_some() {
                        return Ok(());
                    }
                }
                GraphqlOutcome::FallbackRest => {
                    self.prefer_rest.store(true, Ordering::Relaxed);
                }
            }
        }

        let enc_pkg = utf8_percent_encode(pkg_name, NON_ALPHANUMERIC);
        let action = if uninstall { "uninstall" } else { "install" };
        let path = format!("/api/v1/extension/{action}/{enc_pkg}");
        let url = format!("{}{}", self.base_url, path);
        let resp = self.send_request("GET", &url, Vec::new(), None, true)?;
        check_http_response(&url, &resp)?;
        Ok(())
    }

    /// Streams/proxies an image from Suwayomi (or an external page URL) with
    /// server authentication applied automatically when targeting the server.
    pub fn fetch_image(
        &self,
        url: &str,
        extra_headers: &BTreeMap<String, String>,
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
        let resp = self.send_request("GET", &resolved, headers, None, attach_auth)?;
        check_http_response(&resolved, &resp)?;
        let content_type = resp
            .header("content-type")
            .map(|ct| ct.split(';').next().unwrap_or(ct).trim().to_string())
            .filter(|ct| !ct.is_empty())
            .unwrap_or_else(|| sniff_image_mime(&resp.body).to_string());
        Ok((resp.body, content_type))
    }

    fn graphql_request(&self, query: &str, variables: Value) -> Result<GraphqlOutcome> {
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
        let resp = self.send_request("POST", &url, headers, Some(payload), true)?;

        if let Some(err) = resp.error.as_deref() {
            return Err(anyhow::Error::new(SourceDiagnosis::network(err)));
        }

        // Auth, Cloudflare, and rate-limit failures must surface immediately
        // instead of silently falling back to REST.
        if super::models::is_cloudflare_response(resp.status_code, &resp.headers, &resp.body)
            || matches!(resp.status_code, 401 | 403 | 429)
        {
            if let Some(diag) = SourceDiagnosis::from_http_status(
                resp.status_code,
                &url,
                &resp.headers,
                &resp.body,
            ) {
                return Err(anyhow::Error::new(diag));
            }
        }

        if matches!(resp.status_code, 400 | 404 | 405 | 501) {
            return Ok(GraphqlOutcome::FallbackRest);
        }

        if !(200..=299).contains(&resp.status_code) {
            if let Some(diag) = SourceDiagnosis::from_http_status(
                resp.status_code,
                &url,
                &resp.headers,
                &resp.body,
            ) {
                return Err(anyhow::Error::new(diag));
            }
        }

        let Ok(parsed) = serde_json::from_slice::<Value>(&resp.body) else {
            return Ok(GraphqlOutcome::FallbackRest);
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
            {
                return Err(anyhow::Error::new(SourceDiagnosis::auth(
                    if combined.is_empty() {
                        "Suwayomi GraphQL authentication failed".to_string()
                    } else {
                        combined
                    },
                    Some(self.base_url.clone()),
                )));
            }
            // If GraphQL returned no usable data alongside errors, allow REST fallback.
            if parsed.get("data").is_none_or(Value::is_null) {
                return Ok(GraphqlOutcome::FallbackRest);
            }
        }

        match parsed.get("data") {
            Some(data) if !data.is_null() => Ok(GraphqlOutcome::Data(data.clone())),
            _ => Ok(GraphqlOutcome::FallbackRest),
        }
    }

    fn rest_get_json(&self, path: &str) -> Result<Value> {
        let url = format!("{}{}", self.base_url, path);
        let headers = vec![("Accept".into(), "application/json".into())];
        let resp = self.send_request("GET", &url, headers, None, true)?;
        check_http_response(&url, &resp)?;
        serde_json::from_slice(&resp.body).map_err(|e| {
            anyhow::Error::new(SourceDiagnosis::broken(format!(
                "invalid JSON from Suwayomi {path}: {e}"
            )))
        })
    }

    fn send_request(
        &self,
        method: &str,
        url: &str,
        mut headers: Vec<(String, String)>,
        body: Option<Vec<u8>>,
        attach_auth: bool,
    ) -> Result<NetResponseData> {
        if attach_auth && !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("authorization")) {
            if let Some(auth_val) = self.build_auth_header()? {
                headers.push(("Authorization".into(), auth_val));
            }
        }
        let http = shared_http()?;
        Ok(http.send(NetRequestData {
            method: method.to_string(),
            url: url.to_string(),
            headers,
            body,
            timeout_ms: DEFAULT_TIMEOUT_MS,
        }))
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
        if raw_id.is_empty() {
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
            .filter(|s| !s.is_empty() && s.trim_end_matches('/') != self.base_url.trim_end_matches('/'))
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

    fn parse_manga_page(&self, full_source_id: &str, payload: &Value) -> UnifiedMangaPage {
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
        let entries = list
            .map(|items| {
                items
                    .iter()
                    .map(|m| self.parse_manga(full_source_id, m))
                    .collect()
            })
            .unwrap_or_default();
        UnifiedMangaPage {
            entries,
            has_next_page,
        }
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

    fn pages_from_urls(&self, arr: &[Value]) -> Vec<UnifiedPage> {
        arr.iter()
            .enumerate()
            .filter_map(|(idx, val)| {
                let raw = val.as_str()?;
                let resolved = self.resolve_url(raw)?;
                Some(UnifiedPage {
                    index: idx,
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
        let version_code = item
            .get("versionCode")
            .and_then(Value::as_i64)
            .unwrap_or(0);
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
        let is_nsfw = item
            .get("isNsfw")
            .and_then(Value::as_bool)
            .unwrap_or(false);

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
        let inner = item.get("filter").unwrap_or(item);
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
