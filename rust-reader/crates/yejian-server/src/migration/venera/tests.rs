use super::*;
use rusqlite::Connection;
use std::{
    fs,
    io::{Cursor, Write},
};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

// Only these tests execute DDL, on locally constructed synthetic fixtures.
fn fixture(sql: &str) -> Vec<u8> {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("synthetic.db");
    Connection::open(&path).unwrap().execute_batch(sql).unwrap();
    fs::read(path).unwrap()
}

fn backup(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    for &(name, content) in entries {
        writer
            .start_file(
                name,
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
            )
            .unwrap();
        writer.write_all(content).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

const LEGACY: &str = "CREATE TABLE history(id TEXT PRIMARY KEY, title TEXT, subtitle TEXT, cover TEXT, time INT, type INT, ep INT, page INT, readEpisode TEXT, max_page INT, chapter_group INT);";

#[test]
fn next_snapshot_merges_by_source_and_only_extracts_databases() {
    let favorites = fixture(
        r#"
        CREATE TABLE folder_order(folder_name TEXT PRIMARY KEY, order_value INT, folder_id TEXT NOT NULL UNIQUE, parent_id TEXT);
        INSERT INTO folder_order VALUES('Books',0,'a',NULL),('A"B',0,'b','a');
        CREATE TABLE folder_sync(folder_name TEXT PRIMARY KEY, source_key TEXT, source_folder TEXT);
        CREATE TABLE Books(id TEXT, name TEXT, author TEXT, type INT, tags TEXT, cover_path TEXT, time TEXT, display_order INT, translated_tags TEXT, PRIMARY KEY(id,type));
        INSERT INTO Books VALUES('ab','Paper Moon','Author',812034350,'tag','https://example.org/p.png?token=discard#discard','2025-01-01 00:00:00',1,NULL);
        CREATE TABLE "A""B" AS SELECT * FROM Books;
        INSERT INTO Books VALUES('ab','Local Book','',0,'','file:///private/image','2025-01-01 00:00:00',2,NULL);
    "#,
    );
    let history = fixture(
        r#"
        CREATE TABLE history(id TEXT PRIMARY KEY, title TEXT, subtitle TEXT, cover TEXT, time INT, type INT, ep INT, page INT, readEpisode TEXT, max_page INT, max_chapter INT, chapter_group INT, chapter_title TEXT, group_title TEXT, read_duration_ms INTEGER NOT NULL DEFAULT 0);
        INSERT INTO history VALUES('ab','Moon','','',1750000000123,812034350,3,4,'1-1,2-3,2-1,2-1',11,9,2,'Opening','Book II',18000);
    "#,
    );
    let data = backup(&[
        ("local_favorite.db", &favorites),
        ("history.db", &history),
        ("cookie.db", b"ignored"),
        ("comic_source/paper.data", b"ignored"),
        ("comic_source/paper.js", b"ignored"),
        ("appdata.json", b"ignored"),
        ("../outside", b"ignored"),
    ]);
    let dir = tempfile::tempdir().unwrap();
    let scratch = dir.path().join("scratch #1");
    fs::create_dir(&scratch).unwrap();
    let entries = parse(&data, &scratch).unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(fs::read_dir(&scratch).unwrap().count(), 2);
    assert!(!dir.path().join("outside").exists());
    assert_eq!(fs::read(scratch.join("history.db")).unwrap(), history);
    assert_eq!(
        fs::read(scratch.join("local_favorite.db")).unwrap(),
        favorites
    );
    let local = &entries[0];
    assert_eq!(local.source, "local");
    assert!(local.cover.is_empty() && local.chapters.is_empty());
    assert_eq!(local.updated_ms, 1735689600000);
    let item = &entries[1];
    assert_eq!(item.source, "paper");
    assert_eq!(item.source_id, "812034350");
    assert_eq!(item.key, "ab");
    assert!(item.favorite);
    assert_eq!(item.title, "Paper Moon");
    assert_eq!(item.authors, ["Author"]);
    assert_eq!(item.categories, ["Books / A\"B", "Books"]);
    assert!(item.cover.is_empty());
    assert_eq!(item.updated_ms, 1750000000123);
    assert_eq!(item.chapters.len(), 3);
    assert!(item.chapters[..2].iter().all(|c| c.read));
    let c = &item.chapters[2];
    assert_eq!(c.key, "2-3");
    assert_eq!(c.title, "Book II / Opening");
    assert_eq!((c.volume, c.number), (Some(2.), Some(3.)));
    assert_eq!((c.page, c.total), (3, 11));
    assert!(!c.read && !c.bookmarked);
    assert_eq!(c.updated_ms, item.updated_ms);
}

#[test]
fn legacy_flat_folders_and_history() {
    let favorites = fixture("CREATE TABLE folder_order(folder_name TEXT PRIMARY KEY, order_value INT);
        CREATE TABLE folder_sync(folder_name TEXT PRIMARY KEY, source_key TEXT, source_folder TEXT);
        INSERT INTO folder_sync VALUES('Flat','paper','remote');
        CREATE TABLE Flat(id TEXT, name TEXT, author TEXT, type INT, tags TEXT, cover_path TEXT, time TEXT, display_order INT);
        INSERT INTO Flat VALUES('42','Flat Book','Writer',812034350,'','',NULL,1);");
    let history = fixture(&format!("{LEGACY}
        INSERT INTO history VALUES('42','Old','','https://example.org/42',1700000000012,812034350,1,9,'1,4,',9,NULL);
        INSERT INTO history VALUES('other','Alone','','https://synthetic@example.org/x',1699999999999,18,1,1,'1',NULL,NULL);"));
    let dir = tempfile::tempdir().unwrap();
    let entries = parse(
        &backup(&[("history.db", &history), ("local_favorite.db", &favorites)]),
        dir.path(),
    )
    .unwrap();
    let other = &entries[0];
    assert!(!other.favorite && other.cover.is_empty());
    assert_eq!(other.source_id, "18");
    assert_eq!(other.chapters[0].page, 0);
    assert!(!other.chapters[0].read);
    let item = &entries[1];
    assert_eq!(item.source, "paper");
    assert_eq!(item.categories, ["Flat"]);
    assert_eq!(item.cover, "https://example.org/42");
    assert_eq!(item.chapters.len(), 2);
    assert!(item.chapters.iter().all(|c| c.read));
    assert_eq!(item.chapters[1].page, 8);
}

#[test]
fn retains_public_ids_and_skips_damaged_non_library_payloads() {
    let history = fixture(&format!("{LEGACY}
        INSERT INTO history VALUES('https://example.org/book?id=7&token=discard','First','','//example.org/c.png',1,8,1,1,'',1,NULL);
        INSERT INTO history VALUES('https://example.org/book?id=8#discard','Second','','',2,8,1,1,'',1,NULL);"));
    let mut data = backup(&[("cookie.db", b"ignored"), ("history.db", &history)]);
    // An incorrect CRC on the ignored database must not affect the reader.
    let directory = data.windows(4).position(|b| b == b"PK\x01\x02").unwrap();
    data[directory + 16] ^= 1;
    let dir = tempfile::tempdir().unwrap();
    let items = parse(&data, dir.path()).unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].url, "https://example.org/book?id=7");
    assert_eq!(items[0].key, items[0].url);
    assert!(items[0].cover.is_empty());
    assert_eq!(items[1].key, "https://example.org/book?id=8");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn script_filenames_need_matching_unambiguous_vm_hash() {
    let db = fixture(&format!(
        "{LEGACY}
        INSERT INTO history VALUES('1','A','','',1,812034350,1,1,'',1,NULL);
        INSERT INTO history VALUES('2','B','','',1,671181433,1,1,'',1,NULL);"
    ));
    for (name, source) in [
        ("comic_source/paper.js", "paper"),
        ("comic_source/paper(0).js", "paper"),
        ("comic_source/Paper.js", "Venera/812034350"),
        ("comic_source/x/paper.js", "Venera/812034350"),
        ("comic_source/paper.js.bak", "Venera/812034350"),
    ] {
        let mut data = backup(&[
            (name, b"key = 'paper'"),
            ("comic_source/reader_71727.js", b""),
            ("comic_source/reader_56395.data", b""),
            ("history.db", &db),
        ]);
        // Corrupt the first script CRC. Reading its contents would fail.
        let directory = data.windows(4).position(|b| b == b"PK\x01\x02").unwrap();
        data[directory + 16] ^= 1;
        let dir = tempfile::tempdir().unwrap();
        let rows = parse(&data, dir.path()).unwrap();
        assert_eq!(rows[0].source, "Venera/671181433");
        assert_eq!(rows[1].source_id, "812034350");
        assert_eq!(rows[1].source, source);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}

#[test]
fn appdata_scopes_match_original_id_and_never_apply_global_mode() {
    let db = fixture(&format!("{LEGACY}
        INSERT INTO history VALUES('a?token=x','A','','https://example.org/a.jpg',1,812034350,1,1,'',1,NULL);
        INSERT INTO history VALUES('b','B','','',1,812034350,1,1,'',1,NULL);
        INSERT INTO history VALUES('c','C','','',1,812034350,1,1,'',1,NULL);
        INSERT INTO history VALUES('d','D','','',1,812034350,1,1,'',1,NULL);
        INSERT INTO history VALUES('e','E','','',1,812034350,1,1,'',1,NULL);"));
    let app = br#"{"settings":{
        "readerMode":"galleryLeftToRight",
        "comicSourceRepositories":[{"id":"id","name":"unused","url":"https://repo.example.org/index.json"},
            {"id":"2","name":"unused","url":"https://repo.example.org/other.json?key=discard"}],
        "comicSpecificSettings":{
            "a?token=x@paper":{"enabled":false,"readerModeOverride":"continuousRightToLeft"},
            "a@paper":{"readerModeOverride":"galleryLeftToRight"},
            "b@paper":{"enabled":true,"readerMode":"waterfallTopToBottom"},
            "c@paper":{"enabled":false,"readerMode":"galleryRightToLeft"},
            "d@paper":{"enabled":true,"readerMode":"galleryRightToLeft","readerModeOverride":"default"},
            "e@paper":{"enabled":true,"readerMode":"galleryRightToLeft","readerModeOverride":"galleryLeftToRight"}
        }},"searchHistory":["discard"]}"#;
    let dir = tempfile::tempdir().unwrap();
    let mut hints = metadata::Hints::default();
    let data = backup(&[("history.db", &db), ("appdata.json", app)]);
    let rows = parse_with_hints(&data, dir.path(), &mut hints).unwrap();
    assert_eq!(rows[0].source, "paper");
    assert_eq!(rows[0].key, "a");
    assert_eq!(rows[0].cover, "https://example.org/a.jpg");
    assert_eq!(
        rows.iter().map(|r| r.viewer.as_str()).collect::<Vec<_>>(),
        ["rtl", "vertical", "", "", ""]
    );
    assert_eq!(hints.viewer, "ltr");
    assert_eq!(
        hints.repos.into_iter().collect::<Vec<_>>(),
        ["https://repo.example.org/index.json"]
    );
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn bounds_chapter_expansion() {
    let chapters = (1..=20_001)
        .map(|n| n.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let history = fixture(&format!(
        "{LEGACY} INSERT INTO history VALUES('id','Title','','',1,8,1,1,'{chapters}',1,NULL);"
    ));
    rejected(&backup(&[("history.db", &history)]));
}

fn rejected(data: &[u8]) {
    let dir = tempfile::tempdir().unwrap();
    assert!(parse(data, dir.path()).is_err());
}

#[test]
fn rejects_non_snapshot_truncation_alias_and_overwrite() {
    let db = fixture(LEGACY);
    rejected(&db);
    rejected(&backup(&[("nested/history.db", &db), ("cookie.db", &db)]));
    rejected(&backup(&[("history.db", &[0; 1024])]));
    let mut data = backup(&[("history.db", &db)]);
    rejected(&data[..data.len() - 1]);
    let dir = tempfile::tempdir().unwrap();
    assert!(parse(&data, dir.path()).unwrap().is_empty());
    assert!(parse(&data, dir.path()).is_err());
    data[30] = b'X';
    rejected(&data);
}

#[test]
fn rejects_forged_sizes_and_crc() {
    let mut data = backup(&[("history.db", &fixture(LEGACY))]);
    let start = data.windows(4).position(|b| b == b"PK\x01\x02").unwrap();
    for size in [512u32, 33 * 1024 * 1024] {
        let mut forged = data.clone();
        forged[start + 24..start + 28].copy_from_slice(&size.to_le_bytes());
        rejected(&forged);
    }
    data[start + 16] ^= 1;
    rejected(&data);
}

#[test]
fn rejects_views_generated_columns_bad_progress_and_cycles() {
    for sql in [
        "CREATE VIEW history AS SELECT 'a' AS id;",
        "CREATE TABLE history(id TEXT);",
        &format!(
            "{LEGACY} ALTER TABLE history ADD COLUMN x TEXT GENERATED ALWAYS AS (title || title) VIRTUAL;"
        ),
        &format!("{LEGACY} INSERT INTO history VALUES('id','Title','','',0,1,1,1,'1-2-3',2,NULL);"),
    ] {
        rejected(&backup(&[("history.db", &fixture(sql))]));
    }
    let cycle = fixture(
        "CREATE TABLE folder_order(folder_name TEXT, order_value INT, folder_id TEXT, parent_id TEXT); INSERT INTO folder_order VALUES('loop',1,'x','x');",
    );
    rejected(&backup(&[("local_favorite.db", &cycle)]));
}
