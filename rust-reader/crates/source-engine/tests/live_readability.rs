//! Explicit public-network tests. Run from rust-reader with
//! `cargo test -p yejian-sources --test live_readability -- --ignored --nocapture --test-threads=1`.
//! Each local adapter is imported into a fresh hub. Search filters the publisher's
//! live catalogue locally. `popular` is a curated entry point, not a popularity ranking.
//! Never print raw errors, HTTP data, paths or the full benchmark report.

use std::io::Cursor;

use image::{ImageReader, Limits};
use serde_json::Value;
use yejian_sources::unified::{SourceDiagnosis, UnifiedSourceHub};

const XKCD_JS: &str = include_str!("../../../web-ui/sources/xkcd.js");
const PEPPER_JS: &str = include_str!("../../../web-ui/sources/peppercarrot.js");

struct Comic {
    id: &'static str,
    script: &'static str,
    title: &'static str,
    chapter: &'static str,
    number: u32,
    pages: usize,
    image_prefix: &'static str,
}

const XKCD: Comic = Comic {
    id: "js:live.xkcd",
    script: XKCD_JS,
    title: "Python",
    chapter: "Python",
    number: 353,
    pages: 1,
    image_prefix: "https://imgs.xkcd.com/comics/",
};
const PEPPER: Comic = Comic {
    id: "js:live.peppercarrot",
    script: PEPPER_JS,
    title: "Pepper&Carrot",
    chapter: "Episode 1: The Potion of Flight",
    number: 1,
    pages: 4,
    image_prefix: "https://www.peppercarrot.com/0_sources/",
};

fn stage<T>(name: &str, result: anyhow::Result<T>) -> T {
    result.unwrap_or_else(|err| {
        let kind = SourceDiagnosis::from_anyhow(&err).kind;
        panic!("{name} failed ({kind})");
    })
}

fn with_source(comic: &Comic, run: fn(&UnifiedSourceHub, &Comic)) {
    let dir = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR"))
        .unwrap_or_else(|_| panic!("temporary hub directory creation failed"));
    let hub = stage("open", UnifiedSourceHub::open(dir.path()));
    let info = stage("import", hub.import_js_source(comic.script, None));
    assert!(info.enabled && info.id == comic.id, "unexpected source");
    println!("{} import ok", comic.id);
    run(&hub, comic);
}

fn read_comic(hub: &UnifiedSourceHub, comic: &Comic) {
    read_selection(hub, comic, comic.title, 0);
}

fn read_selection(hub: &UnifiedSourceHub, comic: &Comic, query: &str, chapter_index: usize) {
    let id = comic.id;
    let hits = stage(
        "search",
        hub.browse(id, Some(query), None, Value::Null, 1),
    );
    let book = hits
        .entries
        .iter()
        .find(|m| m.title == comic.title)
        .expect("search: expected public title missing");
    assert!(
        book.source_id == id && !book.key.is_empty(),
        "search: invalid identity"
    );
    println!(
        "{id} search ok hits={} title={}",
        hits.entries.len(),
        comic.title
    );

    let details = stage("details", hub.get_manga_details(id, &book.key));
    assert!(
        details.source_id == id
            && details.key == book.key
            && details.title == book.title
            && details.url.is_some()
            && details.url == book.url,
        "details: identity mismatch"
    );
    println!("{id} details ok");

    let chapters = stage("chapters", hub.get_chapters(id, &details.key));
    let chapter = chapters
        .get(chapter_index)
        .expect("chapters: expected selection missing");
    assert!(
        !chapter.key.is_empty()
            && chapter.title == comic.chapter
            && chapter.chapter_number == Some(f64::from(comic.number)),
        "chapters: wrong episode"
    );
    println!(
        "{id} chapters ok count={} selected={}",
        chapters.len(),
        comic.number
    );

    let pages = stage("pages", hub.get_pages(id, &details.key, &chapter.key));
    assert_eq!(pages.len(), comic.pages, "pages: unexpected story length");
    for (i, page) in pages.iter().enumerate() {
        let url = page.url.as_deref().expect("pages: missing URL");
        assert!(
            page.index == i
                && page.base64_data.is_none()
                && page.headers.is_empty()
                && url.starts_with(comic.image_prefix),
            "pages: invalid public image at index {i}"
        );
        if id == PEPPER.id && comic.number == PEPPER.number {
            assert!(
                url.contains("/low-res/en_") && url.ends_with(&format!("_E01P{:02}.jpg", i + 1)),
                "pages: unexpected English story page at index {i}"
            );
        } else if id == XKCD.id && comic.number == XKCD.number {
            assert!(url.ends_with("/python.png"), "pages: wrong featured image");
        }
    }
    println!("{id} pages ok count={}", pages.len());

    let first = &pages[0];
    let url = first.url.as_deref().expect("pages: missing first URL");
    let (bytes, _) = stage("image", hub.fetch_image(id, url, &first.headers));
    println!("{id} image ok bytes={}", bytes.len());
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .unwrap_or_else(|_| panic!("decode: unreadable image format"));
    let mut limits = Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(64 * 1024 * 1024);
    reader.limits(limits);
    let image = reader
        .decode()
        .unwrap_or_else(|_| panic!("decode: invalid image"));
    let (w, h) = (image.width(), image.height());
    assert!(
        w >= 128 && h >= 128,
        "decode: implausible story image {w}x{h}"
    );
    println!("{id} decode ok {w}x{h}");
}

fn benchmark(hub: &UnifiedSourceHub, comic: &Comic) {
    let rows: Vec<Value> = hub.benchmark_sources();
    assert_eq!(rows.len(), 1, "benchmark: expected one isolated source");
    let row = &rows[0];
    assert!(row["source_id"] == comic.id, "benchmark: wrong source");
    let ok = row["ok"].as_bool();
    let pages_ok = row["pages_ok"].as_u64();
    let route = match row["route_used"].as_str() {
        Some("direct") => "direct",
        Some(_) => "other",
        None => "missing",
    };
    let stages = ["browse", "details", "chapters", "pages", "first_page", "next_page"];
    let label = |field: &str| match row[field].as_str() {
        Some(s) if stages.contains(&s) || matches!(s, "search" | "adapter" | "route") => s,
        None => "none",
        _ => "unknown",
    };
    println!(
        "{} benchmark ok={ok:?} pages_ok={pages_ok:?} route_used={route} stage={} failed_stage={}",
        comic.id,
        label("stage"),
        label("failed_stage")
    );
    let expected = comic.pages.min(2);
    let required = &stages[..4 + expected];
    for &name in required {
        if let Some(ms) = row["timings"][name].as_u64() {
            println!("{} benchmark {name} {ms}ms", comic.id);
        }
    }
    assert_eq!(ok, Some(true), "benchmark: source not readable");
    assert!(row["status"] == "readable", "benchmark: inconsistent status");
    assert!(row["failed_stage"].is_null(), "benchmark: reported failure");
    assert_eq!(route, "direct", "benchmark: fresh hub route");
    assert_eq!(pages_ok, Some(expected as u64), "benchmark: decoded pages");
    assert_eq!(
        label("stage"),
        required[required.len() - 1],
        "benchmark: incomplete reading"
    );
    for &name in required {
        assert!(row["timings"][name].is_u64(), "missing {name} timing");
    }
}

#[test]
#[ignore = "live xkcd archive, JSON and comic image"]
fn xkcd_readability() {
    with_source(&XKCD, read_comic);
}

#[test]
#[ignore = "live Pepper&Carrot catalogue, episode and first story image"]
fn peppercarrot_readability() {
    with_source(&PEPPER, read_comic);
}

#[test]
#[ignore = "live xkcd default browse and single-page benchmark"]
fn xkcd_benchmark() {
    with_source(&XKCD, benchmark);
}

#[test]
#[ignore = "live Pepper&Carrot default browse and two-page benchmark"]
fn peppercarrot_benchmark() {
    with_source(&PEPPER, benchmark);
}

#[test]
#[ignore = "live archive pagination, xkcd #327 and Pepper&Carrot episode 39"]
fn selected_titles_readability() {
    let strip = Comic {
        title: "Exploits of a Mom",
        chapter: "Exploits of a Mom",
        number: 327,
        ..XKCD
    };
    with_source(&strip, |hub, comic| {
        let browse = |page| stage("archive", hub.browse(comic.id, None, None, Value::Null, page));
        let first = browse(1);
        let second = browse(2);
        assert!(first.has_next_page && !second.entries.is_empty(), "archive: missing page");
        assert!(
            first.entries.first().is_some_and(|m| m.title == XKCD.title)
                && second.entries.iter().all(|m| !first.entries.iter().any(|n| n.key == m.key)),
            "archive: missing featured strip or repeated entries"
        );
        read_selection(hub, comic, "#327", 0);
    });

    let episode = Comic {
        chapter: "Episode 39: The Tavern",
        number: 39,
        pages: 12,
        ..PEPPER
    };
    with_source(&episode, |hub, comic| {
        read_selection(hub, comic, "The Tavern", 38);
    });
}
