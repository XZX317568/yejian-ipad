//! End-to-end integration tests for the unified multi-ecosystem source engine:
//! 1. QuickJS JS extension sandbox (3 dialects, crypto/HTML/prefs host APIs,
//!    infinite-loop timeout recovery, memory-limit recovery, zero FS access,
//!    Cloudflare + set_cookies recovery, remote JS repo install).
//! 2. Suwayomi / Mihon client (GraphQL primary, REST v1 automatic fallback,
//!    Basic & Bearer auth, sources, browse/search, details, chapters, pages,
//!    image streaming proxy, extension list/install/uninstall).
//! 3. Concurrent `global_search` with single-source failure isolation.
//! 4. Lossless cross-source chapter migration across all 6+ boundary cases.

use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::tempdir;
use yejian_sources::unified::{
    JsDialect, JsPrefsStore, JsSandbox, MigrationChapterInput, SourceDiagnosis, SourceEcosystem,
    SourceHealthState, SuwayomiServerConfig, UnifiedChapter, UnifiedSourceHub, hmac_sha256_hex,
    preview_migration,
};

// ---------------------------------------------------------------------------
// Lightweight Deterministic Mock HTTP Server (std::net::TcpListener)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct MockRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

impl MockRequest {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(&name.to_ascii_lowercase()).map(String::as_str)
    }
}

struct MockResponse {
    status: u16,
    reason: &'static str,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl MockResponse {
    fn json(status: u16, value: Value) -> Self {
        Self {
            status,
            reason: status_reason(status),
            headers: vec![("Content-Type".into(), "application/json; charset=utf-8".into())],
            body: serde_json::to_vec(&value).expect("serialize mock json"),
        }
    }

    fn html(status: u16, html: impl Into<String>) -> Self {
        Self {
            status,
            reason: status_reason(status),
            headers: vec![("Content-Type".into(), "text/html; charset=utf-8".into())],
            body: html.into().into_bytes(),
        }
    }

    fn text(status: u16, text: impl Into<String>) -> Self {
        Self {
            status,
            reason: status_reason(status),
            headers: vec![("Content-Type".into(), "text/plain; charset=utf-8".into())],
            body: text.into().into_bytes(),
        }
    }

    fn bytes(status: u16, content_type: &str, data: Vec<u8>) -> Self {
        Self {
            status,
            reason: status_reason(status),
            headers: vec![("Content-Type".into(), content_type.to_string())],
            body: data,
        }
    }

    fn with_header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.to_string(), value.to_string()));
        self
    }
}

fn status_reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "Status",
    }
}

struct MockServer {
    addr: SocketAddr,
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl MockServer {
    fn start<F>(handler: F) -> Self
    where
        F: Fn(MockRequest) -> MockResponse + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock listener");
        let addr = listener.local_addr().expect("mock local_addr");
        listener
            .set_nonblocking(true)
            .expect("set_nonblocking mock listener");

        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        let handler = Arc::new(handler);

        let handle = thread::spawn(move || {
            while !stop_flag.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let handler = Arc::clone(&handler);
                        thread::spawn(move || {
                            handle_connection(stream, &*handler);
                        });
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        Self {
            addr,
            stop,
            handle: Some(handle),
        }
    }

    fn base_url(&self) -> String {
        format!("http://{}", self.addr)
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        let _ = TcpStream::connect(self.addr);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn handle_connection<F>(mut stream: TcpStream, handler: &F)
where
    F: Fn(MockRequest) -> MockResponse,
{
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));

    let mut raw = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        match stream.read(&mut chunk) {
            Ok(0) => return,
            Ok(n) => {
                raw.extend_from_slice(&chunk[..n]);
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
                if raw.len() > 256 * 1024 {
                    return;
                }
            }
            Err(_) => return,
        }
    };

    let head_str = String::from_utf8_lossy(&raw[..header_end]);
    let mut lines = head_str.lines();
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("GET").to_string();
    let path = parts.next().unwrap_or("/").to_string();

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let content_len = headers
        .get("content-length")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = raw[header_end..].to_vec();
    while body.len() < content_len {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => body.extend_from_slice(&chunk[..n]),
            Err(_) => break,
        }
    }
    body.truncate(content_len);

    let resp = handler(MockRequest {
        method,
        path,
        headers,
        body,
    });

    let mut out = format!(
        "HTTP/1.1 {} {}\r\nContent-Length: {}\r\nConnection: close\r\n",
        resp.status,
        resp.reason,
        resp.body.len()
    );
    for (k, v) in resp.headers {
        out.push_str(&format!("{k}: {v}\r\n"));
    }
    out.push_str("\r\n");
    let _ = stream.write_all(out.as_bytes());
    let _ = stream.write_all(&resp.body);
    let _ = stream.flush();
}

const SAMPLE_PNG: &[u8] = &[
    0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D',
    b'R', 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90,
    0x77, 0x53, 0xDE,
];

// ---------------------------------------------------------------------------
// 1. JS Sandbox Tests (3 Dialects + Security + Timeout + Memory + Cloudflare)
// ---------------------------------------------------------------------------

#[test]
fn js_sandbox_venera_mangayomi_and_paperback_dialects_full_flow() {
    let server = MockServer::start(|req| match (req.method.as_str(), req.path.as_str()) {
        ("GET", p) if p.starts_with("/search") => MockResponse::html(
            200,
            r####"
            <html><body>
              <div class="manga-card" data-id="m-101">
                <a class="title" href="/manga/101">Starlight Blade</a>
                <img class="cover" src="/img/cover101.png" />
              </div>
              <div class="manga-card" data-id="m-102">
                <a class="title" href="/manga/102">Ocean Drift</a>
                <img class="cover" src="/img/cover102.png" />
              </div>
            </body></html>
            "####,
        ),
        ("GET", "/manga/101") => MockResponse::html(
            200,
            r####"
            <html><body>
              <h1 id="title">Starlight Blade</h1>
              <span class="author">A. Sato</span>
              <p class="desc">A wandering swordsmith crosses the sea.</p>
              <ul class="chapters">
                <li><a href="/chapter/101-1" data-num="1">Chapter 1: Dawn</a></li>
                <li><a href="/chapter/101-2" data-num="2">Chapter 2: Harbor</a></li>
              </ul>
            </body></html>
            "####,
        ),
        ("GET", "/chapter/101-1") => MockResponse::json(
            200,
            json!({
                "pages": ["/img/p0.png", "/img/p1.png"]
            }),
        ),
        ("GET", "/img/p0.png") => MockResponse::bytes(200, "image/png", SAMPLE_PNG.to_vec()),
        _ => MockResponse::text(404, "not found"),
    });

    let base = server.base_url();
    let dir = tempdir().expect("tempdir");
    let hub = UnifiedSourceHub::open(dir.path()).expect("open hub");

    // --- Dialect 1: YejianVenera ---
    let venera_script = format!(
        r####"
        registerSource({{
          id: "venera.demo",
          name: "Venera Demo",
          lang: "zh",
          version: "1.2.0",
          baseUrl: "{base}",
          listings: [{{ id: "popular", name: "热门" }}],
          filters: [{{ id: "sort", name: "排序", kind: "select", options: ["热门", "最新"], default_value: "热门" }}],
          search(query, page) {{
            __yejian.prefSet("last_query", query);
            const sig = __yejian.hmacSha256("key", "The quick brown fox jumps over the lazy dog");
            const b64 = __yejian.base64Decode(__yejian.base64Encode("yejian-ok"));
            const hash = __yejian.sha256("abc");
            const resp = JSON.parse(__yejian.http(JSON.stringify({{
              url: "{base}/search?q=" + encodeURIComponent(query) + "&p=" + page,
              method: "GET"
            }})));
            const cards = JSON.parse(__yejian.htmlSelect(resp.body, ".manga-card"));
            return {{
              entries: cards.map(c => ({{
                key: __yejian.htmlAttr(c.html, "a.title", "href"),
                title: __yejian.htmlText(c.html, "a.title"),
                cover_url: __yejian.htmlAttr(c.html, "img.cover", "src"),
                description: sig + "|" + b64 + "|" + hash + "|" + __yejian.prefGet("last_query")
              }})),
              has_next_page: false
            }};
          }},
          manga(key) {{
            const resp = JSON.parse(__yejian.http(JSON.stringify({{ url: "{base}" + key }})));
            return {{
              key,
              title: __yejian.htmlText(resp.body, "#title"),
              authors: [__yejian.htmlText(resp.body, ".author")],
              description: __yejian.htmlText(resp.body, ".desc"),
              status: "ongoing",
              viewer: "rtl"
            }};
          }},
          chapters(key) {{
            const resp = JSON.parse(__yejian.http(JSON.stringify({{ url: "{base}" + key }})));
            const items = JSON.parse(__yejian.htmlSelect(resp.body, ".chapters a"));
            return items.map(a => ({{
              key: a.attrs.href,
              title: a.text,
              chapter_number: Number(a.attrs["data-num"])
            }}));
          }},
          pages(mangaKey, chapterKey) {{
            const resp = JSON.parse(__yejian.http(JSON.stringify({{ url: "{base}" + chapterKey }})));
            const data = JSON.parse(resp.body);
            return data.pages;
          }}
        }});
        "####
    );

    let v_info = hub
        .import_js_source(&venera_script, Some("venera_demo.js"))
        .expect("import venera");
    assert_eq!(v_info.id, "js:venera.demo");
    assert_eq!(v_info.ecosystem, SourceEcosystem::JsExtension);
    assert_eq!(v_info.js_dialect, Some(JsDialect::YejianVenera));

    let listings = hub.get_listings(&v_info.id).expect("venera listings");
    assert_eq!(listings.len(), 1);
    assert_eq!(listings[0].name, "热门");

    let filters = hub.get_filters(&v_info.id).expect("venera filters");
    assert_eq!(filters.len(), 1);
    assert_eq!(filters[0].kind, "select");

    let page = hub
        .browse(&v_info.id, Some("blade"), None, Value::Null, 1)
        .expect("venera search");
    assert_eq!(page.entries.len(), 2);
    assert_eq!(page.entries[0].title, "Starlight Blade");
    assert_eq!(
        page.entries[0].cover_url.as_deref(),
        Some(format!("{base}/img/cover101.png").as_str())
    );
    // Verify RFC 4231 HMAC-SHA256 + base64 + SHA-256 + prefGet all succeeded!
    let expected_hmac = "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8";
    let expected_sha = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    assert_eq!(
        hmac_sha256_hex(b"key", b"The quick brown fox jumps over the lazy dog"),
        expected_hmac
    );
    assert_eq!(
        page.entries[0].description.as_deref(),
        Some(format!("{expected_hmac}|yejian-ok|{expected_sha}|blade").as_str())
    );

    let detail = hub
        .get_manga_details(&v_info.id, "/manga/101")
        .expect("venera detail");
    assert_eq!(detail.title, "Starlight Blade");
    assert_eq!(detail.authors, vec!["A. Sato"]);
    assert_eq!(detail.status, "ongoing");
    assert_eq!(detail.viewer, "rtl");

    let chapters = hub
        .get_chapters(&v_info.id, "/manga/101")
        .expect("venera chapters");
    assert_eq!(chapters.len(), 2);
    assert_eq!(chapters[0].chapter_number, Some(1.0));
    assert_eq!(chapters[1].chapter_number, Some(2.0));

    let pages = hub
        .get_pages(&v_info.id, "/manga/101", "/chapter/101-1")
        .expect("venera pages");
    assert_eq!(pages.len(), 2);
    let img_url = pages[0].url.as_deref().expect("page 0 url");
    let (img_bytes, img_mime) = hub
        .fetch_image(&v_info.id, img_url, &BTreeMap::new())
        .expect("venera fetch_image");
    assert_eq!(img_mime, "image/png");
    assert_eq!(img_bytes, SAMPLE_PNG);

    // --- Dialect 2: Mangayomi (`extends MProvider`) ---
    let mangayomi_script = format!(
        r####"
        const mangayomiSources = [{{
          id: "mangayomi.demo",
          name: "Mangayomi Demo",
          lang: "en",
          baseUrl: "{base}",
          version: "0.9.1"
        }}];

        class DefaultExtension extends MProvider {{
          async getPopular(page) {{
            const prefs = new SharedPreferences();
            prefs.set("seen_page", page);
            const res = await new Client().get(this.source.baseUrl + "/search?p=" + page);
            const doc = new Document(res.body);
            const list = doc.select(".manga-card").map(el => ({{
              name: el.selectFirst("a.title").text,
              link: el.selectFirst("a.title").getHref,
              imageUrl: el.selectFirst("img.cover").getSrc
            }}));
            return {{ list, hasNextPage: false }};
          }}
          async search(query, page, filters) {{
            return await this.getPopular(page);
          }}
          async getDetail(url) {{
            const res = await new Client().get(this.source.baseUrl + url);
            const doc = new Document(res.body);
            const chapters = doc.select(".chapters a").map(a => ({{
              name: a.text,
              url: a.getHref,
              dateUpload: "1700000000000"
            }}));
            return {{
              name: doc.selectFirst("#title").text,
              author: doc.selectFirst(".author").text,
              description: doc.selectFirst(".desc").text,
              status: 1,
              chapters
            }};
          }}
          async getPageList(url) {{
            const res = await new Client().get(this.source.baseUrl + url);
            return JSON.parse(res.body).pages;
          }}
        }}
        "####
    );

    let m_info = hub
        .import_js_source(&mangayomi_script, Some("mangayomi_demo.js"))
        .expect("import mangayomi");
    assert_eq!(m_info.id, "js:mangayomi.demo");
    assert_eq!(m_info.js_dialect, Some(JsDialect::Mangayomi));

    let m_page = hub
        .browse(&m_info.id, None, Some("popular"), Value::Null, 1)
        .expect("mangayomi popular");
    assert_eq!(m_page.entries.len(), 2);
    assert_eq!(m_page.entries[0].title, "Starlight Blade");

    let m_chapters = hub
        .get_chapters(&m_info.id, "/manga/101")
        .expect("mangayomi chapters");
    assert_eq!(m_chapters.len(), 2);
    assert_eq!(m_chapters[0].date_uploaded, Some(1_700_000_000_000));

    let m_pages = hub
        .get_pages(&m_info.id, "/manga/101", "/chapter/101-1")
        .expect("mangayomi pages");
    assert_eq!(m_pages.len(), 2);

    // --- Dialect 3: Paperback / Suwatte (`App.createRequest` + `cheerio.load`) ---
    let paperback_script = format!(
        r####"
        const DemoPaperbackInfo = {{
          id: "paperback.demo",
          name: "Paperback Demo",
          version: "2.0.0",
          language: "en",
          websiteBaseURL: "{base}"
        }};

        class DemoPaperback extends Source {{
          constructor(cheerioRef) {{
            super(cheerioRef);
            this.requestManager = App.createRequestManager({{ requestsPerSecond: 4 }});
          }}
          async getHomePageSections(cb) {{
            cb(App.createHomeSection({{ id: "featured", title: "Featured" }}));
          }}
          async getSearchResults(query, metadata) {{
            const req = App.createRequest({{
              url: "{base}/search",
              param: "?q=" + encodeURIComponent(query.title || ""),
              method: "GET"
            }});
            const res = await this.requestManager.schedule(req, 1);
            const $ = this.cheerio.load(res.data);
            const results = [];
            $(".manga-card").each((_, el) => {{
              const a = $(el).find("a.title");
              results.push(App.createPartialSourceManga({{
                mangaId: a.attr("href"),
                title: a.text(),
                image: $(el).find("img.cover").attr("src")
              }}));
            }});
            return App.createPagedResults({{ results, metadata: null }});
          }}
          async getMangaDetails(mangaId) {{
            const req = App.createRequest({{ url: "{base}" + mangaId, method: "GET" }});
            const res = await this.requestManager.schedule(req, 1);
            const $ = this.cheerio.load(res.data);
            return App.createSourceManga({{
              id: mangaId,
              mangaInfo: App.createMangaInfo({{
                titles: [$("#title").text()],
                author: $(".author").text(),
                desc: $(".desc").text(),
                status: "Ongoing"
              }})
            }});
          }}
          async getChapters(mangaId) {{
            const req = App.createRequest({{ url: "{base}" + mangaId, method: "GET" }});
            const res = await this.requestManager.schedule(req, 1);
            const $ = this.cheerio.load(res.data);
            return $(".chapters a").map((_, el) => App.createChapter({{
              id: $(el).attr("href"),
              name: $(el).text(),
              chapNum: Number($(el).attr("data-num")),
              langCode: "en"
            }})).get();
          }}
          async getChapterDetails(mangaId, chapterId) {{
            const req = App.createRequest({{ url: "{base}" + chapterId, method: "GET" }});
            const res = await this.requestManager.schedule(req, 1);
            const parsed = JSON.parse(res.data);
            return App.createChapterDetails({{
              id: chapterId,
              mangaId,
              pages: parsed.pages
            }});
          }}
        }}
        "####
    );

    let p_info = hub
        .import_js_source(&paperback_script, Some("paperback_demo.js"))
        .expect("import paperback");
    assert_eq!(p_info.id, "js:paperback.demo");
    assert_eq!(p_info.js_dialect, Some(JsDialect::PaperbackSuwatte));

    let p_listings = hub.get_listings(&p_info.id).expect("paperback listings");
    assert_eq!(p_listings[0].id, "featured");

    let p_page = hub
        .browse(&p_info.id, Some("star"), None, Value::Null, 1)
        .expect("paperback search");
    assert_eq!(p_page.entries.len(), 2);
    assert_eq!(p_page.entries[1].title, "Ocean Drift");

    let p_detail = hub
        .get_manga_details(&p_info.id, "/manga/101")
        .expect("paperback detail");
    assert_eq!(p_detail.title, "Starlight Blade");

    let p_chapters = hub
        .get_chapters(&p_info.id, "/manga/101")
        .expect("paperback chapters");
    assert_eq!(p_chapters.len(), 2);
    assert_eq!(p_chapters[1].chapter_number, Some(2.0));

    let p_pages = hub
        .get_pages(&p_info.id, "/manga/101", "/chapter/101-1")
        .expect("paperback pages");
    assert_eq!(p_pages.len(), 2);

    // Reopen hub from disk and verify all 3 JS sources persisted cleanly!
    drop(hub);
    let reopened = UnifiedSourceHub::open(dir.path()).expect("reopen hub");
    let all = reopened.list_sources();
    assert_eq!(all.len(), 3);
    assert!(all.iter().any(|s| s.id == "js:venera.demo"));
    assert!(all.iter().any(|s| s.id == "js:mangayomi.demo"));
    assert!(all.iter().any(|s| s.id == "js:paperback.demo"));
}

#[test]
fn js_sandbox_timeout_memory_limit_and_zero_fs_protection() {
    let sandbox = JsSandbox::with_timeout(JsPrefsStore::in_memory(), Duration::from_millis(150))
        .expect("create sandbox");

    // 1. Infinite loop must be interrupted quickly and sandbox must recover.
    let started = Instant::now();
    let loop_err = sandbox.eval("while (true) {}").expect_err("infinite loop must fail");
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "timeout took too long: {:?}",
        started.elapsed()
    );
    let msg = loop_err.to_string().to_ascii_lowercase();
    assert!(
        msg.contains("budget") || msg.contains("timeout") || msg.contains("interrupt"),
        "unexpected timeout error: {msg}"
    );
    assert_eq!(sandbox.eval("20 + 22").expect("recover after timeout"), "42");

    // 2. Oversized allocation (> 32 MiB limit) must error without panic and recover.
    assert!(sandbox.eval("'x'.repeat(1 << 26)").is_err());
    assert!(sandbox.eval("new ArrayBuffer(1 << 26)").is_err());
    assert_eq!(sandbox.eval("6 * 7").expect("recover after OOM"), "42");

    // 3. Zero local filesystem access (no Node/QuickJS std/os/fs APIs, file:// blocked).
    assert_eq!(sandbox.eval("typeof require").unwrap(), "undefined");
    assert_eq!(sandbox.eval("typeof fs").unwrap(), "undefined");
    assert_eq!(sandbox.eval("typeof os").unwrap(), "undefined");
    let file_resp: Value = serde_json::from_str(
        &sandbox
            .eval(r####"__yejian.http(JSON.stringify({ url: "file:///etc/passwd" }))"####)
            .expect("eval file scheme probe"),
    )
    .expect("parse file probe response");
    assert_eq!(file_resp["status"].as_u64(), Some(0));
    assert!(
        file_resp["error"]
            .as_str()
            .unwrap_or("")
            .to_ascii_lowercase()
            .contains("scheme"),
        "expected scheme rejection, got {file_resp}"
    );
}

#[test]
fn js_remote_repo_and_cloudflare_cookie_recovery() {
    let seen_ua = Arc::new(Mutex::new(String::new()));
    let seen_ua_srv = Arc::clone(&seen_ua);

    let server = MockServer::start(move |req| match req.path.as_str() {
        "/js-repo.json" => MockResponse::json(
            200,
            json!({
                "sources": [{
                    "id": "cf.remote",
                    "name": "CF Remote Source",
                    "lang": "en",
                    "version": "1.0.0",
                    "download_url": "/scripts/cf_remote.js",
                    "dialect": "yejian_venera"
                }]
            }),
        ),
        "/scripts/cf_remote.js" => {
            // Dynamically read host from Host header so relative install works cleanly.
            let host = req.header("host").unwrap_or("127.0.0.1");
            let script = format!(
                r####"
                registerSource({{
                  id: "cf.remote",
                  name: "CF Remote Source",
                  lang: "en",
                  version: "1.0.0",
                  baseUrl: "http://{host}",
                  search(q) {{
                    const r = JSON.parse(__yejian.http(JSON.stringify({{
                      url: "http://{host}/protected?q=" + encodeURIComponent(q)
                    }})));
                    if (r.cloudflare) {{
                      throw new Error("Cloudflare verification required");
                    }}
                    if (r.status !== 200) {{
                      throw new Error("HTTP " + r.status);
                    }}
                    return JSON.parse(r.body);
                  }}
                }});
                "####
            );
            MockResponse::text(200, script)
        }
        p if p.starts_with("/protected") => {
            let cookie = req.header("cookie").unwrap_or("");
            if cookie.contains("cf_clearance=cleared_ok") {
                if let Some(ua) = req.header("user-agent") {
                    *seen_ua_srv.lock().expect("lock ua") = ua.to_string();
                }
                MockResponse::json(
                    200,
                    json!({
                        "entries": [{ "key": "k1", "title": "Unlocked Manga" }],
                        "has_next_page": false
                    }),
                )
            } else {
                MockResponse::html(
                    403,
                    "<html><head><title>Just a moment...</title></head><body>challenge-platform</body></html>",
                )
                .with_header("Server", "cloudflare")
                .with_header("cf-mitigated", "challenge")
            }
        }
        _ => MockResponse::text(404, "not found"),
    });

    let dir = tempdir().expect("tempdir");
    yejian_sources::clear_site_cookies(&server.base_url());
    let hub = UnifiedSourceHub::open(dir.path()).expect("open hub");

    let repo_url = format!("{}/js-repo.json", server.base_url());
    let repo_entries = hub.install_js_repo(&repo_url).expect("install js repo");
    assert_eq!(repo_entries.len(), 1);
    assert_eq!(hub.list_js_repos(), vec![repo_url]);

    let info = hub
        .install_js_from_url(&repo_entries[0].download_url)
        .expect("install js from url");
    assert_eq!(info.id, "js:cf.remote");

    // First search hits Cloudflare challenge -> classified as "cloudflare" & ChallengeRequired.
    let err = hub
        .browse(&info.id, Some("test"), None, Value::Null, 1)
        .expect_err("expected cloudflare challenge");
    let diag = err
        .downcast_ref::<SourceDiagnosis>()
        .expect("error must downcast to SourceDiagnosis");
    assert_eq!(diag.kind, "cloudflare");
    let listed = hub.list_sources();
    assert_eq!(listed[0].health, SourceHealthState::ChallengeRequired);

    // Inject clearance cookie + browser UA -> search succeeds and health recovers!
    hub.set_cookies(
        &server.base_url(),
        &[("cf_clearance".into(), "cleared_ok".into())],
        Some("YejianBrowserUA/2.0"),
    )
    .expect("set_cookies");

    let page = hub
        .browse(&info.id, Some("test"), None, Value::Null, 1)
        .expect("browse after cookie clearance");
    assert_eq!(page.entries.len(), 1);
    assert_eq!(page.entries[0].title, "Unlocked Manga");
    assert_eq!(
        seen_ua.lock().expect("read ua").as_str(),
        "YejianBrowserUA/2.0"
    );
    assert_eq!(hub.list_sources()[0].health, SourceHealthState::Healthy);

    // Clear test loopback cookies so sibling tests stay clean.
    yejian_sources::clear_site_cookies(&server.base_url());
}

// ---------------------------------------------------------------------------
// 2. Suwayomi Mock HTTP Server Tests (GraphQL + Auth + REST Fallback)
// ---------------------------------------------------------------------------

#[test]
fn suwayomi_graphql_bearer_auth_full_lifecycle() {
    let installed_ext = Arc::new(Mutex::new(false));
    let installed_ext_srv = Arc::clone(&installed_ext);

    let server = MockServer::start(move |req| {
        if req.header("authorization") != Some("Bearer my-secret-token") {
            return MockResponse::json(401, json!({ "error": "unauthorized" }));
        }

        if req.method == "POST" && req.path == "/api/graphql" {
            let payload: Value =
                serde_json::from_slice(&req.body).unwrap_or_else(|_| json!({}));
            let query = payload["query"].as_str().unwrap_or("");

            if query.contains("aboutServer") {
                return MockResponse::json(
                    200,
                    json!({
                        "data": {
                            "aboutServer": {
                                "name": "Suwayomi-Server",
                                "version": "v1.1.1",
                                "revision": "r1500",
                                "buildType": "Stable"
                            }
                        }
                    }),
                );
            }
            if query.contains("sources {") {
                return MockResponse::json(
                    200,
                    json!({
                        "data": {
                            "sources": {
                                "nodes": [{
                                    "id": "9001",
                                    "name": "MockDex",
                                    "lang": "en",
                                    "iconUrl": "/api/v1/extension/icon/mockdex",
                                    "isNsfw": false,
                                    "supportsLatest": true
                                }]
                            }
                        }
                    }),
                );
            }
            if query.contains("SourceFilters") {
                return MockResponse::json(
                    200,
                    json!({
                        "data": {
                            "source": {
                                "id": "9001",
                                "filters": [{
                                    "__typename": "SelectFilter",
                                    "name": "Status",
                                    "values": ["All", "Ongoing", "Completed"],
                                    "default": 0
                                }]
                            }
                        }
                    }),
                );
            }
            if query.contains("fetchSourceManga") {
                let mode = payload["variables"]["input"]["type"]
                    .as_str()
                    .unwrap_or("POPULAR");
                let title = match mode {
                    "SEARCH" => "GraphQL Dragon Quest",
                    "LATEST" => "GraphQL Latest Drop",
                    _ => "GraphQL Popular Hit",
                };
                return MockResponse::json(
                    200,
                    json!({
                        "data": {
                            "fetchSourceManga": {
                                "hasNextPage": true,
                                "mangas": [{
                                    "id": 77,
                                    "title": title,
                                    "thumbnailUrl": "/api/v1/manga/77/thumbnail",
                                    "url": "/title/77",
                                    "author": "K. Toriyama",
                                    "artist": "K. Toriyama",
                                    "description": "Epic quest",
                                    "genre": ["Action", "Adventure"],
                                    "status": "ONGOING"
                                }]
                            }
                        }
                    }),
                );
            }
            if query.contains("fetchManga(") {
                return MockResponse::json(
                    200,
                    json!({
                        "data": {
                            "fetchManga": {
                                "manga": {
                                    "id": 77,
                                    "title": "GraphQL Dragon Quest",
                                    "thumbnailUrl": "/api/v1/manga/77/thumbnail",
                                    "author": "K. Toriyama",
                                    "artist": "K. Toriyama",
                                    "description": "Full detailed synopsis",
                                    "genre": ["Action"],
                                    "status": "COMPLETED"
                                }
                            }
                        }
                    }),
                );
            }
            if query.contains("fetchChapters") {
                return MockResponse::json(
                    200,
                    json!({
                        "data": {
                            "fetchChapters": {
                                "chapters": [
                                    {
                                        "id": 501,
                                        "index": 1,
                                        "name": "Ch. 1 - Start",
                                        "chapterNumber": 1.0,
                                        "uploadDate": "1700000100",
                                        "scanlator": "TeamA",
                                        "url": "/ch/501"
                                    },
                                    {
                                        "id": 502,
                                        "index": 2,
                                        "name": "Ch. 2 - Next",
                                        "chapterNumber": 2.0,
                                        "uploadDate": 1700000200000i64,
                                        "scanlator": "TeamA",
                                        "url": "/ch/502"
                                    }
                                ]
                            }
                        }
                    }),
                );
            }
            if query.contains("fetchChapterPages") {
                return MockResponse::json(
                    200,
                    json!({
                        "data": {
                            "fetchChapterPages": {
                                "chapter": { "id": 501, "mangaId": 77, "pageCount": 2 },
                                "pages": [
                                    "/api/v1/manga/77/chapter/1/page/0",
                                    "/api/v1/manga/77/chapter/1/page/1"
                                ]
                            }
                        }
                    }),
                );
            }
            if query.contains("extensions {") {
                let is_inst = *installed_ext_srv.lock().expect("lock ext");
                return MockResponse::json(
                    200,
                    json!({
                        "data": {
                            "extensions": {
                                "nodes": [{
                                    "pkgName": "eu.kanade.tachiyomi.extension.en.mockdex",
                                    "name": "MockDex",
                                    "lang": "en",
                                    "versionName": "1.4.2",
                                    "versionCode": 42,
                                    "iconUrl": "/api/v1/extension/icon/mockdex",
                                    "isInstalled": is_inst,
                                    "hasUpdate": false,
                                    "isObsolete": false,
                                    "isNsfw": false
                                }]
                            }
                        }
                    }),
                );
            }
            if query.contains("updateExtension") {
                let patch = &payload["variables"]["input"]["patch"];
                if patch.get("install").and_then(Value::as_bool) == Some(true) {
                    *installed_ext_srv.lock().expect("lock ext") = true;
                } else if patch.get("uninstall").and_then(Value::as_bool) == Some(true) {
                    *installed_ext_srv.lock().expect("lock ext") = false;
                }
                return MockResponse::json(
                    200,
                    json!({
                        "data": {
                            "updateExtension": {
                                "extension": {
                                    "pkgName": "eu.kanade.tachiyomi.extension.en.mockdex",
                                    "isInstalled": *installed_ext_srv.lock().expect("lock ext")
                                }
                            }
                        }
                    }),
                );
            }
        }

        if req.method == "GET" && req.path == "/api/v1/manga/77/chapter/1/page/0" {
            return MockResponse::bytes(200, "image/png", SAMPLE_PNG.to_vec());
        }

        MockResponse::text(404, "not found")
    });

    let dir = tempdir().expect("tempdir");
    let hub = UnifiedSourceHub::open(dir.path()).expect("open hub");

    // Wrong token must immediately surface auth diagnosis!
    hub.upsert_suwayomi_server(SuwayomiServerConfig {
        id: "home".into(),
        name: "Home Suwayomi".into(),
        base_url: server.base_url(),
        auth_mode: "bearer".into(),
        username: None,
        password: None,
        token: Some("wrong-token".into()),
    })
    .expect("upsert bad token server");
    let auth_err = hub
        .test_suwayomi_server("home")
        .expect_err("wrong bearer token must fail");
    assert_eq!(
        auth_err
            .downcast_ref::<SourceDiagnosis>()
            .expect("SourceDiagnosis")
            .kind,
        "auth"
    );

    // Update to valid token.
    hub.upsert_suwayomi_server(SuwayomiServerConfig {
        id: "home".into(),
        name: "Home Suwayomi".into(),
        base_url: server.base_url(),
        auth_mode: "bearer".into(),
        username: None,
        password: None,
        token: Some("my-secret-token".into()),
    })
    .expect("upsert valid server");

    let about = hub.test_suwayomi_server("home").expect("test graphql");
    assert_eq!(about["ok"], json!(true));
    assert_eq!(about["protocol"], json!("graphql"));

    let synced = hub.sync_suwayomi_sources("home").expect("sync sources");
    assert_eq!(synced.len(), 1);
    let sid = synced[0].id.clone();
    assert_eq!(sid, "mihon:home:9001");

    let filters = hub.get_filters(&sid).expect("graphql filters");
    assert_eq!(filters.len(), 1);
    assert_eq!(filters[0].kind, "select");

    let search_page = hub
        .browse(&sid, Some("dragon"), None, Value::Null, 1)
        .expect("graphql search");
    assert!(search_page.has_next_page);
    assert_eq!(search_page.entries[0].title, "GraphQL Dragon Quest");

    let latest_page = hub
        .browse(&sid, None, Some("latest"), Value::Null, 1)
        .expect("graphql latest");
    assert_eq!(latest_page.entries[0].title, "GraphQL Latest Drop");

    let detail = hub.get_manga_details(&sid, "77").expect("graphql detail");
    assert_eq!(detail.status, "completed");
    // The test server always answers with 77. Never associate it with 78.
    let wrong = hub.get_manga_details(&sid, "78").unwrap_err();
    assert!(wrong.is::<yejian_sources::unified::suwayomi::MangaIdentityMismatch>());

    let chapters = hub.get_chapters(&sid, "77").expect("graphql chapters");
    assert_eq!(chapters.len(), 2);
    assert_eq!(chapters[0].date_uploaded, Some(1_700_000_100_000));
    assert_eq!(chapters[1].date_uploaded, Some(1_700_000_200_000));

    let pages = hub.get_pages(&sid, "77", "501").expect("graphql pages");
    assert_eq!(pages.len(), 2);
    let (img_bytes, img_mime) = hub
        .fetch_image(
            &sid,
            pages[0].url.as_deref().expect("page url"),
            &BTreeMap::new(),
        )
        .expect("fetch_image with bearer auth");
    assert_eq!(img_mime, "image/png");
    assert_eq!(img_bytes, SAMPLE_PNG);

    // Extensions install + uninstall lifecycle.
    let exts = hub
        .list_suwayomi_extensions("home")
        .expect("list extensions");
    assert_eq!(exts.len(), 1);
    assert!(!exts[0].is_installed);

    hub.install_suwayomi_extension("home", &exts[0].pkg_name, false)
        .expect("install ext");
    let exts_after = hub
        .list_suwayomi_extensions("home")
        .expect("list extensions after install");
    assert!(exts_after[0].is_installed);

    hub.install_suwayomi_extension("home", &exts[0].pkg_name, true)
        .expect("uninstall ext");
    let exts_uninst = hub
        .list_suwayomi_extensions("home")
        .expect("list extensions after uninstall");
    assert!(!exts_uninst[0].is_installed);
}

#[test]
fn suwayomi_automatic_rest_v1_fallback_with_basic_auth() {
    let installed_ext = Arc::new(Mutex::new(false));
    let installed_ext_srv = Arc::clone(&installed_ext);

    let server = MockServer::start(move |req| {
        // Basic auth for "reader:pass123" -> "cmVhZGVyOnBhc3MxMjM="
        if req.header("authorization") != Some("Basic cmVhZGVyOnBhc3MxMjM=") {
            return MockResponse::json(401, json!({ "error": "basic auth required" }));
        }

        // Simulate legacy Tachidesk server with no GraphQL endpoint.
        if req.path == "/api/graphql" {
            return MockResponse::text(404, "GraphQL not available");
        }

        match req.path.as_str() {
            "/api/v1/settings/about" => MockResponse::json(
                200,
                json!({
                    "name": "Tachidesk-Server",
                    "version": "v0.7.0",
                    "revision": "r1300",
                    "buildType": "Stable"
                }),
            ),
            "/api/v1/source/list" => MockResponse::json(
                200,
                json!([{
                    "id": "42",
                    "name": "LegacySrc",
                    "lang": "ja",
                    "iconUrl": "/api/v1/extension/icon/legacy",
                    "isNsfw": false,
                    "supportsLatest": true
                }]),
            ),
            p if p.starts_with("/api/v1/source/42/search") => MockResponse::json(
                200,
                json!({
                    "hasNextPage": false,
                    "mangaList": [{
                        "id": 9,
                        "title": "REST Fallback Manga",
                        "thumbnailUrl": "/api/v1/manga/9/thumbnail",
                        "status": "ONGOING"
                    }]
                }),
            ),
            "/api/v1/manga/10/?onlineFetch=true" => {
                MockResponse::json(200, json!({"id": 9, "title": "Other work"}))
            }
            "/api/v1/manga/11/?onlineFetch=true" => {
                MockResponse::json(200, json!({"id": 11, "sourceId": "99", "title": "Other source"}))
            }
            "/api/v1/manga/10/chapters?onlineFetch=true" => {
                MockResponse::json(200, json!([{"id": 888, "index": 1, "mangaId": 9}]))
            }
            "/api/v1/manga/9/?onlineFetch=true" => MockResponse::json(
                200,
                json!({
                    "id": 9,
                    "title": "REST Fallback Manga",
                    "author": "Legacy Author",
                    "description": "Served via REST v1",
                    "status": "ONGOING"
                }),
            ),
            "/api/v1/manga/9/chapters?onlineFetch=true" => MockResponse::json(
                200,
                json!([{
                    "id": 888,
                    "index": 1,
                    "name": "Chapter 1",
                    "chapterNumber": 1.0,
                    "uploadDate": 1700000000000i64
                }]),
            ),
            "/api/v1/manga/9/chapter/1" => MockResponse::json(200, json!({ "pageCount": 2 })),
            "/api/v1/manga/9/chapter/1/page/0" => {
                MockResponse::bytes(200, "image/png", SAMPLE_PNG.to_vec())
            }
            "/api/v1/extension/list" => MockResponse::json(
                200,
                json!([{
                    "pkgName": "eu.legacy.ext",
                    "name": "LegacyExt",
                    "lang": "ja",
                    "versionName": "1.0",
                    "versionCode": 1,
                    "installed": *installed_ext_srv.lock().expect("lock"),
                    "hasUpdate": false,
                    "obsolete": false,
                    "isNsfw": false
                }]),
            ),
            p if p.starts_with("/api/v1/extension/install/") => {
                *installed_ext_srv.lock().expect("lock") = true;
                MockResponse::text(200, "ok")
            }
            _ => MockResponse::text(404, "not found"),
        }
    });

    let dir = tempdir().expect("tempdir");
    let hub = UnifiedSourceHub::open(dir.path()).expect("open hub");
    hub.upsert_suwayomi_server(SuwayomiServerConfig {
        id: "legacy".into(),
        name: "Legacy REST".into(),
        base_url: server.base_url(),
        auth_mode: "basic".into(),
        username: Some("reader".into()),
        password: Some("pass123".into()),
        token: None,
    })
    .expect("upsert legacy server");

    let about = hub.test_suwayomi_server("legacy").expect("test rest");
    assert_eq!(about["protocol"], json!("rest"));

    let synced = hub.sync_suwayomi_sources("legacy").expect("sync rest");
    assert_eq!(synced.len(), 1);
    let sid = synced[0].id.clone();

    let results = hub
        .browse(&sid, Some("fallback"), None, Value::Null, 1)
        .expect("rest search");
    assert_eq!(results.entries[0].title, "REST Fallback Manga");

    assert_eq!(hub.get_manga_details(&sid, "9").unwrap().key, "9");
    for key in ["10", "11"] {
        let wrong = hub.get_manga_details(&sid, key).unwrap_err();
        assert!(wrong.is::<yejian_sources::unified::suwayomi::MangaIdentityMismatch>());
    }
    assert!(hub.get_chapters(&sid, "10").is_err());
    let chapters = hub.get_chapters(&sid, "9").expect("rest chapters");
    assert_eq!(chapters[0].key, "1");

    let pages = hub.get_pages(&sid, "9", "1").expect("rest pages");
    assert_eq!(pages.len(), 2);
    let (bytes, mime) = hub
        .fetch_image(
            &sid,
            pages[0].url.as_deref().expect("rest page 0 url"),
            &BTreeMap::new(),
        )
        .expect("rest fetch_image");
    assert_eq!(mime, "image/png");
    assert_eq!(bytes, SAMPLE_PNG);

    hub.install_suwayomi_extension("legacy", "eu.legacy.ext", false)
        .expect("rest install ext");
    let exts = hub
        .list_suwayomi_extensions("legacy")
        .expect("rest list ext");
    assert!(exts[0].is_installed);
}

// ---------------------------------------------------------------------------
// 3. Concurrent Global Search Single-Source Failure Isolation
// ---------------------------------------------------------------------------

#[test]
fn global_search_isolates_failing_and_offline_sources() {
    let suwayomi_ok = MockServer::start(|req| {
        if req.path == "/api/graphql" {
            let payload: Value = serde_json::from_slice(&req.body).unwrap_or_else(|_| json!({}));
            let q = payload["query"].as_str().unwrap_or("");
            if q.contains("sources {") {
                return MockResponse::json(
                    200,
                    json!({
                        "data": { "sources": { "nodes": [{ "id": "1", "name": "GoodMihon", "lang": "en", "isNsfw": false, "supportsLatest": true }] } }
                    }),
                );
            }
            if q.contains("fetchSourceManga") {
                return MockResponse::json(
                    200,
                    json!({
                        "data": {
                            "fetchSourceManga": {
                                "hasNextPage": false,
                                "mangas": [{ "id": 10, "title": "Dragon Mihon" }]
                            }
                        }
                    }),
                );
            }
        }
        MockResponse::text(404, "not found")
    });

    // Reserve and drop a listener to guarantee a closed/refused localhost port.
    let closed_listener = TcpListener::bind("127.0.0.1:0").expect("bind temp");
    let dead_addr = closed_listener.local_addr().expect("dead addr");
    drop(closed_listener);

    let dir = tempdir().expect("tempdir");
    let hub = UnifiedSourceHub::open(dir.path()).expect("open hub");

    // Source 1: Healthy JS source.
    let good_js = hub
        .import_js_source(
            r####"
            registerSource({
              id: "good.js",
              name: "Good JS",
              lang: "zh",
              version: "1.0.0",
              search(q) {
                return { entries: [{ key: "g1", title: "Dragon JS (" + q + ")" }], has_next_page: false };
              }
            });
            "####,
            None,
        )
        .expect("import good js");

    // Source 2: Broken JS source that always throws.
    let bad_js = hub
        .import_js_source(
            r####"
            registerSource({
              id: "broken.js",
              name: "Broken JS",
              lang: "zh",
              version: "1.0.0",
              search() {
                throw new Error("DOM layout changed");
              }
            });
            "####,
            None,
        )
        .expect("import broken js");

    // Source 3: Disabled JS source (must be skipped when source_ids is None).
    let disabled_js = hub
        .import_js_source(
            r####"
            registerSource({
              id: "disabled.js",
              name: "Disabled JS",
              lang: "en",
              version: "1.0.0",
              search() { return { entries: [{ key: "d1", title: "Should Not Appear" }], has_next_page: false }; }
            });
            "####,
            None,
        )
        .expect("import disabled js");
    hub.set_source_enabled(&disabled_js.id, false)
        .expect("disable source");

    // Source 4: Healthy Suwayomi source.
    hub.upsert_suwayomi_server(SuwayomiServerConfig {
        id: "srv_ok".into(),
        name: "OK Server".into(),
        base_url: suwayomi_ok.base_url(),
        auth_mode: "none".into(),
        username: None,
        password: None,
        token: None,
    })
    .expect("upsert srv_ok");
    let ok_mihon = hub.sync_suwayomi_sources("srv_ok").expect("sync srv_ok");

    // Source 5: Offline Suwayomi server (register server, then point its URL to dead port).
    hub.upsert_suwayomi_server(SuwayomiServerConfig {
        id: "srv_dead".into(),
        name: "Dead Server".into(),
        base_url: suwayomi_ok.base_url(),
        auth_mode: "none".into(),
        username: None,
        password: None,
        token: None,
    })
    .expect("upsert srv_dead");
    let dead_mihon = hub.sync_suwayomi_sources("srv_dead").expect("sync srv_dead");
    hub.upsert_suwayomi_server(SuwayomiServerConfig {
        id: "srv_dead".into(),
        name: "Dead Server".into(),
        base_url: format!("http://{dead_addr}"),
        auth_mode: "none".into(),
        username: None,
        password: None,
        token: None,
    })
    .expect("repoint srv_dead to closed port");

    let report = hub.global_search(77, "dragon", None, 2);
    assert_eq!(report.generation, 77);
    assert_eq!(report.query, "dragon");
    // 4 enabled sources (disabled.js excluded).
    assert_eq!(report.results.len(), 4);
    assert!(!report.results.iter().any(|r| r.source_id == disabled_js.id));

    let r_good_js = report
        .results
        .iter()
        .find(|r| r.source_id == good_js.id)
        .expect("good js result");
    assert!(r_good_js.error.is_none());
    assert_eq!(r_good_js.entries[0].title, "Dragon JS (dragon)");

    let r_ok_mihon = report
        .results
        .iter()
        .find(|r| r.source_id == ok_mihon[0].id)
        .expect("ok mihon result");
    assert!(r_ok_mihon.error.is_none());
    assert_eq!(r_ok_mihon.entries[0].title, "Dragon Mihon");

    let r_bad_js = report
        .results
        .iter()
        .find(|r| r.source_id == bad_js.id)
        .expect("bad js result");
    assert!(r_bad_js.entries.is_empty());
    assert_eq!(
        r_bad_js.error.as_ref().expect("bad js error").kind,
        "broken"
    );

    let r_dead_mihon = report
        .results
        .iter()
        .find(|r| r.source_id == dead_mihon[0].id)
        .expect("dead mihon result");
    assert!(r_dead_mihon.entries.is_empty());
    assert_eq!(
        r_dead_mihon.error.as_ref().expect("dead mihon error").kind,
        "network"
    );
}

// ---------------------------------------------------------------------------
// 4. Cross-Source Chapter Migration (6+ Anti-Regression Boundary Cases)
// ---------------------------------------------------------------------------

#[test]
fn cross_source_migration_preserves_all_six_boundary_invariants() {
    let old_chapters = vec![
        // Boundary 1: Exact completed chapter.
        MigrationChapterInput {
            chapter_id: "old-1".into(),
            title: "Chapter 1: Beginning".into(),
            chapter_number: Some(1.0),
            volume_number: None,
            current_page: 20,
            page_count: 20,
            completed: true,
            explicitly_unread: false,
        },
        // Boundary 2: Half-read in_progress -> MUST NEVER be upgraded to completed!
        MigrationChapterInput {
            chapter_id: "old-2".into(),
            title: "Chapter 2: Halfway".into(),
            chapter_number: Some(2.0),
            volume_number: None,
            current_page: 9,
            page_count: 24,
            completed: false,
            explicitly_unread: false,
        },
        // Boundary 3a: Special decimal chapter 12.5 present in target -> exact match.
        MigrationChapterInput {
            chapter_id: "old-12.5".into(),
            title: "Ch. 12.5 Omake".into(),
            chapter_number: Some(12.5),
            volume_number: None,
            current_page: 4,
            page_count: 10,
            completed: false,
            explicitly_unread: false,
        },
        // Boundary 3b: Missing decimal chapter 13.5 -> MUST NOT falsely map to Ch 13!
        MigrationChapterInput {
            chapter_id: "old-13.5".into(),
            title: "Ch. 13.5 Extra Side Story".into(),
            chapter_number: Some(13.5),
            volume_number: None,
            current_page: 12,
            page_count: 12,
            completed: true,
            explicitly_unread: false,
        },
        // Boundary 4: Manually marked unread -> MUST stay explicitly_unread even if completed/current_page set!
        MigrationChapterInput {
            chapter_id: "old-13".into(),
            title: "Chapter 13".into(),
            chapter_number: Some(13.0),
            volume_number: None,
            current_page: 15,
            page_count: 20,
            completed: true,
            explicitly_unread: true,
        },
        // Boundary 5: Volume + Chapter disambiguation (Vol 2 Ch 1 != Vol 1 Ch 1).
        MigrationChapterInput {
            chapter_id: "old-v2-c1".into(),
            title: "第2卷 第1话 新篇章".into(),
            chapter_number: None,
            volume_number: None,
            current_page: 5,
            page_count: 30,
            completed: false,
            explicitly_unread: false,
        },
        // Boundary 6a: Unnumbered title fuzzy match.
        MigrationChapterInput {
            chapter_id: "old-bonus".into(),
            title: "Bonus Story: Summer Festival".into(),
            chapter_number: None,
            volume_number: None,
            current_page: 8,
            page_count: 8,
            completed: true,
            explicitly_unread: false,
        },
        // Boundary 6b: Completely missing chapter -> unmatched with clear warning.
        MigrationChapterInput {
            chapter_id: "old-missing".into(),
            title: "Author Afterword Special".into(),
            chapter_number: None,
            volume_number: None,
            current_page: 3,
            page_count: 6,
            completed: false,
            explicitly_unread: false,
        },
    ];

    let new_chapters = vec![
        UnifiedChapter {
            key: "new-1".into(),
            title: "Ep 1".into(),
            chapter_number: Some(1.0),
            volume_number: None,
            date_uploaded: None,
            scanlator: None,
            lang: None,
            url: None,
        },
        UnifiedChapter {
            key: "new-2".into(),
            title: "Ep 2".into(),
            chapter_number: Some(2.0),
            volume_number: None,
            date_uploaded: None,
            scanlator: None,
            lang: None,
            url: None,
        },
        UnifiedChapter {
            key: "new-12.5".into(),
            title: "Special 12.5".into(),
            chapter_number: Some(12.5),
            volume_number: None,
            date_uploaded: None,
            scanlator: None,
            lang: None,
            url: None,
        },
        UnifiedChapter {
            key: "new-13".into(),
            title: "Chapter 13".into(),
            chapter_number: Some(13.0),
            volume_number: None,
            date_uploaded: None,
            scanlator: None,
            lang: None,
            url: None,
        },
        UnifiedChapter {
            key: "new-v1-c1".into(),
            title: "Vol. 1 Ch. 1".into(),
            chapter_number: Some(1.0),
            volume_number: Some(1.0),
            date_uploaded: None,
            scanlator: None,
            lang: None,
            url: None,
        },
        UnifiedChapter {
            key: "new-v2-c1".into(),
            title: "Vol. 2 Ch. 1".into(),
            chapter_number: Some(1.0),
            volume_number: Some(2.0),
            date_uploaded: None,
            scanlator: None,
            lang: None,
            url: None,
        },
        UnifiedChapter {
            key: "new-bonus".into(),
            title: "Bonus Story - Summer Festival".into(),
            chapter_number: None,
            volume_number: None,
            date_uploaded: None,
            scanlator: None,
            lang: None,
            url: None,
        },
    ];

    let preview = preview_migration("js:old", "mihon:srv:new", &old_chapters, &new_chapters);
    // Also verify associated function on UnifiedSourceHub matches identically.
    assert_eq!(
        preview,
        UnifiedSourceHub::preview_migration("js:old", "mihon:srv:new", &old_chapters, &new_chapters)
    );

    assert_eq!(preview.from_source_id, "js:old");
    assert_eq!(preview.to_source_id, "mihon:srv:new");
    assert_eq!(preview.matched_count, 6);
    assert_eq!(preview.unmatched_count, 2);

    let find = |old_id: &str| {
        preview
            .items
            .iter()
            .find(|i| i.old_chapter_id == old_id)
            .expect("item present")
    };

    // Three entries share #1. Without an origin volume this is only a suggestion.
    let i1 = find("old-1");
    assert_eq!(i1.new_chapter_key.as_deref(), Some("new-1"));
    assert_eq!(i1.match_kind, "title_fuzzy");
    assert!(i1.warning.as_deref().is_some_and(|w| w.contains("多个候选")));
    assert_eq!(i1.preserve_read_state, "completed");

    // 2. Half-read MUST stay in_progress
    let i2 = find("old-2");
    assert_eq!(i2.new_chapter_key.as_deref(), Some("new-2"));
    assert_eq!(i2.match_kind, "exact_number");
    assert_eq!(i2.preserve_read_state, "in_progress");

    // 3a. Decimal 12.5 matches 12.5 and stays in_progress
    let i125 = find("old-12.5");
    assert_eq!(i125.new_chapter_key.as_deref(), Some("new-12.5"));
    assert_eq!(i125.match_kind, "exact_number");
    assert_eq!(i125.preserve_read_state, "in_progress");

    // 3b. Missing decimal 13.5 stays unmatched with warning (NOT matched to 13)
    let i135 = find("old-13.5");
    assert_eq!(i135.new_chapter_key, None);
    assert_eq!(i135.match_kind, "unmatched");
    assert_eq!(i135.preserve_read_state, "completed");
    assert!(i135.warning.as_deref().is_some_and(|w| !w.is_empty()));

    // 4. Explicitly unread MUST NEVER be overwritten
    let i13 = find("old-13");
    assert_eq!(i13.new_chapter_key.as_deref(), Some("new-13"));
    assert_eq!(i13.match_kind, "exact_number");
    assert_eq!(i13.preserve_read_state, "explicitly_unread");

    // 5. Volume + Chapter disambiguation
    let iv2 = find("old-v2-c1");
    assert_eq!(iv2.new_chapter_key.as_deref(), Some("new-v2-c1"));
    assert_eq!(iv2.match_kind, "volume_chapter");
    assert_eq!(iv2.preserve_read_state, "in_progress");

    // 6a. Fuzzy title match
    let ibonus = find("old-bonus");
    assert_eq!(ibonus.new_chapter_key.as_deref(), Some("new-bonus"));
    assert_eq!(ibonus.match_kind, "title_fuzzy");
    assert_eq!(ibonus.preserve_read_state, "completed");

    // 6b. Missing chapter preserved with warning
    let imiss = find("old-missing");
    assert_eq!(imiss.new_chapter_key, None);
    assert_eq!(imiss.match_kind, "unmatched");
    assert_eq!(imiss.preserve_read_state, "in_progress");
    assert!(imiss.warning.as_deref().is_some_and(|w| !w.is_empty()));
}

#[test]
fn migration_chapter_input_defaults_omitted_progress_fields() {
    let minimal: MigrationChapterInput = serde_json::from_value(json!({
        "chapter_id": "ch-minimal-1",
        "title": "Chapter 1"
    }))
    .expect("minimal MigrationChapterInput JSON must deserialize with defaults");

    assert_eq!(minimal.chapter_id, "ch-minimal-1");
    assert_eq!(minimal.title, "Chapter 1");
    assert_eq!(minimal.chapter_number, None);
    assert_eq!(minimal.volume_number, None);
    assert_eq!(minimal.current_page, 0);
    assert_eq!(minimal.page_count, 0);
    assert!(!minimal.completed);
    assert!(!minimal.explicitly_unread);

    let target = vec![UnifiedChapter {
        key: "new-1".into(),
        title: "Chapter 1".into(),
        chapter_number: Some(1.0),
        volume_number: None,
        date_uploaded: None,
        scanlator: None,
        lang: None,
        url: None,
    }];
    let preview = preview_migration("js:a", "js:b", &[minimal], &target);
    assert_eq!(preview.matched_count, 1);
    assert_eq!(preview.items[0].preserve_read_state, "untouched");
}

// Regression for reports/review17-lens/default.mjs: the label is one-based,
// while the migration input and stored state remain zero-based.
#[test]
fn migration_volume_guard_and_page_warning() {
    let old: MigrationChapterInput = serde_json::from_value(json!({
        "chapter_id":"a1", "title":"第1话", "chapter_number":1, "volume_number":1,
        "current_page":2, "page_count":6
    }))
    .unwrap();
    let dest = |key: &str, title: &str, volume: Option<u32>| -> UnifiedChapter {
        serde_json::from_value(json!({
            "key":key, "title":title, "chapter_number":1, "volume_number":volume
        }))
        .unwrap()
    };
    let wrong = dest("v2", "第1话", Some(2));
    let parsed = dest("v3", "Vol. 3 Ch. 1", None);
    let right = dest("v1", "第1卷 第1话", Some(1));
    let run = |source: &MigrationChapterInput, targets: &[UnifiedChapter]| {
        preview_migration("a", "b", std::slice::from_ref(source), targets)
    };
    for targets in [
        vec![wrong.clone()],
        vec![parsed.clone()],
        vec![wrong.clone(), parsed.clone()],
    ] {
        let preview = run(&old, &targets);
        assert_eq!((preview.matched_count, preview.unmatched_count), (0, 1));
        assert_eq!(preview.items[0].match_kind, "unmatched");
        assert!(preview.items[0].new_chapter_key.is_none());
    }
    let parsed_old = MigrationChapterInput {
        title: "第１卷 第１话".into(),
        volume_number: None,
        chapter_number: None,
        ..old.clone()
    };
    assert_eq!(run(&parsed_old, &[wrong.clone()]).unmatched_count, 1);
    let preview = run(&old, &[wrong, right.clone(), parsed]);
    let item = &preview.items[0];
    assert_eq!(item.new_chapter_key.as_deref(), Some("v1"));
    assert_eq!(item.preserve_read_state, "in_progress");
    assert!(item.warning.as_deref().unwrap().contains("第 3 / 6 页"));
    assert_eq!(old.current_page, 2);

    let duplicate = dest("other", "第1话", Some(1));
    let ambiguous = run(&old, &[right, duplicate]);
    assert_eq!(ambiguous.items[0].match_kind, "title_fuzzy");
    let warning = ambiguous.items[0].warning.as_deref().unwrap();
    assert!(warning.contains("多个候选") && warning.contains("第 3 / 6 页"));
}
