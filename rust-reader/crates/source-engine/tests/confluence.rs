//! Exercise the actual WASM imports via two archives, not a settings-store mock.
use serde_json::{Value, json};
use std::io::{Cursor, Write};
use tempfile::tempdir;
use yejian_sources::{Manga, unified::UnifiedSourceHub};

fn page(title: &str) -> String {
    let mut payload = vec![1];
    payload.extend(
        Manga {
            key: "1".into(),
            title: title.into(),
            ..Default::default()
        }
        .to_postcard_bytes(),
    );
    payload.push(0);
    let mut data = ((payload.len() + 8) as u32).to_le_bytes().to_vec();
    data.extend([0; 4]);
    data.extend(payload);
    data.iter().map(|v| format!("\\{v:02x}")).collect()
}

fn package(id: &str, default: bool) -> Vec<u8> {
    let wasm = wat::parse_str(format!(
        r#"(module
      (import "defaults" "get" (func $get (param i32 i32) (result i32)))
      (import "std" "read_buffer" (func $read (param i32 i32 i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 0) "showLocked")
      (data (i32.const 128) "{}")
      (data (i32.const 512) "{}")
      (func (export "get_search_manga_list") (param i32 i32 i32) (result i32)
        (if (call $read (call $get (i32.const 0) (i32.const 10)) (i32.const 48) (i32.const 1))
          (then unreachable))
        (select (i32.const 128) (i32.const 512) (i32.load8_u (i32.const 48)))))"#,
        page("全目录"),
        page("可读章节")
    ))
    .unwrap();
    let source = json!({"info":{"id":id,"name":id,"version":1,"languages":["en","zh"],"url":"https://example.invalid"}});
    let settings = json!([{"type":"group","title":"SETTINGS","items":[
        {"type":"switch","key":"showLocked","title":"显示锁定章节","default":default},
        {"type":"select","key":"imgQuality","title":"Image Quality","default":"high","values":["low","high"],"titles":["Low","High"]},
        {"type":"text","key":"server","title":"Endpoint"},
        {"type":"switch","key":"unrelated","title":"Not presentation","default":true}
    ]}]);
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (name, bytes) in [
        ("source.json", source.to_string().into_bytes()),
        ("settings.json", settings.to_string().into_bytes()),
        ("main.wasm", wasm),
    ] {
        zip.start_file(
            format!("Payload/{name}"),
            zip::write::SimpleFileOptions::default(),
        )
        .unwrap();
        zip.write_all(&bytes).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

fn read(hub: &UnifiedSourceHub, id: &str) -> String {
    hub.browse(id, Some("demo"), None, Value::Null, 1)
        .unwrap()
        .entries[0]
        .title
        .clone()
}

#[test]
fn simultaneous_sources_keep_their_own_default() {
    let root = tempdir().unwrap();
    let hub = UnifiedSourceHub::open(root.path()).unwrap();
    let a = hub
        .install_aidoku_bytes(&package("test.sun", true))
        .unwrap();
    let b = hub
        .install_aidoku_bytes(&package("test.moon", false))
        .unwrap();
    let both = [read(&hub, &a.id), read(&hub, &b.id)];
    println!("showLocked=true/false produced {both:?}");
    assert_eq!(both, ["全目录", "可读章节"]);
}

#[test]
fn persisted_overrides_are_scoped_validated_and_refresh_the_engine() {
    use yejian_sources::unified::hub::ReadingOptionsError::{Changed, Invalid};
    let dir = tempdir().unwrap();
    let separate = tempdir().unwrap();
    let id = "aidoku:test.series";
    let demo = package("test.series", true);
    let other = UnifiedSourceHub::open(separate.path()).unwrap();
    other.install_aidoku_bytes(&demo).unwrap();
    let hub = UnifiedSourceHub::open(dir.path()).unwrap();
    hub.install_aidoku_bytes(&demo).unwrap();
    let schema = hub.reading_options(id).unwrap();
    assert_eq!(schema["fields"].as_array().unwrap().len(), 3);
    assert_eq!(read(&hub, id), "全目录");
    let selection = json!({"languages":["zh"],"showLocked":false,"imgQuality":"low"});
    for (key, invalid) in [
        ("languages", json!([])),
        ("languages", json!(["en", "en"])),
        ("languages", json!(["fr"])),
        ("imgQuality", json!("invented")),
        ("showLocked", json!(1)),
        ("server", json!("none")),
        ("unrelated", json!(false)),
    ] {
        let mut bad = selection.clone();
        bad[key] = invalid;
        assert_eq!(
            hub.save_reading_options(id, 1, 0, serde_json::from_value(bad).unwrap()),
            Err(Invalid)
        );
    }
    let saved = hub
        .save_reading_options(id, 1, 0, serde_json::from_value(selection).unwrap())
        .unwrap();
    assert_eq!(saved["revision"], 1);
    assert_eq!(
        hub.save_reading_options(id, 1, 0, Default::default()),
        Err(Changed)
    );
    assert_eq!(
        hub.save_reading_options(id, 2, 1, Default::default()),
        Err(Changed)
    );
    assert_eq!(read(&hub, id), "可读章节");
    assert_eq!(read(&other, id), "全目录");
    drop(hub);
    let cold = UnifiedSourceHub::open(dir.path()).unwrap();
    assert_eq!(cold.reading_options(id).unwrap(), saved);
    assert_eq!(read(&cold, id), "可读章节");
    cold.save_reading_options(id, 1, 1, Default::default())
        .unwrap();
    assert_eq!(read(&cold, id), "全目录");
}

#[test]
#[ignore = "export browser fixture to target"]
fn export_aix() {
    let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/confluence");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("demo.aix"), package("test.confluence", true)).unwrap();
}
