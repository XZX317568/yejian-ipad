//! Shared application state powering all HTTP and SSE routes.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64};

use anyhow::{Context, Result};
use yejian_core::Library;
use yejian_sources::unified::UnifiedSourceHub;
use yejian_translator::TranslatorService;

use crate::auth::AuthManager;
use crate::downloads::DownloadManager;
use crate::extra_db::ExtraDb;
use crate::sse::SseHub;

/// Central shared state injected into every HTTP/SSE request handler.
pub struct AppState {
    pub data_dir: PathBuf,
    pub ui_dir: PathBuf,
    pub lan_mode: bool,
    pub auth: AuthManager,
    pub continuity: crate::continuity::Continuity,
    pub library: Arc<Library>,
    pub(crate) media: crate::offline::MediaIndex,
    pub extra_db: Arc<ExtraDb>,
    pub sources: UnifiedSourceHub,
    pub translator: TranslatorService,
    pub sse: SseHub,
    pub downloads: Arc<DownloadManager>,
    pub search_generation: AtomicU64,
    pub incognito: AtomicBool,
    pub(crate) migrations: crate::migration::Importer,
}

impl AppState {
    /// Initializes all core engines (`yejian-core`, `yejian-sources`, `yejian-translator`,
    /// supplementary v6 SQLite state, SSE hub, and persistent download manager).
    pub fn open(
        data_dir: PathBuf,
        ui_dir: PathBuf,
        lan_mode: bool,
        token_override: Option<String>,
        seed_demo: bool,
    ) -> Result<Arc<Self>> {
        std::fs::create_dir_all(&data_dir)
            .with_context(|| format!("create data dir {}", data_dir.display()))?;

        let existing_library = data_dir.join("library.sqlite3").try_exists()?;
        let library = Arc::new(
            Library::open(&data_dir)
                .with_context(|| format!("open yejian-core library at {}", data_dir.display()))?,
        );
        if seed_demo {
            if let Err(err) = crate::demo::seed_demo_books_if_empty(&library) {
                log::warn!("demo seeding skipped: {err:#}");
            }
        }

        let extra_db = Arc::new(
            ExtraDb::open(&data_dir)
                .with_context(|| format!("open v6 extra db at {}", data_dir.display()))?,
        );
        crate::vault::initialize(&extra_db, existing_library)?;
        crate::offline::backfill(&library, &extra_db)?;
        let sources = UnifiedSourceHub::open(&data_dir)
            .with_context(|| format!("open UnifiedSourceHub at {}", data_dir.display()))?;
        let translator = TranslatorService::open(&data_dir)
            .with_context(|| format!("open TranslatorService at {}", data_dir.display()))?;

        let sse = SseHub::new();
        let auth = AuthManager::new(token_override);
        let downloads = DownloadManager::new(
            data_dir.clone(),
            Arc::clone(&library),
            Arc::clone(&extra_db),
            sources.clone(),
            sse.clone(),
        );

        Ok(Arc::new(Self {
            data_dir,
            ui_dir,
            lan_mode,
            auth,
            continuity: crate::continuity::Continuity::default(),
            media: crate::offline::MediaIndex::default(),
            library,
            extra_db,
            sources,
            translator,
            sse,
            downloads,
            search_generation: AtomicU64::new(0),
            incognito: AtomicBool::new(false),
            migrations: crate::migration::Importer::default(),
        }))
    }
}
