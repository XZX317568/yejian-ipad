use super::*;
use serde_json::json;

fn fixture() -> Value {
    json!({
        "date": 1700000000,
        "history":[
            {"sourceId":"En.A","mangaId":"x","chapterId":"c","dateRead":1700000000.125,"completed":false,"progress":3,"total":7},
            {"sourceId":"en.a","mangaId":"x","chapterId":"c","dateRead":1700000001,"completed":true,"progress":-1,"total":0},
            {"sourceId":"En.A","mangaId":"y","chapterId":"c","dateRead":1700000002,"completed":false,"progress":1}
        ],
        "library":[{"sourceId":"En.A","mangaId":"x","categories":["科幻","日常","科幻"],"dateAdded":1600000000}],
        "chapters":[
            {"sourceId":"En.A","mangaId":"x","id":"c","title":"开篇","volume":2.0,"chapter":1.5},
            {"sourceId":"En.A","mangaId":"x","id":"d","volume":3,"chapter":1.5}
        ],
        "manga":[
            {"sourceId":"en.a","id":"x","title":"other"},
            {"sourceId":"En.A","id":"x","title":"X","author":"Pat","artist":"Pat","viewer":2},
            {"sourceId":"En.A","id":"y","title":"Y"}
        ],
        "settings":{"script":"omit-me"},"sources":[{"config":"omit-me"}],
        "trackItems":[{"title":"omit-me"}],"sourceLists":["omit-me"]
    })
}

fn decode(row: &Value) -> Result<Vec<Entry>> {
    parse(&serde_json::to_vec(row)?)
}

#[test]
fn exact_join_and_history_without_metadata() -> Result<()> {
    let books = decode(&fixture())?;
    assert_eq!(books.len(), 3);
    assert!(!format!("{books:?}").contains("omit-me"));
    let find = |source: &str, key: &str| {
        books
            .iter()
            .find(|b| b.source_id == source && b.key == key)
            .unwrap()
    };
    let book = find("En.A", "x");
    assert_eq!(book.source, "En.A");
    assert!(book.favorite && book.viewer.is_empty());
    assert_eq!(book.categories, ["科幻", "日常"]);
    assert_eq!(book.authors, ["Pat"]);
    assert_eq!(book.updated_ms, 1700000000125);
    let c = book.chapters.iter().find(|c| c.key == "c").unwrap();
    assert_eq!(
        (c.number, c.volume, c.page, c.total),
        (Some(1.5), Some(2.0), 2, 7)
    );
    assert!(c.visited && !c.read);
    let d = book.chapters.iter().find(|c| c.key == "d").unwrap();
    assert!(!d.visited && !d.read && d.volume == Some(3.0));
    let other = find("en.a", "x");
    assert!(!other.favorite && other.chapters[0].read && !other.chapters[0].visited);
    let first = &find("En.A", "y").chapters[0];
    assert!(first.visited && !first.read && first.number.is_none());
    assert_eq!((first.page, first.total), (0, 0));
    Ok(())
}

#[test]
fn last_page_is_not_a_completion_flag() -> Result<()> {
    let mut data = fixture();
    data["history"][0]["progress"] = json!(7);
    data["history"][1]["progress"] = Value::Null;
    let books = decode(&data)?;
    let c = &books.iter().find(|b| b.title == "X").unwrap().chapters[0];
    assert!(!c.read && c.page == 6);
    Ok(())
}

#[test]
fn bad_records_are_not_coerced() {
    for (field, v) in [
        ("total", json!(2)),
        ("total", json!(32768)),
        ("progress", json!(-2)),
        ("progress", json!(0)),
        ("progress", json!(1.5)),
        ("progress", json!("2")),
        ("dateRead", json!(1700000000000_i64)),
        ("completed", json!(1)),
        ("chapterId", json!(" ")),
        ("sourceId", json!("aidoku:En.A")),
        ("mangaId", json!("orphan")),
    ] {
        let mut data = fixture();
        data["history"][0][field] = v;
        assert!(decode(&data).is_err(), "{field}");
    }
    for key in ["history", "manga", "library", "chapters"] {
        let mut data = fixture();
        let rows = data[key].as_array_mut().unwrap();
        rows.push(rows[0].clone());
        assert!(decode(&data).is_err(), "{key}");
    }
    let mut data = fixture();
    data["library"][0]["categories"] = json!(vec!["x"; 257]);
    assert!(decode(&data).is_err());
}

#[test]
fn malformed_ignored_json_is_rejected_too() {
    for extra in [
        r#"{"x":1,"\u0078":2}"#.into(),
        format!("{}0{}", "[".repeat(32), "]".repeat(32)),
    ] {
        let bad = format!(
            r#"{{"settings":{},"manga":[{{"id":"a","title":"b","sourceId":"a"}}]}}"#,
            extra
        );
        assert!(parse(bad.as_bytes()).is_err());
    }
    assert!(parse(br#"{"manga":[],"manga":[{"id":"x","sourceId":"a","title":"x"}]}"#).is_err());
}

fn binary(objects: &[&[u8]]) -> Vec<u8> {
    let mut result = b"bplist00".to_vec();
    let mut offsets = vec![];
    for obj in objects {
        offsets.extend(u16::try_from(result.len()).unwrap().to_be_bytes());
        result.extend_from_slice(obj);
    }
    let table = result.len() as u64;
    result.extend(offsets);
    result.extend([0, 0, 0, 0, 0, 0, 2, 1]);
    result.extend((objects.len() as u64).to_be_bytes());
    result.extend(0u64.to_be_bytes());
    result.extend(table.to_be_bytes());
    result
}

fn with_settings(extra: &[&[u8]]) -> Vec<u8> {
    let mut objects: Vec<&[u8]> = vec![
        b"\xd2\x01\x02\x03\x0a",
        b"Umanga",
        b"Xsettings",
        b"\xa1\x04",
        b"\xd3\x05\x06\x07\x08\x09\x08",
        b"XsourceId",
        b"Rid",
        b"Utitle",
        b"QA",
        b"Qx",
    ];
    objects.extend_from_slice(extra);
    binary(&objects)
}

#[test]
fn bounded_plist_graph_even_outside_projection() {
    assert!(parse(&with_settings(&[b"\x42\xff\xfe"])).is_ok());
    for objects in [
        vec![&b"\xa1\x0a"[..]],
        vec![b"\xa1\xff"],
        vec![b"\xa1\x00"],
        vec![b"\xa2\x03\x03"],
        vec![b"\xd2\x08\x0b\x08\x09", b"QA"],
        vec![b"\x61\xd8\x00"],
        vec![b"\x51\xff"],
        vec![b"\x4f\x13\xff\xff\xff\xff\xff\xff\xff\xff"],
        vec![b"\x23\x7f\xf0\x00\x00\x00\x00\x00\x00"],
        vec![b"\x80\x01"],
    ] {
        assert!(parse(&with_settings(&objects)).is_err());
    }
    let data = with_settings(&[b"\x08"]);
    for i in 0..data.len() {
        assert!(parse(&data[..i]).is_err());
    }
    let table = data.len() - 32 - 22;
    for (pos, byte) in [
        (table + 1, 0),
        (table + 3, 8),
        (data.len() - 25, 0),
        (data.len() - 24, 255),
        (data.len() - 16, 255),
        (data.len() - 8, 255),
    ] {
        let mut bad = data.clone();
        bad[pos] = byte;
        assert!(parse(&bad).is_err());
    }
    let mut chain: Vec<_> = (11..40).map(|i| vec![0xa1, i]).collect();
    chain.push(vec![0x08]);
    let refs: Vec<_> = chain.iter().map(Vec::as_slice).collect();
    assert!(parse(&with_settings(&refs)).is_err());
}

#[test]
fn shared_text_is_charged_per_reference() {
    let mut refs = vec![0xaf, 0x10, 128];
    refs.resize(131, 11);
    let mut text = vec![0x5f, 0x11, 0x40, 0x00];
    text.resize(16388, b'a');
    let data = with_settings(&[&refs, &text]);
    assert!(
        parse(&data)
            .unwrap_err()
            .to_string()
            .contains("expansion limit")
    );
}

#[test]
fn no_lossy_or_active_identifiers() {
    for key in [
        "javascript:alert(1)",
        "file:///tmp/a",
        "/reader?key=private",
        "/reader?id=1&id=2",
        "https://user@example.org/book",
        "c#other",
    ] {
        let mut data = fixture();
        data["history"][0]["chapterId"] = json!(key);
        assert!(decode(&data).is_err());
    }
}

#[test]
fn legacy_missing_page_preserves_visit_not_an_invented_total() -> Result<()> {
    let rows = decode(&json!({
        "manga":[{"sourceId":"s","id":"a","title":"A"}],
        "library":[{"sourceId":"s","mangaId":"a","lastOpened":-62135769600_i64}],
        "history":[{"sourceId":"s","mangaId":"a","chapterId":"/reader?cid=7",
            "completed":false,"dateRead":120.75}]
    }))?;
    let c = &rows[0].chapters[0];
    assert!(c.visited && !c.read);
    assert_eq!((c.page, c.total, c.updated_ms), (0, 0, 120750));
    Ok(())
}

// Synthetic plistlib.FMT_BINARY fixture (Python 3.12): dates, shared keys,
// extended length, non-BMP UTF-16, negative integer, and opaque source data.
#[test]
fn python_binary_fixture() -> Result<()> {
    let bytes: &[u8] = &[
        98, 112, 108, 105, 115, 116, 48, 48, 214, 1, 2, 3, 4, 5, 6, 7, 19, 20, 34, 39, 43, 88, 99,
        104, 97, 112, 116, 101, 114, 115, 84, 100, 97, 116, 101, 87, 104, 105, 115, 116, 111, 114,
        121, 87, 108, 105, 98, 114, 97, 114, 121, 85, 109, 97, 110, 103, 97, 87, 115, 111, 117,
        114, 99, 101, 115, 161, 8, 213, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 87, 99, 104, 97,
        112, 116, 101, 114, 82, 105, 100, 87, 109, 97, 110, 103, 97, 73, 100, 88, 115, 111, 117,
        114, 99, 101, 73, 100, 86, 118, 111, 108, 117, 109, 101, 35, 63, 248, 0, 0, 0, 0, 0, 0, 81,
        99, 81, 120, 84, 69, 110, 46, 65, 35, 64, 0, 0, 0, 0, 0, 0, 0, 51, 65, 197, 130, 20, 64,
        16, 0, 0, 162, 21, 30, 215, 22, 23, 24, 11, 25, 12, 26, 15, 27, 19, 16, 28, 17, 29, 89, 99,
        104, 97, 112, 116, 101, 114, 73, 100, 89, 99, 111, 109, 112, 108, 101, 116, 101, 100, 88,
        100, 97, 116, 101, 82, 101, 97, 100, 88, 112, 114, 111, 103, 114, 101, 115, 115, 85, 116,
        111, 116, 97, 108, 8, 16, 3, 16, 7, 214, 22, 23, 24, 11, 25, 12, 31, 32, 19, 16, 33, 17,
        81, 100, 9, 19, 255, 255, 255, 255, 255, 255, 255, 255, 161, 35, 211, 36, 11, 12, 37, 16,
        17, 90, 99, 97, 116, 101, 103, 111, 114, 105, 101, 115, 161, 38, 98, 101, 54, 133, 207,
        161, 40, 211, 10, 12, 41, 16, 17, 42, 85, 116, 105, 116, 108, 101, 100, 111, 43, 117, 59,
        216, 60, 223, 25, 161, 44, 209, 45, 46, 86, 99, 111, 110, 102, 105, 103, 79, 16, 18, 0, 1,
        2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 0, 8, 0, 21, 0, 30, 0, 35, 0, 43,
        0, 51, 0, 57, 0, 65, 0, 67, 0, 78, 0, 86, 0, 89, 0, 97, 0, 106, 0, 113, 0, 122, 0, 124, 0,
        126, 0, 131, 0, 140, 0, 149, 0, 152, 0, 167, 0, 177, 0, 187, 0, 196, 0, 205, 0, 211, 0,
        212, 0, 214, 0, 216, 0, 229, 0, 231, 0, 232, 0, 241, 0, 243, 0, 250, 1, 5, 1, 7, 1, 12, 1,
        14, 1, 21, 1, 27, 1, 36, 1, 38, 1, 41, 1, 48, 0, 0, 0, 0, 0, 0, 2, 1, 0, 0, 0, 0, 0, 0, 0,
        47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 69,
    ];
    let books = parse(bytes)?;
    let b = &books[0];
    assert!(b.favorite && b.source == "En.A" && b.title == "漫画🌙");
    assert_eq!(b.categories, ["收藏"]);
    let c = b.chapters.iter().find(|c| c.key == "c").unwrap();
    assert_eq!((c.page, c.total, c.updated_ms), (2, 7, 1700000000125));
    assert!(c.visited && !c.read);
    assert_eq!((c.number, c.volume), (Some(1.5), Some(2.0)));
    assert!(
        b.chapters
            .iter()
            .any(|c| c.key == "d" && c.read && !c.visited)
    );
    Ok(())
}
