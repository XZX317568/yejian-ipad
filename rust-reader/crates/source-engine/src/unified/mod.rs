//! Unified multi-ecosystem manga source layer.
//!
//! Unifies Aidoku `.aix` WASM sources, Mihon / Tachiyomi sources via
//! Suwayomi-Server (GraphQL + REST v1), and sandboxed QuickJS JavaScript
//! extensions (`YejianVenera` / `Mangayomi` / `PaperbackSuwatte`) behind
//! [`UnifiedSourceHub`].

mod controls;
pub mod hub;
pub mod js_source;
pub mod migration;
pub mod models;
pub mod opds;
pub mod suwayomi;

use once_cell::sync::Lazy;

use crate::http::NativeHttp;

pub use hub::UnifiedSourceHub;
pub use js_source::{
    DEFAULT_JS_TIMEOUT, JS_MEMORY_LIMIT, JS_STACK_LIMIT, JsPrefsStore, JsSandbox, JsSourceMeta,
    JsSourceRuntime, detect_dialect_static, download_js_script, fetch_js_repo, hmac_sha256_hex,
    sanitize_source_id, sha256_hex,
};
pub use migration::preview_migration;
pub use models::{
    GlobalSearchReport, GlobalSearchSourceResult, JsDialect, JsRepoEntry, MigrationChapterInput,
    MigrationMatchItem, MigrationPreview, OpdsServerConfig, SourceDiagnosis, SourceEcosystem,
    SourceHealthState, SuwayomiExtensionInfo, SuwayomiServerConfig, UnifiedChapter,
    UnifiedFilterSpec, UnifiedListing, UnifiedManga, UnifiedMangaPage, UnifiedPage,
    UnifiedSourceInfo,
};
pub use opds::OpdsClient;
pub use suwayomi::SuwayomiClient;

/// Process-wide shared blocking HTTP client.
///
/// Initialized on a dedicated plain OS thread and kept static so
/// `reqwest::blocking::Client` is never created or dropped inside a Tokio
/// async runtime context, while reusing connection pools and the shared
/// `crate::http` cookie JAR / site User-Agent table across all ecosystems.
static SHARED_HTTP: Lazy<Result<NativeHttp, String>> = Lazy::new(|| {
    std::thread::Builder::new()
        .name("yejian-http-init".into())
        .spawn(|| NativeHttp::new().map_err(|e| e.to_string()))
        .map_err(|e| format!("spawning HTTP init thread failed: {e}"))
        .and_then(|handle| {
            handle
                .join()
                .map_err(|_| "HTTP init thread panicked".to_string())?
        })
});

pub(crate) fn shared_http() -> anyhow::Result<NativeHttp> {
    match SHARED_HTTP.as_ref() {
        Ok(client) => Ok(client.clone()),
        Err(msg) => Err(anyhow::Error::new(SourceDiagnosis::network(msg.clone()))),
    }
}
