//! Opt-in public compatibility probe; never prints a URL, body or header value.
use pollster::block_on;
use std::sync::Arc;
use yejian_sources::{
    EngineOptions, NativeHttp, NetRequestData, PageContent, SourceCatalog, SourceEngine,
};

#[test]
#[ignore = "requires local public .aix imports; network check"]
fn published_hooks() {
    let timing_only = std::env::var_os("YEJIAN_PUBLISHER_TIMING").is_some();
    let folder =
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/prism-source");
    let mut readable = 0;
    for (name, query) in [
        ("multi.webtoon", "Space Boy"),
        ("ko.naverwebtoon", "유미의 세포들"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let catalog = SourceCatalog::new(dir.path());
        let info = catalog
            .install_aix_bytes(&std::fs::read(folder.join(format!("{name}.aix"))).unwrap())
            .unwrap();
        let http = NativeHttp::new().unwrap();
        let engine = SourceEngine::load_installed_with(
            &info,
            EngineOptions {
                request_handler: Some(Arc::new(move |req| http.send(req))),
                ..Default::default()
            },
        )
        .unwrap();
        let run = || -> anyhow::Result<()> {
            let results = block_on(engine.search(query))?;
            let work = results
                .entries
                .iter()
                .find(|m| m.title.to_lowercase().contains(&query.to_lowercase()))
                .unwrap_or(&results.entries[0]);
            let chapters = block_on(engine.chapters(&work.key))?;
            let first = chapters
                .iter()
                .find(|c| c.chapter_number == Some(1.0) && !c.locked)
                .or_else(|| chapters.iter().rev().find(|c| !c.locked))
                .unwrap();
            let pages = block_on(engine.pages_for(&work.key, &first.key))?;
            let PageContent::Url { url, context } = &pages[0].content else {
                anyhow::bail!("unexpected page")
            };
            let ctx = context.as_ref().map(Vec::len);
            let result = block_on(engine.image_request(url, context.clone()));
            match result {
                Ok(Some(req)) => {
                    let transport_url = url::Url::parse(&req.url)?;
                    if timing_only {
                        // Separate public system-client control, never used for reader traffic.
                        anyhow::ensure!(req.body.is_none());
                        public_timings(name, &transport_url, &req.headers)?;
                        return Ok(());
                    }
                    println!(
                        "{name} context={ctx:?} scheme={} modified={} header_count={} body={}",
                        transport_url.scheme(),
                        req.url != *url,
                        req.headers.len(),
                        req.body.is_some()
                    );
                    let started = std::time::Instant::now();
                    let out = (engine.request_handler())(NetRequestData {
                        method: "GET".into(),
                        url: req.url,
                        headers: req.headers,
                        body: req.body,
                        timeout_ms: 20000,
                    });
                    let msg = out.error.as_deref().unwrap_or("").to_lowercase();
                    let transport = [
                        "connection timed out",
                        "reading response body",
                        "request timed out",
                        "timeout",
                        "timed out",
                        "dns",
                        "certificate",
                        "tls",
                        "refused",
                        "reset",
                        "connect",
                        "header",
                        "body",
                        "request",
                    ]
                    .into_iter()
                    .find(|kind| msg.contains(kind))
                    .unwrap_or(if msg.is_empty() { "none" } else { "other" });
                    let elapsed = started.elapsed().as_millis();
                    let decoded = image::load_from_memory(&out.body).is_ok();
                    println!(
                        "{name} elapsed_ms={elapsed} status={} bytes={} transport={transport} decoded={decoded}",
                        out.status_code,
                        out.body.len()
                    );
                    anyhow::ensure!(decoded && (200..300).contains(&out.status_code));
                    return Ok(());
                }
                Ok(None) => println!("{name} context={ctx:?} no image request"),
                Err(err) => println!(
                    "{name} context={ctx:?} hook error={:?}",
                    std::mem::discriminant(&err)
                ),
            }
            anyhow::bail!("no usable image request")
        };
        if run().is_ok() {
            readable += 1;
        } else {
            println!("{name} first image unavailable");
        }
    }
    assert_eq!(readable, 2, "publisher check incomplete");
}

// Optional diagnostic for the two public fixtures, not an alternate user route.
// No request data in argv or output, no login material, no auto redirects.
fn public_timings(name: &str, url: &url::Url, headers: &[(String, String)]) -> anyhow::Result<()> {
    use std::io::Write;
    use std::process::{Command, Stdio};
    anyhow::ensure!(
        url.scheme() == "https" && url.username().is_empty() && url.password().is_none()
    );
    anyhow::ensure!(matches!(
        url.host_str(),
        Some("webtoon-phinf.pstatic.net" | "image-comic.pstatic.net")
    ));
    let quote = |s: &str| -> anyhow::Result<String> {
        anyhow::ensure!(!s.chars().any(char::is_control));
        Ok(s.replace('\\', "\\\\").replace('"', "\\\""))
    };
    let mut input = format!("url = \"{}\"\n", quote(url.as_str())?);
    for (key, value) in headers {
        anyhow::ensure!(
            key.eq_ignore_ascii_case("Referer") || key.eq_ignore_ascii_case("User-Agent")
        );
        input.push_str(&format!("header = \"{key}: {}\"\n", quote(value)?));
    }
    let mut curl = Command::new("curl")
        .args(["-q", "--globoff", "--config", "-", "--silent", "--max-time", "15",
            "--max-filesize", "8388608", "--write-out",
            "%{stderr}http=%{http_code} version=%{http_version} proxy_used=%{proxy_used} dns=%{time_namelookup} tcp=%{time_connect} tls=%{time_appconnect} first=%{time_starttransfer} total=%{time_total} bytes=%{size_download}"])
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    curl.stdin.take().unwrap().write_all(input.as_bytes())?;
    let out = curl.wait_with_output()?;
    let timings = String::from_utf8(out.stderr)?;
    anyhow::ensure!(
        timings.starts_with("http=")
            && timings.contains("total=")
            && timings.len() < 240
            && timings
                .split_whitespace()
                .all(|p| p.split_once('=').is_some_and(
                    |(_, v)| !v.is_empty() && v.chars().all(|c| c.is_ascii_digit() || c == '.')
                ))
    );
    println!("{name} control exit={:?} {timings}", out.status.code());
    anyhow::ensure!(out.status.success() && timings.starts_with("http=200 "));
    let mut reader =
        image::ImageReader::new(std::io::Cursor::new(out.stdout)).with_guessed_format()?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(96 * 1024 * 1024);
    reader.limits(limits);
    let img = reader.decode()?;
    println!("{name} control decoded {}x{}", img.width(), img.height());
    Ok(())
}
