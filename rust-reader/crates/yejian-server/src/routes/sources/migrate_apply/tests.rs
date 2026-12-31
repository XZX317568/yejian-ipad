use super::*;
use crate::extra_db::ChapterReadState;
use serde_json::json;

fn request() -> MigrationRequest {
    serde_json::from_value(json!({
        "from_source_id":"js:a", "from_manga_key":"one",
        "to_source_id":"mihon:b", "to_manga_key":"two", "to_title":"新版本",
        "remove_old_follow":true
    }))
    .unwrap()
}

const FROM: &str = "js:a::one";
const TO: &str = "mihon:b::two";

fn chapter(n: usize) -> MigrationChapterInput {
    serde_json::from_value(json!({
        "chapter_id":format!("a{n}"), "chapter_number":n, "completed":true,
        "current_page":12, "page_count":13
    }))
    .unwrap()
}

fn target(n: usize) -> UnifiedChapter {
    serde_json::from_value(json!({
        "key":format!("b{n}"), "title":format!("第{n}话"), "chapter_number":n
    }))
    .unwrap()
}

fn fixture() -> (tempfile::TempDir, ExtraDb) {
    let dir = tempfile::tempdir().unwrap();
    let db = ExtraDb::open(dir.path()).unwrap();
    db.lock_conn().unwrap().execute_batch(
        r#"INSERT INTO followed_works(work_key,source_id,manga_key,title,known_chapters_json,updated_at)
           VALUES ('js:a::one','js:a','one','原作','["a1","a2"]',7);"#,
    ).unwrap();
    (dir, db)
}

fn save(db: &ExtraDb, work: &str, key: &str, completed: bool, unread: bool, page: usize) {
    db.upsert_chapter_read_state(&ChapterReadState {
        work_key: work.into(),
        chapter_key: key.into(),
        current_page: page,
        page_count: 13,
        completed,
        explicitly_unread: unread,
        updated_at: 7,
    })
    .unwrap();
}

#[test]
fn failures_rollback_even_after_successful_inserts() {
    for trigger in [
        "BEFORE INSERT ON chapter_read_states WHEN NEW.chapter_key='b2' BEGIN SELECT RAISE(ABORT,'second chapter'); END",
        "BEFORE INSERT ON followed_works BEGIN SELECT RAISE(ABORT,'follow'); END",
        "BEFORE INSERT ON followed_works BEGIN SELECT RAISE(IGNORE); END",
        "BEFORE DELETE ON followed_works BEGIN SELECT RAISE(ABORT,'unfollow'); END",
        "BEFORE DELETE ON followed_works BEGIN SELECT RAISE(IGNORE); END",
    ] {
        let (_dir, db) = fixture();
        save(&db, FROM, "a1", true, false, 12);
        db.lock_conn()
            .unwrap()
            .execute_batch(&format!("CREATE TEMP TRIGGER fault {trigger};"))
            .unwrap();
        let result = apply(
            &db,
            &request(),
            &[chapter(1), chapter(2)],
            &[target(1), target(2)],
        );
        assert!(result.is_err(), "{trigger}");
        assert!(db.get_followed_work(FROM).unwrap().is_some());
        assert_eq!(
            db.list_chapter_read_states(FROM).unwrap()[0].current_page,
            12
        );
        assert!(db.get_followed_work(TO).unwrap().is_none());
        assert!(db.list_chapter_read_states(TO).unwrap().is_empty());
    }
}

#[test]
fn complete_retry_keeps_original_history_and_target_timestamps() {
    let (_dir, db) = fixture();
    save(&db, FROM, "a1", true, false, 12);
    let old = [
        chapter(1),
        MigrationChapterInput {
            completed: false,
            explicitly_unread: true,
            ..chapter(2)
        },
    ];
    let new = [target(1), target(2)];
    let first = apply(&db, &request(), &old, &new).unwrap();
    assert!(first.complete && first.old_follow_removed);
    assert_eq!(first.migrated_chapters, 2);
    assert!(db.get_followed_work(FROM).unwrap().is_none());
    assert_eq!(
        db.list_chapter_read_states(FROM).unwrap()[0].current_page,
        12
    );
    let saved = db.map_chapter_read_states(TO).unwrap();
    assert!(saved["b1"].completed && saved["b2"].explicitly_unread);
    assert_eq!((saved["b1"].current_page, saved["b2"].page_count), (0, 0));
    assert_eq!(db.get_followed_work(TO).unwrap().unwrap().unread_count, 1);

    db.lock_conn()
        .unwrap()
        .execute(
            "UPDATE followed_works SET updated_at=42 WHERE work_key=?1",
            [TO],
        )
        .unwrap();
    let again = apply(&db, &request(), &old, &new).unwrap();
    assert_eq!(db.get_followed_work(TO).unwrap().unwrap().updated_at, 42);
    assert!(again.complete && !again.old_follow_removed);
    assert_eq!(
        (
            again.migrated_chapters,
            again.already_present,
            again.conflicts
        ),
        (0, 2, 0)
    );
    let after = db.map_chapter_read_states(TO).unwrap();
    assert_eq!(after.len(), 2);
    assert_eq!(after["b2"].updated_at, saved["b2"].updated_at);
}

#[test]
fn existing_marks_and_half_read_win_and_counts_use_actual_rows() {
    let (_dir, db) = fixture();
    save(&db, TO, "b1", false, true, 0);
    save(&db, TO, "b2", true, false, 12);
    save(&db, TO, "b3", false, false, 6);
    db.lock_conn().unwrap().execute_batch(
        r#"INSERT INTO followed_works(work_key,source_id,manga_key,title,known_chapters_json,updated_at)
           VALUES ('mihon:b::two','mihon:b','two','收藏名','["b0","b1"]',1);
           INSERT INTO online_works(work_key,source_id,manga_key,title,last_page)
           VALUES ('mihon:b::two','mihon:b','two','收藏名',6);"#,
    ).unwrap();
    let old = [
        chapter(1),
        MigrationChapterInput {
            completed: false,
            explicitly_unread: true,
            ..chapter(2)
        },
        chapter(3),
        chapter(4),
    ];
    let new = [target(1), target(2), target(3), target(4)];
    let result = apply(&db, &request(), &old, &new).unwrap();
    assert_eq!((result.migrated_chapters, result.conflicts), (1, 3));
    assert!(!result.complete && !result.old_follow_removed);
    assert!(db.get_followed_work(FROM).unwrap().is_some());
    let saved = db.map_chapter_read_states(TO).unwrap();
    assert!(saved["b1"].explicitly_unread && saved["b2"].completed && saved["b4"].completed);
    assert_eq!((saved["b3"].current_page, saved["b3"].updated_at), (6, 7));
    let follow = db.get_followed_work(TO).unwrap().unwrap();
    assert_eq!(follow.title, "收藏名");
    assert_eq!(follow.unread_count, 3);
    assert!(follow.known_chapter_keys.iter().any(|k| k == "b0"));
    let shelf = db.get_online_work(TO).unwrap().unwrap();
    assert_eq!((shelf.unread_count, shelf.last_page), (3, 6));
}

#[test]
fn half_read_requires_new_anchor_even_with_exact_chapter_match() {
    let (_dir, db) = fixture();
    save(&db, FROM, "a2", false, false, 8);
    let old = [
        chapter(1),
        MigrationChapterInput {
            completed: false,
            current_page: 8,
            ..chapter(2)
        },
    ];
    let result = apply(&db, &request(), &old, &[target(1), target(2)]).unwrap();
    assert_eq!(
        (result.migrated_chapters, result.needs_confirmation),
        (1, 1)
    );
    assert!(!result.complete);
    assert!(db.get_followed_work(FROM).unwrap().is_some());
    assert_eq!(
        db.map_chapter_read_states(FROM).unwrap()["a2"].current_page,
        8
    );
    assert!(!db.map_chapter_read_states(TO).unwrap().contains_key("b2"));
}

#[test]
fn missing_unmatched_stale_or_unrequested_never_unfollow() {
    let (_dir, db) = fixture();
    let old = [chapter(1), chapter(2)];
    let new = [target(1), target(2)];
    let mut body = request();
    let partial = apply(&db, &body, &old[..1], &new).unwrap();
    assert_eq!(partial.omitted_source_chapters, 1);
    let unmatched = apply(&db, &body, &old, &new[..1]).unwrap();
    assert_eq!(unmatched.preserved_unmatched, 1);
    assert!(db.get_followed_work(FROM).unwrap().is_some());
    body.remove_old_follow = false;
    assert!(apply(&db, &body, &old, &new).unwrap().complete);
    assert!(db.get_followed_work(FROM).unwrap().is_some());
    save(&db, FROM, "a2", false, true, 0);
    let stale = apply(&db, &request(), &old, &new).unwrap();
    assert_eq!(stale.conflicts, 1);
    assert!(db.get_followed_work(FROM).unwrap().is_some());
}

#[test]
fn rejects_empty_duplicate_and_colliding_identities() {
    let mut body = request();
    assert!(valid_works(&body));
    body.to_manga_key.clear();
    assert!(!valid_works(&body));
    body.to_manga_key = body.from_manga_key.clone();
    body.to_source_id = body.from_source_id.clone();
    assert!(!valid_works(&body));
    body.to_source_id = "js:a::b".into();
    assert!(!valid_works(&body));
    assert!(!valid_chapters(&[chapter(1)], &[]));
    assert!(!valid_chapters(&[chapter(1), chapter(1)], &[target(1)]));
    assert!(!valid_chapters(&[chapter(1)], &[target(1), target(1)]));
    assert!(!valid_chapters(
        &[chapter(1)],
        &[UnifiedChapter {
            key: " ".into(),
            ..target(1)
        }]
    ));
    let (_dir, db) = fixture();
    db.lock_conn()
        .unwrap()
        .execute("UPDATE followed_works SET manga_key='different'", [])
        .unwrap();
    assert!(apply(&db, &request(), &[chapter(1)], &[target(1)]).is_err());
    assert!(db.get_followed_work(TO).unwrap().is_none());
}

#[test]
fn title_only_suggestion_is_not_a_confirmed_chapter() {
    let (_dir, db) = fixture();
    let old = [
        chapter(1),
        MigrationChapterInput {
            title: "番外".into(),
            chapter_number: None,
            ..chapter(2)
        },
    ];
    let new = [
        target(1),
        UnifiedChapter {
            title: "番外".into(),
            chapter_number: None,
            ..target(2)
        },
    ];
    let result = apply(&db, &request(), &old, &new).unwrap();
    assert_eq!(result.preview.items[1].match_kind, "title_fuzzy");
    assert_eq!(
        (result.migrated_chapters, result.needs_confirmation),
        (1, 1)
    );
    assert!(!result.old_follow_removed);
    assert!(!db.map_chapter_read_states(TO).unwrap().contains_key("b2"));
}

#[test]
fn wrong_or_ambiguous_volumes_never_write_or_unfollow() {
    for remove_old_follow in [false, true] {
        for ambiguous in [false, true] {
            let (_dir, db) = fixture();
            let mut body = request();
            body.remove_old_follow = remove_old_follow;
            let old = [
                MigrationChapterInput {
                    volume_number: Some(1.0),
                    title: "第1话".into(),
                    ..chapter(1)
                },
                chapter(2),
            ];
            let new = [
                UnifiedChapter {
                    volume_number: Some(if ambiguous { 1.0 } else { 2.0 }),
                    ..target(1)
                },
                UnifiedChapter {
                    volume_number: Some(if ambiguous { 1.0 } else { 3.0 }),
                    key: "other".into(),
                    title: "另一版".into(),
                    ..target(1)
                },
                target(2),
            ];
            let before = preview(&db, &body, &old, &new).unwrap();
            let result = apply(&db, &body, &old, &new).unwrap();
            assert_eq!(before, result.preview);
            if ambiguous {
                assert_eq!(before.items[0].match_kind, "title_fuzzy");
                assert_eq!(result.needs_confirmation, 1);
            } else {
                assert_eq!(before.items[0].match_kind, "unmatched");
                assert!(before.items[0].new_chapter_key.is_none());
                assert_eq!(result.preserved_unmatched, 1);
            }
            assert!(!result.complete && !result.old_follow_removed);
            assert!(db.get_followed_work(FROM).unwrap().is_some());
            let rows = db.map_chapter_read_states(TO).unwrap();
            assert_eq!(rows.len(), 1);
            assert!(rows["b2"].completed);
        }
    }
}

fn first_chapter(db: &ExtraDb, fraction: f32, anchor: Option<&str>) {
    let progress = serde_json::from_value(json!({
        "source_id":"js:a", "manga_key":"one", "chapter_key":"a1",
        "page":0, "page_count":6, "page_fraction":fraction, "visual_anchor":anchor,
        "completed":false
    }))
    .unwrap();
    db.record_online_progress(progress).unwrap();
}

fn at_start(n: usize) -> MigrationChapterInput {
    MigrationChapterInput {
        current_page: 0,
        page_count: 6,
        completed: false,
        ..chapter(n)
    }
}

#[test]
fn first_page_fraction_or_paired_anchor_keeps_origin() {
    for (fraction, anchor) in [
        (0.375, None),
        (0.0, Some("v1:abc")),
        (0.375, Some("v1:abc")),
    ] {
        let (_dir, db) = fixture();
        first_chapter(&db, fraction, anchor);
        save(&db, FROM, "a2", false, false, 0);
        let body = request();
        let old = [at_start(1), at_start(2)];
        let new = [target(1), target(2)];
        let before = preview(&db, &body, &old, &new).unwrap();
        assert_eq!(before.items[0].preserve_read_state, "in_progress");
        assert!(
            before.items[0]
                .warning
                .as_deref()
                .unwrap()
                .contains("第 1 页")
        );
        assert_eq!(before.items[1].preserve_read_state, "untouched");
        let result = apply(&db, &body, &old, &new).unwrap();
        assert_eq!(result.preview, before);
        assert_eq!(
            (
                result.needs_confirmation,
                result.conflicts,
                result.migrated_chapters
            ),
            (1, 0, 0)
        );
        assert!(!result.complete && !result.old_follow_removed);
        assert!(db.get_followed_work(FROM).unwrap().is_some());
        assert_eq!(
            db.get_online_work(FROM)
                .unwrap()
                .unwrap()
                .last_page_fraction,
            fraction
        );
        assert_eq!(
            db.chapters_with_anchors(FROM).unwrap()["a1"]["visual_anchor"].as_str(),
            anchor
        );
        assert!(db.list_chapter_read_states(TO).unwrap().is_empty());
    }
}

#[test]
fn rechecks_first_page_after_preview_and_ignores_stale_anchors() {
    let (_dir, db) = fixture();
    first_chapter(&db, 0.0, Some("v1:stale"));
    db.lock_conn()
        .unwrap()
        .execute("UPDATE chapter_anchors SET page_count=99", [])
        .unwrap();
    let body = request();
    let old = [at_start(1), chapter(2)];
    let new = [target(1), target(2)];
    let before = preview(&db, &body, &old, &new).unwrap();
    assert_eq!(before.items[0].preserve_read_state, "untouched");
    first_chapter(&db, 0.375, None);
    let applied = apply(&db, &body, &old, &new).unwrap();
    assert_eq!(applied.preview.items[0].preserve_read_state, "in_progress");
    assert_eq!(applied.needs_confirmation, 1);
    assert!(!applied.complete && !applied.old_follow_removed);
    assert!(db.get_followed_work(FROM).unwrap().is_some());
}

#[test]
fn non_recent_first_page_fraction_still_requires_confirmation_without_an_anchor() {
    let (_dir, db) = fixture();
    first_chapter(&db, 0.375, None);
    db.record_online_progress(serde_json::from_value(json!({
        "source_id":"js:a","manga_key":"one","chapter_key":"a2",
        "page":2,"page_count":6,"page_fraction":0.625,"completed":false
    })).unwrap()).unwrap();
    let old = [at_start(1), MigrationChapterInput { current_page:2, completed:false, ..chapter(2) }];
    let new = [target(1), target(2)];
    let before = preview(&db, &request(), &old, &new).unwrap();
    assert_eq!(before.items[0].preserve_read_state, "in_progress");
    let result = apply(&db, &request(), &old, &new).unwrap();
    assert_eq!(result.preview, before);
    assert!(!result.complete && !result.old_follow_removed);
    assert_eq!(db.chapters_with_anchors(FROM).unwrap()["a1"]["page_fraction"], 0.375);
    assert!(db.list_chapter_read_states(TO).unwrap().is_empty());
}
