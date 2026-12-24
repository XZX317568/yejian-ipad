//! Ecosystem 3: Sandboxed QuickJS JavaScript Extension Engine.
//!
//! Runs user-imported and repo-installed JavaScript manga sources inside an
//! isolated `rquickjs` runtime with:
//! - Hard 32 MiB allocator memory cap
//! - Hard 512 KiB JS stack cap
//! - Configurable cooperative wall-clock interrupt timeout (with full recovery)
//! - Zero local filesystem access
//! - Host bridge object `__yejian` (shared HTTP/cookie JAR + Cloudflare
//!   detection, `scraper` HTML/CSS queries, base64/SHA-256/HMAC-SHA256, and
//!   per-source isolated preferences)
//! - Auto-detection & adapter shims for three JS extension dialects:
//!   1. `YejianVenera`
//!   2. `Mangayomi` (`MProvider` / `Client` / `Document` / `SharedPreferences`)
//!   3. `PaperbackSuwatte` (`App.createRequest*` / `cheerio.load`)

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow};
use base64::Engine as _;
use once_cell::sync::Lazy;
use regex::Regex;
use rquickjs::{Coerced, Context, Ctx, FromJs, Function, Object, Runtime};
use scraper::{Html, Selector};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::http::NetRequestData;

use super::models::{
    JsDialect, JsRepoEntry, SourceDiagnosis, SourceEcosystem, SourceHealthState, UnifiedChapter,
    UnifiedFilterSpec, UnifiedListing, UnifiedManga, UnifiedMangaPage, UnifiedPage,
    UnifiedSourceInfo, is_cloudflare_response, normalize_status, normalize_viewer,
};
use super::shared_http;
use super::suwayomi::{check_http_response, sniff_image_mime};

/// Hard allocator memory limit per JS source sandbox (32 MiB).
pub const JS_MEMORY_LIMIT: usize = 32 * 1024 * 1024;
/// Hard JS call stack limit per sandbox (512 KiB).
pub const JS_STACK_LIMIT: usize = 512 * 1024;
/// Default wall-clock budget per JS extension operation.
pub const DEFAULT_JS_TIMEOUT: Duration = Duration::from_millis(15_000);
/// Shorter budget used during script load / metadata inspection.
const INIT_JS_TIMEOUT: Duration = Duration::from_millis(5_000);
const ERROR_TEXT_LIMIT: usize = 1024;
const MAX_HTML_MATCHES: usize = 4096;
const MAX_PENDING_JOBS: usize = 4096;
const MAX_JS_SCRIPT_BYTES: usize = 8 * 1024 * 1024;

static RE_MANGAYOMI_CLASS: Lazy<Option<Regex>> =
    Lazy::new(|| Regex::new(r"(?m)\bclass\s+([A-Za-z_$][\w$]*)\s+extends\s+MProvider\b").ok());
static RE_PAPERBACK_CLASS: Lazy<Option<Regex>> = Lazy::new(|| {
    Regex::new(r"(?m)\bclass\s+([A-Za-z_$][\w$]*)\s+extends\s+(?:Source|SuwatteSource|PaperbackSource)\b")
        .ok()
});
static RE_MANGAYOMI_SOURCES: Lazy<Option<Regex>> =
    Lazy::new(|| Regex::new(r"(?m)\b(?:const|let|var)\s+mangayomiSources\b").ok());
static RE_LEXICAL_SOURCE: Lazy<Option<Regex>> =
    Lazy::new(|| Regex::new(r"(?m)\b(?:const|let|var)\s+source\b").ok());
static RE_PAPERBACK_INFO: Lazy<Option<Regex>> =
    Lazy::new(|| Regex::new(r"(?m)\b(?:const|let|var)\s+([A-Za-z_$][\w$]*Info)\s*=").ok());
static RE_EXPORT_DEFAULT: Lazy<Option<Regex>> =
    Lazy::new(|| Regex::new(r"(?m)^\s*export\s+default\s+").ok());
static RE_EXPORT_DECL: Lazy<Option<Regex>> =
    Lazy::new(|| Regex::new(r"(?m)^\s*export\s+(class|const|let|var|function|async\s+function)\s+").ok());

/// Isolated per-source key-value preferences persisted to JSON.
#[derive(Debug, Clone)]
pub struct JsPrefsStore {
    // The host bridge captures clones before init. Bind all of them only after validation.
    path: Arc<OnceLock<PathBuf>>,
    data: Arc<parking_lot::Mutex<BTreeMap<String, String>>>,
}

impl JsPrefsStore {
    pub fn in_memory() -> Self {
        Self {
            path: Arc::default(),
            data: Arc::new(parking_lot::Mutex::new(BTreeMap::new())),
        }
    }

    pub(super) fn snapshot(path: PathBuf) -> Self {
        let initial = std::fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str::<BTreeMap<String, String>>(&s).ok())
            .unwrap_or_default();
        Self {
            path: Arc::default(),
            data: Arc::new(parking_lot::Mutex::new(initial)),
        }
    }

    pub fn open(path: PathBuf) -> Self {
        let store = Self::snapshot(path.clone());
        let _ = store.path.set(path);
        store
    }

    pub(super) fn bind_new(&self, path: PathBuf) -> Result<()> {
        use std::io::Write;
        let bytes = serde_json::to_vec_pretty(&*self.data.lock())?;
        let mut file = std::fs::File::create_new(&path)?;
        if let Err(err) = file.write_all(&bytes) {
            drop(file);
            let _ = std::fs::remove_file(&path);
            return Err(err.into());
        }
        self.path.set(path).map_err(|_| anyhow!("JS prefs already bound"))
    }

    pub fn get(&self, key: &str) -> Option<String> {
        self.data.lock().get(key).cloned()
    }

    pub fn set(&self, key: &str, value: Option<String>) -> bool {
        let snapshot = {
            let mut map = self.data.lock();
            match value {
                Some(v) => {
                    map.insert(key.to_string(), v);
                }
                None => {
                    map.remove(key);
                }
            }
            map.clone()
        };
        if let Some(path) = self.path.get() {
            if let Some(parent) = path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if let Ok(bytes) = serde_json::to_vec_pretty(&snapshot) {
                let _ = std::fs::write(path, bytes);
            }
        }
        true
    }
}

/// Low-level QuickJS sandbox with memory, stack, and cooperative timeout limits.
///
/// Field drop order matters: `context` must be declared before `_runtime` so
/// the QuickJS context is destroyed before its owning runtime.
pub struct JsSandbox {
    context: Context,
    _runtime: Runtime,
    deadline: Arc<Mutex<Instant>>,
    timeout: Arc<Mutex<Duration>>,
    last_http_diag: Arc<parking_lot::Mutex<Option<SourceDiagnosis>>>,
    prefs: JsPrefsStore,
}

impl std::fmt::Debug for JsSandbox {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JsSandbox")
            .field("timeout", &self.timeout())
            .finish_non_exhaustive()
    }
}

impl JsSandbox {
    pub fn new(prefs: JsPrefsStore) -> Result<Self> {
        Self::with_timeout(prefs, DEFAULT_JS_TIMEOUT)
    }

    pub fn with_timeout(prefs: JsPrefsStore, timeout: Duration) -> Result<Self> {
        let runtime = Runtime::new().map_err(|e| {
            anyhow::Error::new(SourceDiagnosis::broken(format!(
                "quickjs runtime init failed: {e}"
            )))
        })?;
        runtime.set_memory_limit(JS_MEMORY_LIMIT);
        runtime.set_max_stack_size(JS_STACK_LIMIT);

        let deadline = Arc::new(Mutex::new(Instant::now() + timeout));
        let handler_deadline = Arc::clone(&deadline);
        runtime.set_interrupt_handler(Some(Box::new(move || match handler_deadline.lock() {
            Ok(d) => Instant::now() >= *d,
            Err(_) => true,
        })));

        let context = Context::full(&runtime).map_err(|e| {
            anyhow::Error::new(SourceDiagnosis::broken(format!(
                "quickjs context init failed: {e}"
            )))
        })?;

        let last_http_diag = Arc::new(parking_lot::Mutex::new(None));
        let sandbox = Self {
            context,
            _runtime: runtime,
            deadline,
            timeout: Arc::new(Mutex::new(timeout)),
            last_http_diag,
            prefs,
        };
        sandbox.install_host_bridge()?;
        sandbox.eval_with_budget(JS_SHIM_BOOTSTRAP, INIT_JS_TIMEOUT)?;
        Ok(sandbox)
    }

    pub fn timeout(&self) -> Duration {
        self.timeout
            .lock()
            .map(|t| *t)
            .unwrap_or(DEFAULT_JS_TIMEOUT)
    }

    pub fn set_timeout(&self, timeout: Duration) {
        if let Ok(mut guard) = self.timeout.lock() {
            *guard = timeout;
        }
    }

    pub fn prefs(&self) -> &JsPrefsStore {
        &self.prefs
    }

    /// Evaluates raw JavaScript and returns its string-coerced completion value.
    pub fn eval(&self, source: &str) -> Result<String> {
        self.eval_with_budget(source, self.timeout())
    }

    pub fn eval_with_budget(&self, source: &str, budget: Duration) -> Result<String> {
        self.context.with(|ctx| {
            *self.last_http_diag.lock() = None;
            self.arm(budget);
            match ctx.eval::<Coerced<String>, _>(source) {
                Ok(s) => Ok(s.0),
                Err(e) => Err(self.describe(&ctx, e, budget)),
            }
        })
    }

    /// Invokes a JS adapter action via `__yejian_begin_call`, draining QuickJS
    /// microtasks/Promises safely under the configured timeout budget.
    pub fn call_json(&self, action: &str, payload: &Value) -> Result<Value> {
        self.call_json_with_budget(action, payload, self.timeout())
    }

    pub fn call_json_with_budget(
        &self,
        action: &str,
        payload: &Value,
        budget: Duration,
    ) -> Result<Value> {
        let payload_str = serde_json::to_string(payload).map_err(|e| {
            anyhow::Error::new(SourceDiagnosis::broken(format!(
                "failed to encode JS payload: {e}"
            )))
        })?;

        self.context.with(|ctx| {
            *self.last_http_diag.lock() = None;
            self.arm(budget);

            let globals = ctx.globals();
            let begin_fn: Function = globals
                .get("__yejian_begin_call")
                .map_err(|e| self.describe(&ctx, e, budget))?;

            if let Err(e) = begin_fn.call::<_, ()>((action.to_string(), payload_str)) {
                return Err(self.describe(&ctx, e, budget));
            }

            // Drain QuickJS pending microtasks/promises safely.
            let mut steps = 0usize;
            while steps < MAX_PENDING_JOBS {
                if self.is_timed_out() {
                    let _ = ctx.catch();
                    return Err(anyhow::Error::new(SourceDiagnosis::broken(format!(
                        "JS call \"{action}\" exceeded {}ms timeout",
                        budget.as_millis()
                    ))));
                }
                let ran = ctx.execute_pending_job();
                // Drain any unhandled exception thrown by a job so `res == -1`
                // cannot spin the loop or poison subsequent calls.
                let pending_exc = ctx.catch();
                if !pending_exc.type_of().is_void() {
                    let msg = Coerced::<String>::from_js(&ctx, pending_exc)
                        .map(|s| s.0)
                        .unwrap_or_else(|_| {
                            let _ = ctx.catch();
                            "unhandled JS promise error".to_string()
                        });
                    return Err(self.classify_js_error(msg, budget));
                }
                if !ran {
                    break;
                }
                steps += 1;
            }

            if self.is_timed_out() {
                let _ = ctx.catch();
                return Err(anyhow::Error::new(SourceDiagnosis::broken(format!(
                    "JS call \"{action}\" exceeded {}ms timeout",
                    budget.as_millis()
                ))));
            }

            let state: Object = globals
                .get("__yejian_call_state")
                .map_err(|e| self.describe(&ctx, e, budget))?;
            let done: bool = state.get("done").unwrap_or(false);
            if !done {
                return Err(anyhow::Error::new(SourceDiagnosis::broken(format!(
                    "JS call \"{action}\" did not settle (unresolved Promise)"
                ))));
            }
            let ok: bool = state.get("ok").unwrap_or(false);
            if !ok {
                let err_text: String = state
                    .get::<_, Option<String>>("error")
                    .ok()
                    .flatten()
                    .unwrap_or_else(|| "unknown JS error".to_string());
                return Err(self.classify_js_error(err_text, budget));
            }

            let value_json: String = state
                .get::<_, Option<String>>("value")
                .ok()
                .flatten()
                .unwrap_or_else(|| "null".to_string());
            serde_json::from_str(&value_json).map_err(|e| {
                anyhow::Error::new(SourceDiagnosis::broken(format!(
                    "JS call \"{action}\" returned invalid JSON: {e}"
                )))
            })
        })
    }

    fn install_host_bridge(&self) -> Result<()> {
        let diag_slot = Arc::clone(&self.last_http_diag);
        let deadline_slot = Arc::clone(&self.deadline);
        let prefs_get = self.prefs.clone();
        let prefs_set = self.prefs.clone();

        self.context.with(|ctx| -> Result<()> {
            let host = Object::new(ctx.clone()).map_err(|e| anyhow!("js host obj: {e}"))?;

            host.set(
                "http",
                Function::new(ctx.clone(), move |req_json: String| -> String {
                    host_http_call(&req_json, &diag_slot, &deadline_slot)
                })
                .map_err(|e| anyhow!("js bind http: {e}"))?,
            )
            .map_err(|e| anyhow!("js set http: {e}"))?;

            host.set(
                "htmlSelect",
                Function::new(ctx.clone(), |html: String, css: String| -> String {
                    html_select_json(&html, &css)
                })
                .map_err(|e| anyhow!("js bind htmlSelect: {e}"))?,
            )
            .map_err(|e| anyhow!("js set htmlSelect: {e}"))?;

            host.set(
                "htmlText",
                Function::new(ctx.clone(), |html: String, css: String| -> String {
                    html_text(&html, &css)
                })
                .map_err(|e| anyhow!("js bind htmlText: {e}"))?,
            )
            .map_err(|e| anyhow!("js set htmlText: {e}"))?;

            host.set(
                "htmlAttr",
                Function::new(
                    ctx.clone(),
                    |html: String, css: String, attr: String| -> String {
                        html_attr(&html, &css, &attr)
                    },
                )
                .map_err(|e| anyhow!("js bind htmlAttr: {e}"))?,
            )
            .map_err(|e| anyhow!("js set htmlAttr: {e}"))?;

            host.set(
                "base64Encode",
                Function::new(ctx.clone(), |input: String| -> String {
                    base64::engine::general_purpose::STANDARD.encode(input.as_bytes())
                })
                .map_err(|e| anyhow!("js bind base64Encode: {e}"))?,
            )
            .map_err(|e| anyhow!("js set base64Encode: {e}"))?;

            host.set(
                "base64Decode",
                Function::new(ctx.clone(), |input: String| -> String {
                    let cleaned: String = input.chars().filter(|c| !c.is_whitespace()).collect();
                    match base64::engine::general_purpose::STANDARD.decode(cleaned.as_bytes()) {
                        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
                        Err(_) => String::new(),
                    }
                })
                .map_err(|e| anyhow!("js bind base64Decode: {e}"))?,
            )
            .map_err(|e| anyhow!("js set base64Decode: {e}"))?;

            host.set(
                "sha256",
                Function::new(ctx.clone(), |input: String| -> String {
                    sha256_hex(input.as_bytes())
                })
                .map_err(|e| anyhow!("js bind sha256: {e}"))?,
            )
            .map_err(|e| anyhow!("js set sha256: {e}"))?;

            host.set(
                "hmacSha256",
                Function::new(ctx.clone(), |key: String, data: String| -> String {
                    hmac_sha256_hex(key.as_bytes(), data.as_bytes())
                })
                .map_err(|e| anyhow!("js bind hmacSha256: {e}"))?,
            )
            .map_err(|e| anyhow!("js set hmacSha256: {e}"))?;

            host.set(
                "prefGet",
                Function::new(ctx.clone(), move |key: String| -> Option<String> {
                    prefs_get.get(&key)
                })
                .map_err(|e| anyhow!("js bind prefGet: {e}"))?,
            )
            .map_err(|e| anyhow!("js set prefGet: {e}"))?;

            host.set(
                "prefSet",
                Function::new(
                    ctx.clone(),
                    move |key: String, val: rquickjs::function::Opt<Option<Coerced<String>>>| -> bool {
                        prefs_set.set(&key, val.0.flatten().map(|c| c.0))
                    },
                )
                .map_err(|e| anyhow!("js bind prefSet: {e}"))?,
            )
            .map_err(|e| anyhow!("js set prefSet: {e}"))?;

            ctx.globals()
                .set("__yejian", host)
                .map_err(|e| anyhow!("js set __yejian: {e}"))?;
            Ok(())
        })
    }

    fn arm(&self, budget: Duration) {
        if let Ok(mut guard) = self.deadline.lock() {
            *guard = Instant::now() + budget;
        }
    }

    fn is_timed_out(&self) -> bool {
        self.deadline
            .lock()
            .map(|d| Instant::now() >= *d)
            .unwrap_or(true)
    }

    fn describe(&self, ctx: &Ctx<'_>, err: rquickjs::Error, budget: Duration) -> anyhow::Error {
        let timed_out = self.is_timed_out();
        let mut text = match err {
            rquickjs::Error::Exception => {
                let exception = ctx.catch();
                if exception.type_of().is_void() {
                    "JavaScript exception".to_string()
                } else {
                    match Coerced::<String>::from_js(ctx, exception) {
                        Ok(s) => s.0,
                        Err(_) => {
                            let _ = ctx.catch();
                            "JavaScript exception".to_string()
                        }
                    }
                }
            }
            other => other.to_string(),
        };
        if text.chars().count() > ERROR_TEXT_LIMIT {
            text = text.chars().take(ERROR_TEXT_LIMIT).collect();
        }
        if timed_out {
            return anyhow::Error::new(SourceDiagnosis::broken(format!(
                "JS execution exceeded {}ms budget: {text}",
                budget.as_millis()
            )));
        }
        self.classify_js_error(text, budget)
    }

    fn classify_js_error(&self, mut text: String, budget: Duration) -> anyhow::Error {
        if text.chars().count() > ERROR_TEXT_LIMIT {
            text = text.chars().take(ERROR_TEXT_LIMIT).collect();
        }
        if self.is_timed_out() {
            return anyhow::Error::new(SourceDiagnosis::broken(format!(
                "JS execution exceeded {}ms budget: {text}",
                budget.as_millis()
            )));
        }
        if let Some(diag) = self.last_http_diag.lock().take() {
            // Preserve high-signal upstream HTTP diagnostics (Cloudflare/auth/rate-limit)
            // when the JS script failed right after receiving that response.
            if matches!(
                diag.kind.as_str(),
                "cloudflare" | "auth" | "rate_limit" | "network"
            ) {
                return anyhow::Error::new(diag);
            }
        }
        let lower = text.to_ascii_lowercase();
        if lower.contains("cloudflare") || lower.contains("cf-mitigated") {
            return anyhow::Error::new(SourceDiagnosis::cloudflare(
                text,
                crate::http::take_web_challenge(),
            ));
        }
        anyhow::Error::new(SourceDiagnosis::broken(format!("js error: {text}")))
    }
}

/// Persisted metadata for an installed JS source on disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsSourceMeta {
    pub raw_id: String,
    pub full_id: String,
    pub name: String,
    pub lang: String,
    pub version: String,
    pub icon_url: Option<String>,
    pub base_url: Option<String>,
    pub dialect: JsDialect,
    pub supports_filters: bool,
    pub supports_listings: bool,
    pub script_file: String,
}

impl JsSourceMeta {
    pub fn to_source_info(
        &self,
        enabled: bool,
        health: SourceHealthState,
        last_error: Option<String>,
    ) -> UnifiedSourceInfo {
        UnifiedSourceInfo {
            id: self.full_id.clone(),
            ecosystem: SourceEcosystem::JsExtension,
            name: self.name.clone(),
            lang: self.lang.clone(),
            version: self.version.clone(),
            icon_url: self.icon_url.clone(),
            base_url: self.base_url.clone(),
            enabled,
            supports_filters: self.supports_filters,
            supports_listings: self.supports_listings,
            health,
            last_error,
            js_dialect: Some(self.dialect),
            server_id: None,
        }
    }
}

/// Loaded JS manga source backed by an isolated `JsSandbox`.
pub struct JsSourceRuntime {
    sandbox: JsSandbox,
    meta: JsSourceMeta,
}

impl std::fmt::Debug for JsSourceRuntime {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JsSourceRuntime")
            .field("id", &self.meta.full_id)
            .field("dialect", &self.meta.dialect)
            .finish()
    }
}

impl JsSourceRuntime {
    /// Loads, detects dialect, and initializes a JS source script.
    pub fn from_script(
        script: &str,
        filename_hint: Option<&str>,
        prefs: JsPrefsStore,
        timeout: Duration,
    ) -> Result<Self> {
        Self::from_script_checked(script, filename_hint, prefs, timeout, None)
    }

    pub(super) fn from_script_checked(
        script: &str,
        filename_hint: Option<&str>,
        prefs: JsPrefsStore,
        timeout: Duration,
        expected_id: Option<&str>,
    ) -> Result<Self> {
        if script.len() > MAX_JS_SCRIPT_BYTES {
            return Err(anyhow::Error::new(SourceDiagnosis::broken(format!(
                "JS script exceeds {} byte size limit",
                MAX_JS_SCRIPT_BYTES
            ))));
        }

        let static_hint = detect_dialect_static(script);
        let instrumented = instrument_user_script(script);

        let sandbox = JsSandbox::with_timeout(prefs, timeout)?;
        sandbox.eval_with_budget(&instrumented, INIT_JS_TIMEOUT.min(timeout.max(Duration::from_millis(500))))?;

        let init_val = sandbox.call_json_with_budget(
            "init",
            &json!({
                "dialect_hint": dialect_to_str(static_hint),
                "filename_hint": filename_hint.unwrap_or(""),
            }),
            INIT_JS_TIMEOUT.min(timeout.max(Duration::from_millis(500))),
        )?;

        let dialect_str = init_val
            .get("dialect")
            .and_then(Value::as_str)
            .unwrap_or("");
        let dialect = parse_dialect(dialect_str).unwrap_or(static_hint);

        let raw_name = init_val
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                filename_hint
                    .and_then(|h| Path::new(h).file_stem().and_then(|s| s.to_str()))
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| "Untitled JS Source".into());

        let declared_id = init_val
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(expected) = expected_id {
            // Filenames, display names and script hashes cannot confirm a repository ID.
            let actual = sanitize_source_id(declared_id.unwrap_or_default());
            if actual.is_empty() || expected.strip_prefix("js:") != Some(actual.as_str()) {
                return Err(anyhow!("JS 来源未声明有效 ID 或与清单不符"));
            }
        }
        let raw_id_candidate = declared_id
            .map(str::to_string)
            .unwrap_or_else(|| {
                let stem = filename_hint
                    .and_then(|h| Path::new(h).file_stem().and_then(|s| s.to_str()))
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                match stem {
                    Some(s) => s.to_string(),
                    None => {
                        let slug = sanitize_source_id(&raw_name);
                        if slug.is_empty() {
                            format!("src_{}", &sha256_hex(script.as_bytes())[..12])
                        } else {
                            slug
                        }
                    }
                }
            });

        let raw_id = sanitize_source_id(&raw_id_candidate);
        let raw_id = if raw_id.is_empty() {
            format!("src_{}", &sha256_hex(script.as_bytes())[..12])
        } else {
            raw_id
        };

        let lang = init_val
            .get("lang")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("all")
            .to_string();
        let version = init_val
            .get("version")
            .and_then(|v| match v {
                Value::String(s) => Some(s.trim().to_string()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            })
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "1.0.0".into());
        let icon_url = init_val
            .get("icon_url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let base_url = init_val
            .get("base_url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let supports_filters = init_val
            .get("supports_filters")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let supports_listings = init_val
            .get("supports_listings")
            .and_then(Value::as_bool)
            .unwrap_or(true);

        let full_id = format!("js:{raw_id}");
        let script_file = format!("{raw_id}.js");

        Ok(Self {
            sandbox,
            meta: JsSourceMeta {
                raw_id,
                full_id,
                name: raw_name,
                lang,
                version,
                icon_url,
                base_url,
                dialect,
                supports_filters,
                supports_listings,
                script_file,
            },
        })
    }

    pub fn meta(&self) -> &JsSourceMeta {
        &self.meta
    }

    pub fn sandbox(&self) -> &JsSandbox {
        &self.sandbox
    }

    pub fn set_timeout(&self, timeout: Duration) {
        self.sandbox.set_timeout(timeout);
    }

    pub fn get_listings(&self) -> Result<Vec<UnifiedListing>> {
        let val = self.sandbox.call_json("listings", &json!({}))?;
        let arr = val.as_array().cloned().unwrap_or_default();
        Ok(arr
            .into_iter()
            .filter_map(|item| {
                let id = item
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())?
                    .to_string();
                let name = item
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&id)
                    .to_string();
                Some(UnifiedListing { id, name })
            })
            .collect())
    }

    pub fn get_filters(&self) -> Result<Vec<UnifiedFilterSpec>> {
        let val = self.sandbox.call_json("filters", &json!({}))?;
        let arr = val.as_array().cloned().unwrap_or_default();
        Ok(arr
            .into_iter()
            .enumerate()
            .filter_map(|(idx, item)| {
                let name = item
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())?
                    .to_string();
                let id = item
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| idx.to_string());
                let kind = item
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("text")
                    .to_string();
                let options = item
                    .get("options")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                let default_value = item.get("default_value").cloned().unwrap_or(Value::Null);
                Some(UnifiedFilterSpec {
                    id,
                    name,
                    kind,
                    options,
                    default_value,
                })
            })
            .collect())
    }

    pub fn browse(
        &self,
        query: Option<&str>,
        listing_id: Option<&str>,
        filters: &Value,
        page: u32,
    ) -> Result<UnifiedMangaPage> {
        let val = self.sandbox.call_json(
            "browse",
            &json!({
                "query": query,
                "listing_id": listing_id,
                "filters": filters,
                "page": page.max(1),
            }),
        )?;
        let has_next_page = val
            .get("has_next_page")
            .or_else(|| val.get("hasNextPage"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let entries = val
            .get("entries")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .map(|item| self.parse_manga(item))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        Ok(UnifiedMangaPage {
            entries,
            has_next_page,
        })
    }

    pub fn get_manga_details(&self, manga_key: &str) -> Result<UnifiedManga> {
        let val = self
            .sandbox
            .call_json("manga", &json!({ "key": manga_key }))?;
        let mut manga = self.parse_manga(&val);
        if manga.key.is_empty() {
            manga.key = manga_key.to_string();
        }
        Ok(manga)
    }

    /// A subscription must compare the provider's key, including a missing key.
    pub fn get_watch_manga_details(&self, manga_key: &str) -> Result<UnifiedManga> {
        let val = self.sandbox.call_json(
            "manga",
            &json!({ "key": manga_key, "require_key": true }),
        )?;
        Ok(self.parse_manga(&val))
    }

    pub fn get_chapters(&self, manga_key: &str) -> Result<Vec<UnifiedChapter>> {
        let val = self
            .sandbox
            .call_json("chapters", &json!({ "key": manga_key }))?;
        let arr = val.as_array().cloned().unwrap_or_default();
        Ok(arr
            .iter()
            .enumerate()
            .map(|(idx, item)| parse_js_chapter(item, idx))
            .collect())
    }

    pub fn get_pages(&self, manga_key: &str, chapter_key: &str) -> Result<Vec<UnifiedPage>> {
        let val = self.sandbox.call_json(
            "pages",
            &json!({
                "manga_key": manga_key,
                "chapter_key": chapter_key,
            }),
        )?;
        let arr = val.as_array().cloned().unwrap_or_default();
        Ok(arr
            .into_iter()
            .enumerate()
            .map(|(idx, item)| match item {
                Value::String(u) => UnifiedPage {
                    index: idx,
                    url: resolve_maybe_relative(self.meta.base_url.as_deref(), &u),
                    base64_data: None,
                    headers: BTreeMap::new(),
                },
                Value::Object(map) => {
                    let url = map
                        .get("url")
                        .and_then(Value::as_str)
                        .and_then(|u| resolve_maybe_relative(self.meta.base_url.as_deref(), u));
                    let base64_data = map
                        .get("base64_data")
                        .or_else(|| map.get("base64"))
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    let mut headers = BTreeMap::new();
                    if let Some(obj) = map.get("headers").and_then(Value::as_object) {
                        for (k, v) in obj {
                            if let Some(s) = v.as_str() {
                                headers.insert(k.clone(), s.to_string());
                            }
                        }
                    }
                    UnifiedPage {
                        index: map
                            .get("index")
                            .and_then(Value::as_u64)
                            .map(|n| n as usize)
                            .unwrap_or(idx),
                        url,
                        base64_data,
                        headers,
                    }
                }
                _ => UnifiedPage {
                    index: idx,
                    url: None,
                    base64_data: None,
                    headers: BTreeMap::new(),
                },
            })
            .collect())
    }

    pub fn fetch_image(
        &self,
        url: &str,
        extra_headers: &BTreeMap<String, String>,
    ) -> Result<(Vec<u8>, String)> {
        let resolved = resolve_maybe_relative(self.meta.base_url.as_deref(), url).ok_or_else(
            || {
                anyhow::Error::new(SourceDiagnosis::broken(format!(
                    "invalid image URL \"{url}\""
                )))
            },
        )?;

        let mut headers: Vec<(String, String)> = extra_headers
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        if !headers
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("referer"))
            && let Some(base) = self.meta.base_url.as_deref()
        {
            headers.push(("Referer".into(), base.to_string()));
        }

        let http = shared_http()?;
        let resp = http.send(NetRequestData {
            method: "GET".into(),
            url: resolved.clone(),
            headers,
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

    fn parse_manga(&self, item: &Value) -> UnifiedManga {
        let key = item
            .get("key")
            .or_else(|| item.get("id"))
            .or_else(|| item.get("url"))
            .and_then(|v| match v {
                Value::String(s) => Some(s.clone()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            })
            .unwrap_or_default();
        let title = item
            .get("title")
            .or_else(|| item.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("Untitled")
            .to_string();
        let cover_url = item
            .get("cover_url")
            .or_else(|| item.get("cover"))
            .or_else(|| item.get("imageUrl"))
            .or_else(|| item.get("image"))
            .and_then(Value::as_str)
            .and_then(|u| resolve_maybe_relative(self.meta.base_url.as_deref(), u));
        let authors = json_string_vec(item.get("authors").or_else(|| item.get("author")));
        let artists = json_string_vec(item.get("artists").or_else(|| item.get("artist")));
        let description = item
            .get("description")
            .or_else(|| item.get("desc"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let tags = json_string_vec(item.get("tags").or_else(|| item.get("genre")));
        let status = item
            .get("status")
            .and_then(|v| match v {
                Value::String(s) => Some(normalize_status(s)),
                Value::Number(n) => Some(normalize_status(&n.to_string())),
                _ => None,
            })
            .unwrap_or_else(|| "unknown".into());
        let viewer = item
            .get("viewer")
            .and_then(|v| match v {
                Value::String(s) => Some(normalize_viewer(s)),
                Value::Number(n) => Some(normalize_viewer(&n.to_string())),
                _ => None,
            })
            .unwrap_or_else(|| "unknown".into());
        let url = item
            .get("url")
            .and_then(Value::as_str)
            .and_then(|u| resolve_maybe_relative(self.meta.base_url.as_deref(), u));

        UnifiedManga {
            source_id: self.meta.full_id.clone(),
            key,
            title,
            cover_url,
            authors,
            artists,
            description,
            tags,
            status,
            viewer,
            url,
        }
    }
}

/// Fetches and parses a remote JS extension repository JSON index.
pub fn fetch_js_repo(repo_url: &str) -> Result<Vec<JsRepoEntry>> {
    let base = url::Url::parse(repo_url).map_err(|e| {
        anyhow::Error::new(SourceDiagnosis::broken(format!(
            "invalid JS repo URL \"{repo_url}\": {e}"
        )))
    })?;
    if !matches!(base.scheme(), "http" | "https") {
        return Err(anyhow::Error::new(SourceDiagnosis::broken(format!(
            "unsupported JS repo URL scheme \"{}\"",
            base.scheme()
        ))));
    }

    let http = shared_http()?;
    let resp = http.send(NetRequestData {
        method: "GET".into(),
        url: repo_url.to_string(),
        headers: vec![("Accept".into(), "application/json, */*".into())],
        body: None,
        timeout_ms: 20_000,
    });
    check_http_response(repo_url, &resp)?;

    let parsed: Value = serde_json::from_slice(&resp.body).map_err(|e| {
        anyhow::Error::new(SourceDiagnosis::broken(format!(
            "invalid JS repository JSON at {repo_url}: {e}"
        )))
    })?;

    let items = match &parsed {
        Value::Array(arr) => arr.as_slice(),
        Value::Object(map) => map
            .get("sources")
            .or_else(|| map.get("entries"))
            .or_else(|| map.get("extensions"))
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .ok_or_else(|| {
                anyhow::Error::new(SourceDiagnosis::broken(
                    "JS repository JSON object missing \"sources\" array",
                ))
            })?,
        _ => {
            return Err(anyhow::Error::new(SourceDiagnosis::broken(
                "JS repository JSON must be an array or object",
            )));
        }
    };

    let mut entries = Vec::new();
    for item in items {
        let Some(raw_dl) = item
            .get("download_url")
            .or_else(|| item.get("downloadUrl"))
            .or_else(|| item.get("sourceCodeUrl"))
            .or_else(|| item.get("url"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let download_url = base
            .join(raw_dl)
            .map(|u| u.to_string())
            .unwrap_or_else(|_| raw_dl.to_string());
        let name = item
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("Unnamed JS Source")
            .to_string();
        let id = item
            .get("id")
            .and_then(|v| match v {
                Value::String(s) => Some(s.clone()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            })
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| sanitize_source_id(&name));
        let lang = item
            .get("lang")
            .or_else(|| item.get("language"))
            .and_then(Value::as_str)
            .unwrap_or("all")
            .to_string();
        let version = item
            .get("version")
            .and_then(|v| match v {
                Value::String(s) => Some(s.clone()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            })
            .unwrap_or_else(|| "1.0.0".into());
        let icon_url = item
            .get("icon_url")
            .or_else(|| item.get("iconUrl"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|u| base.join(u).map(|j| j.to_string()).unwrap_or_else(|_| u.to_string()));
        let base_url = item
            .get("base_url")
            .or_else(|| item.get("baseUrl"))
            .and_then(Value::as_str)
            .map(str::to_string);
        let dialect = item
            .get("dialect")
            .and_then(Value::as_str)
            .and_then(parse_dialect);
        let description = item
            .get("description")
            .and_then(Value::as_str)
            .map(str::to_string);

        entries.push(JsRepoEntry {
            id,
            name,
            lang,
            version,
            download_url,
            icon_url,
            base_url,
            dialect,
            description,
        });
    }

    Ok(entries)
}

/// Downloads a JS source script from an HTTP/HTTPS URL.
pub fn download_js_script(url: &str) -> Result<String> {
    let parsed = url::Url::parse(url).map_err(|e| {
        anyhow::Error::new(SourceDiagnosis::broken(format!(
            "invalid JS script URL \"{url}\": {e}"
        )))
    })?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(anyhow::Error::new(SourceDiagnosis::broken(format!(
            "unsupported JS script URL scheme \"{}\"",
            parsed.scheme()
        ))));
    }
    let http = shared_http()?;
    let resp = http.send(NetRequestData {
        method: "GET".into(),
        url: url.to_string(),
        headers: vec![("Accept".into(), "application/javascript, text/plain, */*".into())],
        body: None,
        timeout_ms: 20_000,
    });
    check_http_response(url, &resp)?;
    if resp.body.len() > MAX_JS_SCRIPT_BYTES {
        return Err(anyhow::Error::new(SourceDiagnosis::broken(format!(
            "downloaded JS script exceeds {} byte limit",
            MAX_JS_SCRIPT_BYTES
        ))));
    }
    String::from_utf8(resp.body).map_err(|e| {
        anyhow::Error::new(SourceDiagnosis::broken(format!(
            "JS script at {url} is not valid UTF-8: {e}"
        )))
    })
}

/// Static heuristic for dialect detection prior to evaluation.
pub fn detect_dialect_static(script: &str) -> JsDialect {
    if script.contains("extends MProvider")
        || script.contains("mangayomiSources")
        || script.contains("new Client()")
    {
        return JsDialect::Mangayomi;
    }
    if script.contains("App.createRequest")
        || script.contains("App.createRequestManager")
        || script.contains("App.createPagedResults")
        || script.contains("cheerio.load")
        || script.contains("getChapterDetails")
        || script.contains("extends Source")
        || script.contains("extends SuwatteSource")
        || script.contains("extends PaperbackSource")
    {
        return JsDialect::PaperbackSuwatte;
    }
    JsDialect::YejianVenera
}

pub fn sanitize_source_id(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') {
            out.push(ch.to_ascii_lowercase());
        } else if ch.is_whitespace() || ch == '/' || ch == ':' {
            if !out.ends_with('_') && !out.is_empty() {
                out.push('_');
            }
        }
    }
    out.trim_matches(['_', '.', '-']).to_string()
}

/// Standard RFC 2104 HMAC-SHA256 implemented directly over `sha2::Sha256`
/// (avoids `digest` 0.10 vs 0.11 trait mismatch across `sha2 0.10` / `hmac 0.13`).
pub fn hmac_sha256_hex(key: &[u8], data: &[u8]) -> String {
    const BLOCK_SIZE: usize = 64;
    let mut key_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let hashed = Sha256::digest(key);
        key_block[..hashed.len()].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    hex::encode(outer.finalize())
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

fn host_http_call(
    req_json: &str,
    diag_slot: &Arc<parking_lot::Mutex<Option<SourceDiagnosis>>>,
    deadline_slot: &Arc<Mutex<Instant>>,
) -> String {
    let req: Value = match serde_json::from_str(req_json) {
        Ok(v) => v,
        Err(e) => {
            return json!({
                "status": 0,
                "ok": false,
                "headers": {},
                "body": "",
                "final_url": null,
                "cloudflare": false,
                "error": format!("invalid __yejian.http JSON: {e}"),
            })
            .to_string();
        }
    };

    let url = req
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let method = req
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("GET")
        .to_ascii_uppercase();

    let mut headers = Vec::new();
    if let Some(obj) = req.get("headers").and_then(Value::as_object) {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                headers.push((k.clone(), s.to_string()));
            }
        }
    }

    let body = req.get("body").and_then(|b| match b {
        Value::String(s) => Some(s.as_bytes().to_vec()),
        Value::Null => None,
        other => Some(other.to_string().into_bytes()),
    });

    let remaining_ms = deadline_slot
        .lock()
        .ok()
        .map(|d| d.saturating_duration_since(Instant::now()).as_millis() as u64)
        .unwrap_or(15_000);
    let requested_timeout = req
        .get("timeout_ms")
        .and_then(Value::as_u64)
        .unwrap_or(15_000);
    let timeout_ms = requested_timeout.min(remaining_ms.max(500)).min(30_000);

    let http = match shared_http() {
        Ok(h) => h,
        Err(e) => {
            let diag = SourceDiagnosis::network(e.to_string());
            *diag_slot.lock() = Some(diag.clone());
            return json!({
                "status": 0,
                "ok": false,
                "headers": {},
                "body": "",
                "final_url": null,
                "cloudflare": false,
                "error": diag.message,
            })
            .to_string();
        }
    };

    let resp = http.send(NetRequestData {
        method,
        url: url.clone(),
        headers,
        body,
        timeout_ms,
    });

    if let Some(err) = resp.error {
        let diag = SourceDiagnosis::network(err.clone());
        *diag_slot.lock() = Some(diag);
        return json!({
            "status": 0,
            "ok": false,
            "headers": {},
            "body": "",
            "final_url": resp.final_url,
            "cloudflare": false,
            "error": err,
        })
        .to_string();
    }

    let cloudflare = is_cloudflare_response(resp.status_code, &resp.headers, &resp.body);
    if let Some(diag) = SourceDiagnosis::from_http_status(
        resp.status_code,
        resp.final_url.as_deref().unwrap_or(&url),
        &resp.headers,
        &resp.body,
    ) {
        *diag_slot.lock() = Some(diag);
    }

    let mut hdr_map = serde_json::Map::new();
    for (k, v) in &resp.headers {
        hdr_map.insert(k.to_ascii_lowercase(), Value::String(v.clone()));
    }
    let body_text = String::from_utf8_lossy(&resp.body).into_owned();
    let ok = (200..=299).contains(&resp.status_code);

    json!({
        "status": resp.status_code,
        "ok": ok,
        "headers": Value::Object(hdr_map),
        "body": body_text,
        "final_url": resp.final_url,
        "cloudflare": cloudflare,
        "error": if cloudflare { Some("cloudflare challenge required") } else { None },
    })
    .to_string()
}

fn parse_html_doc(html: &str) -> Html {
    let lower_prefix: String = html.chars().take(128).collect::<String>().to_ascii_lowercase();
    if lower_prefix.contains("<html")
        || lower_prefix.contains("<!doctype")
        || lower_prefix.contains("<body")
    {
        Html::parse_document(html)
    } else {
        Html::parse_fragment(html)
    }
}

fn html_select_json(html: &str, css: &str) -> String {
    let css = css.trim();
    if css.is_empty() {
        return "[]".to_string();
    }
    let Ok(selector) = Selector::parse(css) else {
        return "[]".to_string();
    };
    let doc = parse_html_doc(html);
    let mut out = Vec::new();
    for elem in doc.select(&selector).take(MAX_HTML_MATCHES) {
        let text: String = elem.text().collect::<Vec<_>>().join("");
        let mut attrs = serde_json::Map::new();
        for (k, v) in elem.value().attrs() {
            attrs.insert(k.to_string(), Value::String(v.to_string()));
        }
        out.push(json!({
            "tag": elem.value().name(),
            "text": text.trim(),
            "html": elem.html(),
            "inner_html": elem.inner_html(),
            "attrs": Value::Object(attrs),
        }));
    }
    serde_json::to_string(&out).unwrap_or_else(|_| "[]".to_string())
}

fn html_text(html: &str, css: &str) -> String {
    let doc = parse_html_doc(html);
    let css = css.trim();
    if css.is_empty() {
        return doc
            .root_element()
            .text()
            .collect::<Vec<_>>()
            .join("")
            .trim()
            .to_string();
    }
    let Ok(selector) = Selector::parse(css) else {
        return String::new();
    };
    doc.select(&selector)
        .next()
        .map(|el| el.text().collect::<Vec<_>>().join("").trim().to_string())
        .unwrap_or_default()
}

fn html_attr(html: &str, css: &str, attr: &str) -> String {
    let doc = parse_html_doc(html);
    let css = css.trim();
    if css.is_empty() {
        for el in doc.root_element().children() {
            if let Some(el_ref) = scraper::ElementRef::wrap(el) {
                return el_ref.value().attr(attr).unwrap_or("").to_string();
            }
        }
        return doc
            .root_element()
            .value()
            .attr(attr)
            .unwrap_or("")
            .to_string();
    }
    let Ok(selector) = Selector::parse(css) else {
        return String::new();
    };
    doc.select(&selector)
        .next()
        .and_then(|el| el.value().attr(attr))
        .unwrap_or("")
        .to_string()
}

/// Normalizes ES module `export` syntax and captures ES6 top-level lexical
/// class/const declarations onto `globalThis` so all three extension dialects
/// can be inspected cleanly in script eval mode.
fn instrument_user_script(script: &str) -> String {
    let mut code = script.to_string();
    if let Some(re) = RE_EXPORT_DEFAULT.as_ref() {
        code = re.replace_all(&code, "module.exports = ").into_owned();
    }
    if let Some(re) = RE_EXPORT_DECL.as_ref() {
        code = re.replace_all(&code, "$1 ").into_owned();
    }

    let mut trailer = String::new();
    if let Some(re) = RE_MANGAYOMI_SOURCES.as_ref()
        && re.is_match(&code)
    {
        trailer.push_str(
            "\nif (typeof mangayomiSources !== 'undefined') { globalThis.__yejian_mangayomi_sources = mangayomiSources; }",
        );
    }
    if let Some(re) = RE_MANGAYOMI_CLASS.as_ref() {
        for cap in re.captures_iter(&code) {
            if let Some(name) = cap.get(1) {
                let cls = name.as_str();
                trailer.push_str(&format!(
                    "\nif (typeof {cls} !== 'undefined') {{ globalThis.__yejian_mangayomi_class = {cls}; }}"
                ));
            }
        }
    }
    if let Some(re) = RE_PAPERBACK_CLASS.as_ref() {
        for cap in re.captures_iter(&code) {
            if let Some(name) = cap.get(1) {
                let cls = name.as_str();
                trailer.push_str(&format!(
                    "\nif (typeof {cls} !== 'undefined') {{ globalThis.__yejian_paperback_class = {cls}; }}"
                ));
            }
        }
    }
    if let Some(re) = RE_PAPERBACK_INFO.as_ref() {
        for cap in re.captures_iter(&code) {
            if let Some(name) = cap.get(1) {
                let var_name = name.as_str();
                trailer.push_str(&format!(
                    "\nif (typeof {var_name} !== 'undefined' && {var_name} && typeof {var_name} === 'object') {{ globalThis.__yejian_paperback_info = {var_name}; }}"
                ));
            }
        }
    }
    if let Some(re) = RE_LEXICAL_SOURCE.as_ref()
        && re.is_match(&code)
    {
        trailer.push_str(
            "\nif (typeof source !== 'undefined') { globalThis.__yejian_lexical_source = source; }",
        );
    }

    if !trailer.is_empty() {
        code.push_str("\n;");
        code.push_str(&trailer);
    }
    code
}

fn dialect_to_str(d: JsDialect) -> &'static str {
    match d {
        JsDialect::YejianVenera => "yejian_venera",
        JsDialect::Mangayomi => "mangayomi",
        JsDialect::PaperbackSuwatte => "paperback_suwatte",
    }
}

fn parse_dialect(s: &str) -> Option<JsDialect> {
    match s.trim().to_ascii_lowercase().as_str() {
        "yejian_venera" | "venera" | "yejian" => Some(JsDialect::YejianVenera),
        "mangayomi" => Some(JsDialect::Mangayomi),
        "paperback_suwatte" | "paperback" | "suwatte" => Some(JsDialect::PaperbackSuwatte),
        _ => None,
    }
}

fn resolve_maybe_relative(base_url: Option<&str>, raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return Some(trimmed.to_string());
    }
    if let Some(base) = base_url
        && let Ok(base_parsed) = url::Url::parse(base)
        && let Ok(joined) = base_parsed.join(trimmed)
    {
        return Some(joined.to_string());
    }
    Some(trimmed.to_string())
}

fn json_string_vec(val: Option<&Value>) -> Vec<String> {
    match val {
        Some(Value::String(s)) => s
            .split([',', ';'])
            .map(str::trim)
            .filter(|part| !part.is_empty())
            .map(str::to_string)
            .collect(),
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|item| match item {
                Value::String(s) => Some(s.trim().to_string()),
                Value::Object(obj) => obj
                    .get("label")
                    .or_else(|| obj.get("name"))
                    .or_else(|| obj.get("title"))
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_string()),
                _ => None,
            })
            .filter(|s| !s.is_empty())
            .collect(),
        _ => Vec::new(),
    }
}

fn parse_js_chapter(item: &Value, idx: usize) -> UnifiedChapter {
    let key = item
        .get("key")
        .or_else(|| item.get("id"))
        .or_else(|| item.get("url"))
        .and_then(|v| match v {
            Value::String(s) => Some(s.clone()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        })
        .unwrap_or_else(|| format!("ch-{idx}"));
    let title = item
        .get("title")
        .or_else(|| item.get("name"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let chapter_number = item
        .get("chapter_number")
        .or_else(|| item.get("chapNum"))
        .or_else(|| item.get("chapterNumber"))
        .or_else(|| item.get("number"))
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n >= 0.0);
    let volume_number = item
        .get("volume_number")
        .or_else(|| item.get("volume"))
        .or_else(|| item.get("volumeNumber"))
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n >= 0.0);
    let date_uploaded = item
        .get("date_uploaded")
        .or_else(|| item.get("dateUpload"))
        .or_else(|| item.get("time"))
        .and_then(|v| match v {
            Value::Number(n) => n.as_i64(),
            Value::String(s) => s.trim().parse::<i64>().ok(),
            _ => None,
        })
        .filter(|t| *t > 0)
        .map(|t| if t < 10_000_000_000 { t.saturating_mul(1000) } else { t });
    let scanlator = item
        .get("scanlator")
        .or_else(|| item.get("group"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let lang = item
        .get("lang")
        .or_else(|| item.get("langCode"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let url = item
        .get("url")
        .and_then(Value::as_str)
        .map(str::to_string);

    UnifiedChapter {
        key,
        title,
        chapter_number,
        volume_number,
        date_uploaded,
        scanlator,
        lang,
        url,
    }
}

/// Complete sandboxed JS bootstrap providing CommonJS, console, atob/btoa,
/// URLSearchParams, and all 3 extension dialect shims + unified dispatcher.
const JS_SHIM_BOOTSTRAP: &str = r####"
(function () {
  "use strict";

  globalThis.console = {
    log: function () {},
    info: function () {},
    warn: function () {},
    error: function () {},
    debug: function () {},
  };

  globalThis.atob = function (s) {
    return __yejian.base64Decode(String(s == null ? "" : s));
  };
  globalThis.btoa = function (s) {
    return __yejian.base64Encode(String(s == null ? "" : s));
  };

  if (typeof globalThis.URLSearchParams === "undefined") {
    globalThis.URLSearchParams = class URLSearchParams {
      constructor(init) {
        this._pairs = [];
        if (typeof init === "string") {
          const s = init.startsWith("?") ? init.slice(1) : init;
          if (s) {
            for (const part of s.split("&")) {
              if (!part) continue;
              const idx = part.indexOf("=");
              if (idx >= 0) {
                this._pairs.push([
                  decodeURIComponent(part.slice(0, idx).replace(/\+/g, " ")),
                  decodeURIComponent(part.slice(idx + 1).replace(/\+/g, " ")),
                ]);
              } else {
                this._pairs.push([decodeURIComponent(part), ""]);
              }
            }
          }
        } else if (init && typeof init === "object") {
          for (const k of Object.keys(init)) {
            this._pairs.push([String(k), String(init[k])]);
          }
        }
      }
      append(k, v) { this._pairs.push([String(k), String(v)]); }
      set(k, v) {
        k = String(k);
        this._pairs = this._pairs.filter(p => p[0] !== k);
        this._pairs.push([k, String(v)]);
      }
      get(k) {
        const found = this._pairs.find(p => p[0] === String(k));
        return found ? found[1] : null;
      }
      toString() {
        return this._pairs
          .map(p => encodeURIComponent(p[0]) + "=" + encodeURIComponent(p[1]))
          .join("&");
      }
    };
  }

  globalThis.module = { exports: {} };
  globalThis.exports = globalThis.module.exports;

  globalThis.__yejian_registered_source = null;
  globalThis.registerSource = function (src) {
    globalThis.__yejian_registered_source = src;
    return src;
  };

  function makeThenable(plain) {
    const wrapped = Object.assign({}, plain);
    Object.defineProperty(wrapped, "then", {
      enumerable: false,
      configurable: true,
      value: function (resolve, reject) {
        return Promise.resolve(plain).then(resolve, reject);
      },
    });
    return wrapped;
  }

  function hostHttpSync(req) {
    const raw = __yejian.http(JSON.stringify(req));
    const parsed = JSON.parse(raw);
    if (parsed.cloudflare) {
      throw new Error("Cloudflare verification required (HTTP " + parsed.status + ")");
    }
    if (parsed.error && parsed.status === 0) {
      throw new Error("HTTP error: " + parsed.error);
    }
    return parsed;
  }

  // ---------------- Dialect 2: Mangayomi Shims ----------------
  class YejianElement {
    constructor(data) {
      this._data = data || { tag: "", text: "", html: "", inner_html: "", attrs: {} };
    }
    get text() { return this._data.text || ""; }
    get outerHtml() { return this._data.html || ""; }
    get innerHtml() { return this._data.inner_html || ""; }
    get getHref() { return this.attr("href"); }
    get getSrc() { return this.attr("src"); }
    attr(name) {
      const attrs = this._data.attrs || {};
      return attrs[name] != null ? String(attrs[name]) : "";
    }
    select(css) {
      const html = this._data.inner_html || this._data.html || "";
      const list = JSON.parse(__yejian.htmlSelect(html, String(css || "")));
      return list.map(item => new YejianElement(item));
    }
    selectFirst(css) {
      const list = this.select(css);
      return list.length > 0 ? list[0] : null;
    }
  }

  class Document {
    constructor(html) {
      this._html = String(html == null ? "" : html);
    }
    get text() { return __yejian.htmlText(this._html, ""); }
    select(css) {
      const list = JSON.parse(__yejian.htmlSelect(this._html, String(css || "")));
      return list.map(item => new YejianElement(item));
    }
    selectFirst(css) {
      const list = this.select(css);
      return list.length > 0 ? list[0] : null;
    }
    attr(name) {
      return __yejian.htmlAttr(this._html, "", String(name || ""));
    }
  }

  class Client {
    constructor(options) {
      this._options = options || {};
    }
    _send(method, url, headers, body) {
      const req = {
        method: method,
        url: String(url),
        headers: headers || {},
        body: body == null ? null : body,
      };
      const resp = hostHttpSync(req);
      const plain = {
        statusCode: resp.status,
        status: resp.status,
        body: resp.body,
        headers: resp.headers || {},
        finalUrl: resp.final_url || url,
        request: { url: String(url), headers: headers || {} },
      };
      return makeThenable(plain);
    }
    get(url, headers) { return this._send("GET", url, headers, null); }
    post(url, headers, body) { return this._send("POST", url, headers, body); }
    put(url, headers, body) { return this._send("PUT", url, headers, body); }
    delete(url, headers, body) { return this._send("DELETE", url, headers, body); }
  }

  class SharedPreferences {
    get(key) {
      const raw = __yejian.prefGet(String(key));
      if (raw == null) return null;
      try { return JSON.parse(raw); } catch (_) { return raw; }
    }
    set(key, val) {
      if (val === undefined || val === null) {
        return __yejian.prefSet(String(key), null);
      }
      const s = typeof val === "string" ? val : JSON.stringify(val);
      return __yejian.prefSet(String(key), s);
    }
  }

  class MProvider {
    constructor(source) {
      this.source = source || {};
    }
    get supportsLatest() { return true; }
    getHeaders(_url) { return {}; }
    getFilterList() { return []; }
  }

  globalThis.Document = Document;
  globalThis.Client = Client;
  globalThis.SharedPreferences = SharedPreferences;
  globalThis.MProvider = MProvider;

  // ---------------- Dialect 3: Paperback / Suwatte Shims ----------------
  class CheerioSelection {
    constructor(items) {
      this._items = items || [];
    }
    get length() { return this._items.length; }
    toArray() { return this._items.slice(); }
    get(idx) {
      if (idx === undefined) return this._items.slice();
      return this._items[idx < 0 ? this._items.length + idx : idx];
    }
    first() { return new CheerioSelection(this._items.length ? [this._items[0]] : []); }
    last() { return new CheerioSelection(this._items.length ? [this._items[this._items.length - 1]] : []); }
    eq(i) {
      const idx = i < 0 ? this._items.length + i : i;
      return new CheerioSelection(this._items[idx] ? [this._items[idx]] : []);
    }
    text() {
      return this._items.map(it => it.text || "").join("").trim();
    }
    html() {
      return this._items.length ? (this._items[0].inner_html || "") : "";
    }
    attr(name) {
      if (!this._items.length) return undefined;
      const attrs = this._items[0].attrs || {};
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : undefined;
    }
    find(css) {
      const out = [];
      for (const it of this._items) {
        const sub = JSON.parse(__yejian.htmlSelect(it.inner_html || it.html || "", String(css || "")));
        for (const s of sub) out.push(s);
      }
      return new CheerioSelection(out);
    }
    each(fn) {
      for (let i = 0; i < this._items.length; i++) {
        fn.call(this._items[i], i, this._items[i]);
      }
      return this;
    }
    map(fn) {
      const mapped = [];
      for (let i = 0; i < this._items.length; i++) {
        const v = fn.call(this._items[i], i, this._items[i]);
        if (v !== undefined && v !== null) mapped.push(v);
      }
      return {
        get: function () { return mapped; },
        toArray: function () { return mapped; },
      };
    }
  }

  globalThis.cheerio = {
    load: function (html) {
      const rootHtml = String(html == null ? "" : html);
      const $ = function (selector, context) {
        if (selector instanceof CheerioSelection) return selector;
        if (selector && typeof selector === "object") {
          if (typeof selector.html === "string" || typeof selector.inner_html === "string") {
            return new CheerioSelection([selector]);
          }
          return new CheerioSelection([]);
        }
        let targetHtml = rootHtml;
        if (context) {
          if (typeof context === "string") targetHtml = context;
          else if (context instanceof CheerioSelection) targetHtml = context.html();
          else if (typeof context.inner_html === "string") targetHtml = context.inner_html;
          else if (typeof context.html === "string") targetHtml = context.html;
        }
        const matched = JSON.parse(__yejian.htmlSelect(targetHtml, String(selector || "")));
        return new CheerioSelection(matched);
      };
      $.html = function () { return rootHtml; };
      $.text = function () { return __yejian.htmlText(rootHtml, ""); };
      return $;
    },
  };

  class BasePaperbackSource {
    constructor(cheerioRef) {
      this.cheerio = cheerioRef || globalThis.cheerio;
    }
  }
  globalThis.Source = BasePaperbackSource;
  globalThis.SuwatteSource = BasePaperbackSource;
  globalThis.PaperbackSource = BasePaperbackSource;

  globalThis.App = {
    createRequest: function (opts) {
      const o = opts || {};
      let finalUrl = String(o.url || "");
      if (o.param) {
        finalUrl += String(o.param);
      }
      return {
        url: finalUrl,
        method: String(o.method || "GET").toUpperCase(),
        headers: o.headers || {},
        data: o.data != null ? o.data : (o.body != null ? o.body : null),
      };
    },
    createRequestManager: function (opts) {
      const interceptor = opts && opts.interceptor ? opts.interceptor : null;
      return {
        schedule: function (request, _retries) {
          let req = Object.assign({ method: "GET", headers: {} }, request || {});
          const run = async function () {
            if (interceptor && typeof interceptor.interceptRequest === "function") {
              req = await interceptor.interceptRequest(req);
            }
            const resp = hostHttpSync({
              method: req.method || "GET",
              url: req.url,
              headers: req.headers || {},
              body: req.data != null ? req.data : null,
            });
            let out = {
              status: resp.status,
              headers: resp.headers || {},
              data: resp.body,
              rawData: resp.body,
              request: req,
            };
            if (interceptor && typeof interceptor.interceptResponse === "function") {
              out = await interceptor.interceptResponse(out);
            }
            return out;
          };
          if (!interceptor) {
            const resp = hostHttpSync({
              method: req.method || "GET",
              url: req.url,
              headers: req.headers || {},
              body: req.data != null ? req.data : null,
            });
            return makeThenable({
              status: resp.status,
              headers: resp.headers || {},
              data: resp.body,
              rawData: resp.body,
              request: req,
            });
          }
          return run();
        },
      };
    },
    createSourceManga: function (o) { return o; },
    createManga: function (o) { return o; },
    createMangaInfo: function (o) { return o; },
    createPartialSourceManga: function (o) { return o; },
    createMangaTile: function (o) { return o; },
    createChapter: function (o) { return o; },
    createChapterDetails: function (o) { return o; },
    createPagedResults: function (o) { return o; },
    createHomeSection: function (o) { return o; },
    createTag: function (o) { return o; },
    createTagSection: function (o) { return o; },
  };

  // ---------------- Unified Adapter Resolution ----------------
  let activeAdapter = null;

  function resolveAdapter(dialectHint) {
    // 1. Mangayomi
    const mSources = globalThis.__yejian_mangayomi_sources;
    const mClass = globalThis.__yejian_mangayomi_class;
    if (mClass && typeof mClass === "function") {
      const meta = Array.isArray(mSources) && mSources.length > 0 ? mSources[0] : {};
      const instance = new mClass(meta);
      if (!instance.source || Object.keys(instance.source).length === 0) {
        instance.source = meta;
      }
      return { dialect: "mangayomi", instance: instance, meta: meta };
    }

    // 2. Paperback / Suwatte
    const pClass = globalThis.__yejian_paperback_class;
    const modExp = globalThis.module && globalThis.module.exports ? globalThis.module.exports : {};
    const pInfo = globalThis.__yejian_paperback_info || modExp.info || null;

    if (pClass && typeof pClass === "function") {
      const instance = new pClass(globalThis.cheerio);
      return { dialect: "paperback_suwatte", instance: instance, meta: pInfo || instance.info || {} };
    }

    // Check module.exports for a Paperback/Suwatte class or instance
    if (modExp && typeof modExp === "object") {
      for (const key of Object.keys(modExp)) {
        const val = modExp[key];
        if (typeof val === "function" && val.prototype && (
          typeof val.prototype.getSearchResults === "function" ||
          typeof val.prototype.getChapterDetails === "function"
        )) {
          const instance = new val(globalThis.cheerio);
          const infoKey = key + "Info";
          const info = modExp[infoKey] || pInfo || instance.info || {};
          return { dialect: "paperback_suwatte", instance: instance, meta: info };
        }
      }
    }

    const candidate =
      globalThis.__yejian_registered_source ||
      globalThis.__yejian_lexical_source ||
      globalThis.source ||
      (modExp && modExp.default ? modExp.default : modExp);

    if (candidate && typeof candidate === "object") {
      if (
        typeof candidate.getSearchResults === "function" ||
        typeof candidate.getChapterDetails === "function" ||
        dialectHint === "paperback_suwatte"
      ) {
        return {
          dialect: "paperback_suwatte",
          instance: candidate,
          meta: pInfo || candidate.info || candidate,
        };
      }
      if (
        typeof candidate.getPopular === "function" ||
        typeof candidate.getDetail === "function" ||
        typeof candidate.getPageList === "function"
      ) {
        return {
          dialect: "mangayomi",
          instance: candidate,
          meta: (Array.isArray(mSources) && mSources[0]) || candidate.source || candidate,
        };
      }
      return { dialect: "yejian_venera", instance: candidate, meta: candidate };
    }

    throw new Error("No valid JS manga source found (expected registerSource/source, MProvider subclass, or Paperback/Suwatte Source)");
  }

  function mapMangaEntry(m) {
    if (!m || typeof m !== "object") return null;
    const info = m.mangaInfo && typeof m.mangaInfo === "object" ? m.mangaInfo : m;
    let title = info.title || info.name || "";
    if (!title && Array.isArray(info.titles) && info.titles.length > 0) {
      title = info.titles[0];
    }
    const key = String(m.key || m.id || m.mangaId || m.link || m.url || "");
    const cover = info.cover_url || info.cover || info.imageUrl || info.image || m.image || m.cover || null;
    let tags = info.tags || info.genre || [];
    if (Array.isArray(tags) && tags.length > 0 && tags[0] && Array.isArray(tags[0].tags)) {
      const flat = [];
      for (const sec of tags) {
        if (Array.isArray(sec.tags)) {
          for (const t of sec.tags) flat.push(t.label || t.id || String(t));
        }
      }
      tags = flat;
    }
    return {
      key: key,
      title: String(title || "Untitled"),
      cover_url: cover ? String(cover) : null,
      authors: info.authors || info.author || [],
      artists: info.artists || info.artist || [],
      description: info.description || info.desc || null,
      tags: tags,
      status: info.status != null ? String(info.status) : "unknown",
      viewer: info.viewer != null ? String(info.viewer) : "unknown",
      url: m.url || m.link || null,
    };
  }

  function parseOptNum(v) {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function mapChapterEntry(c, idx) {
    if (!c || typeof c !== "object") return null;
    let ts = c.date_uploaded != null ? c.date_uploaded : (c.dateUpload != null ? c.dateUpload : c.time);
    if (ts instanceof Date) ts = ts.getTime();
    return {
      key: String(c.key || c.id || c.url || ("ch-" + idx)),
      title: String(c.title || c.name || ""),
      chapter_number: parseOptNum(c.chapter_number != null ? c.chapter_number : (c.chapNum != null ? c.chapNum : c.chapterNumber)),
      volume_number: parseOptNum(c.volume_number != null ? c.volume_number : (c.volume != null ? c.volume : c.volumeNumber)),
      date_uploaded: parseOptNum(ts),
      scanlator: c.scanlator || c.group || null,
      lang: c.lang || c.langCode || null,
      url: c.url || null,
    };
  }

  async function dispatch(action, payload) {
    if (action === "init") {
      activeAdapter = resolveAdapter(payload.dialect_hint || "");
      const meta = activeAdapter.meta || {};
      const inst = activeAdapter.instance || {};
      const dialect = activeAdapter.dialect;
      return {
        dialect: dialect,
        id: String(meta.id || inst.id || meta.key || ""),
        name: String(meta.name || inst.name || meta.title || ""),
        lang: String(meta.lang || meta.language || inst.lang || "all"),
        version: String(meta.version || inst.version || "1.0.0"),
        icon_url: meta.icon_url || meta.iconUrl || meta.icon || inst.icon_url || null,
        base_url: meta.base_url || meta.baseUrl || meta.websiteBaseURL || inst.base_url || inst.baseUrl || null,
        supports_filters: Boolean(
          typeof inst.getFilterList === "function" ||
          typeof inst.filters === "function" ||
          typeof inst.getFilters === "function" ||
          Array.isArray(inst.filters)
        ),
        supports_listings: true,
      };
    }

    if (!activeAdapter) {
      activeAdapter = resolveAdapter("");
    }
    const inst = activeAdapter.instance;
    const dialect = activeAdapter.dialect;

    if (action === "listings") {
      if (dialect === "yejian_venera") {
        if (typeof inst.getListings === "function") return await inst.getListings();
        if (typeof inst.listings === "function") return await inst.listings();
        if (Array.isArray(inst.listings)) return inst.listings;
        return [{ id: "popular", name: "Popular" }];
      }
      if (dialect === "mangayomi") {
        const list = [{ id: "popular", name: "Popular" }];
        if (inst.supportsLatest !== false && typeof inst.getLatestUpdates === "function") {
          list.push({ id: "latest", name: "Latest" });
        }
        return list;
      }
      if (dialect === "paperback_suwatte") {
        if (typeof inst.getHomePageSections === "function") {
          const sections = [];
          await inst.getHomePageSections(function (sec) {
            if (sec && sec.id) {
              sections.push({ id: String(sec.id), name: String(sec.title || sec.id) });
            }
          });
          if (sections.length > 0) return sections;
        }
        return [{ id: "popular", name: "Popular" }];
      }
    }

    if (action === "filters") {
      if (dialect === "yejian_venera") {
        if (typeof inst.getFilters === "function") return await inst.getFilters();
        if (typeof inst.filters === "function") return await inst.filters();
        if (Array.isArray(inst.filters)) return inst.filters;
        return [];
      }
      if (dialect === "mangayomi") {
        const raw = typeof inst.getFilterList === "function" ? await inst.getFilterList() : [];
        if (!Array.isArray(raw)) return [];
        return raw.map((f, idx) => ({
          id: String(f.id || idx),
          name: String(f.name || ("Filter " + idx)),
          kind: String(f.kind || (f.type === "SelectFilter" ? "select" : "text")),
          options: Array.isArray(f.values) ? f.values.map(v => String(v.name || v)) : (f.options || []),
          default_value: f.state != null ? f.state : null,
        }));
      }
      return [];
    }

    if (action === "browse") {
      const q = payload.query ? String(payload.query).trim() : "";
      const listingId = payload.listing_id ? String(payload.listing_id) : "";
      const page = Number(payload.page || 1);
      const filters = payload.filters || {};

      if (dialect === "yejian_venera") {
        let res;
        if (q && typeof inst.search === "function") {
          res = await inst.search(q, page, filters);
        } else if (typeof inst.browse === "function") {
          res = await inst.browse(listingId || "popular", page, filters);
        } else if (typeof inst.listing === "function") {
          res = await inst.listing(listingId || "popular", page, filters);
        } else if (typeof inst.getListing === "function") {
          res = await inst.getListing(listingId || "popular", page, filters);
        } else if (typeof inst.search === "function") {
          res = await inst.search("", page, filters);
        } else {
          throw new Error("Venera/Yejian JS source has no search or browse method");
        }
        const entries = Array.isArray(res) ? res : (res && (res.entries || res.list || res.results) || []);
        return {
          entries: entries.map(mapMangaEntry).filter(Boolean),
          has_next_page: Boolean(res && (res.has_next_page || res.hasNextPage)),
        };
      }

      if (dialect === "mangayomi") {
        let res;
        if (q) {
          res = await inst.search(q, page, Array.isArray(filters) ? filters : []);
        } else if (listingId === "latest" && typeof inst.getLatestUpdates === "function") {
          res = await inst.getLatestUpdates(page);
        } else {
          res = await inst.getPopular(page);
        }
        const entries = (res && (res.list || res.entries)) || [];
        return {
          entries: entries.map(mapMangaEntry).filter(Boolean),
          has_next_page: Boolean(res && (res.hasNextPage || res.has_next_page)),
        };
      }

      if (dialect === "paperback_suwatte") {
        let res;
        if (q || typeof inst.getViewMoreItems !== "function") {
          res = await inst.getSearchResults({ title: q, includedTags: [] }, { page: page });
        } else {
          res = await inst.getViewMoreItems(listingId || "popular", { page: page });
        }
        const entries = (res && (res.results || res.items || res.entries)) || [];
        return {
          entries: entries.map(mapMangaEntry).filter(Boolean),
          has_next_page: Boolean(res && (res.hasNextPage || res.has_next_page || (res.metadata && res.metadata.nextPage != null))),
        };
      }
    }

    if (action === "manga") {
      const key = String(payload.key || "");
      if (dialect === "yejian_venera") {
        const fn = inst.manga || inst.getManga || inst.getMangaDetails || inst.detail;
        if (typeof fn !== "function") throw new Error("JS source missing manga details method");
        const res = await fn.call(inst, key);
        const mapped = mapMangaEntry(res);
        if (!mapped.key && !payload.require_key) mapped.key = key;
        return mapped;
      }
      if (dialect === "mangayomi") {
        const res = await inst.getDetail(key);
        const mapped = mapMangaEntry(Object.assign({ key: key, url: key }, res));
        return mapped;
      }
      if (dialect === "paperback_suwatte") {
        const res = await inst.getMangaDetails(key);
        const mapped = mapMangaEntry(Object.assign({ key: key }, res));
        return mapped;
      }
    }

    if (action === "chapters") {
      const key = String(payload.key || "");
      if (dialect === "yejian_venera") {
        const fn = inst.chapters || inst.getChapters;
        if (typeof fn === "function") {
          const list = await fn.call(inst, key);
          return (Array.isArray(list) ? list : []).map(mapChapterEntry).filter(Boolean);
        }
        const mFn = inst.manga || inst.getManga || inst.detail;
        if (typeof mFn === "function") {
          const detail = await mFn.call(inst, key);
          const list = (detail && detail.chapters) || [];
          return list.map(mapChapterEntry).filter(Boolean);
        }
        return [];
      }
      if (dialect === "mangayomi") {
        const detail = await inst.getDetail(key);
        const list = (detail && detail.chapters) || [];
        return list.map(mapChapterEntry).filter(Boolean);
      }
      if (dialect === "paperback_suwatte") {
        const list = await inst.getChapters(key);
        return (Array.isArray(list) ? list : []).map(mapChapterEntry).filter(Boolean);
      }
    }

    if (action === "pages") {
      const mangaKey = String(payload.manga_key || "");
      const chapterKey = String(payload.chapter_key || "");
      if (dialect === "yejian_venera") {
        const fn = inst.pages || inst.getPages;
        if (typeof fn !== "function") throw new Error("JS source missing pages method");
        const list = fn.length >= 2
          ? await fn.call(inst, mangaKey, chapterKey)
          : await fn.call(inst, chapterKey, mangaKey);
        return Array.isArray(list) ? list : ((list && list.pages) || []);
      }
      if (dialect === "mangayomi") {
        const list = await inst.getPageList(chapterKey);
        return Array.isArray(list) ? list : [];
      }
      if (dialect === "paperback_suwatte") {
        const detail = await inst.getChapterDetails(mangaKey, chapterKey);
        return (detail && detail.pages) || [];
      }
    }

    throw new Error("Unsupported JS adapter action: " + action);
  }

  globalThis.__yejian_call_state = { done: false, ok: false, value: null, error: null };
  globalThis.__yejian_begin_call = function (action, payloadJson) {
    const state = { done: false, ok: false, value: null, error: null };
    globalThis.__yejian_call_state = state;
    Promise.resolve()
      .then(function () {
        const payload = payloadJson ? JSON.parse(payloadJson) : {};
        return dispatch(action, payload);
      })
      .then(
        function (val) {
          state.done = true;
          state.ok = true;
          state.value = JSON.stringify(val === undefined ? null : val);
        },
        function (err) {
          state.done = true;
          state.ok = false;
          state.error = err && err.message ? String(err.message) : String(err);
        }
      );
  };
})();
"####;
