//! Multi-source network resilience engine:
//! - Named HTTP / HTTPS / SOCKS5 proxy profiles (zero new dependencies, uses `reqwest` `socks` feature)
//! - 3-tier split routing: per-source override -> domain wildcard rules -> global default (`direct` | `proxy` | `auto_fallback`)
//! - Smart Auto-Fallback mode: tries Direct fast, falls back to Proxy on transport/timeout failure, and learns winning host routes with TTL
//! - Automatic Cloudflare challenge solver (FlareSolverr `/v1` compatible) with per-origin cooldown, same-proxy passthrough, automatic `cf_clearance` + `User-Agent` injection, and transparent retry
//! - Per-source live latency (EMA) & reliability telemetry powering cross-source dedup auto-best ranking

mod probe;

pub use probe::{current_source_id, remember_probe_winner, with_probe_route, with_source_context};
pub(crate) use probe::{begin_attempt, capture_context, probing};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use once_cell::sync::Lazy;
use parking_lot::{Mutex, RwLock};
use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::http::{
    DEFAULT_USER_AGENT, add_web_cookies, build_client_with_proxy, clear_site_cookies,
    set_site_user_agent,
};

const AUTO_ROUTE_TTL_SECS: u64 = 30 * 60;
const CF_COOLDOWN_SECS: u64 = 15;
const DEFAULT_AUTO_FALLBACK_TIMEOUT_MS: u64 = 4_500;
const DEFAULT_CF_SOLVER_TIMEOUT_MS: u64 = 45_000;

fn default_true() -> bool {
    true
}

fn default_mode_auto() -> String {
    "auto_fallback".to_string()
}

fn default_auto_timeout_ms() -> u64 {
    DEFAULT_AUTO_FALLBACK_TIMEOUT_MS
}

fn default_cf_timeout_ms() -> u64 {
    DEFAULT_CF_SOLVER_TIMEOUT_MS
}

fn default_cf_retries() -> u8 {
    1
}

fn default_rank_strategy() -> String {
    "balanced".to_string()
}

/// One named proxy profile (HTTP / HTTPS / SOCKS5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProxyProfile {
    pub id: String,
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

/// Per-source routing override (`follow` | `direct` | `proxy` | `auto_fallback`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceRouteRule {
    pub mode: String,
    #[serde(default)]
    pub proxy_id: Option<String>,
}

/// Domain wildcard routing rule (e.g. `*.mangadex.org` -> `proxy`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DomainRouteRule {
    pub pattern: String,
    pub mode: String,
    #[serde(default)]
    pub proxy_id: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
}

/// Automatic Cloudflare challenge solver configuration (FlareSolverr `/v1` compatible).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CfSolverConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub solver_url: String,
    #[serde(default = "default_cf_timeout_ms")]
    pub timeout_ms: u64,
    #[serde(default = "default_cf_retries")]
    pub max_auto_retries: u8,
    #[serde(default = "default_true")]
    pub auto_failover_on_cf: bool,
}

impl Default for CfSolverConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            solver_url: String::new(),
            timeout_ms: DEFAULT_CF_SOLVER_TIMEOUT_MS,
            max_auto_retries: 1,
            auto_failover_on_cf: true,
        }
    }
}

/// Complete persisted network, split-routing, CF-solver, and aggregation ranking config.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NetworkConfig {
    /// `"direct"` | `"proxy"` | `"auto_fallback"`
    #[serde(default = "default_mode_auto")]
    pub default_mode: String,
    #[serde(default)]
    pub default_proxy_id: Option<String>,
    #[serde(default = "default_auto_timeout_ms")]
    pub auto_fallback_timeout_ms: u64,
    #[serde(default)]
    pub proxies: Vec<ProxyProfile>,
    #[serde(default)]
    pub source_routes: BTreeMap<String, SourceRouteRule>,
    #[serde(default)]
    pub domain_rules: Vec<DomainRouteRule>,
    #[serde(default)]
    pub cf_solver: CfSolverConfig,
    /// `"balanced"` | `"speed"` | `"self_hosted"` | `"quality"`
    #[serde(default = "default_rank_strategy")]
    pub rank_strategy: String,
    /// Per-source user preference boost (`+30` preferred, `0` normal, `-25` demoted).
    #[serde(default)]
    pub source_priorities: BTreeMap<String, i32>,
}

impl Default for NetworkConfig {
    fn default() -> Self {
        Self {
            default_mode: default_mode_auto(),
            default_proxy_id: None,
            auto_fallback_timeout_ms: DEFAULT_AUTO_FALLBACK_TIMEOUT_MS,
            proxies: Vec::new(),
            source_routes: BTreeMap::new(),
            domain_rules: Vec::new(),
            cf_solver: CfSolverConfig::default(),
            rank_strategy: default_rank_strategy(),
            source_priorities: BTreeMap::new(),
        }
    }
}

impl NetworkConfig {
    pub fn normalize(&mut self) {
        self.default_mode = match self.default_mode.trim().to_ascii_lowercase().as_str() {
            "direct" => "direct".into(),
            "proxy" => "proxy".into(),
            _ => "auto_fallback".into(),
        };
        self.auto_fallback_timeout_ms = self.auto_fallback_timeout_ms.clamp(1_000, 20_000);
        self.cf_solver.solver_url = self.cf_solver.solver_url.trim().to_string();
        self.cf_solver.timeout_ms = self.cf_solver.timeout_ms.clamp(5_000, 120_000);
        self.cf_solver.max_auto_retries = self.cf_solver.max_auto_retries.min(3);
        self.rank_strategy = match self.rank_strategy.trim().to_ascii_lowercase().as_str() {
            "speed" => "speed".into(),
            "self_hosted" => "self_hosted".into(),
            "quality" => "quality".into(),
            _ => "balanced".into(),
        };
        for p in &mut self.proxies {
            p.id = p.id.trim().to_string();
            p.name = p.name.trim().to_string();
            p.url = p.url.trim().to_string();
        }
        self.proxies.retain(|p| !p.id.is_empty() && !p.url.is_empty());
        for rule in self.source_routes.values_mut() {
            rule.mode = match rule.mode.trim().to_ascii_lowercase().as_str() {
                "direct" => "direct".into(),
                "proxy" => "proxy".into(),
                "auto_fallback" => "auto_fallback".into(),
                _ => "follow".into(),
            };
        }
        self.domain_rules.retain(|r| !r.pattern.trim().is_empty());
        for r in &mut self.domain_rules {
            r.pattern = r.pattern.trim().to_ascii_lowercase();
            r.mode = match r.mode.trim().to_ascii_lowercase().as_str() {
                "direct" => "direct".into(),
                "proxy" => "proxy".into(),
                _ => "auto_fallback".into(),
            };
        }
        for v in self.source_priorities.values_mut() {
            *v = (*v).clamp(-40, 40);
        }
    }

    pub fn find_proxy(&self, id: Option<&str>) -> Option<ProxyProfile> {
        if let Some(pid) = id.map(str::trim).filter(|s| !s.is_empty())
            && let Some(p) = self.proxies.iter().find(|p| p.id == pid && p.enabled)
        {
            return Some(p.clone());
        }
        if let Some(def_id) = self.default_proxy_id.as_deref()
            && let Some(p) = self.proxies.iter().find(|p| p.id == def_id && p.enabled)
        {
            return Some(p.clone());
        }
        self.proxies.iter().find(|p| p.enabled).cloned()
    }
}

/// Live telemetry accumulated per source during runtime.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SourceTelemetry {
    pub total_requests: u64,
    pub success_count: u64,
    pub failure_count: u64,
    pub cf_challenges: u64,
    pub cf_auto_solved: u64,
    pub avg_latency_ms: Option<u64>,
    pub last_latency_ms: Option<u64>,
    pub last_route_used: Option<String>,
    pub last_status: Option<u16>,
    pub updated_at_ms: i64,
}

impl SourceTelemetry {
    pub fn success_rate(&self) -> Option<f64> {
        if self.total_requests == 0 {
            None
        } else {
            Some(self.success_count as f64 / self.total_requests as f64)
        }
    }
}

/// Live CF solver & auto-routing runtime status snapshot.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct NetworkRuntimeStatus {
    pub auto_solved_total: u64,
    pub auto_failed_total: u64,
    pub cleared_hosts: BTreeMap<String, i64>,
    pub learned_proxy_hosts: BTreeMap<String, String>,
    pub source_telemetry: BTreeMap<String, SourceTelemetry>,
}

/// Concrete routing plan resolved for a single HTTP request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RoutePlan {
    /// Policy denied the request or the specified proxy is unavailable.
    Blocked(&'static str),
    Direct,
    Proxy(ProxyProfile),
    AutoFallback {
        proxy: ProxyProfile,
        probe_timeout_ms: u64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ClientCacheKey {
    proxy_url: Option<String>,
    username: Option<String>,
    password: Option<String>,
}

struct NetworkRuntime {
    config: RwLock<NetworkConfig>,
    clients: Mutex<HashMap<ClientCacheKey, Arc<Client>>>,
    auto_route_cache: Mutex<HashMap<String, (String, Instant)>>,
    winners: Mutex<HashMap<String, probe::Winner>>,
    cf_cooldown: Mutex<HashMap<String, Instant>>,
    telemetry: Mutex<BTreeMap<String, SourceTelemetry>>,
    cf_auto_solved_total: Mutex<u64>,
    cf_auto_failed_total: Mutex<u64>,
    cleared_hosts: Mutex<BTreeMap<String, i64>>,
    cookie_persist_hook: Mutex<Option<Arc<dyn Fn(&str, &[(String, String)], Option<&str>) + Send + Sync>>>,
}

static RUNTIME: Lazy<NetworkRuntime> = Lazy::new(|| NetworkRuntime {
    config: RwLock::new(NetworkConfig::default()),
    clients: Mutex::new(HashMap::new()),
    auto_route_cache: Mutex::new(HashMap::new()),
    winners: Mutex::new(HashMap::new()),
    cf_cooldown: Mutex::new(HashMap::new()),
    telemetry: Mutex::new(BTreeMap::new()),
    cf_auto_solved_total: Mutex::new(0),
    cf_auto_failed_total: Mutex::new(0),
    cleared_hosts: Mutex::new(BTreeMap::new()),
    cookie_persist_hook: Mutex::new(None),
});

/// Registers a persistence callback invoked whenever auto-CF solving mints
/// fresh `cf_clearance` cookies & pinned `User-Agent`, ensuring cleared sites
/// survive app restarts automatically.
pub fn register_cookie_persist_hook(
    hook: Arc<dyn Fn(&str, &[(String, String)], Option<&str>) + Send + Sync>,
) {
    *RUNTIME.cookie_persist_hook.lock() = Some(hook);
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Installs the active [`NetworkConfig`] globally and clears stale cached proxy
/// clients / auto-learned routes so changes apply immediately.
pub fn set_active_network_config(mut cfg: NetworkConfig) {
    cfg.normalize();
    let mut active = RUNTIME.config.write();
    *active = cfg;
    clear_auto_route_cache();
    RUNTIME.clients.lock().clear();
}

pub fn get_active_network_config() -> NetworkConfig {
    RUNTIME.config.read().clone()
}

pub fn get_network_runtime_status() -> NetworkRuntimeStatus {
    let now = Instant::now();
    let learned: BTreeMap<String, String> = {
        let mut cache = RUNTIME.auto_route_cache.lock();
        cache.retain(|_, (_, exp)| *exp > now);
        cache
            .iter()
            .map(|(h, (pid, _))| (h.clone(), pid.clone()))
            .collect()
    };
    NetworkRuntimeStatus {
        auto_solved_total: *RUNTIME.cf_auto_solved_total.lock(),
        auto_failed_total: *RUNTIME.cf_auto_failed_total.lock(),
        cleared_hosts: RUNTIME.cleared_hosts.lock().clone(),
        learned_proxy_hosts: learned,
        source_telemetry: RUNTIME.telemetry.lock().clone(),
    }
}

pub(crate) fn forget_probe_winner(source_id: &str) {
    RUNTIME.winners.lock().remove(source_id);
}

pub fn clear_auto_route_cache() {
    RUNTIME.winners.lock().clear();
    RUNTIME.auto_route_cache.lock().clear();
}

pub fn clear_cf_host(host: Option<&str>) {
    match host.map(str::trim).filter(|s| !s.is_empty()) {
        Some(h) => {
            let clean = h.to_ascii_lowercase();
            clear_site_cookies(&format!("https://{clean}/"));
            clear_site_cookies(&format!("http://{clean}/"));
            RUNTIME.cleared_hosts.lock().remove(&clean);
            RUNTIME.cf_cooldown.lock().remove(&clean);
        }
        None => {
            let hosts: Vec<String> = RUNTIME.cleared_hosts.lock().keys().cloned().collect();
            for h in hosts {
                clear_site_cookies(&format!("https://{h}/"));
                clear_site_cookies(&format!("http://{h}/"));
            }
            RUNTIME.cleared_hosts.lock().clear();
            RUNTIME.cf_cooldown.lock().clear();
        }
    }
}

pub fn mark_host_cf_cleared(url: &str) {
    if let Ok(parsed) = url::Url::parse(url)
        && let Some(host) = parsed.host_str()
    {
        RUNTIME
            .cleared_hosts
            .lock()
            .insert(host.to_ascii_lowercase(), now_ms());
    }
}

pub fn record_request_telemetry(
    source_id: Option<&str>,
    latency_ms: u64,
    ok: bool,
    status: Option<u16>,
    route_used: &str,
    hit_cf: bool,
    cf_solved: bool,
) {
    let Some(sid) = source_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return;
    };
    let mut map = RUNTIME.telemetry.lock();
    let entry = map.entry(sid.to_string()).or_default();
    entry.total_requests = entry.total_requests.saturating_add(1);
    if ok {
        entry.success_count = entry.success_count.saturating_add(1);
    } else {
        entry.failure_count = entry.failure_count.saturating_add(1);
    }
    if hit_cf {
        entry.cf_challenges = entry.cf_challenges.saturating_add(1);
    }
    if cf_solved {
        entry.cf_auto_solved = entry.cf_auto_solved.saturating_add(1);
    }
    entry.last_latency_ms = Some(latency_ms);
    entry.avg_latency_ms = Some(match entry.avg_latency_ms {
        Some(prev) => ((prev as f64) * 0.65 + (latency_ms as f64) * 0.35).round() as u64,
        None => latency_ms,
    });
    entry.last_route_used = Some(route_used.to_string());
    entry.last_status = status;
    entry.updated_at_ms = now_ms();
}

pub fn get_all_source_telemetry() -> BTreeMap<String, SourceTelemetry> {
    RUNTIME.telemetry.lock().clone()
}

/// URL hosts are canonicalized by `url` (including non-decimal IPv4 forms).
pub fn is_local_or_lan_host(host: &str) -> bool {
    let h = host.trim().trim_end_matches('.').to_ascii_lowercase();
    let bare = h.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = bare.parse::<std::net::Ipv6Addr>() {
        if let Some(v4) = ip.to_ipv4() {
            return is_local_or_lan_host(&v4.to_string());
        }
        return ip.is_unique_local()
            || ip.is_unicast_link_local()
            || ip.is_multicast()
            || ip.segments()[0] & 0xffc0 == 0xfec0;
    }
    if let Ok(ip) = bare.parse::<std::net::Ipv4Addr>() {
        let [a, b, ..] = ip.octets();
        return ip.is_loopback()
            || ip.is_private()
            || ip.is_link_local()
            || a == 0
            || a >= 224
            || (a == 100 && (64..=127).contains(&b))
            || (a == 198 && matches!(b, 18 | 19));
    }
    !h.contains('.')
        || [
            "localhost",
            "local",
            "lan",
            "home",
            "home.arpa",
            "internal",
            "localdomain",
        ]
        .iter()
        .any(|suffix| h == *suffix || h.ends_with(&format!(".{suffix}")))
}

/// Matches simple domain wildcard patterns (`*.mangadex.org`, `mangadex.org`, `192.168.*`).
pub fn domain_pattern_matches(pattern: &str, host: &str) -> bool {
    let p = pattern.trim().to_ascii_lowercase();
    let h = host.trim().to_ascii_lowercase();
    if p.is_empty() || h.is_empty() {
        return false;
    }
    if p == h {
        return true;
    }
    if let Some(suffix) = p.strip_prefix("*.") {
        return h == suffix || h.ends_with(&format!(".{suffix}"));
    }
    if let Some(prefix) = p.strip_suffix(".*") {
        return h.starts_with(&format!("{prefix}."));
    }
    false
}

fn concrete_route(cfg: &NetworkConfig, route: &str) -> RoutePlan {
    if route == "direct" {
        return RoutePlan::Direct;
    }
    let Some(id) = route
        .strip_prefix("proxy:")
        .filter(|id| !id.trim().is_empty())
    else {
        return RoutePlan::Blocked("invalid probe route");
    };
    cfg.proxies
        .iter()
        .find(|p| p.enabled && p.id == id)
        .cloned()
        .map(RoutePlan::Proxy)
        .unwrap_or(RoutePlan::Blocked("specified proxy unavailable"))
}

/// An old failure must not invalidate a newer measurement or a route
/// selected by explicit policy. Return a token only when a winner was used.
pub(crate) fn request_plan(
    source_id: Option<&str>,
    url: &url::Url,
) -> (RoutePlan, Option<probe::Winner>) {
    select_route(&RUNTIME.config.read(), source_id, url, true)
}

pub fn resolve_route_plan(source_id: Option<&str>, url: &url::Url) -> RoutePlan {
    request_plan(source_id, url).0
}

pub fn resolve_route_plan_with_config(
    cfg: &NetworkConfig,
    source_id: Option<&str>,
    url: &url::Url,
    use_learned_cache: bool,
) -> RoutePlan {
    select_route(cfg, source_id, url, use_learned_cache).0
}

fn select_route(
    cfg: &NetworkConfig,
    source_id: Option<&str>,
    url: &url::Url,
    use_cache: bool,
) -> (RoutePlan, Option<probe::Winner>) {
    let host = url.host_str().unwrap_or_default().trim_end_matches('.');
    let probe_route = probe::requested_route();
    let forced = probe_route
        .as_deref()
        .filter(|r| *r != "configured")
        .map(|r| concrete_route(cfg, r));
    let source = source_id
        .and_then(|id| cfg.source_routes.get(id))
        .filter(|rule| rule.mode != "follow");
    let domain = cfg
        .domain_rules
        .iter()
        .find(|r| domain_pattern_matches(&r.pattern, host));
    // Explicit source mode wins. Source auto still respects domain policies.
    let rule = source
        .filter(|r| r.mode != "auto_fallback")
        .map(|r| (r.mode.as_str(), r.proxy_id.as_deref()))
        .or_else(|| domain.map(|r| (r.mode.as_str(), r.proxy_id.as_deref())))
        .or_else(|| source.map(|r| (r.mode.as_str(), r.proxy_id.as_deref())));
    let (mode, proxy_id) = rule.unwrap_or((&cfg.default_mode, cfg.default_proxy_id.as_deref()));
    if is_local_or_lan_host(host) {
        if forced.as_ref().is_some_and(|p| *p != RoutePlan::Direct)
            || (probe_route.is_some() && rule.is_some() && mode == "proxy")
        {
            return (
                RoutePlan::Blocked("proxy probe forbidden for local host"),
                None,
            );
        }
        return (RoutePlan::Direct, None);
    }
    let fixed = match mode {
        "direct" => Some(RoutePlan::Direct),
        "proxy" => Some(
            match proxy_id
                .or(cfg.default_proxy_id.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(id) => concrete_route(cfg, &format!("proxy:{id}")),
                None => cfg
                    .find_proxy(None)
                    .map(RoutePlan::Proxy)
                    .unwrap_or(RoutePlan::Blocked("no enabled proxy")),
            },
        ),
        _ => None,
    };
    // A forced benchmark may compare against the global default, never
    // against an explicit conflicting source/domain policy.
    let allowed_auto_proxy = |plan: &RoutePlan| {
        !matches!(plan, RoutePlan::Proxy(p) if rule.is_some()
            && proxy_id.map(str::trim).is_some_and(|id| !id.is_empty() && p.id != id))
    };
    if let Some(plan) = forced {
        if rule.is_some() && fixed.as_ref().is_some_and(|required| *required != plan)
            || (fixed.is_none() && !allowed_auto_proxy(&plan))
        {
            return (
                RoutePlan::Blocked("probe conflicts with routing policy"),
                None,
            );
        }
        return (plan, None);
    }
    if let Some(plan) = fixed {
        return (plan, None);
    }
    if use_cache
        && domain.is_none()
        && probe_route.is_none()
        && let Some(winner) = source_id.and_then(probe::winner)
    {
        let plan = winner.plan(cfg);
        if !matches!(plan, RoutePlan::Blocked(_)) && allowed_auto_proxy(&plan) {
            return (plan, Some(winner));
        }
    }
    let Some(proxy) = cfg.find_proxy(proxy_id).filter(|p| {
        rule.is_none()
            || proxy_id
                .map(str::trim)
                .is_none_or(|id| id.is_empty() || p.id == id)
    }) else {
        return (RoutePlan::Direct, None);
    };
    if use_cache && lookup_learned_proxy(host).as_deref() == Some(proxy.id.as_str()) {
        return (RoutePlan::Proxy(proxy), None);
    }
    (
        RoutePlan::AutoFallback {
            proxy,
            probe_timeout_ms: cfg.auto_fallback_timeout_ms,
        },
        None,
    )
}

fn lookup_learned_proxy(host: &str) -> Option<String> {
    let mut cache = RUNTIME.auto_route_cache.lock();
    if let Some((pid, exp)) = cache.get(host) {
        if *exp > Instant::now() {
            return Some(pid.clone());
        }
        cache.remove(host);
    }
    None
}

pub fn learn_host_proxy_route(host: &str, proxy_id: &str) {
    let h = host.trim().to_ascii_lowercase();
    if h.is_empty() || proxy_id.trim().is_empty() {
        return;
    }
    let exp = Instant::now() + Duration::from_secs(AUTO_ROUTE_TTL_SECS);
    RUNTIME
        .auto_route_cache
        .lock()
        .insert(h, (proxy_id.to_string(), exp));
}

pub fn forget_host_proxy_route(host: &str) {
    RUNTIME
        .auto_route_cache
        .lock()
        .remove(&host.trim().to_ascii_lowercase());
}

/// Returns a pooled `reqwest::blocking::Client` configured either for Direct
/// (`no_proxy`) or for a specific [`ProxyProfile`].
pub fn get_pooled_client(proxy: Option<&ProxyProfile>) -> Result<Arc<Client>, String> {
    let key = match proxy {
        Some(p) => ClientCacheKey {
            proxy_url: Some(p.url.clone()),
            username: p.username.clone(),
            password: p.password.clone(),
        },
        None => ClientCacheKey {
            proxy_url: None,
            username: None,
            password: None,
        },
    };

    if let Some(existing) = RUNTIME.clients.lock().get(&key) {
        return Ok(Arc::clone(existing));
    }

    let built = build_client_with_proxy(
        DEFAULT_USER_AGENT,
        proxy.map(|p| (p.url.as_str(), p.username.as_deref(), p.password.as_deref())),
        true,
    )
    .map_err(|e| e.to_string())?;
    let arc = Arc::new(built);
    RUNTIME.clients.lock().insert(key, Arc::clone(&arc));
    Ok(arc)
}

/// Outcome of an automatic Cloudflare solver call.
#[derive(Debug, Clone)]
pub struct CfSolveResult {
    pub cookies_applied: usize,
    pub user_agent: Option<String>,
    pub solution_status: Option<u16>,
}

/// Attempts to automatically solve a Cloudflare challenge via the configured
/// FlareSolverr-compatible `/v1` solver endpoint.
///
/// Passes the exact `active_proxy` resolved for the blocked source so that the
/// solved `cf_clearance` token matches the IP used on retry.
pub fn try_auto_solve_cloudflare(
    target_url: &str,
    active_proxy: Option<&ProxyProfile>,
) -> Result<Option<CfSolveResult>, String> {
    let cf_cfg = RUNTIME.config.read().cf_solver.clone();
    if !cf_cfg.enabled || cf_cfg.solver_url.trim().is_empty() {
        return Ok(None);
    }

    let parsed = url::Url::parse(target_url).map_err(|e| format!("invalid CF URL: {e}"))?;
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    if host.is_empty() {
        return Ok(None);
    }

    // Prevent concurrent thundering-herd calls to FlareSolverr for the same origin.
    {
        let mut cd = RUNTIME.cf_cooldown.lock();
        if let Some(until) = cd.get(&host)
            && *until > Instant::now()
        {
            return Ok(None);
        }
        cd.insert(
            host.clone(),
            Instant::now() + Duration::from_secs(CF_COOLDOWN_SECS),
        );
    }

    let solver_client = build_client_with_proxy(DEFAULT_USER_AGENT, None, false)
        .map_err(|e| format!("CF solver client error: {e}"))?;

    let mut payload = json!({
        "cmd": "request.get",
        "url": target_url,
        "maxTimeout": cf_cfg.timeout_ms,
    });
    if let Some(proxy) = active_proxy {
        let mut p_obj = json!({ "url": proxy.url });
        if let Some(u) = proxy.username.as_deref().filter(|s| !s.is_empty()) {
            p_obj["username"] = json!(u);
        }
        if let Some(pw) = proxy.password.as_deref().filter(|s| !s.is_empty()) {
            p_obj["password"] = json!(pw);
        }
        payload["proxy"] = p_obj;
    }

    let resp = solver_client
        .post(&cf_cfg.solver_url)
        .timeout(Duration::from_millis(cf_cfg.timeout_ms + 5_000))
        .header("Content-Type", "application/json")
        .body(payload.to_string())
        .send();

    let resp = match resp {
        Ok(r) => r,
        Err(err) => {
            *RUNTIME.cf_auto_failed_total.lock() += 1;
            return Err(format!("CF solver unreachable: {err}"));
        }
    };

    let status = resp.status().as_u16();
    let text = resp
        .text()
        .map_err(|e| format!("reading CF solver response failed: {e}"))?;
    if !(200..=299).contains(&status) {
        *RUNTIME.cf_auto_failed_total.lock() += 1;
        return Err(format!("CF solver returned HTTP {status}"));
    }

    let doc: Value = serde_json::from_str(&text)
        .map_err(|e| format!("invalid CF solver JSON response: {e}"))?;
    let ok_status = doc
        .get("status")
        .and_then(Value::as_str)
        .map(|s| s.eq_ignore_ascii_case("ok"))
        .unwrap_or(false);
    let Some(solution) = doc.get("solution") else {
        *RUNTIME.cf_auto_failed_total.lock() += 1;
        return Err(format!(
            "CF solver did not return solution: {}",
            doc.get("message").and_then(Value::as_str).unwrap_or("unknown")
        ));
    };
    if !ok_status {
        *RUNTIME.cf_auto_failed_total.lock() += 1;
        return Err(format!(
            "CF solver status failed: {}",
            doc.get("message").and_then(Value::as_str).unwrap_or("failed")
        ));
    }

    let mut pairs: Vec<(String, String)> = Vec::new();
    if let Some(cookies) = solution.get("cookies").and_then(Value::as_array) {
        for c in cookies {
            if let (Some(name), Some(val)) = (
                c.get("name").and_then(Value::as_str),
                c.get("value").and_then(Value::as_str),
            ) && !name.trim().is_empty()
            {
                pairs.push((name.trim().to_string(), val.to_string()));
            }
        }
    }

    let ua = solution
        .get("userAgent")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let solution_status = solution
        .get("status")
        .and_then(Value::as_u64)
        .map(|s| s as u16);

    if !pairs.is_empty() {
        add_web_cookies(target_url, &pairs);
        mark_host_cf_cleared(target_url);
    }
    if let Some(agent) = ua.as_deref() {
        set_site_user_agent(target_url, agent);
    }
    if !pairs.is_empty() || ua.is_some() {
        let hook = RUNTIME.cookie_persist_hook.lock().clone();
        if let Some(cb) = hook {
            cb(target_url, &pairs, ua.as_deref());
        }
    }

    *RUNTIME.cf_auto_solved_total.lock() += 1;
    Ok(Some(CfSolveResult {
        cookies_applied: pairs.len(),
        user_agent: ua,
        solution_status,
    }))
}

/// Tests real connectivity & latency of a proxy profile against `probe_url`.
pub fn test_proxy_profile(profile: &ProxyProfile, probe_url: Option<&str>) -> Value {
    let target = probe_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("https://www.gstatic.com/generate_204");
    let started = Instant::now();
    let client = match build_client_with_proxy(
        DEFAULT_USER_AGENT,
        Some((
            profile.url.as_str(),
            profile.username.as_deref(),
            profile.password.as_deref(),
        )),
        false,
    ) {
        Ok(c) => c,
        Err(err) => {
            return json!({
                "ok": false,
                "proxy_id": profile.id,
                "probe_url": target,
                "latency_ms": started.elapsed().as_millis() as u64,
                "error": err.to_string(),
            });
        }
    };

    match client
        .get(target)
        .timeout(Duration::from_secs(10))
        .send()
    {
        Ok(resp) => json!({
            "ok": true,
            "proxy_id": profile.id,
            "probe_url": target,
            "status": resp.status().as_u16(),
            "latency_ms": started.elapsed().as_millis() as u64,
        }),
        Err(err) => json!({
            "ok": false,
            "proxy_id": profile.id,
            "probe_url": target,
            "latency_ms": started.elapsed().as_millis() as u64,
            "error": err.to_string(),
        }),
    }
}

/// Tests connectivity to a FlareSolverr / CF solver endpoint.
pub fn test_cf_solver_endpoint(solver_url: &str) -> Value {
    let url = solver_url.trim();
    if url.is_empty() {
        return json!({ "ok": false, "error": "solver_url is empty" });
    }
    let root_url = url.trim_end_matches("/v1").trim_end_matches('/');
    let started = Instant::now();
    let client = match build_client_with_proxy(DEFAULT_USER_AGENT, None, false) {
        Ok(c) => c,
        Err(err) => return json!({ "ok": false, "error": err.to_string() }),
    };

    // Probe root health endpoint first (FlareSolverr returns `{"msg":"FlareSolverr is ready!","version":"..."}`).
    let probe = if root_url.starts_with("http://") || root_url.starts_with("https://") {
        root_url
    } else {
        url
    };
    match client.get(probe).timeout(Duration::from_secs(8)).send() {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let text = resp.text().unwrap_or_default();
            let parsed = serde_json::from_str::<Value>(&text).ok();
            let version = parsed
                .as_ref()
                .and_then(|v| v.get("version"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let msg = parsed
                .as_ref()
                .and_then(|v| v.get("msg").or_else(|| v.get("message")))
                .and_then(Value::as_str)
                .map(str::to_string);
            json!({
                "ok": (200..=499).contains(&status),
                "status": status,
                "latency_ms": started.elapsed().as_millis() as u64,
                "version": version,
                "message": msg.unwrap_or_else(|| format!("HTTP {status} 响应正常")),
            })
        }
        Err(err) => json!({
            "ok": false,
            "latency_ms": started.elapsed().as_millis() as u64,
            "error": err.to_string(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::{NativeHttp, NetRequestData};
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    // These fixtures install process-wide config. Cargo's build job limit
    // does not serialize individual test functions.
    static CONFIG_TEST: Mutex<()> = Mutex::new(());

    fn probe_config(addr: &str) -> NetworkConfig {
        NetworkConfig {
            proxies: vec![ProxyProfile {
                id: "probe-p".into(),
                name: "fixture".into(),
                url: format!("http://{addr}"),
                username: None,
                password: None,
                enabled: true,
            }],
            ..Default::default()
        }
    }

    #[test]
    fn probe_rejects_conflicts_private_hosts_and_missing_profiles() {
        let mut cfg = probe_config("127.0.0.1:1234");
        cfg.default_mode = "proxy".into();
        cfg.domain_rules.push(DomainRouteRule {
            pattern: "*.fixed.invalid".into(),
            mode: "direct".into(),
            proxy_id: None,
            note: None,
        });
        let plan = |cfg: &NetworkConfig, route: &str, target: &str| {
            let (plan, labels) = with_probe_route("fixture", route, || {
                let url = url::Url::parse(target).unwrap();
                resolve_route_plan_with_config(cfg, Some("fixture"), &url, false)
            });
            assert!(labels.is_empty());
            plan
        };
        let target = "http://origin.invalid/";
        for route in ["proxy:", "proxy:missing", "unknown"] {
            assert!(matches!(plan(&cfg, route, target), RoutePlan::Blocked(_)));
        }
        for host in [
            "localhost.",
            "api.localhost",
            "nas",
            "nas.lan",
            "nas.home.arpa",
            "127.1",
            "10.0.0.1",
            "192.168.1.1",
            "172.31.0.1",
            "169.254.1.2",
            "100.64.1.2",
            "[::]",
            "[::1]",
            "[fd11::1]",
            "[fe80::1]",
            "[::ffff:192.168.1.1]",
        ] {
            let url = format!("http://{host}/");
            assert!(
                matches!(plan(&cfg, "proxy:probe-p", &url), RoutePlan::Blocked(_)),
                "{host}"
            );
            assert_eq!(plan(&cfg, "configured", &url), RoutePlan::Direct);
        }
        assert!(matches!(
            plan(&cfg, "proxy:probe-p", "http://sub.fixed.invalid./"),
            RoutePlan::Blocked(_)
        ));
        cfg.source_routes.insert(
            "fixture".into(),
            SourceRouteRule {
                mode: "proxy".into(),
                proxy_id: Some("probe-p".into()),
            },
        );
        assert!(matches!(
            plan(&cfg, "direct", target),
            RoutePlan::Blocked(_)
        ));
        assert!(matches!(
            plan(&cfg, "configured", target),
            RoutePlan::Proxy(_)
        ));
        cfg.proxies[0].enabled = false;
        assert!(matches!(
            plan(&cfg, "configured", target),
            RoutePlan::Blocked(_)
        ));
    }

    #[test]
    fn probe_http_is_scoped_and_winner_expires_on_failure_or_config_change() {
        let _guard = CONFIG_TEST.lock();
        struct Restore(NetworkConfig);
        impl Drop for Restore {
            fn drop(&mut self) {
                set_active_network_config(std::mem::take(&mut self.0));
            }
        }
        let _restore = Restore(get_active_network_config());
        let proxy = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut cfg = probe_config(&proxy.local_addr().unwrap().to_string());
        set_active_network_config(cfg.clone());
        let server = thread::spawn(move || {
            for status in [
                "302 Found\r\nLocation: http://127.0.0.1/private",
                "400 Bad Request",
            ] {
                let (mut stream, _) = proxy.accept().unwrap();
                let _ = stream.read(&mut [0; 4096]).unwrap();
                write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                )
                .unwrap();
            }
        });
        let id = "js:probe-only";
        let url = url::Url::parse("http://public.invalid/test").unwrap();
        let http = NativeHttp::new().unwrap();
        let request = NetRequestData {
            method: "GET".into(),
            url: url.to_string(),
            headers: vec![],
            body: None,
            timeout_ms: 2000,
        };
        let (bad, labels) = with_probe_route(id, "proxy:missing", || http.send(request.clone()));
        assert!(bad.error.is_some() && labels.is_empty());
        let (bad, labels) = with_probe_route(id, "direct", || {
            http.send(NetRequestData {
                headers: vec![("bad name".into(), "x".into())],
                ..request.clone()
            })
        });
        assert!(bad.error.is_some() && labels.is_empty());
        let (redirect, labels) = with_probe_route(id, "proxy:probe-p", || {
            let (_, inner) = with_probe_route("nested", "direct", || ());
            assert!(inner.is_empty());
            http.send(request.clone())
        });
        assert!(redirect.error.is_some());
        assert_eq!(labels, ["proxy:probe-p"]);
        assert!(!get_all_source_telemetry().contains_key(id));
        assert!(lookup_learned_proxy("public.invalid").is_none());

        let plan = || resolve_route_plan(Some(id), &url);
        remember_probe_winner(id, "proxy:probe-p");
        assert!(matches!(plan(), RoutePlan::Proxy(_)));
        assert!(matches!(
            resolve_route_plan(Some("other"), &url),
            RoutePlan::AutoFallback { .. }
        ));
        assert_eq!(
            resolve_route_plan(Some(id), &"http://[::1]/".parse().unwrap()),
            RoutePlan::Direct
        );
        let response = with_source_context(id, || http.send(request));
        assert_eq!(response.status_code, 400);
        server.join().unwrap();
        assert!(matches!(plan(), RoutePlan::AutoFallback { .. }));
        remember_probe_winner(id, "direct");
        assert_eq!(plan(), RoutePlan::Direct);
        clear_auto_route_cache();
        assert!(matches!(plan(), RoutePlan::AutoFallback { .. }));
        remember_probe_winner(id, "direct");
        cfg.auto_fallback_timeout_ms += 1;
        set_active_network_config(cfg);
        assert!(matches!(plan(), RoutePlan::AutoFallback { .. }));
    }

    #[test]
    fn route_precedence_respects_source_override_domain_rules_and_lan_bypass() {
        let mut cfg = NetworkConfig {
            default_mode: "proxy".into(),
            default_proxy_id: Some("p_jp".into()),
            proxies: vec![
                ProxyProfile {
                    id: "p_jp".into(),
                    name: "Japan".into(),
                    url: "http://127.0.0.1:7890".into(),
                    username: None,
                    password: None,
                    enabled: true,
                },
                ProxyProfile {
                    id: "p_us".into(),
                    name: "US".into(),
                    url: "socks5h://127.0.0.1:7891".into(),
                    username: None,
                    password: None,
                    enabled: true,
                },
            ],
            domain_rules: vec![DomainRouteRule {
                pattern: "*.copymanga.site".into(),
                mode: "direct".into(),
                proxy_id: None,
                note: Some("国内直连".into()),
            }],
            source_routes: BTreeMap::from([
                (
                    "js:us_comic".into(),
                    SourceRouteRule {
                        mode: "proxy".into(),
                        proxy_id: Some("p_us".into()),
                    },
                ),
                (
                    "js:direct_only".into(),
                    SourceRouteRule {
                        mode: "direct".into(),
                        proxy_id: None,
                    },
                ),
            ]),
            ..Default::default()
        };
        cfg.normalize();

        // 1. Per-source override picks US proxy even for other domains
        let plan = resolve_route_plan_with_config(
            &cfg,
            Some("js:us_comic"),
            &"https://example.com/1".parse().unwrap(),
            false,
        );
        assert!(matches!(plan, RoutePlan::Proxy(p) if p.id == "p_us"));

        // 2. Domain rule forces direct for *.copymanga.site
        let plan = resolve_route_plan_with_config(
            &cfg,
            Some("js:other"),
            &"https://api.copymanga.site/list".parse().unwrap(),
            false,
        );
        assert_eq!(plan, RoutePlan::Direct);

        // 3. Built-in LAN bypass keeps local Komga/Suwayomi direct even when default is proxy
        let plan = resolve_route_plan_with_config(
            &cfg,
            None,
            &"http://192.168.1.50:25600/opds".parse().unwrap(),
            false,
        );
        assert_eq!(plan, RoutePlan::Direct);

        // 4. Default proxy applies to foreign public hosts
        let plan = resolve_route_plan_with_config(
            &cfg,
            Some("aidoku:mangadex"),
            &"https://api.mangadex.org/manga".parse().unwrap(),
            false,
        );
        assert!(matches!(plan, RoutePlan::Proxy(p) if p.id == "p_jp"));
    }

    #[test]
    fn auto_cloudflare_solver_transparently_clears_challenge_and_retries() {
        // 1. Mock CF-protected origin: returns 403 cf-mitigated until cf_clearance=auto_ok_777 + SolverChrome/130
        let origin = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin_addr = origin.local_addr().unwrap();
        thread::spawn(move || {
            for stream_res in origin.incoming().take(4) {
                let Ok(mut stream) = stream_res else { break };
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let cleared = req.contains("cf_clearance=auto_ok_777")
                    && req.contains("SolverChrome/130");
                let resp = if cleared {
                    "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 16\r\nConnection: close\r\n\r\nUNLOCKED_CHAPTER"
                } else {
                    "HTTP/1.1 403 Forbidden\r\nServer: cloudflare\r\ncf-mitigated: challenge\r\nContent-Type: text/html\r\nContent-Length: 23\r\nConnection: close\r\n\r\nJust a moment challenge"
                };
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        // 2. Mock FlareSolverr /v1 server
        let solver = TcpListener::bind("127.0.0.1:0").unwrap();
        let solver_addr = solver.local_addr().unwrap();
        thread::spawn(move || {
            for stream_res in solver.incoming().take(2) {
                let Ok(mut stream) = stream_res else { break };
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf);
                let body = json!({
                    "status": "ok",
                    "message": "Challenge solved!",
                    "solution": {
                        "status": 200,
                        "userAgent": "SolverChrome/130",
                        "cookies": [{ "name": "cf_clearance", "value": "auto_ok_777" }]
                    }
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        // Activate CF solver config (reset after test)
        let _guard = CONFIG_TEST.lock();
        let prev = get_active_network_config();
        let mut cfg = NetworkConfig::default();
        cfg.default_mode = "direct".into();
        cfg.cf_solver.enabled = true;
        cfg.cf_solver.solver_url = format!("http://{solver_addr}/v1");
        cfg.cf_solver.max_auto_retries = 1;
        set_active_network_config(cfg);

        let http = NativeHttp::new().unwrap();
        let target = format!("http://{origin_addr}/chapter/1");
        let res = with_source_context("js:cf_test_src", || {
            http.send(NetRequestData {
                method: "GET".into(),
                url: target.clone(),
                headers: Vec::new(),
                body: None,
                timeout_ms: 8_000,
            })
        });

        // Restore global config & clear test cookies
        clear_cf_host(Some("127.0.0.1"));
        set_active_network_config(prev);

        assert_eq!(res.status_code, 200, "expected auto-solved 200, got {:?}", res);
        assert_eq!(String::from_utf8_lossy(&res.body), "UNLOCKED_CHAPTER");
    }

    #[test]
    fn split_proxy_routing_sends_request_through_local_http_proxy() {
        // Ephemeral mock HTTP forward proxy: returns 200 PROXY_HIT whenever called as proxy
        let proxy = TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy_addr = proxy.local_addr().unwrap();
        thread::spawn(move || {
            for stream_res in proxy.incoming().take(3) {
                let Ok(mut stream) = stream_res else { break };
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf);
                let resp = "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 9\r\nConnection: close\r\n\r\nPROXY_HIT";
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let _guard = CONFIG_TEST.lock();
        let prev = get_active_network_config();
        let mut cfg = NetworkConfig::default();
        cfg.default_mode = "direct".into();
        cfg.proxies.push(ProxyProfile {
            id: "mock_p".into(),
            name: "Mock Proxy".into(),
            url: format!("http://{proxy_addr}"),
            username: None,
            password: None,
            enabled: true,
        });
        cfg.source_routes.insert(
            "js:proxied_src".into(),
            SourceRouteRule {
                mode: "proxy".into(),
                proxy_id: Some("mock_p".into()),
            },
        );
        set_active_network_config(cfg);

        let http = NativeHttp::new().unwrap();
        let res = with_source_context("js:proxied_src", || {
            http.send(NetRequestData {
                method: "GET".into(),
                url: "http://proxied.example.invalid/manga".into(),
                headers: Vec::new(),
                body: None,
                timeout_ms: 5_000,
            })
        });

        set_active_network_config(prev);
        assert_eq!(res.status_code, 200, "proxy routing failed: {:?}", res);
        assert_eq!(String::from_utf8_lossy(&res.body), "PROXY_HIT");
    }
}
