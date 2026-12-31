//! Two pages with the same URL. The request must carry the side, the
//! processor must crop the matching half, and the cover has a separate export.
use pollster::block_on;
use std::path::PathBuf;
use yejian_sources::{Chapter, EngineOptions, Manga, PageContent, SourceEngine, SourceManifest};

const URL: &str = "http://127.0.0.1:12345/spread?private-input";

fn block(data: &[u8]) -> String {
    let mut b = ((data.len() + 8) as u32).to_le_bytes().to_vec();
    b.extend([0; 4]);
    b.extend(data);
    b.iter().map(|v| format!("\\{v:02x}")).collect()
}

fn book(key: &str) -> Manga {
    Manga {
        key: key.into(),
        title: "夜航".into(),
        viewer: yejian_sources::Viewer::LeftToRight,
        chapters: Some(vec![Chapter {
            key: "1".into(),
            title: Some(key.into()),
            chapter_number: Some(1.0),
            ..Default::default()
        }]),
        ..Default::default()
    }
}

fn module() -> Vec<u8> {
    let mut search = vec![1];
    search.extend(book("A").to_postcard_bytes());
    search.push(0);
    let mut result = vec![2];
    for side in b"LR" {
        result.extend([0, URL.len() as u8]);
        result.extend(URL.as_bytes());
        result.extend([1, 1, 12]);
        result.extend(b"private-side");
        result.extend([1, *side, 0, 0, 0]);
    }
    let source = format!(
        r#"(module
      (import "std" "buffer_len" (func $len (param i32) (result i32)))
      (import "std" "read_buffer" (func $read (param i32 i32 i32) (result i32)))
      (import "net" "init" (func $init (param i32) (result i32)))
      (import "net" "set_url" (func $url (param i32 i32 i32) (result i32)))
      (import "net" "set_header" (func $header (param i32 i32 i32 i32 i32) (result i32)))
      (import "net" "set_body" (func $body (param i32 i32 i32) (result i32)))
      (import "net" "set_timeout" (func $timeout (param i32 f64) (result i32)))
      (import "canvas" "new_context" (func $ctx (param f32 f32) (result i32)))
      (import "canvas" "copy_image" (func $copy
        (param i32 i32 f32 f32 f32 f32 f32 f32 f32 f32) (result i32)))
      (import "canvas" "get_image" (func $image (param i32) (result i32)))
      (memory (export "memory") 2)
      (data (i32.const 0) "{search}")
      (data (i32.const 512) "{a}")
      (data (i32.const 1024) "{b}")
      (data (i32.const 1536) "{pages}")
      (data (i32.const 2048) "X-Side")
      (data (i32.const 2100) "C")
      (data (i32.const 2200) "\09\00\00\00\00\00\00\00\00")
      (func (export "get_search_manga_list") (param i32 i32 i32) (result i32) (i32.const 0))
      (func (export "get_manga_list") (param i32 i32) (result i32) (i32.const 0))
      (func $load (param $d i32) (result i32)
        (if (call $read (local.get $d) (i32.const 4096) (call $len (local.get $d))) (then unreachable))
        (i32.add (i32.const 4095) (call $len (local.get $d))))
      (func (export "get_manga_update") (param $m i32) (param i32 i32) (result i32)
        (drop (call $load (local.get $m)))
        (select (i32.const 512) (i32.const 1024) (i32.eq (i32.load8_u (i32.const 4097)) (i32.const 65))))
      (func (export "get_page_list") (param $m i32) (param $ch i32) (result i32)
        (local $owner i32)
        (drop (call $load (local.get $m)))
        (local.set $owner (i32.load8_u (i32.const 4097)))
        (drop (call $load (local.get $ch)))
        ;; title of a cached chapter must match the manga key; missing cache is OK.
        (if (i32.load8_u (i32.const 4098)) (then
          (if (i32.ne (local.get $owner) (i32.load8_u (i32.const 4100))) (then unreachable))))
        (i32.const 1536))
      (func $result (param $ref i32) (result i32)
        (if (i32.gt_u (local.get $ref) (i32.const 63)) (then unreachable))
        (i32.store8 (i32.const 2208) (i32.shl (local.get $ref) (i32.const 1)))
        (i32.const 2200))
      (func (export "get_image_request") (param $u i32) (param $c i32) (result i32)
        (local $r i32) (local $side i32)
        (local.set $r (call $init (i32.const 1)))
        (drop (call $load (local.get $u)))
        (drop (call $url (local.get $r) (i32.const 4097) (i32.load8_u (i32.const 4096))))
        (drop (call $timeout (local.get $r) (f64.const 7.5)))
        (local.set $side (i32.const 2100))
        (if (i32.ge_s (local.get $c) (i32.const 0)) (then (local.set $side (call $load (local.get $c)))))
        (drop (call $header (local.get $r) (i32.const 2048) (i32.const 6) (local.get $side) (i32.const 1)))
        (drop (call $body (local.get $r) (local.get $side) (i32.const 1)))
        (call $result (local.get $r)))
      (func $input (param $d i32) (result i32)
        (local $p i32)
        (local.set $p (call $load (local.get $d)))
        ;; HTTP 201, at least one response header, last request header is X-Side.
        (if (i32.ne (i32.load8_u (i32.const 4096)) (i32.const 201)) (then unreachable))
        (if (i32.eqz (i32.load8_u (i32.const 4098))) (then unreachable))
        (i32.shr_u (i32.load8_u (local.get $p)) (i32.const 1)))
      (func (export "process_cover_image") (param $d i32) (result i32)
        (call $result (call $input (local.get $d))))
      (func (export "process_page_image") (param $d i32) (param $c i32) (result i32)
        (local $img i32) (local $canvas i32) (local $side i32)
        (local.set $side (i32.load8_u (call $load (local.get $c))))
        (local.set $img (call $input (local.get $d)))
        (if (i32.ne (local.get $side)
            (i32.load8_u (i32.add (i32.const 4094) (call $len (local.get $d))))) (then unreachable))
        (local.set $canvas (call $ctx (f32.const 400) (f32.const 600)))
        (if (call $copy (local.get $canvas) (local.get $img)
            (select (f32.const 400) (f32.const 0) (i32.eq (local.get $side) (i32.const 82)))
            (f32.const 0) (f32.const 400) (f32.const 600)
            (f32.const 0) (f32.const 0) (f32.const 400) (f32.const 600)) (then unreachable))
        (call $result (call $image (local.get $canvas))))
    )"#,
        search = block(&search),
        a = block(&book("A").to_postcard_bytes()),
        b = block(&book("B").to_postcard_bytes()),
        pages = block(&result)
    );
    wat::parse_str(source).unwrap()
}

#[test]
fn shared_chapter_key_is_scoped_and_guest_receives_context() {
    let manifest = SourceManifest {
        id: "local.prism".into(),
        name: "夜航".into(),
        version: 1,
        alt_names: vec![],
        languages: vec!["zh".into()],
        urls: vec![],
        content_rating: 0,
        listings: vec![],
        allows_base_url_select: false,
        hides_filters_while_searching: false,
    };
    let e = SourceEngine::load_wasm(manifest, module(), EngineOptions::default()).unwrap();
    for id in ["A", "B"] {
        assert_eq!(
            block_on(e.chapters(id)).unwrap()[0].title.as_deref(),
            Some(id)
        );
    }
    for id in ["A", "B"] {
        let pages = block_on(e.pages_for(id, "1")).unwrap();
        assert_eq!(pages.len(), 2);
        for (i, p) in pages.iter().enumerate() {
            let PageContent::Url { url, context } = &p.content else {
                panic!()
            };
            let req = block_on(e.image_request(url, context.clone()))
                .unwrap()
                .unwrap();
            assert_eq!(req.url, URL);
            assert_eq!(req.body, Some(vec![b"LR"[i]]));
        }
    }
    assert_eq!(block_on(e.pages("1")).unwrap().len(), 2);
    assert!(block_on(e.pages("unknown")).is_err());
}

#[test]
#[ignore = "emit synthetic module for scripts/prism-flow.mjs"]
fn build_prism_fixture() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target");
    std::fs::write(dir.join("prism-fixture.wasm"), module()).unwrap();
}
