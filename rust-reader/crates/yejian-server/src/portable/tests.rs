use super::*;
use crate::online_shelf::OnlineProgressInput;
use serde_json::json;
use std::collections::HashSet;

fn seed(db: &ExtraDb) -> Reading {
    let input: OnlineProgressInput = serde_json::from_value(json!({
        "source_id":"a", "manga_key":"m", "chapter_key":"ch", "title":"星",
        "cover_url":"https://example.invalid/c?token=CANARY", "page":2,"page_count":4,
        "visual_anchor":format!("v1.2.4.-.{}.{}","ad".repeat(32),"b1".repeat(32)),
    }))
    .unwrap();
    db.record_online_progress(input).unwrap();
    let conn = db.lock_conn().unwrap();
    conn.execute_batch("INSERT INTO online_editions VALUES ('a::m','a::m','a','m','星','A',0),('b::m','a::m','b','m','月','B',1);
        INSERT INTO followed_works(work_key,source_id,manga_key,title,updated_at,cover_url,last_error)
        VALUES('a::m','a','m','星',100,'CANARY','CANARY');
        UPDATE online_works SET in_library=1, description='CANARY'").unwrap();
    Reading::snapshot(&conn).unwrap()
}
fn db() -> (tempfile::TempDir, ExtraDb) {
    let dir = tempfile::tempdir().unwrap();
    let db = ExtraDb::open(dir.path()).unwrap();
    (dir, db)
}

#[test]
fn portable_snapshot_has_no_credentials_and_excludes_connected_aliases() {
    let (_tmp, from) = db();
    let mut src = seed(&from);
    src.validate().unwrap();
    assert!(!serde_json::to_string(&src).unwrap().contains("CANARY"));
    let conn = from.lock_conn().unwrap();
    conn.execute_batch("INSERT INTO download_tasks(id,source_id,manga_key,manga_title,chapter_key,chapter_title,status,book_id,created_at,updated_at)
        VALUES ('task','b','m','月','c','ch','completed','cached',1,1),
               ('alias','other','v','星','cc','ch','completed','cached',1,1)").unwrap();
    for id in ["online::a::m", "b::m", "cached"] {
        let hidden = privacy::exclusions(&conn, &[], vec![id.to_string()]).unwrap();
        assert!(hidden.contains("other::v") && hidden.contains("cached"));
        assert_eq!(src.filter(&hidden), Counts::default());
        assert!(src.works.is_empty() && src.editions.is_empty() && src.chapters.is_empty());
    }
}

#[test]
fn invalid_attachment_is_not_a_partial_import() {
    let (_dir, db) = db();
    let mut src = seed(&db);
    src.anchors[0].page = 1;
    assert!(src.validate().is_err());
    src.anchors[0].page = 2;
    src.editions[0].active = true;
    assert!(src.validate().is_err());
    src.editions[0].active = false;
    src.works[0].source_id = "different".into();
    assert!(src.validate().is_err());
    let mut value = serde_json::to_value(&src).unwrap();
    value["chapters"][0]["cookie"] = json!("CANARY");
    assert!(serde_json::from_value::<Reading>(value).is_err());
    assert!(read_limited(&b"12345"[..], 4).is_err());
    assert!(privacy::safe("https://example.org/story/1"));
    for invalid in [
        "https://a:b@host/a",
        "/path?token=abc",
        "D:/personal",
        "file:///local",
        "/data/user/0/app",
        "https://e/1?sig=1",
    ] {
        assert!(!privacy::safe(invalid));
    }
}

#[test]
fn preview_repeat_and_conflicting_progress_keep_local() {
    let (_dir, a) = db();
    let src = seed(&a);
    let (_dir2, b) = db();
    let preview = src.merge(&b, false).unwrap();
    assert_eq!(
        preview,
        Counts {
            works: 1,
            chapters: 1,
            editions: 2,
            anchors: 1,
            follows: 1,
            ..Default::default()
        }
    );
    assert!(b.get_online_work("a::m").unwrap().is_none());
    assert_eq!(src.merge(&b, true).unwrap(), preview);
    assert_eq!(
        src.merge(&b, true).unwrap(),
        Counts {
            unchanged: 6,
            ..Default::default()
        }
    );
    b.lock_conn()
        .unwrap()
        .execute_batch(
            "UPDATE chapter_read_states SET current_page=3, completed=1, updated_at=updated_at+1;
        DELETE FROM chapter_anchors;
        UPDATE online_editions SET active=(work_key='a::m')",
        )
        .unwrap();
    assert_eq!(src.merge(&b, true).unwrap().conflicts, 4);
    let current = Reading::snapshot(&b.lock_conn().unwrap()).unwrap();
    assert_eq!(current.chapters[0].current_page, 3);
    assert!(current.anchors.is_empty());
    assert_eq!(
        current.editions.iter().find(|e| e.active).unwrap().work_key,
        "a::m"
    );
}

#[test]
fn late_anchor_failure_rolls_back_all_supplemental_writes() {
    let (_d, a) = db();
    let src = seed(&a);
    let (_d2, b) = db();
    b.lock_conn()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER reject_feature BEFORE INSERT ON chapter_anchors
        BEGIN SELECT RAISE(ABORT, 'full'); END;",
        )
        .unwrap();
    assert!(src.merge(&b, true).is_err());
    let mut empty = Reading::snapshot(&b.lock_conn().unwrap()).unwrap();
    assert_eq!(empty.filter(&HashSet::new()), Counts::default());
}
