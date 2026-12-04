use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::thread;
use yejian_sources::{InstalledSource, Manga, SourceEngine};

#[derive(Debug, Clone)]
pub struct SourceSearchGroup {
    pub source_id: String,
    pub source_name: String,
    pub entries: Vec<Manga>,
    pub has_more: bool,
    pub loading: bool,
    pub error: Option<String>,
}

enum SearchCmd {
    Run { generation: u64, query: String, sources: Vec<InstalledSource> },
}

struct SearchEvent {
    generation: u64,
    source_id: String,
    result: Result<(Vec<Manga>, bool), String>,
}

pub struct GlobalSearch {
    _root: PathBuf,
    ctx: egui::Context,
    generation: Arc<AtomicU64>,
    current_generation: u64,
    query: String,
    groups: Vec<SourceSearchGroup>,
    cmd_tx: mpsc::Sender<SearchCmd>,
    event_rx: mpsc::Receiver<SearchEvent>,
}

impl GlobalSearch {
    pub fn new(root: PathBuf, ctx: egui::Context) -> Self {
        let (cmd_tx, cmd_rx) = mpsc::channel::<SearchCmd>();
        let (event_tx, event_rx) = mpsc::channel::<SearchEvent>();
        let generation = Arc::new(AtomicU64::new(0));
        let gen_clone = Arc::clone(&generation);
        let ctx_clone = ctx.clone();

        thread::Builder::new()
            .name("yejian-global-search-dispatcher".into())
            .spawn(move || {
                while let Ok(cmd) = cmd_rx.recv() {
                    match cmd {
                        SearchCmd::Run { generation: task_gen, query, sources } => {
                            if gen_clone.load(Ordering::Relaxed) != task_gen { continue; }
                            for source in sources {
                                if gen_clone.load(Ordering::Relaxed) != task_gen { break; }
                                let s_gen = Arc::clone(&gen_clone);
                                let tx = event_tx.clone();
                                let c = ctx_clone.clone();
                                let q = query.clone();
                                let src_id = source.manifest.id.clone();
                                let src = source;

                                thread::Builder::new()
                                    .name(format!("search-{}", src_id))
                                    .spawn(move || {
                                        if s_gen.load(Ordering::Relaxed) != task_gen { return; }
                                        let res = match SourceEngine::load_installed(&src) {
                                            Ok(engine) => match pollster::block_on(engine.search_page(&q, 1, Vec::new())) {
                                                Ok(page) => {
                                                    let total = page.entries.len();
                                                    let mut entries = page.entries;
                                                    let has_more = page.has_next_page || total > 20;
                                                    entries.truncate(20);
                                                    Ok((entries, has_more))
                                                }
                                                Err(e) => Err(format!("{e}")),
                                            },
                                            Err(e) => Err(format!("{e}")),
                                        };
                                        if s_gen.load(Ordering::Relaxed) == task_gen {
                                            let _ = tx.send(SearchEvent { generation: task_gen, source_id: src_id, result: res });
                                            c.request_repaint();
                                        }
                                    })
                                    .ok();
                            }
                        }
                    }
                }
            })
            .expect("spawn global search dispatcher");

        Self {
            _root: root,
            ctx,
            generation,
            current_generation: 0,
            query: String::new(),
            groups: Vec::new(),
            cmd_tx,
            event_rx,
        }
    }

    pub fn start(&mut self, query: &str, sources: &[InstalledSource]) {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            self.clear();
            return;
        }
        let next_gen = self.generation.fetch_add(1, Ordering::Relaxed) + 1;
        self.current_generation = next_gen;
        self.query = trimmed.to_string();
        self.groups = sources.iter().map(|s| SourceSearchGroup {
            source_id: s.manifest.id.clone(),
            source_name: s.manifest.name.clone(),
            entries: Vec::new(),
            has_more: false,
            loading: true,
            error: None,
        }).collect();

        let _ = self.cmd_tx.send(SearchCmd::Run {
            generation: next_gen,
            query: trimmed.to_string(),
            sources: sources.to_vec(),
        });
        self.ctx.request_repaint();
    }

    pub fn clear(&mut self) {
        let next_gen = self.generation.fetch_add(1, Ordering::Relaxed) + 1;
        self.current_generation = next_gen;
        self.query.clear();
        self.groups.clear();
        self.ctx.request_repaint();
    }

    pub fn poll(&mut self) -> bool {
        let mut changed = false;
        while let Ok(event) = self.event_rx.try_recv() {
            if event.generation != self.current_generation { continue; }
            if let Some(group) = self.groups.iter_mut().find(|g| g.source_id == event.source_id) {
                group.loading = false;
                match event.result {
                    Ok((entries, has_more)) => {
                        group.entries = entries;
                        group.has_more = has_more;
                        group.error = None;
                    }
                    Err(err) => {
                        group.entries.clear();
                        group.has_more = false;
                        group.error = Some(err);
                    }
                }
                changed = true;
            }
        }
        changed
    }

    pub fn groups(&self) -> &[SourceSearchGroup] { &self.groups }
    pub fn active(&self) -> bool { self.groups.iter().any(|g| g.loading) }
    pub fn query(&self) -> &str { &self.query }
}

#[cfg(test)]
mod tests {
    use super::*;
    use yejian_sources::SourceManifest;

    fn test_src(dir: &std::path::Path, id: &str, wasm: &[u8]) -> InstalledSource {
        let src_dir = dir.join(id);
        std::fs::create_dir_all(&src_dir).unwrap();
        let wasm_path = src_dir.join("main.wasm");
        std::fs::write(&wasm_path, wasm).unwrap();
        InstalledSource {
            manifest: SourceManifest {
                id: id.into(),
                name: id.into(),
                version: 1,
                alt_names: Vec::new(),
                languages: vec!["zh".into()],
                urls: vec!["https://fixture.invalid".into()],
                content_rating: 0,
                listings: Vec::new(),
                allows_base_url_select: false,
                hides_filters_while_searching: false,
            },
            directory: src_dir,
            wasm_path,
            settings_path: None,
            filters_path: None,
            icon_path: None,
        }
    }

    #[test]
    fn global_search_caps_at_20_keeps_fast_and_failed_sources_separate() {
        let dir = tempfile::tempdir().unwrap();
        let mut gs = GlobalSearch::new(dir.path().to_path_buf(), egui::Context::default());
        let wasm = include_bytes!("../crates/source-engine/tests/fixtures/browser/main.wasm");
        let src_ok = test_src(dir.path(), "src.ok", wasm);
        let src_err = test_src(dir.path(), "src.err", b"invalid wasm");

        gs.start("test", &[src_ok, src_err]);
        assert_eq!(gs.groups().len(), 2);
        let t0 = std::time::Instant::now();
        while gs.active() && t0.elapsed().as_secs() < 5 {
            gs.poll();
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
        gs.poll();

        assert!(!gs.active());
        let g_ok = gs.groups().iter().find(|g| g.source_id == "src.ok").unwrap();
        assert!(!g_ok.loading && g_ok.error.is_none() && !g_ok.entries.is_empty() && g_ok.entries.len() <= 20);
        let g_err = gs.groups().iter().find(|g| g.source_id == "src.err").unwrap();
        assert!(!g_err.loading && g_err.error.is_some() && g_err.entries.is_empty());
    }

    #[test]
    fn global_search_generation_drops_stale_results_on_new_query_or_clear() {
        let dir = tempfile::tempdir().unwrap();
        let mut gs = GlobalSearch::new(dir.path().to_path_buf(), egui::Context::default());
        let wasm = include_bytes!("../crates/source-engine/tests/fixtures/browser/main.wasm");
        let src = test_src(dir.path(), "src.a", wasm);

        gs.start("query1", std::slice::from_ref(&src));
        assert_eq!(gs.current_generation, 1);
        gs.clear();
        assert_eq!(gs.current_generation, 2);
        assert_eq!(gs.query(), "");
        assert!(gs.groups().is_empty() && !gs.active());

        gs.start("  ", std::slice::from_ref(&src));
        assert_eq!(gs.query(), "");
        assert!(gs.groups().is_empty());
    }
}
