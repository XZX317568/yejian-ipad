//! Local, additive identity map. Never copy progress between two page sequences.
use crate::extra_db::ExtraDb;
use crate::online_shelf::{OnlineWorkRecord, make_work_key};
use anyhow::{Result, bail};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub(crate) fn init(conn: &Connection) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    let version: i64 = tx.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version > 2 {
        bail!("unsupported supplemental database version: {version}");
    }
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS online_editions (
            work_key TEXT PRIMARY KEY, stable_key TEXT NOT NULL,
            source_id TEXT NOT NULL, manga_key TEXT NOT NULL, title TEXT NOT NULL,
            source_name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS online_editions_by_book ON online_editions(stable_key);
        CREATE TABLE IF NOT EXISTS chapter_anchors (
           work_key TEXT NOT NULL, chapter_key TEXT NOT NULL, page INTEGER NOT NULL,
           page_count INTEGER NOT NULL, visual_anchor TEXT NOT NULL,
           PRIMARY KEY(work_key,chapter_key),
           FOREIGN KEY(work_key,chapter_key) REFERENCES chapter_read_states(work_key,chapter_key)
             ON DELETE CASCADE
        );
        PRAGMA user_version=2;",
    )?;
    tx.commit()?;
    Ok(())
}

#[derive(Deserialize, Serialize, Clone, Debug)]
pub(crate) struct Edition {
    pub source_id: String,
    pub manga_key: String,
    pub title: String,
    pub source_name: String,
}
impl Edition {
    fn key(&self) -> String {
        make_work_key(&self.source_id, &self.manga_key)
    }
    fn validate(&self) -> Result<()> {
        if self.source_id.trim().is_empty()
            || self.source_id.contains("::")
            || self.manga_key.trim().is_empty()
            || self.title.trim().is_empty()
            || self.source_id.trim() != self.source_id
            || self.manga_key.trim() != self.manga_key
        {
            bail!("invalid edition identity");
        }
        Ok(())
    }
}

#[derive(Deserialize)]
pub(crate) struct LinkRequest {
    pub origin: Edition,
    pub active: Edition,
    pub candidates: Vec<Edition>,
    #[serde(default)]
    pub confirmed: bool,
}

#[derive(Default, Serialize)]
pub(crate) struct BookLinks {
    pub stable_key: String,
    pub editions: Vec<Edition>,
    pub active_key: Option<String>,
    pub in_library: bool,
}

fn stable(conn: &Connection, key: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT stable_key FROM online_editions WHERE work_key=?1",
            [key],
            |row| row.get(0),
        )
        .optional()?)
}

impl ExtraDb {
    pub(crate) fn link_editions(&self, body: LinkRequest) -> Result<String> {
        if body.candidates.len() > 128 {
            bail!("too many editions");
        }
        let mut editions = BTreeMap::new();
        for item in [&body.origin, &body.active]
            .into_iter()
            .chain(&body.candidates)
        {
            item.validate()?;
            editions.entry(item.key()).or_insert(item);
        }
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        let mut existing = BTreeSet::new();
        for key in editions.keys() {
            if let Some(group) = stable(&tx, key)? {
                existing.insert(group);
            }
        }
        // Never join two independent collections just because a search returned both.
        if existing.len() > 1 {
            bail!("versions already linked to different books");
        }
        let group = existing.pop_first().unwrap_or_else(|| body.origin.key());
        for (key, item) in editions {
            tx.execute("INSERT INTO online_editions(work_key,stable_key,source_id,manga_key,title,source_name)
                VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(work_key) DO NOTHING",
                params![key,group,item.source_id,item.manga_key,item.title,item.source_name])?;
        }
        if body.confirmed {
            tx.execute(
                "UPDATE online_editions SET active=(work_key=?2) WHERE stable_key=?1",
                params![group, body.active.key()],
            )?;
        }
        tx.commit()?;
        Ok(group)
    }

    pub(crate) fn edition_groups(&self, key: Option<&str>) -> Result<BTreeMap<String, BookLinks>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare("SELECT e.stable_key,e.source_id,e.manga_key,e.title,e.source_name,
                e.active,COALESCE(w.in_library,0)
            FROM online_editions e LEFT JOIN online_works w ON e.work_key=w.work_key
            WHERE ?1 IS NULL OR e.stable_key=(SELECT stable_key FROM online_editions WHERE work_key=?1)
            ORDER BY e.rowid")?;
        let mut rows = stmt.query([key])?;
        let mut groups = BTreeMap::new();
        while let Some(row) = rows.next()? {
            let stable_key: String = row.get(0)?;
            let group = groups
                .entry(stable_key.clone())
                .or_insert_with(|| BookLinks {
                    stable_key,
                    ..Default::default()
                });
            let item = Edition {
                source_id: row.get(1)?,
                manga_key: row.get(2)?,
                title: row.get(3)?,
                source_name: row.get(4)?,
            };
            if row.get::<_, bool>(5)? {
                group.active_key = Some(item.key());
            }
            group.in_library |= row.get::<_, bool>(6)?;
            group.editions.push(item);
        }
        Ok(groups)
    }

    pub(crate) fn unshelve_editions(&self, key: &str) -> Result<bool> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        let Some(group) = stable(&tx, key)? else {
            drop(tx);
            drop(conn);
            return self.remove_online_work(key, true);
        };
        tx.execute("DELETE FROM followed_works WHERE work_key IN (SELECT work_key FROM online_editions WHERE stable_key=?1)",[&group])?;
        let n=tx.execute("UPDATE online_works SET in_library=0 WHERE work_key IN (SELECT work_key FROM online_editions WHERE stable_key=?1)",[&group])?;
        tx.commit()?;
        Ok(n > 0)
    }
}

// Preserve the latest actual source's chapter and page together. Only shelf metadata is shared.
pub(crate) fn project(
    works: Vec<OnlineWorkRecord>,
    groups: &BTreeMap<String, BookLinks>,
) -> Vec<(OnlineWorkRecord, Option<&BookLinks>)> {
    let mut indexed: BTreeMap<_, _> = works.into_iter().map(|w| (w.work_key.clone(), w)).collect();
    let mut out = Vec::new();
    for group in groups.values() {
        let mut members: Vec<_> = group
            .editions
            .iter()
            .filter_map(|e| indexed.remove(&e.key()))
            .collect();
        members.sort_by_key(|w| {
            (
                w.last_read_at,
                Some(&w.work_key) == group.active_key.as_ref(),
                w.in_library,
                w.updated_at,
            )
        });
        let Some(mut current) = members.pop() else {
            continue;
        };
        if !current.in_library {
            if let Some(owner) = members.iter().find(|w| w.in_library) {
                current.in_library = true;
                current.category.clone_from(&owner.category);
                current.added_at = owner.added_at;
            }
        }
        out.push((current, Some(group)));
    }
    out.extend(indexed.into_values().map(|w| (w, None)));
    out.sort_by_key(|(w, _)| std::cmp::Reverse((w.last_read_at, w.updated_at)));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::online_shelf::{OnlineProgressInput, OnlineWorkUpsert};
    fn edition(id: &str) -> Edition {
        Edition {
            source_id: id.into(),
            manga_key: "book".into(),
            title: "星海".into(),
            source_name: id.into(),
        }
    }
    fn pair(a: &str, b: &str) -> LinkRequest {
        LinkRequest {
            origin: edition(a),
            active: edition(b),
            candidates: vec![],
            confirmed: true,
        }
    }
    #[test]
    fn restart_and_rollback_keep_each_anchor() {
        let dir = tempfile::tempdir().unwrap();
        {
            let db = ExtraDb::open(dir.path()).unwrap();
            db.upsert_online_work(OnlineWorkUpsert {
                source_id: "a".into(),
                manga_key: "book".into(),
                category: Some("漫画".into()),
                ..Default::default()
            })
            .unwrap();
            for (id, page) in [("a", 6), ("b", 8)] {
                let p: OnlineProgressInput = serde_json::from_value(serde_json::json!({
                    "source_id":id,"manga_key":"book","chapter_key":id,"page":page,"page_count":20
                }))
                .unwrap();
                db.record_online_progress(p).unwrap();
            }
            assert_eq!(db.link_editions(pair("a", "b")).unwrap(), "a::book");
        }
        let db = ExtraDb::open(dir.path()).unwrap();
        let groups = db.edition_groups(None).unwrap();
        let view = project(db.list_online_works(false, false, "", "").unwrap(), &groups);
        assert_eq!(view.len(), 1);
        let book = &view[0].0;
        assert!(book.in_library);
        assert_eq!(
            (&*book.source_id, book.last_page, &*book.category),
            ("b", 8, "漫画")
        );
        assert_eq!(db.get_online_work("a::book").unwrap().unwrap().last_page, 6);
        db.link_editions(pair("c", "d")).unwrap();
        assert!(db.link_editions(pair("b", "c")).is_err());
        assert_eq!(
            db.edition_groups(Some("a::book")).unwrap()["a::book"]
                .editions
                .len(),
            2
        );
        assert!(db.unshelve_editions("b::book").unwrap());
        assert!(!db.get_online_work("a::book").unwrap().unwrap().in_library);
        assert_eq!(db.get_online_work("b::book").unwrap().unwrap().last_page, 8);
    }
}
