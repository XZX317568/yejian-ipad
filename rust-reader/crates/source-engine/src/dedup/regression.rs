use super::tests::{make_manga, make_source_result};
use super::*;
use crate::unified::UnifiedSourceInfo;
use serde_json::json;

fn source(id: &str, url: &str, ecosystem: SourceEcosystem) -> UnifiedSourceInfo {
    UnifiedSourceInfo {
        id: id.into(),
        ecosystem,
        name: "Shared name".into(),
        lang: "en".into(),
        version: String::new(),
        icon_url: None,
        base_url: Some(url.into()),
        enabled: true,
        supports_filters: false,
        supports_listings: false,
        health: SourceHealthState::Healthy,
        last_error: None,
        js_dialect: None,
        server_id: None,
    }
}

fn hit(id: &str, author: &str) -> GlobalSearchSourceResult {
    let mut manga = make_manga(id, "1", "Star", None);
    if !author.is_empty() {
        manga.authors.push(author.to_owned());
    }
    make_source_result(id, id, SourceEcosystem::JsExtension, vec![manga])
}

#[test]
fn site_normalizes_only_www_and_default_ports() {
    use SourceEcosystem::*;
    let a = source(
        "aidoku:a",
        "https://WWW.Example.org.:443/en?token=private",
        AidokuWasm,
    );
    let mut b = source("mihon:s:b", "http://example.org:80/", SuwayomiMihon);
    b.server_id = Some("s".into());
    assert_eq!(site_key(&a), site_key(&b));
    assert!(!site_key(&a).contains("private"));
    for url in [
        "https://example.org:8081",
        "https://en.example.org",
        "https://example.org.uk",
    ] {
        assert_ne!(site_key(&a), site_key(&source("js:c", url, JsExtension)));
    }
    b.lang = "ja".into();
    assert_ne!(site_key(&a), site_key(&b));
}

#[test]
fn shared_server_and_unreliable_addresses_are_source_scoped() {
    use SourceEcosystem::*;
    for (eco, url) in [
        (OpdsServer, "https://library.example.org/opds"),
        (SuwayomiMihon, "http://192.168.1.1:4567"),
        (SuwayomiMihon, "https://suwayomi.example.org/"),
        (JsExtension, "http://[::1]:8888"),
        (JsExtension, ""),
        (JsExtension, "file:///library"),
        (AidokuWasm, "not a site"),
    ] {
        assert_ne!(
            site_key(&source("a", url, eco)),
            site_key(&source("b", url, eco))
        );
    }
}

#[test]
fn same_site_preserves_each_adapter_and_ranks_failed_pin_last() {
    let mut results = [hit("a", ""), hit("b", ""), hit("c", "")];
    results[0].ecosystem = SourceEcosystem::AidokuWasm;
    results[1].ecosystem = SourceEcosystem::SuwayomiMihon;
    let mut ctx = DedupRankContext::default();
    for id in ["a", "b", "c"] {
        ctx.source_sites.insert(id.into(), "same.org".into());
    }
    ctx.source_priorities.insert("a".into(), 30);
    ctx.probe_results.insert(
        "a".into(),
        json!({"ok":false,"status":"failed","latency_ms":1}),
    );
    ctx.probe_results
        .insert("b".into(), json!({"ok":false,"status":"unverified"}));
    ctx.probe_results.insert(
        "c".into(),
        json!({"ok":true,"status":"readable","first_page_ms":4100,"pages_ok":2}),
    );
    let groups = group_and_rank_global_search(&results, &ctx);
    let g = &groups[0];
    assert_eq!(
        (groups.len(), g.site_count, g.source_count, g.items.len()),
        (1, 1, 3, 3)
    );
    assert!(g.is_duplicate);
    assert_eq!(g.best_source_id, "c");
    assert_eq!(g.items[1].source_id, "b");
    assert_eq!(g.items[2].source_id, "a");
    assert!(g.items[0].score > g.items[1].score && g.items[1].score > g.items[2].score);
    assert!(!g.items[1].reasons.join("").contains("正常"));
}

#[test]
fn private_catalogues_need_corroboration_and_keep_independent_sites() {
    let mut results = [hit("opds:a", ""), hit("opds:b", "")];
    for source in &mut results {
        source.ecosystem = SourceEcosystem::OpdsServer;
    }
    assert_eq!(group_global_search_duplicates(&results).len(), 2);
    for source in &mut results {
        source.entries[0].authors.push("Author".into());
    }
    let groups = group_global_search_duplicates(&results);
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].site_count, 2);
}

#[test]
fn unknown_author_cannot_bridge_conflicts_or_languages() {
    let results = [
        hit("x", ""),
        hit("a", "A B"),
        hit("b", "Ｃ"),
        hit("c", "ＡＢ"),
        hit("d", "AB"),
    ];
    let mut ctx = DedupRankContext::default();
    ctx.source_sites.insert("a".into(), "one.org#en".into());
    ctx.source_sites.insert("c".into(), "two.org#en".into());
    ctx.source_sites.insert("d".into(), "two.org#ja".into());
    let groups = group_and_rank_global_search(&results, &ctx);
    assert_eq!(groups.len(), 4);
    assert_eq!(groups[0].site_count, 2);
    assert_eq!(groups[0].items[1].source_id, "c");
    let mut translated = [hit("a", ""), hit("b", "")];
    translated[0].entries[0].title = "Star [English]".into();
    translated[1].entries[0].title = "Star 【日文】".into();
    assert_eq!(group_global_search_duplicates(&translated).len(), 2);
}

#[test]
fn page_measurements_and_history_count_but_sample_book_metadata_does_not() {
    let results = [hit("a", ""), hit("b", "")];
    let mut ctx = DedupRankContext::default();
    let sample = json!({"ok":true,"status":"readable","width":400,"height":1600,"first_page_ms":2500,"pages_ok":1});
    ctx.probe_results.insert("a".into(), sample.clone());
    ctx.probe_results.insert("b".into(), sample);
    let initial = group_and_rank_global_search(&results, &ctx);
    let probe = ctx.probe_results.get_mut("b").unwrap();
    probe["chapter_count"] = json!(9000);
    probe["latest_at"] = json!(9999999999_u64);
    assert_eq!(group_and_rank_global_search(&results, &ctx), initial);
    for (field, value) in [("width", 1200), ("first_page_ms", 110), ("pages_ok", 3)] {
        let mut improved = ctx.clone();
        improved.probe_results.get_mut("b").unwrap()[field] = json!(value);
        assert_eq!(
            group_and_rank_global_search(&results, &improved)[0].best_source_id,
            "b"
        );
    }
    ctx.source_telemetry.insert(
        "b".into(),
        SourceTelemetry {
            total_requests: 50,
            success_count: 49,
            ..Default::default()
        },
    );
    assert_eq!(
        group_and_rank_global_search(&results, &ctx)[0].best_source_id,
        "b"
    );
}
