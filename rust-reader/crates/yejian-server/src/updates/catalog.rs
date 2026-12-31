//! Check only complete source snapshots and apply them to both tables atomically.
//! The network wait deliberately takes place outside the transaction.
use super::Target;
use crate::routes::reading_group::follow;
use crate::extra_db::{ExtraDb, FollowedWorkRecord};
use crate::online_shelf::{make_work_key, read_online_work_conn, recompute_unread_count_conn};
use anyhow::Result;
use std::collections::HashSet;
use yejian_sources::unified::UnifiedChapter;

pub(crate) fn latest_chapter(rows: &[UnifiedChapter]) -> Option<&UnifiedChapter> {
    let first = rows.first()?;
    // Compare only columns that form a total order for this catalog. A single
    // missing volume must not turn every unnumbered extra into "volume 0".
    let volumes = rows
        .iter()
        .all(|c| c.volume_number.is_some_and(f64::is_finite));
    let numbers = rows
        .iter()
        .all(|c| c.chapter_number.is_some_and(f64::is_finite));
    let dates = rows.iter().all(|c| c.date_uploaded.is_some_and(|d| d > 0));
    let rank = |c: &UnifiedChapter| {
        (
            if volumes { c.volume_number } else { None },
            if numbers { c.chapter_number } else { None },
            if dates { c.date_uploaded } else { None },
        )
    };
    Some(rows.iter().skip(1).fold(
        first,
        |best, row| {
            if rank(row) > rank(best) { row } else { best }
        },
    ))
}

pub(super) type Snapshot = std::result::Result<Vec<UnifiedChapter>, &'static str>;

fn complete<'a>(
    rows: &'a [UnifiedChapter],
    work: &FollowedWorkRecord,
    total: usize,
) -> Option<&'a UnifiedChapter> {
    if rows.is_empty() || rows.len() < total {
        return None;
    }
    let mut keys = HashSet::with_capacity(rows.len());
    if rows
        .iter()
        .any(|row| row.key.trim().is_empty() || !keys.insert(row.key.as_str()))
        || work
            .known_chapter_keys
            .iter()
            .chain(work.latest_chapter_key.iter())
            .any(|k| !keys.contains(k.as_str()))
    {
        return None;
    }
    latest_chapter(rows)
}

pub(super) fn apply(
    db: &ExtraDb,
    target: Target,
    snapshot: Snapshot,
    revision: u64,
    now: i64,
) -> Result<Option<(usize, bool)>> {
    let mut conn = db.lock_conn()?;
    let tx = conn.transaction()?;
    if crate::vault::revision(&tx)? != revision {
        return Ok(None);
    }
    let original = target.work;
    if follow::revision(&tx, &original)? != target.preference_revision {
        return Ok(None);
    }
    let key = &original.work_key;
    if make_work_key(&original.source_id, &original.manga_key) != *key {
        return Ok(None);
    }
    let current = ExtraDb::read_followed_conn(&tx, key)?;
    let mut work = match current {
        Some(row)
            if target.persisted
                && row.source_id == original.source_id
                && row.manga_key == original.manga_key
                && row.last_checked_at == original.last_checked_at
                && row.updated_at == original.updated_at =>
        {
            row
        }
        None if !target.persisted => original.clone(),
        // Unfollowed, migrated, or refreshed by a different check in the meantime.
        _ => return Ok(None),
    };
    let shelf = read_online_work_conn(&tx, key)?;
    if shelf.as_ref().is_some_and(|w| {
        w.source_id != work.source_id
            || w.manga_key != work.manga_key
            || (!target.persisted && !w.in_library && w.added_at > 0)
    }) {
        return Ok(None);
    }
    let total = shelf.as_ref().map_or(0, |w| w.total_chapters);
    let checked = snapshot.as_ref().map_err(|why| *why).and_then(|rows| {
        complete(rows, &work, total)
            .map(|latest| (rows, latest))
            .ok_or("incomplete")
    });
    work.last_checked_at = Some(now);
    let outcome = match checked {
        Ok((rows, latest)) => {
            let added = rows.len() - work.known_chapter_keys.iter().collect::<HashSet<_>>().len();
            let visible_added = follow::publish(&tx, &work, rows, now)?.unwrap_or(added);
            work.known_chapter_keys = rows.iter().map(|row| row.key.clone()).collect();
            work.latest_chapter_key = Some(latest.key.clone());
            work.latest_chapter = Some(if !latest.title.trim().is_empty() {
                latest.title.clone()
            } else if let Some(n) = latest.chapter_number {
                format!("第 {n} 话")
            } else {
                latest.key.clone()
            });
            work.unread_count =
                recompute_unread_count_conn(&tx, key, &work.known_chapter_keys, rows.len())?;
            if added > 0 || work.updated_at == 0 {
                work.updated_at = now;
            }
            work.health = "healthy".into();
            work.last_error = None;
            ExtraDb::sync_followed_conn(&tx, &work)?;
            (visible_added, false)
        }
        Err(why) => {
            work.health = why.into();
            // Never persist raw extension errors (headers, query tokens and device paths).
            work.last_error = Some(
                match why {
                    "incomplete" => "目录不完整，已保留上次的章节和阅读位置。",
                    "challenge_required" => "来源需要网页验证。",
                    "auth_required" => "请先登录原来源。",
                    "offline" => "原来源暂时无法连接。",
                    "disabled" => "原来源已停用，可在来源管理中重新启用。",
                    _ => "未能从原来源取得章节。",
                }
                .into(),
            );
            (0, true)
        }
    };
    ExtraDb::write_followed_conn(&tx, &work)?;
    tx.commit()?;
    Ok(Some(outcome))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::online_shelf::OnlineWorkUpsert;

    fn chapter(key: &str, vol: f64, n: f64) -> UnifiedChapter {
        UnifiedChapter {
            key: key.into(),
            title: format!("episode {key}"),
            chapter_number: Some(n),
            volume_number: Some(vol),
            date_uploaded: None,
            scanlator: None,
            lang: None,
            url: None,
        }
    }
    fn target(db: &ExtraDb) -> Result<Target> {
        Ok(Target {
            preference_revision: None,
            work: db.get_followed_work("js:book::A")?.unwrap(),
            persisted: true,
            book_id: None,
        })
    }

    #[test]
    fn latest_by_volume_then_decimal_or_upload() {
        let mut rows = [
            chapter("s1", 1., 9.),
            chapter("s2", 2., 1.),
            chapter("extra", 2., 1.5),
        ];
        assert_eq!(latest_chapter(&rows).unwrap().key, "extra");
        rows.reverse();
        assert_eq!(latest_chapter(&rows).unwrap().key, "extra");
        for (i, c) in rows.iter_mut().enumerate() {
            c.chapter_number = None;
            c.volume_number = None;
            c.date_uploaded = Some(10 + i as i64);
        }
        assert_eq!(latest_chapter(&rows).unwrap().key, "s1");
        rows[0].date_uploaded = None;
        assert_eq!(latest_chapter(&rows).unwrap().key, "extra");
    }
    fn setup() -> Result<(tempfile::TempDir, ExtraDb)> {
        let dir = tempfile::tempdir()?;
        let db = ExtraDb::open(dir.path())?;
        crate::vault::initialize(&db, false)?;
        db.upsert_online_work(OnlineWorkUpsert {
            source_id: "js:book".into(),
            manga_key: "A".into(),
            in_library: Some(true),
            title: Some("星际".into()),
            known_chapter_keys: Some(vec!["a".into(), "b".into()]),
            total_chapters: Some(2),
            latest_chapter_key: Some("b".into()),
            ..Default::default()
        })?;
        Ok((dir, db))
    }
    fn valid() -> Snapshot {
        Ok(vec![
            chapter("a", 1., 1.),
            chapter("b", 1., 2.),
            chapter("c", 2., 1.),
        ])
    }

    #[test]
    fn bad_snapshots_leave_both_catalogs_intact_then_recover() -> Result<()> {
        let (_dir, db) = setup()?;
        let rev = crate::vault::revision(&*db.lock_conn()?)?;
        let a = chapter("a", 1., 1.);
        let b = chapter("b", 1., 2.);
        let before = target(&db)?.work;
        for bad in [
            Ok(vec![]),
            Ok(vec![a.clone()]),
            Ok(vec![a.clone(), chapter("x", 2., 1.)]),
            Ok(vec![a.clone(), b.clone(), b.clone()]),
            Ok(vec![a, b, chapter(" ", 2., 1.)]),
            Err("offline"),
        ] {
            assert_eq!(apply(&db, target(&db)?, bad, rev, 100)?, Some((0, true)));
            let work = target(&db)?.work;
            assert_eq!(work.known_chapter_keys, before.known_chapter_keys);
            assert_eq!(work.updated_at, before.updated_at);
            assert_eq!(work.latest_chapter_key.as_deref(), Some("b"));
            assert_eq!(
                db.get_online_work(&work.work_key)?.unwrap().total_chapters,
                2
            );
        }
        let pending = target(&db)?;
        db.record_online_progress(serde_json::from_value(
            serde_json::json!({"source_id":"js:book","manga_key":"A",
            "chapter_key":"a","page":3,"page_count":4,"completed":true}),
        )?)?;
        assert_eq!(apply(&db, pending, valid(), rev, 101)?, Some((1, false)));
        let work = target(&db)?.work;
        assert_eq!((work.health.as_str(), work.last_error), ("healthy", None));
        assert_eq!(work.latest_chapter_key.as_deref(), Some("c"));
        let online = db.get_online_work(&work.work_key)?.unwrap();
        assert_eq!(
            (
                online.total_chapters,
                online.unread_count,
                work.unread_count,
                online.last_page
            ),
            (3, 2, 2, 3)
        );
        Ok(())
    }

    #[test]
    fn selected_arrivals_do_not_recount_the_other_group() -> Result<()> {
        let (_dir, db) = setup()?;
        let rev = crate::vault::revision(&*db.lock_conn()?)?;
        let mut pending = target(&db)?;
        let id = r#"reading-group:1:["js:book","A"]"#;
        db.lock_conn()?.execute(
            "INSERT INTO kv_store(key,value,updated_at) VALUES(?1,?2,7)",
            [id, r#"{"name":"A","chapter_keys":["a"]}"#],
        )?;
        pending.preference_revision = Some(7);
        let mut rows = valid().unwrap();
        rows[0].scanlator = Some(" A ".into());
        rows[2].scanlator = Some("B".into());
        let before = pending.work.updated_at;
        assert_eq!(apply(&db, pending, Ok(rows.clone()), rev, 501)?, Some((0, false)));
        let mut pending = target(&db)?;
        assert_eq!(pending.work.known_chapter_keys.len(), 3);
        let view = follow::summary(&*db.lock_conn()?, &pending.work)?.unwrap();
        assert_eq!(view["latest_chapter_key"], "a");
        assert_eq!(view["unread_count"], 1);
        let scope = follow::read_scope(&*db.lock_conn()?, &pending.work)?;
        assert_eq!(scope["revision"], 7);
        assert_eq!(scope["group"]["keys"], serde_json::json!(["a"]));
        assert_eq!(scope["known_keys"], serde_json::json!(["a","b","c"]));
        assert_eq!(view["updated_at"], before);
        pending.preference_revision = Some(7);
        let mut added = chapter("d", 2., 2.5);
        added.scanlator = Some("A".into());
        rows.push(added);
        assert_eq!(apply(&db, pending, Ok(rows), rev, 502)?, Some((1, false)));
        let w = target(&db)?.work;
        let view = follow::summary(&*db.lock_conn()?, &w)?.unwrap();
        assert_eq!(view["latest_chapter_key"], "d");
        let scope = follow::read_scope(&*db.lock_conn()?, &w)?;
        assert_eq!(scope["group"]["latest_key"], "d");
        assert_eq!(scope["group"]["keys"], serde_json::json!(["a","d"]));
        // A check can add d without a detail visit. A later browse or A/B/A
        // invalidates this proof even if the selected name hasn't changed.
        assert_eq!(scope["group"]["current"], true);
        db.lock_conn()?.execute(
            "UPDATE kv_store SET updated_at=updated_at+1 WHERE key=?1", [id],
        )?;
        let stale = follow::read_scope(&*db.lock_conn()?, &w)?;
        assert_eq!(stale["group"]["current"], false);
        assert_eq!(stale["revision"], 8);
        assert_eq!(view["updated_at"], 502);
        assert_eq!(w.unread_count, 4);
        Ok(())
    }

    #[test]
    fn changed_preference_version_discards_inflight_directory() -> Result<()> {
        let (_dir, db) = setup()?;
        let rev = crate::vault::revision(&*db.lock_conn()?)?;
        let mut pending = target(&db)?;
        pending.preference_revision = Some(1);
        db.lock_conn()?.execute(
            "INSERT INTO kv_store(key,value,updated_at) VALUES(?1,?2,3)",
            [r#"reading-group:1:["js:book","A"]"#, r#"{"name":"A","chapter_keys":["a"]}"#],
        )?;
        assert_eq!(apply(&db, pending, valid(), rev, 99)?, None);
        assert_eq!(target(&db)?.work.known_chapter_keys.len(), 2);
        Ok(())
    }

    #[test]
    fn no_cross_source_rewrite_stale_overwrite_or_resurrection() -> Result<()> {
        let (_dir, db) = setup()?;
        let rev = crate::vault::revision(&*db.lock_conn()?)?;
        let mut wrong = target(&db)?;
        wrong.work.source_id = "js:same-title".into();
        assert!(db.sync_online_work_from_followed(&wrong.work).is_err());
        assert_eq!(apply(&db, wrong, valid(), rev, 20)?, None);
        let older = target(&db)?;
        assert_eq!(
            apply(&db, target(&db)?, valid(), rev, 22)?,
            Some((1, false))
        );
        assert_eq!(apply(&db, older, Err("offline"), rev, 23)?, None);
        let pending = target(&db)?;
        db.remove_online_work("js:book::A", true)?;
        assert_eq!(apply(&db, pending, valid(), rev, 24)?, None);
        assert!(db.get_followed_work("js:book::A")?.is_none());
        assert_eq!(
            db.get_online_work("js:book::A")?.unwrap().source_id,
            "js:book"
        );
        Ok(())
    }

    #[test]
    fn shelf_and_follow_rollback_together() -> Result<()> {
        let (_dir, db) = setup()?;
        let rev = crate::vault::revision(&*db.lock_conn()?)?;
        db.lock_conn()?.execute_batch("CREATE TRIGGER reject_follow BEFORE UPDATE ON followed_works BEGIN SELECT RAISE(ABORT, 'reject'); END;")?;
        assert!(apply(&db, target(&db)?, valid(), rev, 25).is_err());
        assert_eq!(db.get_online_work("js:book::A")?.unwrap().total_chapters, 2);
        assert_eq!(target(&db)?.work.known_chapter_keys.len(), 2);
        Ok(())
    }
}
