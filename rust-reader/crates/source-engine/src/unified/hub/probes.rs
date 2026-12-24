//! Bounded readability checks. No URLs, queries, chapter keys or response bodies
//! are retained. An alternative route cannot change ordinary reading telemetry.
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::{Value, json};

use super::{NetworkConfig, UnifiedSourceHub, UnifiedSourceInfo};
use crate::network::{self, remember_probe_winner, with_probe_route};

mod sample;

const FRESH: Duration = Duration::from_secs(60 * 60);
const CHECK_AFTER: Duration = Duration::from_secs(55 * 60);

pub(super) fn routing_changed(a: &NetworkConfig, b: &NetworkConfig) -> bool {
    a.default_mode != b.default_mode || a.default_proxy_id != b.default_proxy_id
        || a.auto_fallback_timeout_ms != b.auto_fallback_timeout_ms
        || a.proxies != b.proxies || a.source_routes != b.source_routes
        || a.domain_rules != b.domain_rules
}

struct Cached {
    at: Instant,
    version: String,
    base: Option<String>,
    result: Value,
}

#[derive(Default)]
pub(super) struct ProbeCache {
    rows: Mutex<HashMap<String, Cached>>,
    run: Mutex<()>,
    epoch: AtomicU64,
}

impl ProbeCache {
    pub(super) fn forget(&self, id: &str) {
        let mut rows = self.rows.lock();
        self.epoch.fetch_add(1, Ordering::AcqRel);
        rows.remove(id);
        network::forget_probe_winner(id);
    }

    pub(super) fn invalidate(&self) {
        let mut rows = self.rows.lock();
        self.epoch.fetch_add(1, Ordering::AcqRel);
        rows.clear();
    }

    pub(super) fn current(&self, sources: &[UnifiedSourceInfo]) -> HashMap<String, Value> {
        let mut rows = self.rows.lock();
        rows.retain(|_, r| r.at.elapsed() < FRESH);
        sources.iter().filter(|s| s.enabled).filter_map(|s| {
            let row = rows.get(&s.id)?;
            (row.version == s.version && row.base == s.base_url)
                .then(|| (s.id.clone(), row.result.clone()))
        }).collect()
    }
}

// Explicit routes are constraints, not hints. A configured Suwayomi server may
// be on a LAN even when its source metadata names a public upstream site.
fn trials(cfg: &NetworkConfig, id: &str, endpoint: Option<&str>) -> Vec<String> {
    let configured = || vec!["configured".to_owned()];
    let rule = cfg.source_routes.get(id).filter(|r| r.mode != "follow");
    let mode = rule.map_or(cfg.default_mode.as_str(), |r| r.mode.as_str());
    if mode != "auto_fallback" { return configured(); }
    if let Some(url) = endpoint.and_then(|s| url::Url::parse(s).ok())
        && let Some(host) = url.host_str()
        && (network::is_local_or_lan_host(host) || (cfg.domain_rules.iter().any(|d|
            network::domain_pattern_matches(&d.pattern, host) && d.mode != "auto_fallback"))) {
        return configured();
    }
    let Some(proxy) = cfg.find_proxy(rule.and_then(|r| r.proxy_id.as_deref())) else {
        return configured();
    };
    vec!["direct".into(), format!("proxy:{}", proxy.id)]
}

fn ranking(row: &Value) -> (u8, u64) {
    let grade = match row["status"].as_str() {
        Some("readable") => 0,
        _ if row["pages_ok"].as_u64().unwrap_or(0) > 0 => 1,
        Some("failed") => 2,
        _ => 3,
    };
    (grade, row["latency_ms"].as_u64().unwrap_or(u64::MAX))
}

impl UnifiedSourceHub {
    pub fn auto_check_sources(&self) -> bool {
        self.inner.state.lock().auto_check_sources
    }

    pub fn set_auto_check_sources(&self, enabled: bool) -> anyhow::Result<()> {
        self.inner.state.lock().auto_check_sources = enabled;
        self.persist_state()
    }

    /// Snapshot for reopening the network sheet; includes identity before a run.
    pub fn source_check_snapshot(&self) -> Value {
        let sources = self.list_sources();
        let rows = self.inner.probes.current(&sources);
        let sites: HashMap<_, _> = sources.iter().map(|s| (&s.id, crate::dedup::site_key(s))).collect();
        json!({"enabled": self.auto_check_sources(), "running": self.inner.probes.run.is_locked(),
               "sites": sites, "rows": rows})
    }

    pub fn benchmark_sources(&self) -> Vec<Value> {
        self.check_sources(None, None, false).unwrap_or_default()
    }

    /// No two manual/background runs compete. A manual run can target a single
    /// source or an explicit query. Background work never replays user queries.
    pub fn check_sources(&self, source_id: Option<&str>, query: Option<&str>, background: bool) -> Option<Vec<Value>> {
        let cache = &self.inner.probes;
        let _run = cache.run.try_lock()?;
        let epoch = cache.epoch.load(Ordering::Acquire);
        let cfg = self.get_network_config();
        let mut sources = self.list_sources();
        sources.retain(|s| s.enabled && source_id.is_none_or(|id| id == s.id));
        if background {
            if !self.auto_check_sources() { return Some(Vec::new()); }
            let recent = cache.rows.lock();
            sources.retain(|s| !recent.get(&s.id).is_some_and(|r| r.at.elapsed() < CHECK_AFTER
                && r.version == s.version && r.base == s.base_url));
        }
        let workers = sources.len().min(if background { 1 } else { 3 });
        let jobs = Mutex::new(sources.into_iter().enumerate().collect::<VecDeque<_>>());
        let out = Mutex::new(Vec::new());
        let query = if background { None } else { query.map(str::trim).filter(|q| !q.is_empty()) };
        std::thread::scope(|scope| {
            for _ in 0..workers {
                scope.spawn(|| {
                    loop {
                        if epoch != cache.epoch.load(Ordering::Acquire) || (background && !self.auto_check_sources()) { break; }
                        let Some((index, s)) = jobs.lock().pop_front() else { break };
                        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(||
                            self.check_one(&s, &cfg, query)
                        )).unwrap_or_else(|_| json!({"source_id":s.id,"name":s.name,"status":"failed",
                            "ok":false,"failed_stage":"adapter","error_kind":"broken","attempts":[],"pages_ok":0}));
                        let mut cache_rows = cache.rows.lock();
                        if cache.epoch.load(Ordering::Acquire) != epoch { break; }
                        // No-hit searches do not demote a source for unrelated works.
                        if query.is_none() || result["status"] != "unverified" {
                            if result["ok"] == true && result["attempts"].as_array().is_some_and(|a| a.len() == 2)
                                && let Some(route) = result["route_used"].as_str()
                                && (route == "direct" || route.starts_with("proxy:")) {
                                remember_probe_winner(&s.id, route);
                            }
                            cache_rows.insert(s.id, Cached { at: Instant::now(), version: s.version, base: s.base_url, result: result.clone() });
                        }
                        drop(cache_rows);
                        out.lock().push((index, result));
                    }
                });
            }
        });
        let mut results = out.into_inner();
        results.sort_by_key(|(i, _)| *i);
        Some(results.into_iter().map(|(_, row)| row).collect())
    }

    fn check_one(&self, s: &UnifiedSourceInfo, cfg: &NetworkConfig, query: Option<&str>) -> Value {
        let server_url = if s.id.starts_with("mihon:") {
            self.inner.state.lock().suwayomi_servers.iter()
                .find(|server| Some(&server.id) == s.server_id.as_ref()).map(|c| c.base_url.clone())
        } else { None };
        let plans = trials(cfg, &s.id, server_url.as_deref().or(s.base_url.as_deref()));
        let mut attempts = vec![];
        let mut target = sample::Target::default();
        for plan in plans {
            let (mut row, routes) = with_probe_route(&s.id, &plan, || {
                let trial = Self { inner: self.inner.clone(), trial: Some(Default::default()) };
                sample::check(&trial, &s.id, query, &mut target)
            });
            row["requested_route"] = json!(plan);
            row["routes"] = json!(routes);
            if routes.len() == 1 { row["route_used"] = json!(routes[0]); }
            if routes.len() > 1 { row["route_used"] = json!("mixed"); }
            if row["ok"] == true && (routes.is_empty() || (plan != "configured" && !routes.contains(&plan))) {
                row["ok"] = json!(false);
                row["health"] = json!("degraded");
                row["status"] = json!("unverified");
                row["failed_stage"] = json!("route");
                row["error_kind"] = json!(if routes.is_empty() { "no_request" } else { "policy" });
            }
            attempts.push(row);
        }
        let mut best = attempts.iter().min_by_key(|r| ranking(r)).cloned().unwrap_or_default();
        best["source_id"] = json!(s.id);
        best["name"] = json!(s.name);
        best["ecosystem"] = json!(s.ecosystem);
        best["site_key"] = json!(crate::dedup::site_key(s));
        best["checked_at"] = json!(chrono::Utc::now().timestamp_millis());
        best["attempts"] = Value::Array(attempts);
        best
    }
}
