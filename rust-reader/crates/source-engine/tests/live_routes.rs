//! Optional, isolated live checks for an existing loopback HTTP proxy and one
//! public community package. Run explicitly; no sources are installed globally.
use serde_json::Value;
use yejian_sources::network::{NetworkConfig, ProxyProfile};
use yejian_sources::unified::{SourceDiagnosis, UnifiedSourceHub};

fn report(row: &Value) {
    for trial in row["attempts"].as_array().unwrap() {
        println!("requested={} actual={} ok={} stage={} error={} first_ms={} total_ms={} pages={} dimensions={}x{}",
            trial["requested_route"], trial["route_used"], trial["ok"], trial["stage"], trial["error_kind"],
            trial["first_page_ms"], trial["latency_ms"], trial["pages_ok"], trial["width"], trial["height"]);
    }
}

#[test]
#[ignore = "two live reads of the same public comic; set YEJIAN_TEST_PROXY_PORT to your loopback HTTP proxy"]
fn compare_public_routes() {
    let port: u16 = std::env::var("YEJIAN_TEST_PROXY_PORT").expect("supply loopback port").parse().unwrap();
    assert_ne!(port,0);
    let root=tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let hub=UnifiedSourceHub::open(root.path()).unwrap();
    let info=hub.import_js_source(include_str!("../../../web-ui/sources/xkcd.js"),None).unwrap();
    let proxy:ProxyProfile=serde_json::from_value(serde_json::json!({"id":"local-test","name":"local test","url":format!("http://127.0.0.1:{port}")})).unwrap();
    hub.update_network_config(NetworkConfig{proxies:vec![proxy],default_proxy_id:Some("local-test".into()),..Default::default()}).unwrap();
    let rows=hub.check_sources(Some(&info.id),Some("#353"),false).unwrap();
    let row=&rows[0];
    report(row);
    let attempts=row["attempts"].as_array().unwrap();
    assert_eq!(attempts.len(),2);
    for (a,route) in attempts.iter().zip(["direct","proxy:local-test"]) {
        assert_eq!(a["route_used"],route);
        assert_eq!(a["ok"],true,"{route} failed");
        assert_eq!(a["pages_ok"],1);
        assert_eq!(a["width"],518);
        assert_eq!(a["height"],588);
    }
    let fastest=attempts.iter().min_by_key(|r| r["latency_ms"].as_u64()).unwrap();
    assert_eq!(row["route_used"],fastest["route_used"]);
    assert_eq!(row["route_used"],hub.build_dedup_rank_context().probe_results[&info.id]["route_used"]);
    let route=yejian_sources::network::resolve_route_plan(Some(&info.id), &url::Url::parse("https://xkcd.com/353/").unwrap());
    let actual=match route {yejian_sources::network::RoutePlan::Direct => "direct".to_string(),yejian_sources::network::RoutePlan::Proxy(p) => format!("proxy:{}",p.id),_=>panic!("no learned route")};
    println!("selected={} next_route={actual}",row["route_used"]);
    assert_eq!(row["route_used"],actual);
    // Confirm a normal (non-benchmark) read actually dispatches and decodes
    // through the selected route, including the separate image host.
    let id=&info.id;
    let hits=hub.browse(id,Some("#353"),None,Value::Null,1).unwrap();
    let book=hits.entries.iter().find(|m| m.key=="/353/").expect("strip");
    let chapter=hub.get_chapters(id,&book.key).unwrap().remove(0);
    let page=hub.get_pages(id,&book.key,&chapter.key).unwrap().remove(0);
    let (bytes,_)=hub.fetch_image(id,page.url.as_deref().unwrap(),&page.headers).unwrap();
    let img=image::load_from_memory(&bytes).unwrap();
    let record=&yejian_sources::network::get_all_source_telemetry()[id];
    assert_eq!(record.last_route_used.as_deref(),Some(actual.as_str()));
    assert_eq!((img.width(),img.height()),(518,588));
    println!("reader actual={} decoded={}x{} requests={}",actual,img.width(),img.height(),record.total_requests);
}

#[test]
#[ignore = "one public, free publisher source via the community Aidoku index"]
fn community_public_reader() {
    let root=tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let hub=UnifiedSourceHub::open(root.path()).unwrap();
    let index=hub.add_aidoku_repo("https://aidoku-community.github.io/sources/index.min.json").unwrap_or_else(|e| panic!("index: {}",SourceDiagnosis::from_anyhow(&e).kind));
    let id=std::env::var("YEJIAN_TEST_COMMUNITY_ID").unwrap_or_else(|_| "multi.webtoon".into());
    assert!(matches!(id.as_str(),"multi.webtoon"|"ja.comicdays"|"ja.comicaction"));
    let ext=index.sources.iter().find(|s| s.id==id).unwrap();
    assert!(ext.download_url.starts_with("https://aidoku-community.github.io/sources/"));
    let info=hub.install_aidoku_from_url(&ext.download_url).unwrap_or_else(|e|panic!("package: {}",SourceDiagnosis::from_anyhow(&e).kind));
    assert_eq!(info.id,format!("aidoku:{id}"));
    println!("catalog={} adapter={id} v{}",index.sources.len(),ext.version);
    let rows=hub.check_sources(Some(&info.id), (id=="multi.webtoon").then_some("Space Boy"),false).unwrap();
    let row=&rows[0];
    report(row);
    assert!(row["ok"]==true && row["pages_ok"].as_u64().unwrap_or(0)>0,"community source did not produce readable sample");
    assert_eq!(row["route_used"],"direct");
}
