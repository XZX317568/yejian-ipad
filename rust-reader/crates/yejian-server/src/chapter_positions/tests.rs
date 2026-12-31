use super::*;
use crate::extra_db::ExtraDb;
use crate::online_shelf::{ChapterMarkItem, OnlineProgressInput};
use serde_json::json;

// Descriptor of the same deterministic 16x16 upper-chapter pixels used by
// reader-sequence.mjs, never a substitute for a real page's fingerprint.
fn synthetic_anchor() -> String {
    format!(
        "v1.2.5.{}.{}.{}",
        "69".repeat(32),
        "00ff".repeat(16),
        "55aa".repeat(16)
    )
}

fn input(source: &str, manga: &str, key: &str, page: usize, fraction: f32) -> OnlineProgressInput {
    serde_json::from_value(json!({
        "source_id":source,"manga_key":manga,"chapter_key":key,"chapter_number":2,
        "page":page,"page_count":5,"page_fraction":fraction,"completed":false
    }))
    .unwrap()
}

#[test]
fn split_chapters_survive_reopen_without_anchors_and_zero_is_real() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = ExtraDb::open(dir.path())?;
    db.record_online_progress(input("S", "M", "two-upper", 2, 0.375))?;
    db.record_online_progress(input("S", "M", "two-lower", 2, 0.625))?;
    drop(db);
    let db = ExtraDb::open(dir.path())?;
    let state = db.chapters_with_anchors("S::M")?;
    assert_eq!(state["two-upper"]["page_fraction"], 0.375);
    assert_eq!(state["two-lower"]["page_fraction"], 0.625);
    assert_eq!(state["two-upper"]["current_page"], 2);
    assert!(!state["two-upper"].get("visual_anchor").is_some());
    assert!(!state["two-upper"]["completed"].as_bool().unwrap());
    assert_eq!(
        db.get_online_work("S::M")?
            .unwrap()
            .last_chapter_key
            .as_deref(),
        Some("two-lower")
    );
    db.record_online_progress(input("S", "M", "two-upper", 2, 0.0))?;
    assert_eq!(
        db.chapters_with_anchors("S::M")?["two-upper"]["page_fraction"],
        0.0
    );
    // Existing clients omit fraction: serde still defaults to the original zero.
    let old: OnlineProgressInput = serde_json::from_value(json!({
        "source_id":"S","manga_key":"M","chapter_key":"two-upper","page":2,"page_count":5
    }))?;
    db.record_online_progress(old)?;
    assert_eq!(
        db.chapters_with_anchors("S::M")?["two-upper"]["page_fraction"],
        0.0
    );
    Ok(())
}

#[test]
fn source_manga_and_raw_chapter_keys_are_isolated() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = ExtraDb::open(dir.path())?;
    for (source, manga, key, f) in [
        ("S", "M", "two-upper", 0.375),
        ("T", "M", "two-upper", 0.875),
        ("S", "N", "two-upper", 0.25),
        ("S", "M", "two-upper-other-group", 0.5),
        ("S", "M", "two-lower", 0.625),
    ] {
        db.record_online_progress(input(source, manga, key, 2, f))?;
        assert_eq!(
            db.chapters_with_anchors(&format!("{source}::{manga}"))?[key]["page_fraction"],
            f
        );
    }
    assert_eq!(
        db.chapters_with_anchors("S::M")?["two-upper"]["page_fraction"],
        0.375
    );
    db.record_online_progress(input("S", "M::suffix", "one", 2, 0.375))?;
    assert!(
        db.record_online_progress(input("S::M", "suffix", "one", 2, 0.625))
            .is_err()
    );
    assert_eq!(db.get_online_work("S::M::suffix")?.unwrap().source_id, "S");
    Ok(())
}

#[test]
fn initializing_old_schema_does_not_rewrite_or_backfill_states() -> Result<()> {
    let dir = tempfile::tempdir()?;
    {
        let conn = Connection::open(dir.path().join("yejian_v6.sqlite3"))?;
        conn.execute_batch("CREATE TABLE chapter_read_states (
            work_key TEXT NOT NULL,chapter_key TEXT NOT NULL,current_page INTEGER NOT NULL DEFAULT 0,
            page_count INTEGER NOT NULL DEFAULT 0,completed INTEGER NOT NULL DEFAULT 0,
            explicitly_unread INTEGER NOT NULL DEFAULT 0,updated_at INTEGER NOT NULL,
            PRIMARY KEY(work_key,chapter_key));
            INSERT INTO chapter_read_states VALUES('S::M','two-upper',2,5,0,0,123);")?;
    }
    let db = ExtraDb::open(dir.path())?;
    let states = db.list_chapter_read_states("S::M")?;
    assert_eq!(
        (
            states[0].current_page,
            states[0].page_count,
            states[0].updated_at
        ),
        (2, 5, 123)
    );
    assert!(
        db.chapters_with_anchors("S::M")?["two-upper"]
            .get("page_fraction")
            .is_none()
    );
    let conn = db.lock_conn()?;
    let n: i64 = conn.query_row("SELECT count(*) FROM chapter_positions", [], |r| r.get(0))?;
    assert_eq!(n, 0);
    let n: i64 = conn.query_row(
        "SELECT count(*) FROM pragma_table_info('chapter_read_states')",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(n, 7);
    Ok(())
}

#[test]
fn invalid_descriptor_or_fraction_rolls_back_the_whole_position() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = ExtraDb::open(dir.path())?;
    let mut original = input("S", "M", "two-upper", 2, 0.375);
    original.visual_anchor = Some(synthetic_anchor());
    db.record_online_progress(original.clone())?;
    let before = db.chapters_with_anchors("S::M")?;
    let mut bad = input("S", "M", "two-upper", 3, 0.625);
    bad.visual_anchor = Some("x".repeat(4097));
    assert!(db.record_online_progress(bad).is_err());
    assert_eq!(db.chapters_with_anchors("S::M")?, before);
    for f in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        let mut bad = original.clone();
        bad.page_fraction = f;
        assert!(db.record_online_progress(bad).is_err());
        assert_eq!(db.chapters_with_anchors("S::M")?, before);
    }
    assert_eq!(
        (
            db.get_online_work("S::M")?.unwrap().last_page,
            db.get_online_work("S::M")?.unwrap().last_page_fraction
        ),
        (2, 0.375)
    );
    Ok(())
}

#[test]
fn manual_unread_completion_and_legacy_writes_do_not_reuse_stale_fractions() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = ExtraDb::open(dir.path())?;
    db.record_online_progress(input("S", "M", "two-upper", 2, 0.375))?;
    db.record_online_progress(input("S", "M", "two-lower", 2, 0.625))?;
    db.batch_mark_online_chapters(
        "S",
        "M",
        &[ChapterMarkItem {
            chapter_key: "two-upper".into(),
            page_count: None,
        }],
        false,
        true,
        None,
    )?;
    let state = db.chapters_with_anchors("S::M")?;
    assert_eq!(state["two-upper"]["current_page"], 0);
    assert_eq!(state["two-upper"]["explicitly_unread"], true);
    assert!(state["two-upper"].get("page_fraction").is_none());
    assert_eq!(state["two-lower"]["page_fraction"], 0.625);
    // The old upsert contract cannot supply a fraction, even with an identical timestamp.
    let lower = db
        .list_chapter_read_states("S::M")?
        .into_iter()
        .find(|s| s.chapter_key == "two-lower")
        .unwrap();
    db.upsert_chapter_read_state(&lower)?;
    assert!(
        db.chapters_with_anchors("S::M")?["two-lower"]
            .get("page_fraction")
            .is_none()
    );
    let mut unread = input("S", "M", "two-lower", 3, 0.75);
    unread.explicitly_unread = Some(true);
    let (work, state) = db.record_online_progress(unread)?;
    assert_eq!(
        (work.last_page, work.last_page_fraction, state.current_page),
        (0, 0.0, 0)
    );
    let mut done = input("S", "M", "two-upper", 4, 1.0);
    done.completed = Some(true);
    db.record_online_progress(done)?;
    assert_eq!(
        db.chapters_with_anchors("S::M")?["two-upper"]["completed"],
        true
    );
    Ok(())
}

#[test]
fn clamped_pages_and_changed_counts_drop_the_wrong_offset_and_anchor() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = ExtraDb::open(dir.path())?;
    let mut data = input("S", "M", "two-upper", 99, 0.375);
    data.visual_anchor = Some(synthetic_anchor());
    let (work, state) = db.record_online_progress(data)?;
    assert_eq!((state.current_page, work.last_page_fraction), (4, 0.0));
    assert!(
        db.chapters_with_anchors("S::M")?["two-upper"]
            .get("visual_anchor")
            .is_none()
    );
    db.record_online_progress(input("S", "M", "two-upper", 2, 0.375))?;
    db.batch_mark_online_chapters(
        "S",
        "M",
        &[ChapterMarkItem {
            chapter_key: "two-upper".into(),
            page_count: Some(6),
        }],
        false,
        false,
        None,
    )?;
    assert!(
        db.chapters_with_anchors("S::M")?["two-upper"]
            .get("page_fraction")
            .is_none()
    );
    Ok(())
}

#[test]
fn remove_with_history_keeps_position_without_history_cascades() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = ExtraDb::open(dir.path())?;
    db.record_online_progress(input("S", "M", "two-upper", 2, 0.375))?;
    db.remove_online_work("S::M", true)?;
    assert_eq!(
        db.chapters_with_anchors("S::M")?["two-upper"]["page_fraction"],
        0.375
    );
    db.remove_online_work("S::M", false)?;
    let n: i64 = db
        .lock_conn()?
        .query_row("SELECT count(*) FROM chapter_positions", [], |r| r.get(0))?;
    assert_eq!(n, 0);
    Ok(())
}

#[test]
fn local_primary_chapter_writes_a_fraction_without_creating_an_online_work() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = ExtraDb::open(dir.path())?;
    let mut state = ChapterReadState {
        work_key: "S::M".into(),
        chapter_key: "two-upper".into(),
        current_page: 2,
        page_count: 5,
        completed: false,
        explicitly_unread: false,
        updated_at: 123,
    };
    db.upsert_chapter_position(&state, 0.375)?;
    assert!(db.get_online_work("S::M")?.is_none());
    assert_eq!(
        db.chapters_with_anchors("S::M")?["two-upper"]["page_fraction"],
        0.375
    );
    assert!(db.upsert_chapter_position(&state, f32::NAN).is_err());
    assert_eq!(
        db.chapters_with_anchors("S::M")?["two-upper"]["page_fraction"],
        0.375
    );
    state.explicitly_unread = true;
    db.upsert_chapter_position(&state, 0.625)?;
    let after = db.chapters_with_anchors("S::M")?;
    assert_eq!(after["two-upper"]["current_page"], 0);
    assert!(after["two-upper"].get("page_fraction").is_none());
    Ok(())
}
