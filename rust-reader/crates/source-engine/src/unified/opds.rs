//! OPDS 1.2 (+ OPDS-PSE 1.2 Page Streaming) and OPDS 2.0 (Readium WebPub JSON)
//! unified source adapter for self-hosted comic/manga servers such as Komga,
//! Kavita, LANraragi, Calibre, and Ubooquity.
//!
//! Zero new external dependencies: uses `shared_http()`, `serde_json`, `url`,
//! `base64`, and a compact built-in Atom XML parser.

use std::collections::BTreeMap;

use anyhow::Result;
use base64::Engine as _;
use serde_json::{Value, json};

use crate::http::NetRequestData;

use super::models::{
    OpdsServerConfig, SourceDiagnosis, UnifiedChapter, UnifiedListing, UnifiedManga,
    UnifiedMangaPage, UnifiedPage,
};
use super::shared_http;
use super::suwayomi::{check_http_response, sniff_image_mime};

const DEFAULT_OPDS_TIMEOUT_MS: u64 = 15_000;

#[derive(Debug, Clone)]
pub struct OpdsClient {
    config: OpdsServerConfig,
}

#[derive(Debug, Clone)]
struct ParsedFeed {
    title: String,
    search_template: Option<String>,
    next_url: Option<String>,
    entries: Vec<ParsedEntry>,
}

#[derive(Debug, Clone)]
struct ParsedEntry {
    id: String,
    title: String,
    summary: Option<String>,
    authors: Vec<String>,
    tags: Vec<String>,
    cover_url: Option<String>,
    navigation_url: Option<String>,
    acquisition_url: Option<String>,
    pse_stream_url: Option<String>,
    pse_count: Option<usize>,
}

impl OpdsClient {
    pub fn new(mut config: OpdsServerConfig) -> Result<Self> {
        config.base_url = config.base_url.trim().trim_end_matches('/').to_string();
        if config.base_url.is_empty() {
            return Err(anyhow::Error::new(SourceDiagnosis::broken(
                "OPDS server base_url is empty",
            )));
        }
        let parsed = url::Url::parse(&config.base_url).map_err(|e| {
            anyhow::Error::new(SourceDiagnosis::broken(format!(
                "invalid OPDS server base_url \"{}\": {e}",
                config.base_url
            )))
        })?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(anyhow::Error::new(SourceDiagnosis::broken(format!(
                "unsupported OPDS server scheme \"{}\"",
                parsed.scheme()
            ))));
        }
        Ok(Self { config })
    }

    pub fn config(&self) -> &OpdsServerConfig {
        &self.config
    }

    pub fn auth_headers(&self) -> Vec<(String, String)> {
        let mut headers = vec![(
            "Accept".to_string(),
            "application/opds+json, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5"
                .to_string(),
        )];
        if let Some(api_key) = self
            .config
            .api_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            headers.push(("X-API-Key".to_string(), api_key.to_string()));
            headers.push(("Authorization".to_string(), format!("Bearer {api_key}")));
        } else if let Some(user) = self
            .config
            .username
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let pass = self.config.password.as_deref().unwrap_or("");
            let encoded = base64::engine::general_purpose::STANDARD
                .encode(format!("{user}:{pass}").as_bytes());
            headers.push(("Authorization".to_string(), format!("Basic {encoded}")));
        }
        headers
    }

    fn fetch_feed(&self, target_url: &str) -> Result<ParsedFeed> {
        let http = shared_http()?;
        let resp = http.send(NetRequestData {
            method: "GET".into(),
            url: target_url.to_string(),
            headers: self.auth_headers(),
            body: None,
            timeout_ms: DEFAULT_OPDS_TIMEOUT_MS,
        });
        check_http_response(target_url, &resp)?;
        let text = String::from_utf8_lossy(&resp.body);
        let trimmed = text.trim_start_matches('\u{feff}').trim_start();
        if trimmed.starts_with('{') {
            parse_opds2_json(target_url, trimmed)
        } else {
            Ok(parse_opds1_atom(target_url, trimmed))
        }
    }

    /// Tests connectivity & authentication against the configured OPDS catalog root.
    pub fn test_connection(&self) -> Result<Value> {
        let feed = self.fetch_feed(&self.config.base_url)?;
        Ok(json!({
            "ok": true,
            "id": self.config.id,
            "name": self.config.name,
            "catalog_title": feed.title,
            "entry_count": feed.entries.len(),
            "has_search": feed.search_template.is_some(),
        }))
    }

    pub fn get_listings(&self) -> Result<Vec<UnifiedListing>> {
        let feed = self.fetch_feed(&self.config.base_url)?;
        let mut listings = vec![UnifiedListing {
            id: self.config.base_url.clone(),
            name: if feed.title.is_empty() {
                "全部书库".into()
            } else {
                feed.title
            },
        }];
        for entry in feed.entries.into_iter().take(12) {
            if let Some(nav_url) = entry.navigation_url {
                listings.push(UnifiedListing {
                    id: nav_url,
                    name: entry.title,
                });
            }
        }
        Ok(listings)
    }

    pub fn browse(
        &self,
        source_id: &str,
        query: Option<&str>,
        listing_id: Option<&str>,
        page: u32,
    ) -> Result<UnifiedMangaPage> {
        let q = query.map(str::trim).filter(|s| !s.is_empty());
        let feed = if let Some(search_q) = q {
            let root = self.fetch_feed(&self.config.base_url)?;
            if let Some(tpl) = root.search_template {
                let encoded = encode_query_component(search_q);
                let url = if tpl.contains("{searchTerms}")
                    || tpl.contains("%7BsearchTerms%7D")
                    || tpl.contains("%7bsearchTerms%7d")
                {
                    tpl.replace("{searchTerms}", &encoded)
                        .replace("%7BsearchTerms%7D", &encoded)
                        .replace("%7bsearchTerms%7d", &encoded)
                } else if tpl.contains('?') {
                    format!("{tpl}&q={encoded}")
                } else {
                    format!("{tpl}?q={encoded}")
                };
                self.fetch_feed(&url)?
            } else {
                let needle = search_q.to_ascii_lowercase();
                let mut filtered = root;
                filtered.entries.retain(|e| {
                    e.title.to_ascii_lowercase().contains(&needle)
                        || e.authors
                            .iter()
                            .any(|a| a.to_ascii_lowercase().contains(&needle))
                        || e.tags
                            .iter()
                            .any(|t| t.to_ascii_lowercase().contains(&needle))
                });
                filtered
            }
        } else {
            let target = listing_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&self.config.base_url);
            let mut current = self.fetch_feed(target)?;
            let mut steps = 1u32;
            while steps < page {
                if let Some(next) = current.next_url.clone() {
                    current = self.fetch_feed(&next)?;
                    steps += 1;
                } else {
                    return Ok(UnifiedMangaPage {
                        entries: Vec::new(),
                        has_next_page: false,
                    });
                }
            }
            current
        };

        let entries = feed
            .entries
            .into_iter()
            .map(|e| entry_to_unified_manga(source_id, &e))
            .collect();
        Ok(UnifiedMangaPage {
            entries,
            has_next_page: feed.next_url.is_some(),
        })
    }

    pub fn get_manga_details(&self, source_id: &str, manga_key: &str) -> Result<UnifiedManga> {
        if let Some(decoded) = decode_key_payload(manga_key) {
            return Ok(UnifiedManga {
                source_id: source_id.to_string(),
                key: manga_key.to_string(),
                title: decoded
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("OPDS 作品")
                    .to_string(),
                cover_url: decoded
                    .get("cover_url")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                authors: decoded
                    .get("authors")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default(),
                artists: Vec::new(),
                description: decoded
                    .get("summary")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                tags: decoded
                    .get("tags")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default(),
                status: "unknown".into(),
                viewer: "rtl".into(),
                url: decoded
                    .get("url")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            });
        }

        // Fallback: fetch as feed if manga_key is a direct URL.
        if manga_key.starts_with("http://") || manga_key.starts_with("https://") {
            let feed = self.fetch_feed(manga_key)?;
            return Ok(UnifiedManga {
                source_id: source_id.to_string(),
                key: manga_key.to_string(),
                title: if feed.title.is_empty() {
                    "OPDS 系列".into()
                } else {
                    feed.title
                },
                cover_url: feed.entries.first().and_then(|e| e.cover_url.clone()),
                authors: Vec::new(),
                artists: Vec::new(),
                description: None,
                tags: Vec::new(),
                status: "unknown".into(),
                viewer: "rtl".into(),
                url: Some(manga_key.to_string()),
            });
        }

        Err(anyhow::Error::new(SourceDiagnosis::not_found(format!(
            "OPDS manga key \"{manga_key}\" could not be resolved"
        ))))
    }

    pub fn get_chapters(&self, manga_key: &str) -> Result<Vec<UnifiedChapter>> {
        if let Some(decoded) = decode_key_payload(manga_key) {
            // Prefer live series/chapter feed (`nav_url`) when present so updates
            // reflect new volumes and detect dead upstream servers accurately.
            if let Some(nav_url) = decoded.get("nav_url").and_then(Value::as_str) {
                return self.chapters_from_feed(nav_url);
            }
            if let Some(pse_url) = decoded.get("pse_url").and_then(Value::as_str) {
                let count = decoded.get("pse_count").and_then(Value::as_u64).unwrap_or(0);
                let title = decoded
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("第 1 卷")
                    .to_string();
                let ch_key = encode_key_payload(&json!({
                    "pse_url": pse_url,
                    "pse_count": count,
                }));
                return Ok(vec![UnifiedChapter {
                    key: ch_key,
                    title,
                    chapter_number: Some(1.0),
                    volume_number: Some(1.0),
                    date_uploaded: None,
                    scanlator: Some(self.config.name.clone()),
                    url: Some(pse_url.to_string()),
                    lang: None,
                }]);
            }
            if let Some(acq_url) = decoded.get("acq_url").and_then(Value::as_str) {
                let title = decoded
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("单本归档")
                    .to_string();
                let ch_key = encode_key_payload(&json!({ "acq_url": acq_url }));
                return Ok(vec![UnifiedChapter {
                    key: ch_key,
                    title,
                    chapter_number: Some(1.0),
                    volume_number: None,
                    date_uploaded: None,
                    scanlator: Some(self.config.name.clone()),
                    url: Some(acq_url.to_string()),
                    lang: None,
                }]);
            }
        }
        if manga_key.starts_with("http://") || manga_key.starts_with("https://") {
            return self.chapters_from_feed(manga_key);
        }
        Ok(Vec::new())
    }

    fn chapters_from_feed(&self, feed_url: &str) -> Result<Vec<UnifiedChapter>> {
        let feed = self.fetch_feed(feed_url)?;
        let mut out = Vec::new();
        for (idx, entry) in feed.entries.into_iter().enumerate() {
            let key = if let Some(pse_url) = entry.pse_stream_url.as_deref() {
                encode_key_payload(&json!({
                    "pse_url": pse_url,
                    "pse_count": entry.pse_count.unwrap_or(0),
                }))
            } else if let Some(acq_url) = entry.acquisition_url.as_deref() {
                encode_key_payload(&json!({ "acq_url": acq_url }))
            } else if let Some(nav_url) = entry.navigation_url.as_deref() {
                encode_key_payload(&json!({ "nav_url": nav_url }))
            } else {
                entry.id.clone()
            };
            out.push(UnifiedChapter {
                key,
                title: entry.title,
                chapter_number: Some((idx + 1) as f64),
                volume_number: None,
                date_uploaded: None,
                scanlator: Some(self.config.name.clone()),
                url: entry
                    .pse_stream_url
                    .or(entry.acquisition_url)
                    .or(entry.navigation_url),
                lang: None,
            });
        }
        Ok(out)
    }

    pub fn get_pages(&self, _manga_key: &str, chapter_key: &str) -> Result<Vec<UnifiedPage>> {
        let Some(decoded) = decode_key_payload(chapter_key) else {
            return Err(anyhow::Error::new(SourceDiagnosis::not_found(
                "OPDS chapter key missing streaming metadata",
            )));
        };

        if let Some(pse_url) = decoded.get("pse_url").and_then(Value::as_str) {
            let count = decoded
                .get("pse_count")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                .min(2000) as usize;
            if count == 0 {
                return Err(anyhow::Error::new(SourceDiagnosis::broken(
                    "OPDS-PSE stream reported 0 pages",
                )));
            }
            let mut pages = Vec::with_capacity(count);
            for i in 0..count {
                let idx_str = i.to_string();
                let url = if pse_url.contains("{pageNumber}")
                    || pse_url.contains("%7BpageNumber%7D")
                    || pse_url.contains("%7bpageNumber%7d")
                {
                    pse_url
                        .replace("{pageNumber}", &idx_str)
                        .replace("%7BpageNumber%7D", &idx_str)
                        .replace("%7bpageNumber%7d", &idx_str)
                } else if pse_url.contains('?') {
                    format!("{pse_url}&page={i}")
                } else {
                    format!("{pse_url}?page={i}")
                };
                pages.push(UnifiedPage {
                    index: i,
                    url: Some(url),
                    base64_data: None,
                    headers: BTreeMap::new(),
                });
            }
            return Ok(pages);
        }

        Err(anyhow::Error::new(SourceDiagnosis::broken(
            "该 OPDS 条目未提供 OPDS-PSE 按页直读流（建议在 Komga/Kavita 启用 OPDS-PSE 或下载归档）",
        )))
    }

    pub fn fetch_image(
        &self,
        url: &str,
        extra_headers: &BTreeMap<String, String>,
    ) -> Result<(Vec<u8>, String)> {
        let resolved = resolve_url(&self.config.base_url, url);
        let mut req_headers = self.auth_headers();
        for (k, v) in extra_headers {
            req_headers.push((k.clone(), v.clone()));
        }
        let http = shared_http()?;
        let resp = http.send(NetRequestData {
            method: "GET".into(),
            url: resolved.clone(),
            headers: req_headers,
            body: None,
            timeout_ms: 20_000,
        });
        check_http_response(&resolved, &resp)?;
        let content_type = resp
            .header("content-type")
            .map(|ct| ct.split(';').next().unwrap_or(ct).trim().to_string())
            .filter(|ct| !ct.is_empty())
            .unwrap_or_else(|| sniff_image_mime(&resp.body).to_string());
        Ok((resp.body, content_type))
    }
}

fn entry_to_unified_manga(source_id: &str, e: &ParsedEntry) -> UnifiedManga {
    let key = encode_key_payload(&json!({
        "id": e.id,
        "title": e.title,
        "summary": e.summary,
        "authors": e.authors,
        "tags": e.tags,
        "cover_url": e.cover_url,
        "nav_url": e.navigation_url,
        "acq_url": e.acquisition_url,
        "pse_url": e.pse_stream_url,
        "pse_count": e.pse_count,
        "url": e.navigation_url.as_ref().or(e.pse_stream_url.as_ref()).or(e.acquisition_url.as_ref()),
    }));
    UnifiedManga {
        source_id: source_id.to_string(),
        key,
        title: e.title.clone(),
        cover_url: e.cover_url.clone(),
        authors: e.authors.clone(),
        artists: Vec::new(),
        description: e.summary.clone(),
        tags: e.tags.clone(),
        status: "unknown".into(),
        viewer: "rtl".into(),
        url: e
            .navigation_url
            .clone()
            .or_else(|| e.pse_stream_url.clone())
            .or_else(|| e.acquisition_url.clone()),
    }
}

fn encode_key_payload(val: &Value) -> String {
    let json_bytes = serde_json::to_vec(val).unwrap_or_default();
    format!(
        "opds_b64:{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(json_bytes)
    )
}

fn decode_key_payload(key: &str) -> Option<Value> {
    let b64 = key.strip_prefix("opds_b64:")?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(b64)
        .ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn resolve_url(base: &str, href: &str) -> String {
    let trimmed = href.trim();
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return trimmed.to_string();
    }
    if let Ok(base_url) = url::Url::parse(base)
        && let Ok(joined) = base_url.join(trimmed)
    {
        return joined.to_string();
    }
    trimmed.to_string()
}

fn encode_query_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            b' ' => out.push_str("%20"),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

// ---------------------------------------------------------------------------
// OPDS 2.0 (Readium WebPub JSON) Parser
// ---------------------------------------------------------------------------

fn parse_opds2_json(base_url: &str, raw: &str) -> Result<ParsedFeed> {
    let doc: Value = serde_json::from_str(raw).map_err(|e| {
        anyhow::Error::new(SourceDiagnosis::broken(format!(
            "invalid OPDS 2.0 JSON catalog: {e}"
        )))
    })?;

    let title = doc
        .get("metadata")
        .and_then(|m| m.get("title"))
        .and_then(Value::as_str)
        .unwrap_or("OPDS 2.0 书库")
        .to_string();

    let mut search_template = None;
    let mut next_url = None;
    if let Some(links) = doc.get("links").and_then(Value::as_array) {
        for link in links {
            let rel = link_rel_str(link);
            let href = link.get("href").and_then(Value::as_str).unwrap_or("");
            if href.is_empty() {
                continue;
            }
            if rel.contains("search") {
                search_template = Some(resolve_url(base_url, href));
            } else if rel == "next" {
                next_url = Some(resolve_url(base_url, href));
            }
        }
    }

    let mut entries = Vec::new();
    if let Some(pubs) = doc.get("publications").and_then(Value::as_array) {
        for (idx, p) in pubs.iter().enumerate() {
            let meta = p.get("metadata").unwrap_or(&Value::Null);
            let p_title = meta
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("未命名作品")
                .to_string();
            let p_id = meta
                .get("identifier")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("pub-{idx}"));
            let summary = meta
                .get("description")
                .and_then(Value::as_str)
                .map(str::to_string);
            let authors = extract_opds2_names(meta.get("author"));
            let tags = extract_opds2_names(meta.get("subject"));
            let cover_url = p
                .get("images")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .and_then(|img| img.get("href"))
                .and_then(Value::as_str)
                .map(|h| resolve_url(base_url, h));

            let mut nav_url = None;
            let mut acq_url = None;
            let mut pse_url = None;
            let mut pse_count = meta
                .get("numberOfPages")
                .and_then(Value::as_u64)
                .map(|n| n as usize);

            if let Some(links) = p.get("links").and_then(Value::as_array) {
                for link in links {
                    let rel = link_rel_str(link);
                    let Some(href) = link.get("href").and_then(Value::as_str) else {
                        continue;
                    };
                    let resolved = resolve_url(base_url, href);
                    if rel.contains("opds-pse/stream") || href.contains("{pageNumber}") {
                        pse_url = Some(resolved);
                        if pse_count.is_none() {
                            pse_count = link
                                .get("properties")
                                .and_then(|pr| pr.get("numberOfPages").or_else(|| pr.get("count")))
                                .and_then(Value::as_u64)
                                .map(|n| n as usize);
                        }
                    } else if rel.contains("acquisition") {
                        acq_url = Some(resolved);
                    } else if rel == "self" || rel == "subsection" {
                        nav_url = Some(resolved);
                    }
                }
            }

            entries.push(ParsedEntry {
                id: p_id,
                title: p_title,
                summary,
                authors,
                tags,
                cover_url,
                navigation_url: nav_url,
                acquisition_url: acq_url,
                pse_stream_url: pse_url,
                pse_count,
            });
        }
    }

    if let Some(navs) = doc.get("navigation").and_then(Value::as_array) {
        for (idx, n) in navs.iter().enumerate() {
            let Some(href) = n.get("href").and_then(Value::as_str) else {
                continue;
            };
            let n_title = n
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("分类目录")
                .to_string();
            entries.push(ParsedEntry {
                id: format!("nav-{idx}"),
                title: n_title,
                summary: None,
                authors: Vec::new(),
                tags: Vec::new(),
                cover_url: None,
                navigation_url: Some(resolve_url(base_url, href)),
                acquisition_url: None,
                pse_stream_url: None,
                pse_count: None,
            });
        }
    }

    Ok(ParsedFeed {
        title,
        search_template,
        next_url,
        entries,
    })
}

fn link_rel_str(link: &Value) -> String {
    match link.get("rel") {
        Some(Value::String(s)) => s.to_ascii_lowercase(),
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" ")
            .to_ascii_lowercase(),
        _ => String::new(),
    }
}

fn extract_opds2_names(val: Option<&Value>) -> Vec<String> {
    let Some(v) = val else { return Vec::new() };
    match v {
        Value::String(s) => vec![s.clone()],
        Value::Object(map) => map
            .get("name")
            .and_then(Value::as_str)
            .map(|s| vec![s.to_string()])
            .unwrap_or_default(),
        Value::Array(arr) => arr
            .iter()
            .filter_map(|item| match item {
                Value::String(s) => Some(s.clone()),
                Value::Object(m) => m.get("name").and_then(Value::as_str).map(str::to_string),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

// ---------------------------------------------------------------------------
// OPDS 1.2 Atom XML + OPDS-PSE 1.2 Parser
// ---------------------------------------------------------------------------

fn parse_opds1_atom(base_url: &str, xml: &str) -> ParsedFeed {
    let first_entry_pos = find_tag_start(xml, "entry").unwrap_or(xml.len());
    let feed_header = &xml[..first_entry_pos];

    let title = extract_first_tag_text(feed_header, "title").unwrap_or_else(|| "OPDS 书库".into());
    let mut search_template = None;
    let mut next_url = None;
    for link_attrs in extract_self_closing_or_open_tags(feed_header, "link") {
        let rel = attr_val(&link_attrs, "rel").unwrap_or("").to_ascii_lowercase();
        let Some(href) = attr_val(&link_attrs, "href") else {
            continue;
        };
        if rel == "search" && !href.is_empty() {
            search_template = Some(resolve_url(base_url, href));
        } else if rel == "next" && !href.is_empty() {
            next_url = Some(resolve_url(base_url, href));
        }
    }

    let mut entries = Vec::new();
    let mut cursor = first_entry_pos;
    let mut idx = 0usize;
    while let Some((start, end, body)) = extract_next_block(&xml[cursor..], "entry") {
        idx += 1;
        let id = extract_first_tag_text(body, "id").unwrap_or_else(|| format!("entry-{idx}"));
        let e_title =
            extract_first_tag_text(body, "title").unwrap_or_else(|| format!("条目 #{idx}"));
        let summary = extract_first_tag_text(body, "summary")
            .or_else(|| extract_first_tag_text(body, "content"));
        let authors = extract_all_tag_texts(body, "name");
        let tags: Vec<String> = extract_self_closing_or_open_tags(body, "category")
            .into_iter()
            .filter_map(|attrs| {
                attr_val(&attrs, "label")
                    .or_else(|| attr_val(&attrs, "term"))
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
            .collect();

        let mut cover_url = None;
        let mut navigation_url = None;
        let mut acquisition_url = None;
        let mut pse_stream_url = None;
        let mut pse_count = None;

        for attrs in extract_self_closing_or_open_tags(body, "link") {
            let rel = attr_val(&attrs, "rel").unwrap_or("").to_ascii_lowercase();
            let link_type = attr_val(&attrs, "type").unwrap_or("").to_ascii_lowercase();
            let Some(href) = attr_val(&attrs, "href").filter(|s| !s.trim().is_empty()) else {
                continue;
            };
            let resolved = resolve_url(base_url, href);

            if rel.contains("opds-pse/stream") {
                pse_stream_url = Some(resolved);
                pse_count = attr_val(&attrs, "pse:count")
                    .or_else(|| attr_val(&attrs, "count"))
                    .and_then(|s| s.trim().parse::<usize>().ok());
            } else if rel.contains("opds-spec.org/image")
                || rel.contains("thumbnail")
                || link_type.starts_with("image/")
            {
                if cover_url.is_none() || rel.ends_with("/image") {
                    cover_url = Some(resolved);
                }
            } else if rel.contains("opds-spec.org/acquisition") {
                acquisition_url = Some(resolved);
            } else if rel == "subsection"
                || rel == "start"
                || link_type.contains("application/atom+xml")
                || link_type.contains("profile=opds-catalog")
            {
                if navigation_url.is_none() {
                    navigation_url = Some(resolved);
                }
            }
        }

        entries.push(ParsedEntry {
            id,
            title: e_title,
            summary,
            authors,
            tags,
            cover_url,
            navigation_url,
            acquisition_url,
            pse_stream_url,
            pse_count,
        });
        cursor += start + end;
    }

    ParsedFeed {
        title,
        search_template,
        next_url,
        entries,
    }
}

fn find_tag_start(xml: &str, tag: &str) -> Option<usize> {
    let mut pos = 0;
    while let Some(rel) = xml[pos..].find('<') {
        let lt = pos + rel;
        let after = &xml[lt + 1..];
        let gt = after.find('>')?;
        let inner = after[..gt].trim();
        if !inner.starts_with('/') && !inner.starts_with('!') && !inner.starts_with('?') {
            let name_end = inner
                .find(|c: char| c.is_ascii_whitespace() || c == '/')
                .unwrap_or(inner.len());
            let name = strip_ns(&inner[..name_end]);
            if name.eq_ignore_ascii_case(tag) {
                return Some(lt);
            }
        }
        pos = lt + 1 + gt + 1;
    }
    None
}

fn extract_next_block<'a>(xml: &'a str, tag: &str) -> Option<(usize, usize, &'a str)> {
    let start = find_tag_start(xml, tag)?;
    let after = &xml[start + 1..];
    let gt = after.find('>')?;
    let body_start = start + 1 + gt + 1;
    let close_rel = find_close_tag(&xml[body_start..], tag)?;
    let body = &xml[body_start..body_start + close_rel];
    let after_close = &xml[body_start + close_rel..];
    let close_gt = after_close.find('>')?;
    let total_len = (body_start - start) + close_rel + close_gt + 1;
    Some((start, total_len, body))
}

fn find_close_tag(haystack: &str, tag: &str) -> Option<usize> {
    let mut offset = 0;
    while let Some(rel) = haystack[offset..].find("</") {
        let pos = offset + rel;
        let after = &haystack[pos + 2..];
        let gt = after.find('>')?;
        let name = strip_ns(after[..gt].trim());
        if name.eq_ignore_ascii_case(tag) {
            return Some(pos);
        }
        offset = pos + 2 + gt + 1;
    }
    None
}

fn extract_first_tag_text(xml: &str, tag: &str) -> Option<String> {
    let (_, _, body) = extract_next_block(xml, tag)?;
    let text = decode_entities(body.trim()).trim().to_string();
    if text.is_empty() { None } else { Some(text) }
}

fn extract_all_tag_texts(xml: &str, tag: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cursor = 0;
    while let Some((start, len, body)) = extract_next_block(&xml[cursor..], tag) {
        let text = decode_entities(body.trim()).trim().to_string();
        if !text.is_empty() && !out.contains(&text) {
            out.push(text);
        }
        cursor += start + len;
    }
    out
}

fn extract_self_closing_or_open_tags(xml: &str, tag: &str) -> Vec<Vec<(String, String)>> {
    let mut out = Vec::new();
    let mut pos = 0;
    while let Some(rel) = xml[pos..].find('<') {
        let lt = pos + rel;
        let after = &xml[lt + 1..];
        let Some(gt) = after.find('>') else { break };
        let inner = after[..gt].trim();
        pos = lt + 1 + gt + 1;
        if inner.starts_with('/') || inner.starts_with('!') || inner.starts_with('?') {
            continue;
        }
        let name_end = inner
            .find(|c: char| c.is_ascii_whitespace() || c == '/')
            .unwrap_or(inner.len());
        if !strip_ns(&inner[..name_end]).eq_ignore_ascii_case(tag) {
            continue;
        }
        let attr_str = inner[name_end..].trim_end_matches('/').trim();
        out.push(parse_attrs(attr_str));
    }
    out
}

fn strip_ns(name: &str) -> &str {
    name.rsplit(':').next().unwrap_or(name)
}

fn parse_attrs(input: &str) -> Vec<(String, String)> {
    let mut attrs = Vec::new();
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let ks = i;
        while i < bytes.len() && bytes[i] != b'=' && !bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let key = input[ks..i].trim().to_ascii_lowercase();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let quote = bytes[i];
        let val = if quote == b'"' || quote == b'\'' {
            i += 1;
            let vs = i;
            while i < bytes.len() && bytes[i] != quote {
                i += 1;
            }
            let slice = &input[vs..i];
            if i < bytes.len() {
                i += 1;
            }
            decode_entities(slice)
        } else {
            let vs = i;
            while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            decode_entities(&input[vs..i])
        };
        if !key.is_empty() {
            attrs.push((key, val));
        }
    }
    attrs
}

fn attr_val<'a>(attrs: &'a [(String, String)], key: &str) -> Option<&'a str> {
    attrs
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v.as_str())
}

fn decode_entities(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    fn spawn_mock_opds_server() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        thread::spawn(move || {
            for stream_res in listener.incoming().take(12) {
                let Ok(mut stream) = stream_res else { break };
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let path = first_line.split_whitespace().nth(1).unwrap_or("/");

                let (status, ctype, body): (&str, &str, String) = if path.starts_with("/auth")
                    && !req.contains("Authorization: Basic")
                {
                    ("401 Unauthorized", "text/plain", "auth required".into())
                } else if path.starts_with("/opds/v2") {
                    (
                        "200 OK",
                        "application/opds+json",
                        json!({
                            "metadata": { "title": "Komga OPDS 2.0" },
                            "publications": [{
                                "metadata": {
                                    "identifier": "k-1",
                                    "title": "Frieren Vol.1",
                                    "author": [{"name": "Kanehito Yamada"}],
                                    "numberOfPages": 2
                                },
                                "images": [{ "href": "/covers/1.jpg" }],
                                "links": [{
                                    "rel": "http://vaemendis.net/opds-pse/stream",
                                    "href": "/pages/1/{pageNumber}"
                                }]
                            }]
                        })
                        .to_string(),
                    )
                } else {
                    (
                        "200 OK",
                        "application/atom+xml; charset=utf-8",
                        r#"<?xml version="1.0" encoding="utf-8"?>
                        <feed xmlns="http://www.w3.org/2005/Atom" xmlns:pse="http://vaemendis.net/opds-pse/ns">
                          <title>Home Komga Library</title>
                          <entry>
                            <id>book-1</id>
                            <title>Chainsaw Man Vol.1</title>
                            <author><name>Tatsuki Fujimoto</name></author>
                            <summary>Denji &amp; Pochita</summary>
                            <category label="Action" />
                            <link rel="http://opds-spec.org/image" href="/covers/csm.jpg" type="image/jpeg" />
                            <link rel="http://vaemendis.net/opds-pse/stream" href="/books/1/pages/{pageNumber}" pse:count="3" type="image/jpeg" />
                          </entry>
                        </feed>"#
                            .to_string(),
                    )
                };

                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        format!("http://{addr}")
    }

    #[test]
    fn opds_1_2_and_pse_and_opds_2_0_and_auth_work_end_to_end() {
        let base = spawn_mock_opds_server();

        // 1. OPDS 1.2 + OPDS-PSE streaming
        let client = OpdsClient::new(OpdsServerConfig {
            id: "home".into(),
            name: "Home Komga".into(),
            base_url: format!("{base}/opds/v1.2"),
            username: None,
            password: None,
            api_key: None,
            enabled: true,
        })
        .unwrap();

        let test_res = client.test_connection().unwrap();
        assert_eq!(test_res["catalog_title"], "Home Komga Library");
        assert_eq!(test_res["entry_count"], 1);

        let page = client.browse("opds:home", None, None, 1).unwrap();
        assert_eq!(page.entries.len(), 1);
        assert_eq!(page.entries[0].title, "Chainsaw Man Vol.1");
        assert_eq!(
            page.entries[0].description.as_deref(),
            Some("Denji & Pochita")
        );

        let chapters = client.get_chapters(&page.entries[0].key).unwrap();
        assert_eq!(chapters.len(), 1);
        let pages = client
            .get_pages(&page.entries[0].key, &chapters[0].key)
            .unwrap();
        assert_eq!(pages.len(), 3);
        assert!(pages[2].url.as_deref().unwrap().ends_with("/books/1/pages/2"));

        // 2. OPDS 2.0 JSON
        let client2 = OpdsClient::new(OpdsServerConfig {
            id: "komga2".into(),
            name: "Komga v2".into(),
            base_url: format!("{base}/opds/v2"),
            username: None,
            password: None,
            api_key: None,
            enabled: true,
        })
        .unwrap();
        let page2 = client2.browse("opds:komga2", None, None, 1).unwrap();
        assert_eq!(page2.entries.len(), 1);
        assert_eq!(page2.entries[0].title, "Frieren Vol.1");
        let ch2 = client2.get_chapters(&page2.entries[0].key).unwrap();
        let p2 = client2
            .get_pages(&page2.entries[0].key, &ch2[0].key)
            .unwrap();
        assert_eq!(p2.len(), 2);

        // 3. Auth failure classification
        let auth_fail = OpdsClient::new(OpdsServerConfig {
            id: "locked".into(),
            name: "Locked".into(),
            base_url: format!("{base}/auth"),
            username: None,
            password: None,
            api_key: None,
            enabled: true,
        })
        .unwrap();
        let err = auth_fail.test_connection().unwrap_err();
        let diag = SourceDiagnosis::from_anyhow(&err);
        assert_eq!(diag.kind, "auth");
    }
}
