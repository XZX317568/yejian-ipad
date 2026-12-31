//! Unified multi-ecosystem manga source hub (`UnifiedSourceHub`).
//!
//! Coordinates Aidoku `.aix` WASM sources, Mihon/Tachiyomi sources via
//! Suwayomi-Server, and sandboxed QuickJS JavaScript extensions behind a
//! single synchronous, thread-safe (`Clone + Send + Sync`) API.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::task::{Context as TaskContext, Poll, Wake, Waker};
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow};
use base64::Engine as _;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::catalog::{InstalledSource, SourceCatalog};
use crate::engine::{EngineOptions, SourceEngine};
use crate::http::{NetRequestData, add_web_cookies, set_site_user_agent};
use crate::repo::{RepoError, RepositoryIndex};
use crate::wasm::models::{
    Chapter, Filter, FilterTypeConfig, FilterValue, Manga, Page, PageContent, PublishingStatus,
    SortFilterValue, Viewer,
};

use super::js_source::{
    DEFAULT_JS_TIMEOUT, JsPrefsStore, JsSourceMeta, JsSourceRuntime, download_js_script,
    fetch_js_repo, sanitize_source_id,
};
use super::migration;
use super::models::{
    GlobalSearchReport, GlobalSearchSourceResult, JsRepoEntry, MigrationChapterInput,
    MigrationPreview, OpdsServerConfig, SourceDiagnosis, SourceEcosystem, SourceHealthState,
    SuwayomiExtensionInfo, SuwayomiServerConfig, UnifiedChapter, UnifiedFilterSpec,
    UnifiedListing, UnifiedManga, UnifiedMangaPage, UnifiedPage, UnifiedSourceInfo,
};
use super::opds::OpdsClient;
use super::shared_http;
use super::suwayomi::{SuwayomiClient, check_http_response, sniff_image_mime};
use crate::dedup::DedupRankContext;
use crate::network::{
    NetworkConfig, NetworkRuntimeStatus, get_all_source_telemetry, get_network_runtime_status,
    register_cookie_persist_hook, set_active_network_config, with_source_context,
};

mod aidoku_images;
mod download;
mod reading_options;
pub use reading_options::ReadingOptionsError;
mod parcel;
mod batch_preview;
mod probes;
mod watch;

const STATE_FILENAME: &str = "unified-sources.json";
const MAX_INDEX_REDIRECTS: u8 = 2;
// Allocate once per installed script, including a fresh load of the hub. A
// replacement may advertise exactly the same ID, URL and version as before.
static NEXT_JS_INSTANCE: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct PersistedCookieSite {
    url: String,
    cookies: Vec<(String, String)>,
    user_agent: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SourceHealthRecord {
    health: SourceHealthState,
    last_error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct HubStateFile {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    reading_options: BTreeMap<String, reading_options::Preferences>,
    #[serde(default)]
    aidoku_repos: Vec<String>,
    #[serde(default)]
    js_repos: Vec<String>,
    #[serde(default)]
    suwayomi_servers: Vec<SuwayomiServerConfig>,
    // Only remember retired local IDs. Never retain removed URLs or credentials.
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    retired_relays: std::collections::BTreeSet<String>,
    // A live WebView can hold references after closing the shelf. Not history.
    #[serde(skip)]
    viewed_relays: std::collections::BTreeSet<String>,
    #[serde(default)]
    suwayomi_sources: Vec<UnifiedSourceInfo>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    suwayomi_no_latest: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    opds_servers: Vec<OpdsServerConfig>,
    #[serde(default)]
    js_sources: Vec<JsSourceMeta>,
    #[serde(skip)]
    js_instances: BTreeMap<String, u64>,
    #[serde(default)]
    enabled_overrides: BTreeMap<String, bool>,
    #[serde(default)]
    health_records: BTreeMap<String, SourceHealthRecord>,
    #[serde(default)]
    cookies: BTreeMap<String, PersistedCookieSite>,
    #[serde(default)]
    network_config: NetworkConfig,
    #[serde(default)]
    auto_check_sources: bool,
}

#[derive(Debug)]
pub struct RelayIdentityConflict;

impl std::fmt::Display for RelayIdentityConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("此服务器编号已关联其他书架，请作为新服务器添加")
    }
}
impl std::error::Error for RelayIdentityConflict {}

enum SourceRef {
    Aidoku(String),
    Suwayomi { server_id: String, raw_source_id: String },
    Js(String),
    Opds(String),
}

struct HubInner {
    data_dir: PathBuf,
    js_dir: PathBuf,
    state_path: PathBuf,
    aidoku_catalog: SourceCatalog,
    state: Mutex<HubStateFile>,
    aidoku_engines: Mutex<HashMap<String, Arc<SourceEngine>>>,
    aidoku_pages: Mutex<aidoku_images::PageTable>,
    suwayomi_clients: Mutex<HashMap<String, SuwayomiClient>>,
    opds_clients: Mutex<HashMap<String, OpdsClient>>,
    js_runtimes: Mutex<HashMap<String, Arc<JsSourceRuntime>>>,
    latest_generation: AtomicU64,
    probes: probes::ProbeCache,
    state_writer: Mutex<()>,
    install_writer: Mutex<()>,
}

/// Thread-safe unified coordinator for Aidoku, Suwayomi/Mihon, and JS sources.
#[derive(Clone)]
pub struct UnifiedSourceHub {
    inner: Arc<HubInner>,
    trial: Option<Arc<TrialAdapters>>,
}

/// A fresh set of adapter instances per measurement. One site and one route
/// per set. Neither the next trial nor the live reader can reuse its catalogue.
#[derive(Default)]
struct TrialAdapters {
    js: Mutex<HashMap<String, Arc<JsSourceRuntime>>>,
    wasm: Mutex<HashMap<String, Arc<SourceEngine>>>,
    pages: Mutex<aidoku_images::PageTable>,
}

impl std::fmt::Debug for UnifiedSourceHub {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UnifiedSourceHub")
            .field("data_dir", &self.inner.data_dir)
            .finish()
    }
}

impl UnifiedSourceHub {
    /// Opens or initializes a hub backed by `data_dir`, loading
    /// `data_dir/unified-sources.json` and replaying persisted site cookies.
    pub fn open(data_dir: &Path) -> Result<Self> {
        let aidoku_dir = data_dir.join("aidoku-sources");
        let js_dir = data_dir.join("js-sources");
        std::fs::create_dir_all(data_dir)?;
        std::fs::create_dir_all(&aidoku_dir)?;
        std::fs::create_dir_all(&js_dir)?;

        let state_path = data_dir.join(STATE_FILENAME);
        let mut state: HubStateFile = if state_path.is_file() {
            let text = std::fs::read_to_string(&state_path)?;
            serde_json::from_str(&text).unwrap_or_default()
        } else {
            HubStateFile::default()
        };

        for meta in &state.js_sources {
            state.js_instances.insert(
                meta.full_id.clone(),
                NEXT_JS_INSTANCE.fetch_add(1, Ordering::Relaxed),
            );
        }

        // Replay persisted browser cookies & pinned UAs into shared HTTP jar.
        for site in state.cookies.values() {
            if !site.cookies.is_empty() {
                add_web_cookies(&site.url, &site.cookies);
            }
            if let Some(ua) = site.user_agent.as_deref()
                && !ua.trim().is_empty()
            {
                set_site_user_agent(&site.url, ua);
            }
        }

        // Sync persisted split-routing proxy, CF solver & dedup ranking config globally.
        set_active_network_config(state.network_config.clone());

        let mut clients = HashMap::new();
        for cfg in &state.suwayomi_servers {
            if let Ok(client) = SuwayomiClient::new(cfg.clone()) {
                if let Some(ids) = state.suwayomi_no_latest.get(&cfg.id) {
                    client.set_no_latest(ids.clone());
                }
                clients.insert(cfg.id.clone(), client);
            }
        }
        let mut opds_clients = HashMap::new();
        for cfg in &state.opds_servers {
            if let Ok(client) = OpdsClient::new(cfg.clone()) {
                opds_clients.insert(cfg.id.clone(), client);
            }
        }

        let hub = Self {
            trial: None,
            inner: Arc::new(HubInner {
                data_dir: data_dir.to_path_buf(),
                js_dir,
                state_path,
                aidoku_catalog: SourceCatalog::new(aidoku_dir),
                state: Mutex::new(state),
                aidoku_engines: Mutex::new(HashMap::new()),
                aidoku_pages: Mutex::default(),
                suwayomi_clients: Mutex::new(clients),
                opds_clients: Mutex::new(opds_clients),
                js_runtimes: Mutex::new(HashMap::new()),
                latest_generation: AtomicU64::new(0),
                probes: probes::ProbeCache::default(),
                state_writer: Mutex::new(()),
                install_writer: Mutex::new(()),
            }),
        };

        // Persist auto-solved Cloudflare cookies & pinned UAs across restarts.
        let hub_for_hook = hub.clone();
        register_cookie_persist_hook(Arc::new(move |url, cookies, ua| {
            let _ = hub_for_hook.set_cookies(url, cookies, ua);
        }));

        Ok(hub)
    }

    pub fn data_dir(&self) -> &Path {
        &self.inner.data_dir
    }

    /// Lists every known source across Aidoku, Suwayomi/Mihon, and JS ecosystems.
    pub fn list_sources(&self) -> Vec<UnifiedSourceInfo> {
        let state = self.inner.state.lock().clone();
        self.sources_in(&state)
    }

    /// Inventory and process-local JS installation IDs from one snapshot.
    pub fn list_sources_with_js_instances(&self) -> (Vec<UnifiedSourceInfo>, BTreeMap<String, u64>) {
        let state = self.inner.state.lock().clone();
        (self.sources_in(&state), state.js_instances)
    }

    fn sources_in(&self, state: &HubStateFile) -> Vec<UnifiedSourceInfo> {
        let mut sources = Vec::new();

        // 1. Aidoku WASM sources from local catalog.
        if let Ok(installed_list) = self.inner.aidoku_catalog.list() {
            for inst in installed_list {
                sources.push(aidoku_source_info(&inst, state));
            }
        }

        // 2. Cached Suwayomi/Mihon sources.
        for s in &state.suwayomi_sources {
            let mut info = s.clone();
            // Older snapshots used the relay URL for missing upstream metadata.
            if let Some(base) = &info.base_url
                && state.suwayomi_servers.iter().any(|relay| {
                    info.server_id.as_deref() == Some(relay.id.as_str())
                        && relay.base_url.trim_end_matches('/') == base.trim_end_matches('/')
                })
            {
                info.base_url = None;
            }
            if let Some(&enabled) = state.enabled_overrides.get(&info.id) {
                info.enabled = enabled;
            }
            if let Some(rec) = state.health_records.get(&info.id) {
                info.health = rec.health;
                info.last_error = rec.last_error.clone();
            }
            sources.push(info);
        }

        // 3. Installed JS extensions.
        for meta in &state.js_sources {
            let script_path = self.inner.js_dir.join(&meta.script_file);
            if !script_path.is_file() {
                continue;
            }
            let enabled = state
                .enabled_overrides
                .get(&meta.full_id)
                .copied()
                .unwrap_or(true);
            let (health, last_error) = state
                .health_records
                .get(&meta.full_id)
                .map(|r| (r.health, r.last_error.clone()))
                .unwrap_or((SourceHealthState::Healthy, None));
            sources.push(meta.to_source_info(enabled, health, last_error));
        }

        // 4. Configured OPDS / Komga / Kavita self-hosted servers.
        for cfg in &state.opds_servers {
            let full_id = format!("opds:{}", cfg.id);
            let enabled = state
                .enabled_overrides
                .get(&full_id)
                .copied()
                .unwrap_or(cfg.enabled);
            let (health, last_error) = state
                .health_records
                .get(&full_id)
                .map(|r| (r.health, r.last_error.clone()))
                .unwrap_or((SourceHealthState::Healthy, None));
            sources.push(UnifiedSourceInfo {
                id: full_id,
                ecosystem: SourceEcosystem::OpdsServer,
                name: cfg.name.clone(),
                lang: "multi".into(),
                version: "OPDS".into(),
                icon_url: None,
                base_url: Some(cfg.base_url.clone()),
                enabled,
                supports_filters: false,
                supports_listings: true,
                health,
                last_error,
                js_dialect: None,
                server_id: Some(cfg.id.clone()),
            });
        }

        sources
    }

    pub fn set_source_enabled(&self, id: &str, enabled: bool) -> Result<()> {
        let exists = self.list_sources().iter().any(|s| s.id == id);
        if !exists {
            return Err(anyhow::Error::new(SourceDiagnosis::not_found(format!(
                "source \"{id}\" not found"
            ))));
        }
        {
            let mut state = self.inner.state.lock();
            state.enabled_overrides.insert(id.to_string(), enabled);
        }
        self.inner.probes.forget(id);
        self.persist_state()
    }

    pub fn remove_source(&self, id: &str) -> Result<()> {
        let source = parse_source_ref(id)?;
        let _writer = matches!(&source, SourceRef::Aidoku(_) | SourceRef::Js(_))
            .then(|| self.inner.install_writer.lock());
        match source {
            SourceRef::Aidoku(raw_id) => {
                if let Some(engine) = self.inner.aidoku_engines.lock().remove(&raw_id) {
                    engine.close();
                }
                self.inner
                    .aidoku_catalog
                    .remove(&raw_id)
                    .map_err(|e| anyhow::Error::new(SourceDiagnosis::not_found(e.to_string())))?;
            }
            SourceRef::Suwayomi { .. } => {
                let mut state = self.inner.state.lock();
                let before = state.suwayomi_sources.len();
                state.suwayomi_sources.retain(|s| s.id != id);
                if state.suwayomi_sources.len() == before {
                    return Err(anyhow::Error::new(SourceDiagnosis::not_found(format!(
                        "Suwayomi source \"{id}\" not found"
                    ))));
                }
            }
            SourceRef::Js(raw_id) => {
                let removed = {
                    let mut state = self.inner.state.lock();
                    let pos = state
                        .js_sources
                        .iter()
                        .position(|m| m.full_id == id || m.raw_id == raw_id);
                    pos.map(|idx| {
                        let meta = state.js_sources.remove(idx);
                        state.js_instances.remove(&meta.full_id);
                        self.inner.js_runtimes.lock().remove(&meta.full_id);
                        meta
                    })
                };
                let Some(meta) = removed else {
                    return Err(anyhow::Error::new(SourceDiagnosis::not_found(format!(
                        "JS source \"{id}\" not found"
                    ))));
                };
                let script_path = self.inner.js_dir.join(&meta.script_file);
                let prefs_path = self.inner.js_dir.join(format!("{}.prefs.json", meta.raw_id));
                let _ = std::fs::remove_file(script_path);
                let _ = std::fs::remove_file(prefs_path);
            }
            SourceRef::Opds(server_id) => {
                self.remove_opds_server(&server_id)?;
                return Ok(());
            }
        }
        {
            let mut state = self.inner.state.lock();
            state.enabled_overrides.remove(id);
            state.health_records.remove(id);
        }
        self.inner.probes.forget(id);
        self.persist_state()
    }

    /// Injects browser cookies and an optional pinned User-Agent for `url`'s
    /// domain into the shared HTTP cookie jar and persists them to disk.
    pub fn set_cookies(
        &self,
        url: &str,
        cookies: &[(String, String)],
        user_agent: Option<&str>,
    ) -> Result<()> {
        let parsed = url::Url::parse(url).map_err(|e| {
            anyhow::Error::new(SourceDiagnosis::broken(format!(
                "invalid cookie URL \"{url}\": {e}"
            )))
        })?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(anyhow::Error::new(SourceDiagnosis::broken(format!(
                "unsupported cookie URL scheme \"{}\"",
                parsed.scheme()
            ))));
        }
        let host = parsed
            .host_str()
            .ok_or_else(|| {
                anyhow::Error::new(SourceDiagnosis::broken(format!(
                    "cookie URL \"{url}\" has no host"
                )))
            })?
            .to_ascii_lowercase();

        add_web_cookies(url, cookies);
        let ua_clean = user_agent
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if let Some(ua) = ua_clean.as_deref() {
            set_site_user_agent(url, ua);
        }

        {
            let mut state = self.inner.state.lock();
            let entry = state.cookies.entry(host).or_insert_with(|| PersistedCookieSite {
                url: url.to_string(),
                cookies: Vec::new(),
                user_agent: None,
            });
            entry.url = url.to_string();
            for (k, v) in cookies {
                if let Some(existing) = entry.cookies.iter_mut().find(|(ek, _)| ek == k) {
                    existing.1 = v.clone();
                } else {
                    entry.cookies.push((k.clone(), v.clone()));
                }
            }
            if let Some(ua) = ua_clean {
                entry.user_agent = Some(ua);
            }
        }
        self.persist_state()
    }

    // -----------------------------------------------------------------------
    // Aidoku Ecosystem
    // -----------------------------------------------------------------------

    pub fn list_aidoku_repos(&self) -> Vec<String> {
        normalize_repo_list(&self.inner.state.lock().aidoku_repos)
    }

    pub fn add_aidoku_repo(&self, url: &str) -> Result<RepositoryIndex> {
        let trimmed = url.trim();
        let index = fetch_aidoku_index_following_redirects(trimmed, 0)?;
        {
            let mut state = self.inner.state.lock();
            if !state
                .aidoku_repos
                .iter()
                .any(|existing| existing.trim() == trimmed)
            {
                state.aidoku_repos.push(trimmed.to_string());
            }
        }
        self.persist_state()?;
        Ok(index)
    }

    pub fn remove_aidoku_repo(&self, url: &str) -> Result<bool> {
        let target = url.trim();
        if target.is_empty() {
            return Ok(false);
        }
        let removed = {
            let mut state = self.inner.state.lock();
            let before = state.aidoku_repos.len();
            state
                .aidoku_repos
                .retain(|existing| existing != url && existing.trim() != target);
            state.aidoku_repos.len() < before
        };
        if removed {
            self.persist_state()?;
        }
        Ok(removed)
    }

    pub fn fetch_aidoku_repo_index(&self, url: &str) -> Result<Value> {
        let index = fetch_aidoku_index_following_redirects(url.trim(), 0)?;
        serde_json::to_value(index)
            .map_err(|e| anyhow!("serializing Aidoku repository index: {e}"))
    }

    pub fn install_aidoku_from_url(&self, url: &str) -> Result<UnifiedSourceInfo> {
        self.install_aidoku_from_url_checked(url, None)
    }

    pub fn install_aidoku_from_url_checked(
        &self,
        url: &str,
        create_only: Option<&str>,
    ) -> Result<UnifiedSourceInfo> {
        let parsed = url::Url::parse(url).map_err(|e| {
            anyhow::Error::new(SourceDiagnosis::broken(format!(
                "invalid Aidoku package URL \"{url}\": {e}"
            )))
        })?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(anyhow::Error::new(SourceDiagnosis::broken(format!(
                "unsupported Aidoku URL scheme \"{}\"",
                parsed.scheme()
            ))));
        }
        let http = shared_http()?;
        let resp = http.send(NetRequestData {
            method: "GET".into(),
            url: url.to_string(),
            headers: vec![("Accept".into(), "application/zip, */*".into())],
            body: None,
            timeout_ms: 30_000,
        });
        check_http_response(url, &resp)?;
        self.install_aidoku_bytes_checked(&resp.body, create_only)
    }

    pub fn install_aidoku_bytes(&self, bytes: &[u8]) -> Result<UnifiedSourceInfo> {
        self.install_aidoku_bytes_checked(bytes, None)
    }

    pub fn install_aidoku_bytes_checked(
        &self,
        bytes: &[u8],
        create_only: Option<&str>,
    ) -> Result<UnifiedSourceInfo> {
        let _writer = self.inner.install_writer.lock();
        let installed = self
            .inner
            .aidoku_catalog
            .install_aix_bytes_checked(bytes, create_only)
            .map_err(|e| anyhow::Error::new(SourceDiagnosis::broken(e.to_string())))?;
        // Evict any cached engine for this source ID so the updated module loads fresh.
        if let Some(old) = self
            .inner
            .aidoku_engines
            .lock()
            .remove(&installed.manifest.id)
        {
            old.close();
        }
        self.inner.probes.forget(&format!("aidoku:{}", installed.manifest.id));
        let state = self.inner.state.lock().clone();
        Ok(aidoku_source_info(&installed, &state))
    }

    // -----------------------------------------------------------------------
    // Suwayomi / Mihon Ecosystem
    // -----------------------------------------------------------------------

    pub fn list_suwayomi_servers(&self) -> Vec<SuwayomiServerConfig> {
        self.inner.state.lock().suwayomi_servers.clone()
    }

    pub fn upsert_suwayomi_server(
        &self,
        cfg: SuwayomiServerConfig,
    ) -> Result<SuwayomiServerConfig> {
        self.upsert_suwayomi_checked(cfg, None)
    }

    /// The mobile API supplies its previous snapshot and whether durable
    /// local records depend on this address. The check and publication share
    /// the state lock with shelf reads. No DB or network calls under the lock.
    pub fn upsert_suwayomi_checked(
        &self,
        mut cfg: SuwayomiServerConfig,
        previous: Option<(Option<&SuwayomiServerConfig>, bool)>,
    ) -> Result<SuwayomiServerConfig> {
        let trimmed_id = cfg.id.trim().replace(':', "_");
        if trimmed_id.is_empty() {
            let slug = sanitize_source_id(&cfg.name);
            cfg.id = if slug.is_empty() {
                "suwayomi".to_string()
            } else {
                slug
            };
        } else {
            cfg.id = trimmed_id;
        }
        if cfg.name.trim().is_empty() {
            cfg.name = cfg.id.clone();
        }
        if cfg.auth_mode.trim().is_empty() {
            cfg.auth_mode = "none".into();
        }

        let client = SuwayomiClient::new(cfg.clone())?;
        cfg.base_url = client.base_url().to_string();
        {
            let mut state = self.inner.state.lock();
            let current = state.suwayomi_servers.iter().find(|s| s.id == cfg.id);
            let moved = current.is_none_or(|old| old.base_url.trim_end_matches('/') != cfg.base_url);
            if state.retired_relays.contains(&cfg.id)
                || (moved && state.viewed_relays.contains(&cfg.id))
                || previous.is_some_and(|(old, in_use)| old != current || (moved && in_use))
            {
                return Err(RelayIdentityConflict.into());
            }
            if let Some(slot) = state.suwayomi_servers.iter_mut().find(|s| s.id == cfg.id) {
                *slot = cfg.clone();
            } else {
                state.suwayomi_servers.push(cfg.clone());
            }
            self.inner.suwayomi_clients.lock().insert(cfg.id.clone(), client);
        }
        self.persist_state()?;
        Ok(cfg)
    }

    pub fn remove_suwayomi_server(&self, server_id: &str) -> Result<()> {
        let removed = {
            let mut state = self.inner.state.lock();
            let before = state.suwayomi_servers.len();
            if state.suwayomi_servers.iter().any(|s| s.id == server_id) {
                state.retired_relays.insert(server_id.to_owned());
                self.inner.suwayomi_clients.lock().remove(server_id);
            }
            state.suwayomi_servers.retain(|s| s.id != server_id);
            state.suwayomi_no_latest.remove(server_id);
            let removed_ids: Vec<String> = state
                .suwayomi_sources
                .iter()
                .filter(|s| s.server_id.as_deref() == Some(server_id))
                .map(|s| s.id.clone())
                .collect();
            state
                .suwayomi_sources
                .retain(|s| s.server_id.as_deref() != Some(server_id));
            for sid in removed_ids {
                state.enabled_overrides.remove(&sid);
                state.health_records.remove(&sid);
            }
            state.suwayomi_servers.len() < before
        };
        if !removed {
            return Err(anyhow::Error::new(SourceDiagnosis::not_found(format!(
                "Suwayomi server \"{server_id}\" not found"
            ))));
        }
        self.persist_state()
    }

    pub fn test_suwayomi_server(&self, server_id: &str) -> Result<Value> {
        let client = self.get_suwayomi_client(server_id)?;
        client.test_connection()
    }

    pub fn sync_suwayomi_sources(&self, server_id: &str) -> Result<Vec<UnifiedSourceInfo>> {
        let client = self.get_suwayomi_client(server_id)?;
        let fetched = client.list_sources()?;
        let synced = {
            let mut state = self.inner.state.lock();
            if !state.suwayomi_servers.contains(client.config()) {
                return Err(RelayIdentityConflict.into());
            }
            state
                .suwayomi_sources
                .retain(|s| s.server_id.as_deref() != Some(server_id));
            let mut merged = Vec::with_capacity(fetched.len());
            for mut src in fetched {
                if let Some(&en) = state.enabled_overrides.get(&src.id) {
                    src.enabled = en;
                }
                if let Some(rec) = state.health_records.get(&src.id) {
                    src.health = rec.health;
                    src.last_error = rec.last_error.clone();
                }
                merged.push(src);
            }
            state.suwayomi_no_latest.insert(server_id.to_owned(),client.no_latest());
            state.suwayomi_sources.extend(merged.clone());
            merged
        };
        self.persist_state()?;
        Ok(synced)
    }

    /// Read-only, opt-in: bookmarks are never written to either side.
    pub fn suwayomi_library(
        &self,
        server_id: &str,
        query: &str,
        first: usize,
        after: Option<i32>,
    ) -> Result<super::suwayomi::LibraryPage> {
        if !(1..=48).contains(&first) || after.is_some_and(|key| key < 1)
            || query.chars().count() > 200 {
            return Err(SourceDiagnosis::broken("书架查询参数不正确").into());
        }
        let config = {
            let mut state = self.inner.state.lock();
            let cfg = state.suwayomi_servers.iter()
                .find(|s| s.id == server_id).cloned()
                .ok_or_else(|| SourceDiagnosis::not_found("服务器已移除"))?;
            // Even an empty/in-flight view has a refresh action for this id.
            // Pin before crossing the network, not when a first book arrives.
            state.viewed_relays.insert(server_id.to_owned());
            cfg
        };
        // Capability failures here must not change the protocol used for
        // chapter ids by the existing reader.
        let client = SuwayomiClient::new(config.clone())?;
        let mut page = client.library_page(query.trim(), first, after)?;
        let state = self.inner.state.lock();
        if !state.suwayomi_servers.contains(&config) {
            return Err(SourceDiagnosis::not_found("服务器已更换，请刷新").into());
        }
        for entry in &mut page.entries {
            let id = &entry.manga.source_id;
            entry.available &= state.suwayomi_sources.iter().any(|s| {
                &s.id == id && s.server_id.as_deref() == Some(server_id)
                    && state.enabled_overrides.get(id).copied().unwrap_or(s.enabled)
            });
            if !entry.available {
                entry.manga.cover_url = None;
            }
        }
        Ok(page)
    }

    pub fn list_suwayomi_extensions(&self, server_id: &str) -> Result<Vec<SuwayomiExtensionInfo>> {
        let client = self.get_suwayomi_client(server_id)?;
        client.list_extensions()
    }

    pub fn install_suwayomi_extension(
        &self,
        server_id: &str,
        pkg_name: &str,
        uninstall: bool,
    ) -> Result<()> {
        let client = self.get_suwayomi_client(server_id)?;
        client.install_extension(pkg_name, uninstall)
    }

    // -----------------------------------------------------------------------
    // JS Extension Ecosystem
    // -----------------------------------------------------------------------

    pub fn list_js_repos(&self) -> Vec<String> {
        normalize_repo_list(&self.inner.state.lock().js_repos)
    }

    pub fn import_js_source(
        &self,
        script: &str,
        filename_hint: Option<&str>,
    ) -> Result<UnifiedSourceInfo> {
        self.import_js_source_checked(script, filename_hint, None)
    }

    pub fn import_js_source_checked(
        &self,
        script: &str,
        filename_hint: Option<&str>,
        create_only: Option<&str>,
    ) -> Result<UnifiedSourceInfo> {
        let prefs = JsPrefsStore::in_memory();
        let probe = JsSourceRuntime::from_script_checked(
            script,
            filename_hint,
            prefs.clone(),
            DEFAULT_JS_TIMEOUT,
            create_only,
        )?;
        let meta = probe.meta();
        let script_path = self.inner.js_dir.join(&meta.script_file);
        let prefs_path = self.inner.js_dir.join(format!("{}.prefs.json", meta.raw_id));
        let _writer = self.inner.install_writer.lock();
        let runtime = if create_only.is_some() {
            use std::io::Write;
            let occupied = self.inner.state.lock().js_sources.iter().any(|m| {
                m.full_id.eq_ignore_ascii_case(&meta.full_id)
                    || m.raw_id.eq_ignore_ascii_case(&meta.raw_id)
                    || m.script_file.eq_ignore_ascii_case(&meta.script_file)
            });
            if occupied || prefs_path.try_exists()? || script_path.try_exists()? {
                return Err(anyhow!("JS 来源或文件已存在，已跳过以免覆盖"));
            }
            // Keep the validated instance. A second init could return a different ID.
            let mut file = std::fs::File::create_new(&script_path)?;
            let result = file.write_all(script.as_bytes());
            drop(file);
            if let Err(err) = result
                .map_err(anyhow::Error::from)
                .and_then(|_| prefs.bind_new(prefs_path))
            {
                let _ = std::fs::remove_file(&script_path);
                return Err(err);
            }
            Arc::new(probe)
        } else {
            // Manual upgrades retain the existing preferences and replacement semantics.
            std::fs::create_dir_all(&self.inner.js_dir)?;
            std::fs::write(&script_path, script)?;
            Arc::new(JsSourceRuntime::from_script(
                script,
                filename_hint,
                JsPrefsStore::open(prefs_path),
                DEFAULT_JS_TIMEOUT,
            )?)
        };
        let final_meta = runtime.meta().clone();

        let info = {
            let mut state = self.inner.state.lock();
            if let Some(slot) = state
                .js_sources
                .iter_mut()
                .find(|m| m.full_id == final_meta.full_id)
            {
                *slot = final_meta.clone();
            } else {
                state.js_sources.push(final_meta.clone());
            }
            let enabled = state
                .enabled_overrides
                .get(&final_meta.full_id)
                .copied()
                .unwrap_or(true);
            state.health_records.insert(
                final_meta.full_id.clone(),
                SourceHealthRecord {
                    health: SourceHealthState::Healthy,
                    last_error: None,
                },
            );
            // Publish the replacement cache entry and its ID together. Never
            // expose a new installation with the previous runtime still cached.
            self.inner
                .js_runtimes
                .lock()
                .insert(final_meta.full_id.clone(), runtime);
            state.js_instances.insert(
                final_meta.full_id.clone(),
                NEXT_JS_INSTANCE.fetch_add(1, Ordering::Relaxed),
            );
            final_meta.to_source_info(enabled, SourceHealthState::Healthy, None)
        };

        self.inner.probes.forget(&final_meta.full_id);
        self.persist_state()?;
        Ok(info)
    }

    pub fn install_js_repo(&self, repo_url: &str) -> Result<Vec<JsRepoEntry>> {
        let trimmed = repo_url.trim();
        let entries = fetch_js_repo(trimmed)?;
        {
            let mut state = self.inner.state.lock();
            if !state.js_repos.iter().any(|u| u.trim() == trimmed) {
                state.js_repos.push(trimmed.to_string());
            }
        }
        self.persist_state()?;
        Ok(entries)
    }

    pub fn remove_js_repo(&self, url: &str) -> Result<bool> {
        let target = url.trim();
        if target.is_empty() {
            return Ok(false);
        }
        let removed = {
            let mut state = self.inner.state.lock();
            let before = state.js_repos.len();
            state
                .js_repos
                .retain(|existing| existing != url && existing.trim() != target);
            state.js_repos.len() < before
        };
        if removed {
            self.persist_state()?;
        }
        Ok(removed)
    }

    pub fn fetch_js_repo_index(&self, url: &str) -> Result<Value> {
        let trimmed = url.trim();
        let entries = fetch_js_repo(trimmed)?;
        Ok(json!({
            "url": trimmed,
            "entries": entries,
            "sources": entries,
        }))
    }

    pub fn install_js_from_url(&self, url: &str) -> Result<UnifiedSourceInfo> {
        self.install_js_from_url_checked(url, None)
    }

    pub fn install_js_from_url_checked(
        &self,
        url: &str,
        create_only: Option<&str>,
    ) -> Result<UnifiedSourceInfo> {
        let script = download_js_script(url)?;
        let hint = url::Url::parse(url)
            .ok()
            .and_then(|u| {
                u.path_segments()
                    .and_then(|mut s| s.next_back().map(str::to_string))
            })
            .filter(|s| !s.is_empty());
        self.import_js_source_checked(&script, hint.as_deref(), create_only)
    }

    /// Configures execution timeout for a loaded JS source (primarily useful
    /// for tightening budgets on untrusted sources or testing timeout recovery).
    pub fn set_js_source_timeout(&self, source_id: &str, timeout: Duration) -> Result<()> {
        let runtime = self.get_js_runtime(source_id)?;
        runtime.set_timeout(timeout);
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Unified Browse / Details / Chapters / Pages / Image Proxy
    // -----------------------------------------------------------------------

    pub fn get_listings(&self, source_id: &str) -> Result<Vec<UnifiedListing>> {
        let res = with_source_context(source_id, || match parse_source_ref(source_id)? {
            SourceRef::Aidoku(raw_id) => {
                let engine = self.get_aidoku_engine(&raw_id)?;
                let listings = block_on_future(engine.listings())
                    .map_err(|e| anyhow::Error::new(SourceDiagnosis::from_source_error(&e)))?;
                Ok(listings
                    .into_iter()
                    .map(|l| UnifiedListing {
                        id: l.id,
                        name: l.name,
                    })
                    .collect())
            }
            SourceRef::Suwayomi {
                server_id,
                raw_source_id,
            } => {
                let client = self.get_suwayomi_client(&server_id)?;
                client.get_listings(&raw_source_id)
            }
            SourceRef::Js(_) => {
                let runtime = self.get_js_runtime(source_id)?;
                runtime.get_listings()
            }
            SourceRef::Opds(server_id) => {
                let client = self.get_opds_client(&server_id)?;
                client.get_listings()
            }
        });
        self.record_outcome(source_id, res)
    }

    pub fn get_filters(&self, source_id: &str) -> Result<Vec<UnifiedFilterSpec>> {
        self.filter_sheet(source_id).map(|(specs, _, _)| specs)
    }

    /// HTTP clients can opt into lossless controls without changing the old Rust model.
    pub fn filter_sheet(&self, source_id: &str) -> Result<(Vec<UnifiedFilterSpec>, Option<Vec<Value>>, bool)> {
        let res = with_source_context(source_id, || match parse_source_ref(source_id)? {
            SourceRef::Aidoku(raw_id) => {
                let engine = self.get_aidoku_engine(&raw_id)?;
                let filters = block_on_future(engine.filters())
                    .map_err(|e| anyhow::Error::new(SourceDiagnosis::from_source_error(&e)))?;
                Ok((filters.iter().map(aidoku_filter_to_unified).collect(),
                    Some(super::controls::aidoku_controls(&filters)), engine.manifest().hides_filters_while_searching))
            }
            SourceRef::Suwayomi {
                server_id,
                raw_source_id,
            } => {
                let client = self.get_suwayomi_client(&server_id)?;
                client.filter_sheet(&raw_source_id)
            }
            SourceRef::Js(_) => {
                let runtime = self.get_js_runtime(source_id)?;
                Ok((runtime.get_filters()?, None, false))
            }
            SourceRef::Opds(_) => Ok((Vec::new(), None, false)),
        });
        self.record_outcome(source_id, res)
    }

    pub fn browse(
        &self,
        source_id: &str,
        query: Option<&str>,
        listing_id: Option<&str>,
        filters: Value,
        page: u32,
    ) -> Result<UnifiedMangaPage> {
        let page = page.max(1);
        let res = with_source_context(source_id, || match parse_source_ref(source_id)? {
            SourceRef::Aidoku(raw_id) => {
                let engine = self.get_aidoku_engine(&raw_id)?;
                let trimmed_q = query.map(str::trim).filter(|q| !q.is_empty());
                let fv = json_to_aidoku_filters(&filters);
                let page_res = if trimmed_q.is_some() || !fv.is_empty() {
                    block_on_future(engine.search_page(trimmed_q.unwrap_or_default(), page as i32, fv))
                } else if let Some(lid) = listing_id.filter(|s| !s.trim().is_empty()) {
                    block_on_future(engine.browse(lid, page as i32))
                } else {
                    if let Ok(listings) = block_on_future(engine.listings())
                        && let Some(first) = listings.first()
                    {
                        block_on_future(engine.browse(&first.id, page as i32))
                    } else {
                        block_on_future(engine.search_page("", page as i32, Vec::new()))
                    }
                }
                .map_err(|e| anyhow::Error::new(SourceDiagnosis::from_source_error(&e)))?;

                Ok(UnifiedMangaPage {
                    entries: page_res
                        .entries
                        .iter()
                        .map(|m| aidoku_manga_to_unified(source_id, m))
                        .collect(),
                    has_next_page: page_res.has_next_page,
                })
            }
            SourceRef::Suwayomi {
                server_id,
                raw_source_id,
            } => {
                let client = self.get_suwayomi_client(&server_id)?;
                client.browse(source_id, &raw_source_id, query, listing_id, &filters, page)
            }
            SourceRef::Js(_) => {
                let runtime = self.get_js_runtime(source_id)?;
                runtime.browse(query, listing_id, &filters, page)
            }
            SourceRef::Opds(server_id) => {
                let client = self.get_opds_client(&server_id)?;
                client.browse(source_id, query, listing_id, page)
            }
        });
        self.record_outcome(source_id, res)
    }

    pub fn get_manga_details(&self, source_id: &str, manga_key: &str) -> Result<UnifiedManga> {
        let res = with_source_context(source_id, || match parse_source_ref(source_id)? {
            SourceRef::Aidoku(raw_id) => {
                let engine = self.get_aidoku_engine(&raw_id)?;
                let manga = block_on_future(engine.manga_details(manga_key))
                    .map_err(|e| anyhow::Error::new(SourceDiagnosis::from_source_error(&e)))?;
                Ok(aidoku_manga_to_unified(source_id, &manga))
            }
            SourceRef::Suwayomi { server_id, .. } => {
                let client = self.get_suwayomi_client(&server_id)?;
                client.get_manga_details(source_id, manga_key)
            }
            SourceRef::Js(_) => {
                let runtime = self.get_js_runtime(source_id)?;
                runtime.get_manga_details(manga_key)
            }
            SourceRef::Opds(server_id) => {
                let client = self.get_opds_client(&server_id)?;
                client.get_manga_details(source_id, manga_key)
            }
        });
        self.record_outcome(source_id, res)
    }

    pub fn get_chapters(&self, source_id: &str, manga_key: &str) -> Result<Vec<UnifiedChapter>> {
        let res = with_source_context(source_id, || match parse_source_ref(source_id)? {
            SourceRef::Aidoku(raw_id) => {
                let engine = self.get_aidoku_engine(&raw_id)?;
                let chapters = block_on_future(engine.chapters(manga_key))
                    .map_err(|e| anyhow::Error::new(SourceDiagnosis::from_source_error(&e)))?;
                Ok(chapters.iter().map(aidoku_chapter_to_unified).collect())
            }
            SourceRef::Suwayomi { server_id, .. } => {
                let client = self.get_suwayomi_client(&server_id)?;
                client.get_chapters(manga_key)
            }
            SourceRef::Js(_) => {
                let runtime = self.get_js_runtime(source_id)?;
                runtime.get_chapters(manga_key)
            }
            SourceRef::Opds(server_id) => {
                let client = self.get_opds_client(&server_id)?;
                client.get_chapters(manga_key)
            }
        });
        self.record_outcome(source_id, res)
    }

    pub fn get_pages(
        &self,
        source_id: &str,
        manga_key: &str,
        chapter_key: &str,
    ) -> Result<Vec<UnifiedPage>> {
        let res = with_source_context(source_id, || match parse_source_ref(source_id)? {
            SourceRef::Aidoku(raw_id) => {
                let engine = self.get_aidoku_engine(&raw_id)?;
                let pages = block_on_future(engine.pages_for(manga_key, chapter_key))
                    .map_err(|e| anyhow::Error::new(SourceDiagnosis::from_source_error(&e)))?;
                self.bind_aidoku_pages(&engine, pages)
            }
            SourceRef::Suwayomi { server_id, .. } => {
                let client = self.get_suwayomi_client(&server_id)?;
                client.get_pages(manga_key, chapter_key)
            }
            SourceRef::Js(_) => {
                let runtime = self.get_js_runtime(source_id)?;
                runtime.get_pages(manga_key, chapter_key)
            }
            SourceRef::Opds(server_id) => {
                let client = self.get_opds_client(&server_id)?;
                client.get_pages(manga_key, chapter_key)
            }
        });
        self.record_outcome(source_id, res)
    }

    pub fn fetch_image(
        &self,
        source_id: &str,
        url: &str,
        headers: &BTreeMap<String, String>,
    ) -> Result<(Vec<u8>, String)> {
        self.fetch_image_for(source_id, url, headers, false)
    }

    /// Page-list callers opt in. A cover can use exactly the same URL.
    pub fn fetch_page_image(
        &self,
        source_id: &str,
        url: &str,
        headers: &BTreeMap<String, String>,
    ) -> Result<(Vec<u8>, String)> {
        self.fetch_image_for(source_id, url, headers, true)
    }

    fn fetch_image_for(
        &self,
        source_id: &str,
        url: &str,
        headers: &BTreeMap<String, String>,
        page_image: bool,
    ) -> Result<(Vec<u8>, String)> {
        if Self::is_page_reference(url) && !source_id.starts_with("aidoku:") {
            return Err(aidoku_images::expired());
        }
        if source_id.trim().is_empty() {
            let parsed = url::Url::parse(url).map_err(|e| {
                anyhow::Error::new(SourceDiagnosis::broken(format!(
                    "invalid image URL \"{url}\": {e}"
                )))
            })?;
            if !matches!(parsed.scheme(), "http" | "https") {
                return Err(anyhow::Error::new(SourceDiagnosis::broken(format!(
                    "unsupported image URL scheme \"{}\"",
                    parsed.scheme()
                ))));
            }
            let req_headers: Vec<(String, String)> = headers
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            let http = shared_http()?;
            let resp = http.send(NetRequestData {
                method: "GET".into(),
                url: url.to_string(),
                headers: req_headers,
                body: None,
                timeout_ms: 20_000,
            });
            check_http_response(url, &resp)?;
            let content_type = resp
                .header("content-type")
                .map(|ct| ct.split(';').next().unwrap_or(ct).trim().to_string())
                .filter(|ct| !ct.is_empty())
                .unwrap_or_else(|| sniff_image_mime(&resp.body).to_string());
            return Ok((resp.body, content_type));
        }

        let res = with_source_context(source_id, || match parse_source_ref(source_id)? {
            SourceRef::Aidoku(raw_id) => {
                let engine = self.get_aidoku_engine(&raw_id)?;
                self.fetch_aidoku_image(&engine, url, headers)
            }
            SourceRef::Suwayomi { server_id, .. } => {
                let client = self.get_suwayomi_client(&server_id)?;
                client.fetch_image_for(url, headers, page_image)
            }
            SourceRef::Js(_) => {
                let runtime = self.get_js_runtime(source_id)?;
                runtime.fetch_image(url, headers)
            }
            SourceRef::Opds(server_id) => {
                let client = self.get_opds_client(&server_id)?;
                client.fetch_image(url, headers)
            }
        });
        self.record_outcome(source_id, res)
    }

    /// Concurrently searches enabled (or explicitly selected) sources with a
    /// `generation` guard, bounded worker pool (`max_concurrency`), and full
    /// per-source failure/panic isolation.
    pub fn global_search(
        &self,
        generation: u64,
        query: &str,
        source_ids: Option<Vec<String>>,
        max_concurrency: usize,
    ) -> GlobalSearchReport {
        self.inner
            .latest_generation
            .fetch_max(generation, Ordering::SeqCst);

        let all_sources = self.list_sources();
        let mut by_id: HashMap<String, UnifiedSourceInfo> = all_sources
            .iter()
            .cloned()
            .map(|s| (s.id.clone(), s))
            .collect();

        let mut planned: Vec<Result<UnifiedSourceInfo, (String, SourceDiagnosis)>> = Vec::new();
        match source_ids {
            Some(ids) if !ids.is_empty() => {
                for id in ids {
                    if let Some(info) = by_id.remove(&id) {
                        planned.push(Ok(info));
                    } else {
                        planned.push(Err((
                            id.clone(),
                            SourceDiagnosis::not_found(format!("source \"{id}\" not found")),
                        )));
                    }
                }
            }
            _ => {
                for info in all_sources {
                    if info.enabled {
                        planned.push(Ok(info));
                    }
                }
            }
        }

        let total = planned.len();
        if total == 0 {
            return GlobalSearchReport {
                generation,
                query: query.to_string(),
                results: Vec::new(),
            };
        }

        let slots: Arc<Mutex<Vec<Option<GlobalSearchSourceResult>>>> =
            Arc::new(Mutex::new(vec![None; total]));
        let mut work_queue = VecDeque::new();

        for (idx, item) in planned.into_iter().enumerate() {
            match item {
                Ok(info) => work_queue.push_back((idx, info)),
                Err((missing_id, diag)) => {
                    let eco = infer_ecosystem(&missing_id);
                    slots.lock()[idx] = Some(GlobalSearchSourceResult {
                        source_id: missing_id.clone(),
                        source_name: missing_id,
                        ecosystem: eco,
                        entries: Vec::new(),
                        has_next_page: false,
                        elapsed_ms: 0,
                        error: Some(diag),
                    });
                }
            }
        }

        let workers = max_concurrency.max(1).min(work_queue.len().max(1));
        if workers <= 1 {
            while let Some((idx, info)) = work_queue.pop_front() {
                if self.inner.latest_generation.load(Ordering::SeqCst) > generation {
                    break;
                }
                let item = self.search_one_isolated(&info, query);
                slots.lock()[idx] = Some(item);
            }
        } else {
            let queue = Arc::new(Mutex::new(work_queue));
            std::thread::scope(|scope| {
                for _ in 0..workers {
                    let hub = self.clone();
                    let queue = Arc::clone(&queue);
                    let slots = Arc::clone(&slots);
                    scope.spawn(move || {
                        loop {
                            if hub.inner.latest_generation.load(Ordering::SeqCst) > generation {
                                break;
                            }
                            let next = queue.lock().pop_front();
                            let Some((idx, info)) = next else {
                                break;
                            };
                            let item = hub.search_one_isolated(&info, query);
                            slots.lock()[idx] = Some(item);
                        }
                    });
                }
            });
        }

        let results = slots
            .lock()
            .drain(..)
            .flatten()
            .collect::<Vec<GlobalSearchSourceResult>>();

        GlobalSearchReport {
            generation,
            query: query.to_string(),
            results,
        }
    }

    /// Computes a lossless cross-source chapter migration preview.
    pub fn preview_migration(
        from_source_id: &str,
        to_source_id: &str,
        old_chapters: &[MigrationChapterInput],
        new_chapters: &[UnifiedChapter],
    ) -> MigrationPreview {
        migration::preview_migration(from_source_id, to_source_id, old_chapters, new_chapters)
    }

    // -----------------------------------------------------------------------
    // Internal Helpers
    // -----------------------------------------------------------------------

    /// One enabled source within an independently cancellable progressive search.
    pub fn search_one_isolated(
        &self,
        info: &UnifiedSourceInfo,
        query: &str,
    ) -> GlobalSearchSourceResult {
        let started = Instant::now();
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            self.browse(&info.id, Some(query), None, Value::Null, 1)
        }));
        let elapsed_ms = started.elapsed().as_millis() as u64;

        match outcome {
            Ok(Ok(page)) => GlobalSearchSourceResult {
                source_id: info.id.clone(),
                source_name: info.name.clone(),
                ecosystem: info.ecosystem,
                entries: page.entries,
                has_next_page: page.has_next_page,
                elapsed_ms,
                error: None,
            },
            Ok(Err(err)) => GlobalSearchSourceResult {
                source_id: info.id.clone(),
                source_name: info.name.clone(),
                ecosystem: info.ecosystem,
                entries: Vec::new(),
                has_next_page: false,
                elapsed_ms,
                error: Some(SourceDiagnosis::from_anyhow(&err)),
            },
            Err(_) => {
                let diag = SourceDiagnosis::broken(format!(
                    "source \"{}\" panicked during search",
                    info.id
                ));
                let _ = self.record_outcome::<()>(
                    &info.id,
                    Err(anyhow::Error::new(diag.clone())),
                );
                GlobalSearchSourceResult {
                    source_id: info.id.clone(),
                    source_name: info.name.clone(),
                    ecosystem: info.ecosystem,
                    entries: Vec::new(),
                    has_next_page: false,
                    elapsed_ms,
                    error: Some(diag),
                }
            }
        }
    }

    fn record_outcome<T>(&self, source_id: &str, result: Result<T>) -> Result<T> {
        // A probe may deliberately try an unavailable alternative. Its intermediate
        // calls must never overwrite a normal reading session’s health record.
        if crate::network::probing() {
            return result;
        }
        match result {
            Ok(val) => {
                let changed = {
                    let mut state = self.inner.state.lock();
                    match state.health_records.get(source_id) {
                        Some(rec)
                            if rec.health == SourceHealthState::Healthy
                                && rec.last_error.is_none() =>
                        {
                            false
                        }
                        _ => {
                            state.health_records.insert(
                                source_id.to_string(),
                                SourceHealthRecord {
                                    health: SourceHealthState::Healthy,
                                    last_error: None,
                                },
                            );
                            true
                        }
                    }
                };
                if changed {
                    let _ = self.persist_state();
                }
                Ok(val)
            }
            Err(err) => {
                let diag = SourceDiagnosis::from_anyhow(&err);
                let new_health = diag.to_health_state();
                let new_msg = Some(diag.message.clone());
                let changed = {
                    let mut state = self.inner.state.lock();
                    let same = state.health_records.get(source_id).is_some_and(|rec| {
                        rec.health == new_health && rec.last_error == new_msg
                    });
                    if same {
                        false
                    } else {
                        state.health_records.insert(
                            source_id.to_string(),
                            SourceHealthRecord {
                                health: new_health,
                                last_error: new_msg,
                            },
                        );
                        true
                    }
                };
                if changed {
                    let _ = self.persist_state();
                }
                // Preserve the typed conflict across health reporting. Treating
                // it as a generic fetch failure lets a client reuse stale metadata.
                if err.is::<super::suwayomi::MangaIdentityMismatch>() {
                    return Err(err.context(diag));
                }
                Err(anyhow::Error::new(diag))
            }
        }
    }

    fn get_aidoku_engine(&self, raw_id: &str) -> Result<Arc<SourceEngine>> {
        let engines = self.trial.as_ref().map_or(&self.inner.aidoku_engines, |t| &t.wasm);
        if let Some(cached) = engines.lock().get(raw_id).cloned()
            && !cached.is_closed()
        {
            return Ok(cached);
        }
        // Coordinate cold loads with removal and replacement. Parallel page
        // lists must not replace one another's engine and invalidate live links.
        let _writer = self.inner.install_writer.lock();
        if let Some(cached) = engines.lock().get(raw_id).cloned()
            && !cached.is_closed()
        {
            return Ok(cached);
        }
        let installed = self
            .inner
            .aidoku_catalog
            .get(raw_id)
            .map_err(|e| anyhow::Error::new(SourceDiagnosis::not_found(e.to_string())))?;
        let http = shared_http()?;
        let options = EngineOptions {
            request_handler: Some(Arc::new(move |req| http.send(req))),
            ..EngineOptions::default()
        };
        let preferences = self.inner.state.lock().reading_options
            .get(&format!("aidoku:{raw_id}")).cloned().unwrap_or_default();
        let defaults = reading_options::defaults(&installed, &preferences);
        let engine = Arc::new(
            SourceEngine::load_configured(&installed, options, Some(defaults))
                .map_err(|e| anyhow::Error::new(SourceDiagnosis::from_source_error(&e)))?,
        );
        engines.lock().insert(raw_id.to_string(), Arc::clone(&engine));
        Ok(engine)
    }

    fn get_suwayomi_client(&self, server_id: &str) -> Result<SuwayomiClient> {
        let state = self.inner.state.lock();
        let cfg = state.suwayomi_servers.iter().find(|s| s.id == server_id)
            .ok_or_else(|| SourceDiagnosis::not_found("服务器未配置"))?;
        let mut clients = self.inner.suwayomi_clients.lock();
        if let Some(client) = clients.get(server_id).filter(|c| c.config() == cfg) {
            return Ok(client.clone());
        }
        let client = SuwayomiClient::new(cfg.clone())?;
        if let Some(ids) = state.suwayomi_no_latest.get(server_id) {
            client.set_no_latest(ids.clone());
        }
        clients.insert(server_id.to_string(), client.clone());
        Ok(client)
    }

    fn get_js_runtime(&self, full_source_id: &str) -> Result<Arc<JsSourceRuntime>> {
        let runtimes = self.trial.as_ref().map_or(&self.inner.js_runtimes, |t| &t.js);
        if let Some(rt) = runtimes.lock().get(full_source_id).cloned() {
            return Ok(rt);
        }
        let (meta, instance) = {
            let state = self.inner.state.lock();
            let meta = state.js_sources.iter().find(|m| m.full_id == full_source_id);
            let Some((meta, &instance)) = meta.zip(state.js_instances.get(full_source_id)) else {
                return Err(anyhow::Error::new(SourceDiagnosis::not_found(format!(
                    "JS source \"{full_source_id}\" not installed"
                ))));
            };
            (meta.clone(), instance)
        };
        let script_path = self.inner.js_dir.join(&meta.script_file);
        let script = std::fs::read_to_string(&script_path).map_err(|e| {
            anyhow::Error::new(SourceDiagnosis::broken(format!(
                "reading JS source {}: {e}",
                script_path.display()
            )))
        })?;
        let prefs_path = self.inner.js_dir.join(format!("{}.prefs.json", meta.raw_id));
        let runtime = Arc::new(JsSourceRuntime::from_script(
            &script,
            Some(&meta.script_file),
            if self.trial.is_some() { JsPrefsStore::snapshot(prefs_path) } else { JsPrefsStore::open(prefs_path) },
            DEFAULT_JS_TIMEOUT,
        )?);
        // A slow cold load must never overwrite a replacement installed while
        // the extension was initializing. No hub lock is held during JS calls.
        let state = self.inner.state.lock();
        if state.js_instances.get(full_source_id) != Some(&instance) {
            return Err(anyhow!("JS source changed while loading"));
        }
        let mut cache = runtimes.lock();
        let loaded = cache.entry(full_source_id.to_owned()).or_insert(runtime);
        Ok(Arc::clone(loaded))
    }

    fn persist_state(&self) -> Result<()> {
        let _writer = self.inner.state_writer.lock();
        let snapshot = self.inner.state.lock().clone();
        let bytes = serde_json::to_vec_pretty(&snapshot)
            .map_err(|e| anyhow!("serializing unified-sources.json: {e}"))?;
        let tmp_path = self.inner.state_path.with_extension("json.tmp");
        if std::fs::write(&tmp_path, &bytes).is_ok()
            && std::fs::rename(&tmp_path, &self.inner.state_path).is_ok()
        {
            return Ok(());
        }
        let _ = std::fs::remove_file(&tmp_path);
        std::fs::write(&self.inner.state_path, &bytes)
            .map_err(|e| anyhow!("writing {}: {e}", self.inner.state_path.display()))
    }

    // -----------------------------------------------------------------------
    // Ecosystem 4: OPDS / Komga / Kavita Self-Hosted Servers
    // -----------------------------------------------------------------------

    pub fn list_opds_servers(&self) -> Vec<OpdsServerConfig> {
        self.inner.state.lock().opds_servers.clone()
    }

    pub fn upsert_opds_server(&self, cfg: OpdsServerConfig) -> Result<OpdsServerConfig> {
        let client = OpdsClient::new(cfg.clone())?;
        let normalized = client.config().clone();
        {
            let mut state = self.inner.state.lock();
            if let Some(slot) = state
                .opds_servers
                .iter_mut()
                .find(|s| s.id == normalized.id)
            {
                *slot = normalized.clone();
            } else {
                state.opds_servers.push(normalized.clone());
            }
        }
        self.inner
            .opds_clients
            .lock()
            .insert(normalized.id.clone(), client);
        self.inner.probes.forget(&format!("opds:{}", normalized.id));
        self.persist_state()?;
        Ok(normalized)
    }

    pub fn remove_opds_server(&self, server_id: &str) -> Result<()> {
        let full_id = format!("opds:{server_id}");
        {
            let mut state = self.inner.state.lock();
            let before = state.opds_servers.len();
            state.opds_servers.retain(|s| s.id != server_id);
            if state.opds_servers.len() == before {
                return Err(anyhow::Error::new(SourceDiagnosis::not_found(format!(
                    "OPDS server \"{server_id}\" not found"
                ))));
            }
            state.enabled_overrides.remove(&full_id);
            state.health_records.remove(&full_id);
        }
        self.inner.probes.forget(&full_id);
        self.inner.opds_clients.lock().remove(server_id);
        self.persist_state()
    }

    pub fn test_opds_server(&self, server_id: &str) -> Result<Value> {
        let client = self.get_opds_client(server_id)?;
        let full_id = format!("opds:{server_id}");
        let res = client.test_connection();
        self.record_outcome(&full_id, res)
    }

    fn get_opds_client(&self, server_id: &str) -> Result<OpdsClient> {
        if let Some(client) = self.inner.opds_clients.lock().get(server_id) {
            return Ok(client.clone());
        }
        let cfg = self
            .inner
            .state
            .lock()
            .opds_servers
            .iter()
            .find(|s| s.id == server_id)
            .cloned()
            .ok_or_else(|| {
                anyhow::Error::new(SourceDiagnosis::not_found(format!(
                    "OPDS server \"{server_id}\" is not configured"
                )))
            })?;
        let client = OpdsClient::new(cfg)?;
        self.inner
            .opds_clients
            .lock()
            .insert(server_id.to_string(), client.clone());
        Ok(client)
    }

    // -----------------------------------------------------------------------
    // Split Proxy Routing, Auto-CF Solver & Aggregation Ranking Config
    // -----------------------------------------------------------------------

    pub fn get_network_config(&self) -> NetworkConfig {
        self.inner.state.lock().network_config.clone()
    }

    pub fn get_network_runtime_status(&self) -> NetworkRuntimeStatus {
        get_network_runtime_status()
    }

    pub fn update_network_config(&self, mut cfg: NetworkConfig) -> Result<NetworkConfig> {
        cfg.normalize();
        {
            let mut state = self.inner.state.lock();
            if probes::routing_changed(&state.network_config, &cfg) {
                self.inner.probes.invalidate();
            }
            state.network_config = cfg.clone();
        }
        set_active_network_config(cfg.clone());
        self.persist_state()?;
        Ok(cfg)
    }

    pub fn build_dedup_rank_context(&self) -> DedupRankContext {
        let cfg = self.get_network_config();
        let sources = self.list_sources();
        let mut source_health = HashMap::with_capacity(sources.len());
        let mut source_sites = HashMap::with_capacity(sources.len());
        for s in &sources {
            source_sites.insert(s.id.clone(), crate::dedup::site_key(s));
            source_health.insert(s.id.clone(), s.health);
        }
        DedupRankContext {
            source_sites,
            probe_results: self.inner.probes.current(&sources),
            strategy: cfg.rank_strategy,
            source_health,
            source_telemetry: get_all_source_telemetry(),
            source_priorities: cfg.source_priorities,
        }
    }
}

fn parse_source_ref(id: &str) -> Result<SourceRef> {
    if let Some(rest) = id.strip_prefix("aidoku:")
        && !rest.is_empty()
    {
        return Ok(SourceRef::Aidoku(rest.to_string()));
    }
    if let Some(rest) = id.strip_prefix("mihon:") {
        let mut parts = rest.splitn(2, ':');
        if let (Some(server_id), Some(raw_source_id)) = (parts.next(), parts.next())
            && !server_id.is_empty()
            && !raw_source_id.is_empty()
        {
            return Ok(SourceRef::Suwayomi {
                server_id: server_id.to_string(),
                raw_source_id: raw_source_id.to_string(),
            });
        }
    }
    if let Some(rest) = id.strip_prefix("js:")
        && !rest.is_empty()
    {
        return Ok(SourceRef::Js(rest.to_string()));
    }
    if let Some(rest) = id.strip_prefix("opds:")
        && !rest.is_empty()
    {
        return Ok(SourceRef::Opds(rest.to_string()));
    }
    Err(anyhow::Error::new(SourceDiagnosis::not_found(format!(
        "invalid or unknown unified source_id \"{id}\""
    ))))
}

fn infer_ecosystem(source_hint: &str) -> SourceEcosystem {
    if source_hint.contains("mihon:") {
        SourceEcosystem::SuwayomiMihon
    } else if source_hint.contains("js:") {
        SourceEcosystem::JsExtension
    } else if source_hint.contains("opds:") {
        SourceEcosystem::OpdsServer
    } else {
        SourceEcosystem::AidokuWasm
    }
}

fn normalize_repo_list(repos: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(repos.len());
    for raw in repos {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && !out.iter().any(|existing: &String| existing == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    out
}

fn fetch_aidoku_index_following_redirects(url: &str, depth: u8) -> Result<RepositoryIndex> {
    let parsed = url::Url::parse(url).map_err(|e| {
        anyhow::Error::new(SourceDiagnosis::broken(format!(
            "invalid Aidoku repository URL \"{url}\": {e}"
        )))
    })?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(anyhow::Error::new(SourceDiagnosis::broken(format!(
            "unsupported repository URL scheme \"{}\"",
            parsed.scheme()
        ))));
    }
    let http = shared_http()?;
    let resp = http.send(NetRequestData {
        method: "GET".into(),
        url: url.to_string(),
        headers: vec![("Accept".into(), "application/json, */*".into())],
        body: None,
        timeout_ms: 25_000,
    });
    check_http_response(url, &resp)?;
    match RepositoryIndex::parse(url, &resp.body) {
        Ok(index) => Ok(index),
        Err(RepoError::Redirect(target)) if depth < MAX_INDEX_REDIRECTS => {
            fetch_aidoku_index_following_redirects(&target, depth + 1)
        }
        Err(err) => Err(anyhow::Error::new(SourceDiagnosis::broken(err.to_string()))),
    }
}

fn aidoku_source_info(inst: &InstalledSource, state: &HubStateFile) -> UnifiedSourceInfo {
    let full_id = format!("aidoku:{}", inst.manifest.id);
    let enabled = state
        .enabled_overrides
        .get(&full_id)
        .copied()
        .unwrap_or(true);
    let (health, last_error) = state
        .health_records
        .get(&full_id)
        .map(|r| (r.health, r.last_error.clone()))
        .unwrap_or((SourceHealthState::Healthy, None));
    let lang = inst
        .manifest
        .languages
        .first()
        .cloned()
        .unwrap_or_else(|| "all".into());

    UnifiedSourceInfo {
        id: full_id,
        ecosystem: SourceEcosystem::AidokuWasm,
        name: inst.manifest.name.clone(),
        lang,
        version: inst.manifest.version.to_string(),
        icon_url: None,
        base_url: inst.manifest.primary_url().map(str::to_string),
        enabled,
        supports_filters: inst.filters_path.is_some(),
        supports_listings: !inst.manifest.listings.is_empty(),
        health,
        last_error,
        js_dialect: None,
        server_id: None,
    }
}

fn aidoku_manga_to_unified(source_id: &str, m: &Manga) -> UnifiedManga {
    let status = match m.status {
        PublishingStatus::Ongoing => "ongoing",
        PublishingStatus::Completed => "completed",
        PublishingStatus::Cancelled => "cancelled",
        PublishingStatus::Hiatus => "hiatus",
        PublishingStatus::Unknown => "unknown",
    };
    let viewer = match m.viewer {
        Viewer::RightToLeft => "rtl",
        Viewer::LeftToRight => "ltr",
        Viewer::Webtoon => "webtoon",
        Viewer::Vertical => "vertical",
        Viewer::Unknown => "unknown",
    };
    UnifiedManga {
        source_id: source_id.to_string(),
        key: m.key.clone(),
        title: m.title.clone(),
        cover_url: m.cover.clone(),
        authors: m.authors.clone().unwrap_or_default(),
        artists: m.artists.clone().unwrap_or_default(),
        description: m.description.clone(),
        tags: m.tags.clone().unwrap_or_default(),
        status: status.into(),
        viewer: viewer.into(),
        url: m.url.clone(),
    }
}

// Aidoku stores numbers as f32. Widening directly exposes digits the source
// never supplied (3.1 becomes 3.0999999046325684), including in catalog search.
fn aidoku_number(value: f32) -> Option<f64> {
    if !value.is_finite() {
        return None;
    }
    if value.fract() == 0.0 {
        return Some(f64::from(value));
    }
    value.to_string().parse().ok()
}

fn aidoku_chapter_to_unified(c: &Chapter) -> UnifiedChapter {
    let chapter_number = c.chapter_number.and_then(aidoku_number);
    let title = c.title.clone().unwrap_or_else(|| {
        chapter_number
            .map(|n| format!("Chapter {n}"))
            .unwrap_or_else(|| c.key.clone())
    });
    let date_uploaded = c
        .date_uploaded
        .filter(|t| *t > 0)
        .map(|secs| if secs < 10_000_000_000 { secs.saturating_mul(1000) } else { secs });
    let scanlator = c
        .scanlators
        .as_ref()
        .map(|s| s.join(", "))
        .filter(|s| !s.is_empty());
    UnifiedChapter {
        key: c.key.clone(),
        title,
        chapter_number,
        volume_number: c.volume_number.and_then(aidoku_number),
        date_uploaded,
        scanlator,
        lang: c.language.clone(),
        url: c.url.clone(),
    }
}

fn aidoku_page_to_unified(index: usize, p: &Page) -> UnifiedPage {
    match &p.content {
        PageContent::Url { url, .. } => UnifiedPage {
            index,
            url: Some(url.clone()),
            base64_data: None,
            headers: BTreeMap::new(),
        },
        PageContent::Image { image_data, .. } => UnifiedPage {
            index,
            url: None,
            base64_data: image_data
                .as_ref()
                .map(|bytes| base64::engine::general_purpose::STANDARD.encode(bytes)),
            headers: BTreeMap::new(),
        },
        PageContent::ZipFile { .. } | PageContent::Text(_) => UnifiedPage {
            index,
            url: None,
            base64_data: None,
            headers: BTreeMap::new(),
        },
    }
}

fn aidoku_filter_to_unified(f: &Filter) -> UnifiedFilterSpec {
    let name = f.title.clone().unwrap_or_else(|| f.id.clone());
    match &f.config {
        FilterTypeConfig::Text { placeholder } => UnifiedFilterSpec {
            id: f.id.clone(),
            name,
            kind: "text".into(),
            options: Vec::new(),
            default_value: Value::String(placeholder.clone().unwrap_or_default()),
        },
        FilterTypeConfig::Sort {
            options,
            default_value,
            ..
        } => UnifiedFilterSpec {
            id: f.id.clone(),
            name,
            kind: "sort".into(),
            options: options.clone(),
            default_value: default_value
                .as_ref()
                .map(|d| json!({ "index": d.index, "ascending": d.ascending }))
                .unwrap_or_else(|| json!({ "index": 0, "ascending": false })),
        },
        FilterTypeConfig::Check { default_value, .. } => UnifiedFilterSpec {
            id: f.id.clone(),
            name,
            kind: "toggle".into(),
            options: Vec::new(),
            default_value: json!(default_value.unwrap_or(false)),
        },
        FilterTypeConfig::Select(cfg) => UnifiedFilterSpec {
            id: f.id.clone(),
            name,
            kind: "select".into(),
            options: cfg.options.clone(),
            default_value: cfg
                .default_value
                .clone()
                .map(Value::String)
                .unwrap_or(Value::Null),
        },
        FilterTypeConfig::MultiSelect(cfg) => UnifiedFilterSpec {
            id: f.id.clone(),
            name,
            kind: "multi_select".into(),
            options: cfg.options.clone(),
            default_value: json!({
                "included": cfg.default_included.clone().unwrap_or_default(),
                "excluded": cfg.default_excluded.clone().unwrap_or_default(),
            }),
        },
        FilterTypeConfig::Note(text) => UnifiedFilterSpec {
            id: f.id.clone(),
            name,
            kind: "text".into(),
            options: Vec::new(),
            default_value: Value::String(text.clone()),
        },
        FilterTypeConfig::Range { min, max, .. } => UnifiedFilterSpec {
            id: f.id.clone(),
            name,
            kind: "text".into(),
            options: Vec::new(),
            default_value: json!({ "min": min, "max": max }),
        },
    }
}

fn json_to_aidoku_filters(val: &Value) -> Vec<FilterValue> {
    if let Some(arr) = val.as_array() {
        // First accept Aidoku native serialized FilterValue arrays.
        let mut out = Vec::new();
        for item in arr {
            if let Ok(fv) = serde_json::from_value::<FilterValue>(item.clone()) {
                out.push(fv);
                continue;
            }
            if let Some(obj) = item.as_object()
                && let Some(id) = obj.get("id").and_then(Value::as_str)
            {
                let kind = obj.get("kind").and_then(Value::as_str).unwrap_or("");
                match kind {
                    "text" => {
                        if let Some(s) = obj.get("value").and_then(Value::as_str) {
                            out.push(FilterValue::Text {
                                id: id.to_string(),
                                value: s.to_string(),
                            });
                        }
                    }
                    "select" => {
                        if let Some(s) = obj.get("value").and_then(Value::as_str) {
                            out.push(FilterValue::Select {
                                id: id.to_string(),
                                value: s.to_string(),
                            });
                        }
                    }
                    "toggle" | "check" => {
                        if let Some(b) = obj.get("value").and_then(Value::as_bool) {
                            out.push(FilterValue::Check {
                                id: id.to_string(),
                                value: if b { 1 } else { 0 },
                            });
                        } else if let Some(n) = obj.get("value").and_then(Value::as_i64) {
                            out.push(FilterValue::Check {
                                id: id.to_string(),
                                value: n,
                            });
                        }
                    }
                    "range" => {
                        let from = obj.get("from").and_then(Value::as_f64).map(|v| v as f32);
                        let to = obj.get("to").and_then(Value::as_f64).map(|v| v as f32);
                        out.push(FilterValue::Range {
                            id: id.to_string(),
                            from,
                            to,
                        });
                    }
                    "sort" => {
                        let index = obj.get("index").and_then(Value::as_i64).unwrap_or(0) as i32;
                        let ascending = obj
                            .get("ascending")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        out.push(FilterValue::Sort(SortFilterValue {
                            id: id.to_string(),
                            index,
                            ascending,
                        }));
                    }
                    "multi_select" => {
                        let included = obj
                            .get("included")
                            .and_then(Value::as_array)
                            .map(|a| {
                                a.iter()
                                    .filter_map(Value::as_str)
                                    .map(str::to_string)
                                    .collect()
                            })
                            .unwrap_or_default();
                        let excluded = obj
                            .get("excluded")
                            .and_then(Value::as_array)
                            .map(|a| {
                                a.iter()
                                    .filter_map(Value::as_str)
                                    .map(str::to_string)
                                    .collect()
                            })
                            .unwrap_or_default();
                        out.push(FilterValue::MultiSelect {
                            id: id.to_string(),
                            included,
                            excluded,
                        });
                    }
                    _ => {}
                }
            }
        }
        return out;
    }
    Vec::new()
}

struct ThreadWaker(std::thread::Thread);

impl Wake for ThreadWaker {
    fn wake(self: Arc<Self>) {
        self.0.unpark();
    }

    fn wake_by_ref(self: &Arc<Self>) {
        self.0.unpark();
    }
}

/// Polls a `SourceEngine` future to completion on the current thread without
/// requiring a Tokio runtime (safe inside both sync code and `spawn_blocking`).
fn block_on_future<F: Future>(fut: F) -> F::Output {
    let mut fut = pin!(fut);
    let waker = Waker::from(Arc::new(ThreadWaker(std::thread::current())));
    let mut cx = TaskContext::from_waker(&waker);
    loop {
        match fut.as_mut().poll(&mut cx) {
            Poll::Ready(val) => return val,
            Poll::Pending => std::thread::park(),
        }
    }
}

#[cfg(test)]
mod create_only_tests {
    use super::*;
    use std::fs;

    const SCRIPT: &str = r#"
        new SharedPreferences().set('init', 'fresh');
        registerSource({id: 'MOON', name: 'Moon'});
    "#;
    const EXPECTED: Option<&str> = Some("js:moon");

    #[test]
    fn rejects_mismatch_and_missing_id_without_writes() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let hub = UnifiedSourceHub::open(dir.path())?;
        let hint = Some("moon.js");
        for script in [SCRIPT.replace("MOON", "other"), SCRIPT.replace("id: 'MOON',", "")] {
            assert!(hub.import_js_source_checked(&script, hint, EXPECTED).is_err());
            assert_eq!(fs::read_dir(&hub.inner.js_dir)?.count(), 0);
            assert!(!hub.inner.state_path.exists());
            assert!(hub.inner.state.lock().js_sources.is_empty());
            assert!(hub.inner.js_runtimes.lock().is_empty());
        }
        Ok(())
    }

    #[test]
    fn preserves_files_disabled_sources_and_manual_upgrades() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let hub = UnifiedSourceHub::open(dir.path())?;
        let script = hub.inner.js_dir.join("moon.js");
        let prefs = hub.inner.js_dir.join("moon.prefs.json");
        for occupied in [&script, &prefs] {
            fs::write(occupied, "untouched")?;
            assert!(hub.import_js_source_checked(SCRIPT, None, EXPECTED).is_err());
            assert_eq!(fs::read_to_string(occupied)?, "untouched");
            assert_eq!(fs::read_dir(&hub.inner.js_dir)?.count(), 1);
            fs::remove_file(occupied)?;
        }
        let info = hub.import_js_source_checked(SCRIPT, None, EXPECTED)?;
        assert_eq!(info.id, "js:moon");
        assert_eq!(JsPrefsStore::open(prefs.clone()).get("init").as_deref(), Some("fresh"));
        hub.set_source_enabled(&info.id, false)?;
        let state = fs::read(&hub.inner.state_path)?;
        let original = fs::read(&prefs)?;
        let changed = SCRIPT.replace("Moon", "Updated").replace("fresh", "changed");
        for target in [Some("js:other"), EXPECTED] {
            assert!(hub.import_js_source_checked(&changed, None, target).is_err());
            assert_eq!(fs::read_to_string(&script)?, SCRIPT);
            assert_eq!(fs::read(&prefs)?, original);
            assert_eq!(fs::read(&hub.inner.state_path)?, state);
        }
        fs::remove_file(&script)?;
        fs::remove_file(&prefs)?;
        assert!(hub.import_js_source_checked(&changed, None, EXPECTED).is_err());
        assert!(!script.exists() && !prefs.exists());
        let upgraded = hub.import_js_source(&changed, None)?;
        assert_eq!(upgraded.name, "Updated");
        assert!(!upgraded.enabled);
        Ok(())
    }
}

#[cfg(test)]
mod aidoku_chapter_tests {
    use super::*;

    #[test]
    fn fractional_labels_keep_source_precision_and_identity() {
        let chapter = aidoku_chapter_to_unified(&Chapter {
            key: "part-1".into(),
            chapter_number: Some(3.1),
            volume_number: Some(2.2),
            ..Default::default()
        });
        assert_eq!(chapter.key, "part-1");
        assert_eq!(chapter.title, "Chapter 3.1");
        assert_eq!(chapter.chapter_number, Some(3.1));
        assert_eq!(chapter.volume_number, Some(2.2));
        assert_eq!(aidoku_number(0.00125), Some(0.00125));
        assert_eq!(aidoku_number(12.125), Some(12.125));
        assert_eq!(aidoku_number(42.0), Some(42.0));
        assert_eq!(aidoku_number(f32::NAN), None);
        assert_eq!(aidoku_number(f32::INFINITY), None);
    }
}

#[cfg(test)]
mod relay_identity_tests {
    use super::*;
    #[test]
    fn same_address_updates_but_rebind_does_not_publish_or_resurrect() {
        let folder = tempfile::tempdir().unwrap();
        let hub = UnifiedSourceHub::open(folder.path()).unwrap();
        let mut cfg = SuwayomiServerConfig {
            id:"room_1".into(), name:"room".into(), base_url:"https://first.invalid".into(),
            auth_mode:"none".into(), username:None, password:None, token:None,
        };
        let original = hub.upsert_suwayomi_server(cfg.clone()).unwrap();
        cfg.name = "renamed".into();
        cfg.base_url.push('/');
        let same=hub.upsert_suwayomi_checked(cfg.clone(), Some((Some(&original),true))).unwrap();
        cfg.base_url = "https://second.invalid".into();
        assert!(hub.upsert_suwayomi_checked(cfg.clone(), Some((Some(&same),true))).unwrap_err().is::<RelayIdentityConflict>());
        assert!(hub.upsert_suwayomi_checked(cfg.clone(), Some((Some(&original),false))).is_err());
        assert_eq!(hub.get_suwayomi_client("room_1").unwrap().base_url(), original.base_url);
        assert_eq!(hub.list_suwayomi_servers(), vec![same]);
        hub.remove_suwayomi_server("room_1").unwrap();
        let fresh = UnifiedSourceHub::open(folder.path()).unwrap();
        assert!(fresh.upsert_suwayomi_server(cfg.clone()).is_err());
        cfg.id = "room_2".into();
        assert!(fresh.upsert_suwayomi_server(cfg).is_ok());
    }
}
