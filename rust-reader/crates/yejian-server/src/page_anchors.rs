//! Optional local image descriptors. Never store page URLs, cookies, or raw images.
use crate::extra_db::{ChapterReadState, ExtraDb};
use anyhow::{Result, bail};
use rusqlite::{Connection, params};
use serde_json::{Value, json};

pub(crate) fn write(
    conn: &Connection,
    state: &ChapterReadState,
    descriptor: Option<&str>,
) -> Result<()> {
    let text = descriptor.unwrap_or_default();
    if text.len() > 4096 || text.contains("://") || text.contains("data:") {
        bail!("invalid page descriptor");
    }
    if state.explicitly_unread || text.is_empty() {
        conn.execute(
            "DELETE FROM chapter_anchors WHERE work_key=?1 AND chapter_key=?2",
            params![state.work_key, state.chapter_key],
        )?;
    } else {
        conn.execute(
            "INSERT INTO chapter_anchors(work_key,chapter_key,page,page_count,visual_anchor)
          VALUES(?1,?2,?3,?4,?5)
          ON CONFLICT(work_key,chapter_key) DO UPDATE SET
          page=excluded.page,page_count=excluded.page_count,visual_anchor=excluded.visual_anchor",
            params![
                state.work_key,
                state.chapter_key,
                state.current_page as i64,
                state.page_count as i64,
                text
            ],
        )?;
    }
    Ok(())
}

impl ExtraDb {
    pub(crate) fn chapters_with_anchors(&self, work_key: &str) -> Result<Value> {
        let conn = self.lock_conn()?;
        let mut stmt=conn.prepare(
            "SELECT s.chapter_key,s.current_page,s.page_count,s.completed,s.explicitly_unread,s.updated_at,a.visual_anchor,p.page_fraction
            FROM chapter_read_states s LEFT JOIN chapter_anchors a
              ON a.work_key=s.work_key AND a.chapter_key=s.chapter_key
                AND a.page=s.current_page AND a.page_count=s.page_count AND s.explicitly_unread=0
            LEFT JOIN chapter_positions p
              ON p.work_key=s.work_key AND p.chapter_key=s.chapter_key
                AND p.page=s.current_page AND p.page_count=s.page_count
                AND p.state_updated_at=s.updated_at AND s.explicitly_unread=0
            WHERE s.work_key=?1")?;
        let mut rows = stmt.query([work_key])?;
        let mut result = json!({});
        while let Some(row) = rows.next()? {
            let key: String = row.get(0)?;
            let mut state = json!({"work_key":work_key,"chapter_key":key,
                "current_page":row.get::<_,i64>(1)?,"page_count":row.get::<_,i64>(2)?,
                "completed":row.get::<_,bool>(3)?,"explicitly_unread":row.get::<_,bool>(4)?,
                "updated_at":row.get::<_,i64>(5)?});
            if let Some(anchor) = row.get::<_, Option<String>>(6)? {
                state["visual_anchor"] = json!(anchor);
            }
            if let Some(fraction) = row.get::<_, Option<f64>>(7)? {
                state["page_fraction"] = json!(fraction);
            }
            result[&key] = state;
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::online_shelf::OnlineProgressInput;
    fn input(page: usize, text: Option<&str>) -> OnlineProgressInput {
        serde_json::from_value(
            json!({"source_id":"a","manga_key":"x","chapter_key":"1","page":page,
            "page_count":12,"visual_anchor":text}),
        )
        .unwrap()
    }
    #[test]
    fn descriptor_is_atomic_scoped_and_optional() {
        let d = tempfile::tempdir().unwrap();
        let db = ExtraDb::open(d.path()).unwrap();
        db.record_online_progress(input(4, Some("v1:1234")))
            .unwrap();
        drop(db);
        let db = ExtraDb::open(d.path()).unwrap();
        assert_eq!(
            db.chapters_with_anchors("a::x").unwrap()["1"]["visual_anchor"],
            "v1:1234"
        );
        assert_eq!(db.chapters_with_anchors("b::x").unwrap(), json!({}));
        assert!(
            db.record_online_progress(input(5, Some(&"x".repeat(4097))))
                .is_err()
        );
        assert_eq!(db.get_online_work("a::x").unwrap().unwrap().last_page, 4);
        assert_eq!(
            db.chapters_with_anchors("a::x").unwrap()["1"]["current_page"],
            4
        );
        db.record_online_progress(input(6, None)).unwrap();
        assert!(
            db.chapters_with_anchors("a::x").unwrap()["1"]
                .get("visual_anchor")
                .is_none()
        );
        db.record_online_progress(input(7, Some("v1:456"))).unwrap();
        db.remove_online_work("a::x", false).unwrap();
        let conn = db.lock_conn().unwrap();
        assert_eq!(
            conn.query_row("SELECT count(*) FROM chapter_anchors", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
}
