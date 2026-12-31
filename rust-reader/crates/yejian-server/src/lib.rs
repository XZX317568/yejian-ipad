//! Yejian v6 embedded local HTTP/SSE core server, static WebUI host,
//! and C-ABI launcher for the native iOS `WKWebView` shell.

pub mod auth;
pub mod continuity;
pub mod demo;
pub mod downloads;
mod editions;
pub mod extra_db;
pub mod http_util;
mod migration;
mod offline;
pub mod online_shelf;
mod page_anchors;
mod chapter_positions;
mod portable;
mod vault;
pub mod prefs;
pub mod routes;
pub mod sse;
pub mod state;
pub mod static_files;
pub mod updates;

use std::convert::Infallible;
use std::ffi::{CStr, CString, c_char};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{Context, Result};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::state::AppState;

/// Configuration for launching a Yejian v6 local HTTP/SSE server instance.
#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub data_dir: PathBuf,
    pub ui_dir: PathBuf,
    pub host: IpAddr,
    pub port: u16,
    pub token_override: Option<String>,
    pub seed_demo: bool,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            data_dir: PathBuf::from("data"),
            ui_dir: PathBuf::from("web-ui"),
            host: IpAddr::V4(Ipv4Addr::LOCALHOST),
            port: 0,
            token_override: None,
            seed_demo: false,
        }
    }
}

/// Handle to a running Yejian v6 server instance.
pub struct RunningServer {
    pub addr: SocketAddr,
    pub port: u16,
    pub token: String,
    pub state: Arc<AppState>,
    foreground: continuity::Foreground,
    shutdown_tx: Option<oneshot::Sender<()>>,
    server_handle: Option<JoinHandle<()>>,
    download_handle: Option<JoinHandle<()>>,
}

impl RunningServer {
    /// Local loopback base URL (e.g. `http://127.0.0.1:18620`).
    pub fn base_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    /// Local loopback entry URL with session token attached for first-load cookie issuance.
    pub fn entry_url(&self) -> String {
        format!("http://127.0.0.1:{}/?token={}", self.port, self.token)
    }

    /// Gracefully stops the HTTP listener and background download worker.
    pub async fn shutdown(mut self) {
        self.stop_positions().await;
        self.state.downloads.shutdown();
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.server_handle.take() {
            let _ = handle.await;
        }
        if let Some(handle) = self.download_handle.take() {
            let _ = handle.await;
        }
    }
}

impl Drop for RunningServer {
    fn drop(&mut self) {
        self.state.continuity.stop();
        self.foreground.cancel();
        self.state.downloads.shutdown();
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

/// Starts the embedded Yejian v6 HTTP + SSE server on the configured host/port.
pub async fn start_server(cfg: ServerConfig) -> Result<RunningServer> {
    let lan_mode = !cfg.host.is_loopback();
    let state = AppState::open(
        cfg.data_dir,
        cfg.ui_dir,
        lan_mode,
        cfg.token_override,
        cfg.seed_demo,
    )?;

    let bind_addr = SocketAddr::new(cfg.host, cfg.port);
    let listener = TcpListener::bind(bind_addr)
        .await
        .with_context(|| format!("bind HTTP server on {bind_addr}"))?;
    let local_addr = listener.local_addr().context("read bound local address")?;
    let port = local_addr.port();
    let token = state.auth.token().to_string();

    let download_handle = state.downloads.start_worker();
    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
    let accept_state = Arc::clone(&state);

    let server_handle = tokio::spawn(async move {
        // No wake lock or separate daemon. This timer stops with the embedded server.
        let mut probe_timer = tokio::time::interval_at(
            tokio::time::Instant::now() + std::time::Duration::from_secs(60),
            std::time::Duration::from_secs(5 * 60),
        );
        probe_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => {
                    break;
                }
                _ = probe_timer.tick() => {
                    accept_state.migrations.expire();
                    if accept_state.sources.auto_check_sources() {
                        let hub = accept_state.sources.clone();
                        tokio::task::spawn_blocking(move || {
                            let _ = hub.check_sources(None, None, true);
                        });
                    }
                }
                accepted = listener.accept() => {
                    let (stream, _peer) = match accepted {
                        Ok(pair) => pair,
                        Err(err) => {
                            log::warn!("TCP accept error: {err}");
                            continue;
                        }
                    };
                    let conn_state = Arc::clone(&accept_state);
                    tokio::spawn(async move {
                        let io = TokioIo::new(stream);
                        let svc = service_fn(move |req| {
                            let st = Arc::clone(&conn_state);
                            async move {
                                Ok::<_, Infallible>(routes::dispatch(st, req).await)
                            }
                        });
                        if let Err(err) = http1::Builder::new()
                            .keep_alive(true)
                            .serve_connection(io, svc)
                            .await
                        {
                            let msg = err.to_string();
                            if !msg.contains("connection closed")
                                && !msg.contains("incomplete message")
                            {
                                log::debug!("HTTP connection ended with error: {msg}");
                            }
                        }
                    });
                }
            }
        }
    });

    Ok(RunningServer {
        addr: local_addr,
        port,
        token,
        state,
        foreground: continuity::Foreground::default(),
        shutdown_tx: Some(shutdown_tx),
        server_handle: Some(server_handle),
        download_handle: Some(download_handle),
    })
}

/// Best-effort detection of the primary LAN IPv4 address without sending packets.
pub fn detect_lan_ipv4() -> Option<Ipv4Addr> {
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("8.8.8.8:80").ok()?;
    match sock.local_addr().ok()?.ip() {
        IpAddr::V4(v4) if !v4.is_loopback() && !v4.is_unspecified() => Some(v4),
        _ => None,
    }
}

// =============================================================================
// C-ABI entrypoints for native iOS Swift `WKWebView` shell
// =============================================================================

struct EmbeddedRuntime {
    runtime: tokio::runtime::Runtime,
    running: RunningServer,
}

static EMBEDDED_INSTANCE: Lazy<Mutex<Option<EmbeddedRuntime>>> = Lazy::new(|| Mutex::new(None));

fn start_embedded_ffi(data_dir: *const c_char, ui_dir: *const c_char, port: u16) -> *mut c_char {
    let result = (|| -> Result<serde_json::Value> {
        let mut guard = EMBEDDED_INSTANCE.lock();
        if let Some(existing) = guard.as_ref() {
            return Ok(serde_json::json!({
                "ok": true,
                "port": existing.running.port,
                "token": existing.running.token,
                "base_url": existing.running.base_url(),
                "url": existing.running.entry_url(),
                "error": serde_json::Value::Null,
            }));
        }

        let data_path = unsafe_cstr_to_string(data_dir)
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("data"));
        let ui_path = unsafe_cstr_to_string(ui_dir)
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("web-ui"));

        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .context("create embedded tokio runtime")?;

        let cfg = ServerConfig {
            data_dir: data_path,
            ui_dir: ui_path,
            host: IpAddr::V4(Ipv4Addr::LOCALHOST),
            port,
            token_override: None,
            seed_demo: false,
        };
        let running = runtime.block_on(start_server(cfg))?;
        let payload = serde_json::json!({
            "ok": true,
            "port": running.port,
            "token": running.token,
            "base_url": running.base_url(),
            "url": running.entry_url(),
            "error": serde_json::Value::Null,
        });
        *guard = Some(EmbeddedRuntime { runtime, running });
        Ok(payload)
    })();

    let json = match result {
        Ok(val) => val,
        Err(err) => serde_json::json!({
            "ok": false,
            "port": 0,
            "token": "",
            "base_url": "",
            "url": "",
            "error": format!("{err:#}"),
        }),
    };
    json_to_c_string(&json)
}

fn stop_embedded_ffi() {
    let instance = EMBEDDED_INSTANCE.lock().take();
    if let Some(emb) = instance {
        emb.runtime.block_on(emb.running.shutdown());
        emb.runtime.shutdown_timeout(std::time::Duration::from_secs(2));
    }
}

fn unsafe_cstr_to_string(ptr: *const c_char) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    // SAFETY: Caller passes either NULL or a valid NUL-terminated UTF-8 C string.
    let cstr = unsafe { CStr::from_ptr(ptr) };
    Some(cstr.to_string_lossy().into_owned())
}

fn json_to_c_string(val: &serde_json::Value) -> *mut c_char {
    let text = serde_json::to_string(val)
        .unwrap_or_else(|_| "{\"ok\":false,\"error\":\"json serialize failed\"}".to_string());
    let sanitized = text.replace('\0', "");
    CString::new(sanitized)
        .unwrap_or_else(|_| CString::new("{\"ok\":false,\"error\":\"cstring error\"}").expect("valid fallback"))
        .into_raw()
}

/// Starts the embedded Yejian v6 server and returns a heap-allocated JSON C string:
/// `{"ok":true,"port":...,"token":"...","base_url":"...","url":"...","error":null}`.
///
/// Caller must free the returned pointer with [`yejian_v6_free_string`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn yejian_v6_start_server(
    data_dir: *const c_char,
    ui_dir: *const c_char,
    port: u16,
) -> *mut c_char {
    start_embedded_ffi(data_dir, ui_dir, port)
}

/// Gracefully shuts down the embedded Yejian v6 server.
#[unsafe(no_mangle)]
pub extern "C" fn yejian_v6_stop_server() {
    stop_embedded_ffi();
}

/// Frees a C string previously returned by [`yejian_v6_start_server`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn yejian_v6_free_string(ptr: *mut c_char) {
    if !ptr.is_null() {
        // SAFETY: Pointer must originate from `CString::into_raw` returned by this crate.
        unsafe {
            drop(CString::from_raw(ptr));
        }
    }
}

/// Alias matching `ARCHITECTURE.md` section 6.2 naming (`yejian_server_start`).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn yejian_server_start(
    data_dir: *const c_char,
    ui_dir: *const c_char,
    port: u16,
) -> *mut c_char {
    start_embedded_ffi(data_dir, ui_dir, port)
}

/// Alias matching `ARCHITECTURE.md` section 6.2 naming (`yejian_server_stop`).
#[unsafe(no_mangle)]
pub extern "C" fn yejian_server_stop() {
    stop_embedded_ffi();
}

/// Alias matching `ARCHITECTURE.md` section 6.2 naming (`yejian_server_free_string`).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn yejian_server_free_string(ptr: *mut c_char) {
    if !ptr.is_null() {
        // SAFETY: Pointer must originate from `CString::into_raw` returned by this crate.
        unsafe {
            drop(CString::from_raw(ptr));
        }
    }
}
