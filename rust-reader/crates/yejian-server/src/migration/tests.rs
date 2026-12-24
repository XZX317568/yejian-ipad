use super::*;
use flate2::{Compression, write::GzEncoder};
use std::io::{Cursor, Write};
use zip::{ZipWriter, write::SimpleFileOptions};

fn var(mut n: u64) -> Vec<u8> {
    let mut bytes = vec![];
    while n >= 128 { bytes.push(n as u8 | 128); n >>= 7; }
    bytes.push(n as u8);
    bytes
}
fn field(k:u64, data:&[u8]) -> Vec<u8> {
    [var((k<<3)|2),var(data.len() as u64),data.to_vec()].concat()
}
fn num(k:u64, n:u64)->Vec<u8>{ [var(k<<3),var(n)].concat() }

fn komikku_file() -> Bytes {
    let chapter = [field(1,b"/c/3"), field(2,b"Third"),num(5,1),num(6,2),var(9*8+5),3_f32.to_le_bytes().to_vec(),num(11,1700000000)].concat();
    let entry = [num(1,88), field(2,b"/book/sky"),field(3,b"Sky"),field(5,b"Lin"),field(16,&chapter),num(17,1),num(100,1)].concat();
    let cat = [field(1,b"Stars"),num(2,1)].concat();
    let source = [field(1,b"Sky Books"),num(2,88)].concat();
    let input=[field(1,&entry),field(2,&cat),field(101,&source)].concat();
    let mut gzip=GzEncoder::new(Vec::new(),Compression::fast());
    gzip.write_all(&input).unwrap();
    gzip.finish().unwrap().into()
}
fn venera_file() -> Bytes {
    let tmp = tempfile::tempdir().unwrap();
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    for (name,sql) in [
        ("local_favorite.db", "CREATE TABLE folder_order(folder_name TEXT PRIMARY KEY,order_value INT);
        CREATE TABLE Shelf(id TEXT, name TEXT, author TEXT, type INT, tags TEXT, cover_path TEXT, time TEXT, display_order INT);
        INSERT INTO folder_order VALUES('Shelf',0);
        INSERT INTO Shelf VALUES('42','Sky','Lin',55,'','','2025-01-01 00:00:00',1);"),
        ("history.db", "CREATE TABLE history(id TEXT PRIMARY KEY, title TEXT, subtitle TEXT, cover TEXT, time INT, type INT, ep INT, page INT, readEpisode TEXT, max_page INT, chapter_group INT);
        INSERT INTO history VALUES('42','Sky','','',1750000000123,55,3,8,'1,2,',11,NULL);")
    ] {
        let path=tmp.path().join(name);
        rusqlite::Connection::open(&path).unwrap().execute_batch(sql).unwrap();
        zip.start_file(name,SimpleFileOptions::default()).unwrap();
        zip.write_all(&std::fs::read(path).unwrap()).unwrap();
    }
    zip.finish().unwrap().into_inner().into()
}

#[test]
fn preview_counts_and_public_hints_are_not_bindings() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path();
    let importer = Importer::default();
    let book = |id, key: &[u8], cover: &[u8], flags| {
        field(
            1,
            &[
                num(1, id),
                field(2, key),
                field(3, key),
                field(9, cover),
                num(103, flags),
            ]
            .concat(),
        )
    };
    let index = b"https://raw.githubusercontent.com/team/repo/main/index.min.json";
    let pref = [
        field(
            1,
            b"eu.kanade.tachiyomi.data.backup.models.IntPreferenceValue",
        ),
        field(2, &num(1, 1)),
    ]
    .concat();
    let raw = [
        book(1, b"a", b"https://example.org/cover.jpg", 0x82),
        book(1, b"b", b"https://example.org/cover.jpg?token=PRIVATE", 0),
        book(2, b"c", b"file:///PRIVATE.jpg", 6),
        field(
            104,
            &[field(1, b"pref_default_reading_mode_key"), field(2, &pref)].concat(),
        ),
        field(
            106,
            &[
                field(1, index),
                field(4, b"https://contact.org/index.json"),
                field(5, b"PRIVATE"),
            ]
            .concat(),
        ),
        field(106, &field(1, index)),
        field(
            106,
            &field(1, b"https://example.org/index.json?auth=PRIVATE"),
        ),
        field(106, &field(8, b"https://example.org/other.json")),
    ]
    .concat();
    let summary = importer.preview(path, raw.into()).unwrap();
    assert_eq!(summary["source_count"], 2);
    assert_eq!(summary["cover_count"], 1);
    assert_eq!(summary["viewer_count"], 1);
    assert_eq!(summary["viewer_hint"], "ltr");
    assert_eq!(
        summary["repo_hints"],
        json!([std::str::from_utf8(index).unwrap()])
    );
    assert!(!summary.to_string().contains("PRIVATE"));
    importer
        .commit(path, &[summary["id"].as_str().unwrap().into()])
        .unwrap();
    let shelf = store::list(path).unwrap();
    for work in shelf["works"].as_array().unwrap() {
        let first = work["title"] == "a";
        assert_eq!(work["viewer"], if first { "rtl" } else { "" });
        assert_eq!(
            work["cover"],
            if first {
                "https://example.org/cover.jpg"
            } else {
                ""
            }
        );
        assert!(work["binding"].is_null());
        let detail = store::get(path, work["id"].as_str().unwrap()).unwrap();
        assert_eq!(detail["work"]["cover"], work["cover"]);
        assert_eq!(detail["work"]["viewer"], work["viewer"]);
    }
    let bytes = std::fs::read(path.join("joined-shelf.sqlite3")).unwrap();
    assert!(!bytes.windows(7).any(|w| w == b"PRIVATE"));
    assert!(!bytes.windows(index.len()).any(|w| w == index));
}

#[test]
fn dual_preview_replay_reverse_order_and_resume() {
    for reverse in [false,true] {
        let root=tempfile::tempdir().unwrap();
        let path=root.path();
        let m=Importer::default();
        let k=m.preview(path,komikku_file()).unwrap();
        let v=m.preview(path,venera_file()).unwrap();
        assert_eq!(k["format"],"Komikku");
        assert_eq!(v["format"],"VeneraNext");
        assert!(std::fs::read_dir(path).unwrap().next().is_none());
        let mut ids = [k,v].map(|p| p["id"].as_str().unwrap().to_owned());
        if reverse {ids.reverse()}
        assert!(m.commit(path,&[ids[0].clone(),"expired".into()]).is_err());
        assert!(m.commit(path,&[ids[1].clone(),ids[1].clone()]).is_err());
        assert!(!path.join("joined-shelf.sqlite3").exists());
        let forecast=m.apply(path,&ids,true).unwrap();
        assert_eq!(forecast["existing"],0);
        assert_eq!(forecast["examples"],json!(["Sky"]));
        assert!(!path.join("joined-shelf.sqlite3").exists());
        assert_eq!(m.apply(path,&ids,true).unwrap(), forecast);
        let result=m.commit(path,&ids).unwrap();
        for field in ["total","merged","unchanged","imported"] { assert_eq!(result[field],forecast[field]); }
        assert_eq!(result["total"],1);
        assert_eq!(result["merged"],1);
        // A lost acknowledgement can be read back in either order. No subset,
        // repeated ticket or unrelated batch can stand in for this transaction.
        ids.reverse();
        assert_eq!(m.apply(path, &ids, true).unwrap(), json!({"committed": result}));
        assert_eq!(m.commit(path, &ids).unwrap(), result);
        assert!(m.apply(path, &ids[..1], true).is_err());
        assert!(m.apply(path, &[ids[0].clone(), ids[0].clone()], true).is_err());
        assert!(m.tickets.lock().previews.is_empty());
        let list=store::list(path).unwrap();
        let work=&list["works"][0];
        let id=work["id"].as_str().unwrap();
        assert_eq!(work["origins"].as_array().unwrap().len(),2);
        assert_eq!(work["categories"],json!(["Shelf","Stars"]));
        assert_eq!(work["favorite"],true);
        assert_eq!(work["bookmark_count"],1);
        assert_eq!(work["progress"]["page"],7);
        let continued=Chapter {key:"c3".into(),title:"Third".into(),number:Some(3.0),page:9,total:11,updated_ms:1760000000000,..Default::default()};
        store::progress(path,id,&continued,"js:sky","book42",false).unwrap();
        for file in [venera_file(),komikku_file()] {
            let info=m.preview(path,file).unwrap();
            let fresh = info["id"].as_str().unwrap().to_owned();
            assert!(m.apply(path, &[ids[0].clone(), fresh.clone()], true).is_err());
            let ids=[fresh];
            let before = store::get(path,id).unwrap();
            let planned = m.apply(path,&ids,true).unwrap();
            assert_eq!(planned["existing"],1);
            assert_eq!(store::get(path,id).unwrap(), before);
            let again=m.commit(path,&ids).unwrap();
            assert_eq!(again["unchanged"],planned["unchanged"]);
            assert_eq!(again["total"],1);
            assert_eq!(again["imported"],0);
        }
        let before_replay = store::get(path, id).unwrap();
        assert_eq!(m.apply(path, &ids, true).unwrap(), json!({"committed": result}));
        assert_eq!(m.commit(path, &ids).unwrap(), result);
        let detail=store::get(path,id).unwrap();
        assert_eq!(detail, before_replay);
        assert_eq!(detail["work"]["progress"]["page"],9);
        assert_eq!(detail["work"]["binding"]["source_id"],"js:sky");
        assert_eq!(detail["work"]["bookmark_count"],1);
    }
}

#[test]
fn bad_archive_empty_truncated_trailing_and_expired_do_not_write() {
    let root=tempfile::tempdir().unwrap();
    let m=Importer::default();
    let good=komikku_file();
    let mut extra=good.to_vec();extra.push(1);
    let v=venera_file();
    for bad in [Bytes::new(),good.slice(..good.len()-1),extra.into(),v.slice(..v.len()-1),Bytes::from_static(b"not a library")] {
        assert!(m.preview(root.path(),bad).is_err());
    }
    let valid=m.preview(root.path(),good.clone()).unwrap();
    assert_eq!(m.preview(root.path(),good).unwrap()["id"],valid["id"]);
    let id=valid["id"].as_str().unwrap().to_owned();
    m.tickets.lock().previews.get_mut(&id).unwrap().created-=PREVIEW_TTL;
    assert!(m.commit(root.path(),&[id]).is_err());
    m.expire();
    assert!(m.tickets.lock().previews.is_empty());
    assert!(std::fs::read_dir(root.path()).unwrap().next().is_none());
}

#[test]
fn failed_transaction_keeps_the_preview_and_publishes_no_receipt() -> Result<()> {
    let root = tempfile::tempdir()?;
    let path = root.path();
    let importer = Importer::default();
    let preview = importer.preview(path, komikku_file())?;
    let ids = [preview["id"].as_str().unwrap().to_owned()];
    assert_eq!(store::list(path)?["works"], json!([]));
    let db = rusqlite::Connection::open(path.join("joined-shelf.sqlite3"))?;
    db.execute_batch(
        "CREATE TRIGGER block_insert BEFORE INSERT ON works
         BEGIN SELECT RAISE(ABORT, 'fixture error'); END;",
    )?;
    assert!(importer.commit(path, &ids).is_err());
    assert!(importer.tickets.lock().receipts.is_empty());
    let plan = importer.apply(path, &ids, true)?;
    assert_eq!(plan["imported"], 1);
    assert!(plan.get("committed").is_none());
    assert_eq!(store::list(path)?["works"], json!([]));
    Ok(())
}

#[test]
fn receipt_expiry_or_restart_requires_reselection_without_reapplying() -> Result<()> {
    let root = tempfile::tempdir()?;
    let path = root.path();
    let importer = Importer::default();
    let file = komikku_file();
    let preview = importer.preview(path, file.clone())?;
    let ids = [preview["id"].as_str().unwrap().to_owned()];
    let result = importer.commit(path, &ids)?;
    assert_eq!(result["imported"], 1);
    let shelf = store::list(path)?;
    assert_eq!(importer.apply(path, &ids, true)?, json!({"committed": result}));
    assert!(Importer::default().apply(path, &ids, true).is_err());
    importer.tickets.lock().receipts[0].created -= PREVIEW_TTL;
    assert!(importer.apply(path, &ids, true).is_err());
    assert!(importer.commit(path, &ids).is_err());
    assert!(importer.tickets.lock().receipts.is_empty());
    let fresh = importer.preview(path, file)?;
    assert_ne!(fresh["id"], preview["id"]);
    let fresh_ids = [fresh["id"].as_str().unwrap().to_owned()];
    let plan = importer.apply(path, &fresh_ids, true)?;
    assert_eq!(plan["unchanged"], 1);
    assert!(plan.get("committed").is_none());
    assert_eq!(importer.commit(path, &fresh_ids)?["unchanged"], 1);
    assert_eq!(store::list(path)?, shelf);
    Ok(())
}

#[test]
fn large_komikku_forecast_spills_past_sqlite_cache() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let chapters = (1..=100)
        .map(|n| Chapter { key: format!("/c/{n}"), number: Some(f64::from(n)), ..Default::default() })
        .collect::<Vec<_>>();
    let books = (0..200)
        .map(|n| Entry {
            key: format!("/shelf/{n}"),
            title: format!("Book {n}"),
            source_id: "42".into(),
            chapters: chapters.clone(),
            ..Default::default()
        })
        .collect::<Vec<_>>();
    let batch = [("Komikku", books.as_slice())];
    assert_eq!(store::overview(dir.path())?, json!({"total":0, "recent":null}));
    assert_eq!(store::forecast(dir.path(), &batch)?["imported"], 200);
    assert!(!dir.path().join("joined-shelf.sqlite3").exists());
    assert_eq!(store::merge(dir.path(), &batch)?["imported"], 200);
    assert_eq!(store::forecast(dir.path(), &batch)?["unchanged"], 200);
    assert_eq!(store::overview(dir.path())?, json!({"total":200, "recent":null}));
    assert_eq!(std::fs::read_dir(dir.path())?.count(), 1);
    Ok(())
}

#[test]
fn komikku_history_beats_later_bookmark_edits_and_retains_page_zero() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let chapter = |key: &[u8], page, modified| field(16, &[
        field(1, key), field(2, key), num(5, 1), num(6, page), num(11, modified),
    ].concat());
    let history = |key: &[u8], ms| field(104, &[field(1, key), num(2, ms)].concat());
    let book = |key: &[u8], page| field(1, &[
        num(1, 17), field(2, key), field(3, key), chapter(b"old", 8, 55),
        chapter(b"now", page, 10), chapter(b"unvisited", 0, 100),
        history(b"old", 9000), history(b"now", 10234),
    ].concat());
    let data = [book(b"A", 0), book(b"B", 4)].concat();
    let importer = Importer::default();
    let summary = importer.preview(root.path(), data.into())?;
    importer.commit(root.path(), &[summary["id"].as_str().unwrap().into()])?;
    let list = store::list(root.path())?;
    for work in list["works"].as_array().unwrap() {
        assert_eq!(work["progress"]["key"], "now");
        assert_eq!(work["progress"]["updated_ms"], 10234);
        assert_eq!(work["progress"]["page"], if work["title"] == "A" { 0 } else { 4 });
        assert_eq!(work["read_count"], 0);
        assert_eq!(work["bookmark_count"], 3);
        let detail = store::get(root.path(), work["id"].as_str().unwrap())?;
        let chapters = detail["work"]["chapters"].as_array().unwrap();
        let now = chapters.iter().find(|ch| ch["key"] == "now").unwrap();
        assert_eq!(now["has_position"], true);
        assert_eq!(now["last_read_ms"], 10234);
        let unvisited = chapters.iter().find(|ch| ch["key"] == "unvisited").unwrap();
        assert_eq!(unvisited["has_position"], false);
        assert!(unvisited.get("last_read_ms").is_none());
    }
    Ok(())
}
