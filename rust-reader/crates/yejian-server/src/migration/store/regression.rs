use super::tests::{book, chapter};
use super::*;
use tempfile::tempdir;

fn check_counts(plan: &Value, actual: &Value) {
    for field in ["imported", "merged", "unchanged", "total"] {
        assert_eq!(plan[field], actual[field], "{field}");
    }
}

#[test]
fn forecast_uses_one_snapshot_and_never_writes_the_shelf() -> Result<()> {
    let root = tempdir()?;
    let dir = root.path().join("not-created");
    let seed = [book("/a", "Lin")];
    let first = [("Komikku", &seed[..])];
    let plan = forecast(&dir, &first)?;
    assert!(!dir.exists());
    check_counts(&plan, &merge(&dir, &first)?);
    let a = [book("/b", "Kai")];
    let b = [book("10", "Lin"), book("20", "Kai")];
    let batches = [("VeneraNext", &b[..]), ("Komikku", &a[..])];
    let db = open(&dir)?;
    let bytes = std::fs::read(dir.join(SHELF))?;
    // A reserved writer lock still permits reading the committed snapshot.
    db.execute_batch("BEGIN IMMEDIATE")?;
    let plan = forecast(&dir, &batches)?;
    db.execute_batch("ROLLBACK")?;
    assert_eq!(plan["existing"], 1);
    assert_eq!(plan["imported"], 1);
    assert_eq!(plan["merged"], 2);
    assert_eq!(forecast(&dir, &batches)?, plan);
    assert_eq!(std::fs::read(dir.join(SHELF))?, bytes);
    check_counts(&plan, &merge(&dir, &batches)?);
    Ok(())
}

#[test]
fn replay_never_attempts_writes_even_for_aliases() -> Result<()> {
    let root = tempdir()?;
    let dir = root.path();
    let a = [Entry {
        chapters: vec![chapter(1, 4, 10)],
        ..book("/a", "Lin")
    }];
    let b = [Entry {
        chapters: vec![Chapter {
            key: "1".into(),
            ..chapter(1, 2, 20)
        }],
        ..book("10", "Lin")
    }];
    let mut batches = [("Komikku", &a[..]), ("VeneraNext", &b[..])];
    merge(dir, &batches)?;
    let db = open(dir)?;
    for table in ["works", "details", "aliases"] {
        for op in ["INSERT", "UPDATE", "DELETE"] {
            db.execute_batch(&format!(
                "CREATE TRIGGER reject_{table}_{op} BEFORE {op} ON {table}
                 BEGIN SELECT RAISE(ABORT, 'unexpected write'); END;"
            ))?;
        }
    }
    let bytes = std::fs::read(dir.join(SHELF))?;
    batches.reverse();
    let plan = forecast(dir, &batches)?;
    assert_eq!(plan["examples"], json!([]));
    assert_eq!(plan["unchanged"], 2);
    check_counts(&plan, &merge(dir, &batches)?);
    assert_eq!(std::fs::read(dir.join(SHELF))?, bytes);
    Ok(())
}

#[test]
fn recycled_locator_in_one_batch_is_exact_only_in_both_orders() -> Result<()> {
    for author in ["", "Lin"] {
        let mut entries = [
            book("https://example.org/item?token=a", author),
            Entry {
                title: "星海 ２".into(),
                favorite: true,
                ..book("https://example.org/item?token=b", author)
            },
        ];
        for _ in 0..2 {
            let root = tempdir()?;
            let dir = root.path();
            let batch = [("Komikku", &entries[..])];
            let plan = forecast(dir, &batch)?;
            assert_eq!(plan["imported"], 2);
            check_counts(&plan, &merge(dir, &batch)?);
            let before = list(dir)?;
            entries.reverse();
            assert_eq!(merge(dir, &[("Komikku", &entries)])?["unchanged"], 2);
            assert_eq!(list(dir)?, before);
        }
    }
    Ok(())
}

#[test]
fn late_progress_cannot_rebind_or_add_a_stale_chapter() -> Result<()> {
    let root = tempdir()?;
    let dir = root.path();
    merge(dir, &[("Komikku", &[book("/a", "Lin")])])?;
    let shelf = list(dir)?;
    let id = shelf["works"][0]["id"].as_str().unwrap();
    progress(dir, id, &chapter(1, 2, 10), "old", "a", false)?;
    progress(dir, id, &chapter(2, 0, 30), "new", "b", false)?;
    let before = get(dir, id)?;
    assert_eq!(before["work"]["binding"]["source_id"], "new");
    assert_eq!(before["work"]["progress"]["key"], "/chapter/2");
    for stale in [chapter(1, 9, 20), chapter(2, 8, 29), chapter(3, 1, 30)] {
        progress(dir, id, &Chapter { read: true, ..stale }, "old", "a", false)?;
        assert_eq!(get(dir, id)?, before);
    }
    Ok(())
}

#[test]
fn passive_page_one_leaves_imported_and_device_positions_but_not_a_first_visit() -> Result<()> {
    let root = tempdir()?;
    let dir = root.path();
    let imported = Chapter { bookmarked: true, ..chapter(1, 3, 900) };
    let entries = [Entry { chapters: vec![imported], ..book("/a", "Lin") }];
    merge(dir, &[("Komikku", &entries)])?;
    let shelf = list(dir)?;
    let id = shelf["works"][0]["id"].as_str().unwrap();
    let first = Chapter { key: "current-1".into(), total: 1, read: true, ..chapter(1, 0, 10) };
    let before = get(dir, id)?;
    progress(dir, id, &first, "other", "wrong-edition", true)?;
    assert_eq!(get(dir, id)?, before, "a shorter edition's home page does not advance the active chapter or mark it read");

    progress(dir, id, &chapter(1, 4, 11), "current", "a", false)?;
    progress(dir, id, &chapter(2, 0, 12), "current", "a", true)?;
    let before = get(dir, id)?;
    assert_eq!(before["work"]["progress"]["number"], 2.0);
    assert_eq!(before["work"]["chapters"][1]["has_position"], true);
    let mut first = Chapter { total: 7, read: false, updated_ms: 13, ..first };
    progress(dir, id, &first, "current", "a", true)?;
    assert_eq!(get(dir, id)?, before, "a passive landing must not replace local position or move the latest anchor");

    first.updated_ms += 1;
    progress(dir, id, &first, "current", "a", false)?;
    let after = get(dir, id)?;
    assert_eq!(after["work"]["progress"]["page"], 0);
    assert_eq!(after["work"]["progress"]["key"], "current-1");
    assert_eq!(after["work"]["progress"]["read"], false);
    assert_eq!(after["work"]["progress"]["bookmarked"], true);
    Ok(())
}

#[test]
fn explicit_local_first_page_and_chapter_switch_survive_clock_skew() -> Result<()> {
    let root = tempdir()?;
    let dir = root.path();
    let a = [Entry {
        chapters: vec![chapter(1, 7, 900), chapter(2, 3, 800)],
        ..book("/a", "Lin")
    }];
    merge(dir, &[("Komikku", &a)])?;
    let shelf = list(dir)?;
    let id = shelf["works"][0]["id"].as_str().unwrap();
    for (n, page, time) in [(1, 0, 10), (1, 4, 11), (2, 0, 12), (1, 0, 13)] {
        let local = Chapter {
            key: format!("local-{n}"),
            total: 8,
            ..chapter(n, page, time)
        };
        progress(dir, id, &local, "js:reader", "online", false)?;
        assert_eq!(get(dir, id)?["work"]["progress"], json!(local));
        assert_eq!(merge(dir, &[("Komikku", &a)])?["unchanged"], 1);
    }
    let b = [Entry {
        chapters: vec![
            Chapter {
                key: "1".into(),
                total: 42,
                bookmarked: true,
                ..chapter(1, 11, 5)
            },
            chapter(9, 2, 6),
        ],
        ..book("10", "Lin")
    }];
    merge(dir, &[("VeneraNext", &b)])?;
    let work = &get(dir, id)?["work"];
    assert_eq!(work["progress"]["key"], "local-1");
    assert_eq!(work["progress"]["page"], 0);
    assert_eq!(work["progress"]["total"], 8);
    assert_eq!(work["progress"]["bookmarked"], true);
    assert_eq!(work["binding"]["source_id"], "js:reader");
    Ok(())
}

#[test]
fn reused_chapter_key_on_source_switch_keeps_distinct_numbers() -> Result<()> {
    let root = tempdir()?;
    let dir = root.path();
    let a = [Entry {
        chapters: vec![chapter(1, 5, 10)],
        ..book("/a", "Lin")
    }];
    merge(dir, &[("Komikku", &a)])?;
    let shelf = list(dir)?;
    let id = shelf["works"][0]["id"].as_str().unwrap();
    progress(dir, id, &chapter(1, 6, 15), "old", "a", false)?;
    let next = Chapter {
        key: "/chapter/1".into(),
        ..chapter(2, 0, 20)
    };
    progress(dir, id, &next, "new", "b", false)?;
    assert_eq!(merge(dir, &[("Komikku", &a)])?["unchanged"], 1);
    let work = &get(dir, id)?["work"];
    assert_eq!(work["chapter_count"], 2);
    assert_eq!(work["chapters"][0]["page"], 6);
    assert_eq!(work["progress"], json!(next));
    Ok(())
}

#[test]
fn first_episode_history_is_distinct_from_unopened_metadata() -> Result<()> {
    let root = tempdir()?;
    let dir = root.path();
    let a = [Entry {
        chapters: vec![chapter(1, 0, 900), chapter(2, 0, 950)],
        ..book("/a", "Lin")
    }];
    merge(dir, &[("Komikku", &a)])?;
    assert!(list(dir)?["works"][0]["progress"].is_null());
    let b = [Entry {
        chapters: vec![Chapter {
            key: "1".into(),
            title: "1".into(),
            ..chapter(1, 0, 10)
        }],
        ..book("10", "Lin")
    }];
    merge(dir, &[("VeneraNext", &b)])?;
    let work = &list(dir)?["works"][0];
    assert_eq!(work["progress"]["key"], "1");
    assert_eq!(work["progress"]["page"], 0);
    assert_eq!(work["progress"]["updated_ms"], 10);
    assert_eq!(work["read_count"], 0);
    assert_eq!(
        merge(dir, &[("Komikku", &a), ("VeneraNext", &b)])?["unchanged"],
        2
    );
    Ok(())
}

#[test]
fn komikku_history_only_keeps_first_page_without_marking_read() -> Result<()> {
    let root = tempdir()?;
    let dir = root.path();
    let history = Chapter {
        key: "/chapter/1".into(),
        updated_ms: 100,
        ..Default::default()
    };
    let entries = [Entry {
        chapters: vec![history.clone(), chapter(2, 0, 200)],
        ..book("/a", "Lin")
    }];
    let batch = [("Komikku", &entries[..])];
    merge(dir, &batch)?;
    let work = &list(dir)?["works"][0];
    assert_eq!(work["progress"], json!(history));
    assert_eq!(work["read_count"], 0);
    assert_eq!(merge(dir, &batch)?["unchanged"], 1);
    Ok(())
}

#[test]
fn old_summary_backfills_without_rebinding_and_conflict_survives_replay() -> Result<()> {
    let root = tempdir()?;
    let dir = root.path();
    let old = [Entry {
        source: "Venera/42".into(),
        ..book("1", "Lin")
    }];
    merge(dir, &[("VeneraNext", &old)])?;
    let shelf = list(dir)?;
    let id = shelf["works"][0]["id"].as_str().unwrap();
    progress(dir, id, &chapter(1, 5, 20), "manual", "my-key", false)?;
    let mut legacy = list(dir)?["works"][0].clone();
    for key in ["cover", "viewer", "viewer_conflict"] {
        legacy.as_object_mut().unwrap().remove(key);
    }
    open(dir)?.execute("UPDATE works SET summary=?1", [legacy.to_string()])?;
    assert_eq!(list(dir)?["works"][0]["cover"], "");
    assert_eq!(get(dir, id)?["work"]["viewer"], "");
    let updated = [Entry {
        source: "paper".into(),
        cover: "https://example.org/c.jpg".into(),
        viewer: "rtl".into(),
        ..old[0].clone()
    }];
    let batch = [("VeneraNext", &updated[..])];
    let plan = forecast(dir, &batch)?;
    assert_eq!(plan["merged"], 1);
    assert_eq!(get(dir, id)?["work"]["viewer"], "");
    check_counts(&plan, &merge(dir, &batch)?);
    let detail = get(dir, id)?;
    let work = &detail["work"];
    assert_eq!(work["viewer"], "rtl");
    assert_eq!(work["cover"], updated[0].cover);
    assert_eq!(work["binding"], legacy["binding"]);
    assert_eq!(work["progress"], legacy["progress"]);
    assert_eq!(work["origins"].as_array().unwrap().len(), 1);
    assert_eq!(work["origins"][0]["source"], "paper");
    let conflicting = [Entry {
        viewer: "ltr".into(),
        ..book("/1", "Lin")
    }];
    let all = [
        ("Komikku", &conflicting[..]),
        ("VeneraNext", &updated[..]),
        ("VeneraNext", &old[..]),
    ];
    assert_eq!(merge(dir, &all)?["total"], 1);
    assert_eq!(merge(dir, &all)?["unchanged"], 3);
    let detail = get(dir, id)?;
    assert_eq!(detail["work"]["viewer"], "");
    assert!(detail["work"].get("viewer_conflict").is_none());
    assert_eq!(detail["work"]["binding"], legacy["binding"]);
    assert_eq!(detail["work"]["progress"], legacy["progress"]);
    Ok(())
}

#[test]
fn legacy_device_record_without_first_page_field_still_guards_binding() -> Result<()> {
    let root = tempdir()?;
    let dir = root.path();
    merge(dir, &[("Komikku", &[book("/a", "Lin")])])?;
    let shelf = list(dir)?;
    let id = shelf["works"][0]["id"].as_str().unwrap();
    let local = chapter(1, 0, 25);
    progress(dir, id, &local, "current", "b", false)?;
    let legacy =
        json!([{"chapter":local,"active":true,"device":true,"aliases":["key:/chapter/1"]}]);
    open(dir)?.execute("UPDATE details SET chapters=?1", [legacy.to_string()])?;
    progress(dir, id, &chapter(2, 6, 20), "old", "a", false)?;
    let work = &get(dir, id)?["work"];
    assert_eq!(work["binding"]["source_id"], "current");
    assert_eq!(work["chapters"].as_array().unwrap().len(), 1);
    assert_eq!(work["chapters"][0]["has_position"], true);
    assert_eq!(work["chapters"][0]["last_read_ms"], 25);
    assert_eq!(serde_json::from_value::<Chapter>(work["chapters"][0].clone())?, local);
    Ok(())
}


#[test]
fn aidoku_opaque_keys_split_volumes_and_fill_metadata_in_both_orders() -> Result<()> {
    let entry = |key:&str, read:bool, page:usize| Entry {
        chapters:vec![Chapter { key:key.into(), read, volume:Some(3.), number:Some(12.75),
            title:key.into(), page,total:12,visited:true,updated_ms:if read {100} else {200},
            ..Default::default() }],
        ..book("dial","Q")
    };
    let a=entry("read?mid=11&cid=22",true,11);
    let b=entry("read?cid=22&mid=11",false,2);
    let mut history=a.clone();
    history.chapters[0].number=None;
    history.chapters[0].volume=None;
    let mut slash=b.clone();
    slash.key="dial/".into();
    for rows in [[&a,&b,&history],[&history,&b,&a],[&b,&a,&history]] {
        let root=tempdir()?;
        let dir=root.path();
        for row in rows {
            merge(dir,&[("Aidoku",std::slice::from_ref(row))])?;
        }
        let w=list(dir)?["works"][0].clone();
        assert_eq!(w["chapter_count"],2);
        assert_eq!(w["read_count"],1);
        assert_eq!(w["progress"]["page"],2);
        assert_eq!(w["progress"]["read"],false);
        assert_eq!(w["progress"]["key"],b.chapters[0].key);
        let id=w["id"].as_str().unwrap();
        let details=get(dir,id)?;
        let chapters=details["work"]["chapters"].as_array().unwrap();
        assert!(chapters.iter().all(|c|c["volume"]==3.0 && c["number"]==12.75));
        let both=[a.clone(),b.clone()];
        assert_eq!(merge(dir,&[("Aidoku",&both)])?["unchanged"],2);
        assert_eq!(merge(dir,&[("Aidoku",std::slice::from_ref(&slash))])?["total"],2);
        let mut position = b.chapters[0].clone();
        position.page=5;
        progress(dir,id,&position,"aidoku:42","dial",false)?;
        assert_eq!(get(dir,id)?["work"]["chapter_count"],2);
        assert_eq!(get(dir,id)?["work"]["progress"]["key"],position.key);
        assert_eq!(get(dir,id)?["work"]["progress"]["read"],false);
    }
    Ok(())
}


#[test]
fn replay_unscoped_aidoku_does_not_double_the_shelf() -> Result<()> {
    let root = tempdir()?;
    let dir = root.path();
    let items = [Entry {
        chapters: vec![Chapter { key:"alpha".into(), read:true, ..chapter(1,11,100) },
                       Chapter { key:"beta".into(), read:false, ..chapter(1,2,200) }],
        ..book("dial","Q")
    }];
    let batch = [("Aidoku",&items[..])];
    merge(dir,&batch)?;
    let shelf=list(dir)?;
    let id=shelf["works"][0]["id"].as_str().unwrap();
    let before=get(dir,id)?;
    {
        let db=open(dir)?;
        let raw:String=db.query_row("SELECT chapters FROM details WHERE id=?1",[id],|r|r.get(0))?;
        let mut rows:Value=serde_json::from_str(&raw)?;
        for row in rows.as_array_mut().unwrap() {row.as_object_mut().unwrap().remove("aidoku");}
        db.execute("UPDATE details SET chapters=?1 WHERE id=?2",params![rows.to_string(),id])?;
    }
    forecast(dir,&batch)?;
    assert_eq!(get(dir,id)?,before);
    merge(dir,&batch)?;
    assert_eq!(get(dir,id)?,before);
    assert_eq!(merge(dir,&batch)?["unchanged"],1);
    Ok(())
}
