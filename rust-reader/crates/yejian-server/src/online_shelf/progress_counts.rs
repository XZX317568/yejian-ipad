//! Progress writes and mark operations are not catalog publications. A transient
//! directory can have more rows and still be missing a previously read chapter.
use super::{OnlineWorkRecord, recompute_unread_count_conn};
use anyhow::Result;
use rusqlite::Connection;
use std::collections::HashSet;

pub(super) fn counts(
    conn: &Connection,
    work_key: &str,
    shelf: Option<&OnlineWorkRecord>,
    known: &[String],
    hint: Option<&[String]>,
    declared: Option<usize>,
) -> Result<(usize, usize)> {
    let previous = shelf.map_or(0, |w| w.total_chapters).max(known.len());
    // Once the source has supplied chapter identities, only the updates
    // transaction is allowed to extend that baseline. Some legacy works
    // have only a count, or a partial set and a larger declared count.
    let followed = !known.is_empty() || shelf.is_some_and(|w| w.in_library);
    let mut total = previous;
    let mut keys = known;
    if let Some(rows) = hint {
        let eligible = !rows.is_empty()
            && rows.len() >= previous
            && (!followed || previous == 0 || rows.len() == previous)
            && declared.is_none_or(|n| n == rows.len());
        if eligible && known.len() < rows.len() {
            let mut seen = HashSet::with_capacity(rows.len());
            if rows
                .iter()
                .all(|k| !k.trim().is_empty() && seen.insert(k.as_str()))
                && known.iter().all(|k| seen.contains(k.as_str()))
                && shelf
                    .and_then(|w| w.latest_chapter_key.as_ref())
                    .is_none_or(|k| seen.contains(k.as_str()))
            {
                total = rows.len();
                keys = rows;
            }
        }
    } else if !followed && previous == 0 {
        // Older readers can provide just a count for a first history record.
        total = declared.unwrap_or(0);
    }
    Ok((
        total,
        recompute_unread_count_conn(conn, work_key, keys, total)?,
    ))
}

#[cfg(test)]
mod tests {
    use super::super::{ChapterMarkItem, ExtraDb, OnlineWorkUpsert};
    use anyhow::Result;
    use serde_json::json;

    #[test]
    fn rejected_keys_cannot_reenter_through_reading_or_marks() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = ExtraDb::open(dir.path())?;
        let original: Vec<String> = ["a", "b", "c", "d"].map(String::from).into();
        let work = db.upsert_online_work(OnlineWorkUpsert {
            source_id: "js:book".into(),
            manga_key: "m".into(),
            in_library: Some(true),
            known_chapter_keys: Some(original.clone()),
            latest_chapter_key: Some("d".into()),
            total_chapters: Some(4),
            ..Default::default()
        })?;
        let mark = |key: &str, read: bool, hint: &[String]| {
            db.batch_mark_online_chapters(
                "js:book",
                "m",
                &[ChapterMarkItem {
                    chapter_key: key.into(),
                    page_count: None,
                }],
                read,
                !read,
                Some(hint),
            )
        };
        assert_eq!(mark("c", true, &original)?, 3);
        for (rows, n) in [
            (vec!["a", "b", "x", "d"], 4),
            (vec!["a", "b", "x", "d", "extra"], 5),
            (vec!["a", "b", "c", "d", "extra"], 5),
            (vec!["a", "b", "b", "d"], 4),
            (vec!["a", "b", " ", "d"], 4),
            (vec!["a", "b", "c", "d"], 55),
            (vec![], 90),
            (vec!["d"], 1),
        ] {
            let keys: Vec<_> = rows.into_iter().map(String::from).collect();
            let (saved, _) = db.record_online_progress(serde_json::from_value(json!({
                "source_id":"js:book", "manga_key":"m", "chapter_key":"d",
                "page_count":6,"page":1,"known_chapter_keys":keys,"total_chapters":n
            }))?)?;
            assert_eq!(
                (saved.total_chapters, saved.unread_count, saved.last_page),
                (4, 3, 1)
            );
            assert_eq!(mark("a", true, &keys)?, 2);
            assert_eq!(mark("a", false, &keys)?, 3);
            let follow = db.get_followed_work(&work.work_key)?.unwrap();
            assert_eq!(follow.known_chapter_keys, original);
            assert_eq!(follow.unread_count, 3);
            assert!(db.map_chapter_read_states(&work.work_key)?["c"].completed);
        }
        Ok(())
    }

    #[test]
    fn history_still_accepts_a_first_complete_hint() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = ExtraDb::open(dir.path())?;
        let (saved, _) = db.record_online_progress(serde_json::from_value(json!({
            "source_id":"js:book","manga_key":"history","chapter_key":"b","page":2,"page_count":3,
            "known_chapter_keys":["a","b","c"],"total_chapters":3
        }))?)?;
        assert_eq!(
            (saved.total_chapters, saved.unread_count, saved.in_library),
            (3, 2, false)
        );
        assert!(db.get_followed_work(&saved.work_key)?.is_none());
        Ok(())
    }
}
