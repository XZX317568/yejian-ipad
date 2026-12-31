//! Only the extension DB stores the versioned per-link ledger. The reader
//! still reads and writes its ordinary schema-4 position. Read eligibility,
//! check the rendered page, and project a choice under one SQLite writer lock.
use super::{Link, wire::*};
use crate::{http_util::now_millis, state::AppState};
use anyhow::{Result, ensure};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::{collections::BTreeSet, sync::atomic::Ordering, time::Duration};
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Row {
    pub head: Option<Head>,
    pub fork: Option<Conflict>,
    // An in-flight change is immutable until the host returns a receipt.
    pub pending: Option<Change>,
    // Last observed local position when queuing a resolution/reset.
    pub expected: Option<Position>,
}
impl Row {
    pub fn revision(&self) -> Option<u64> {
        self.head.as_ref().map(|h| h.revision)
    }
    pub fn host(&self) -> Option<Position> {
        self.head.as_ref().and_then(|h| h.value)
    }
    pub fn peer(&self) -> Option<Position> {
        self.fork
            .as_ref()
            .map(|f| f.proposal.value)
            .unwrap_or_else(|| self.host())
    }
}
#[derive(Clone, Debug)]
pub(super) struct Book {
    pub count: u32,
    pub current: Option<Position>,
}
pub(super) struct Store<'a> {
    pub db: &'a Connection,
    pub link: &'a Link,
    private: BTreeSet<String>,
    pub changed: bool,
}
pub(super) fn transact<T>(
    state: &AppState,
    link: &Link,
    f: impl FnOnce(&mut Store<'_>) -> Result<T>,
) -> Result<T> {
    ensure!(
        !state.incognito.load(Ordering::Acquire),
        "隐身模式已暂停同步"
    );
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let mut db = Connection::open_with_flags(state.data_dir.join("yejian_v6.sqlite3"), flags)?;
    db.busy_timeout(Duration::from_secs(4))?;
    let library = state.data_dir.join("library.sqlite3");
    ensure!(library.is_file(), "书库尚未就绪");
    db.execute(
        "ATTACH DATABASE ?1 AS shelf",
        [library
            .to_str()
            .ok_or_else(|| anyhow::anyhow!("书库目录不可用"))?],
    )?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let private = crate::vault::protected_ids(&tx)?;
    let mut s = Store {
        db: &tx,
        link,
        private,
        changed: false,
    };
    let value = f(&mut s)?;
    let notify = s.changed;
    ensure!(
        !state.incognito.load(Ordering::Acquire),
        "隐身模式已暂停同步"
    );
    // Commit and revoke have a defined ordering. An obsolete session cannot
    // commit after stop has returned, including a cancelled blocking worker.
    let current = state.continuity.0.read();
    ensure!(
        current.as_deref().is_some_and(|l| std::ptr::eq(l, link)),
        "连接已关闭"
    );
    tx.commit()?;
    drop(current);
    if notify {
        state.sse.emit(
            "library_changed",
            serde_json::json!({"kind":"reading_position"}),
        );
    }
    Ok(value)
}
impl Store<'_> {
    fn key(&self, name: &str) -> String {
        format!("continuity:2:{}:{}", self.link.slot, name)
    }
    pub fn get<T: DeserializeOwned>(&self, name: &str) -> Result<Option<T>> {
        let raw: Option<String> = self
            .db
            .query_row(
                "SELECT value FROM kv_store WHERE key=?1",
                [self.key(name)],
                |r| r.get(0),
            )
            .optional()?;
        Ok(raw.map(|s| serde_json::from_str(&s)).transpose()?)
    }
    pub fn put(&self, name: &str, data: &impl Serialize) -> Result<()> {
        self.db.execute(
            "INSERT INTO kv_store(key,value,updated_at) VALUES(?1,?2,?3)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at
            WHERE kv_store.value IS NOT excluded.value",
            params![self.key(name), serde_json::to_string(data)?, now_millis()],
        )?;
        Ok(())
    }
    pub fn row(&self, id: &str) -> Result<Row> {
        Ok(self.get(&format!("book:{id}"))?.unwrap_or_default())
    }
    pub fn save(&mut self, id: &str, row: &Row) -> Result<()> {
        self.put(&format!("book:{id}"), row)?;
        self.changed = true;
        Ok(())
    }
    pub fn seq(&self) -> Result<u64> {
        Ok(self.get("seq")?.unwrap_or(0))
    }
    pub fn advance(&self) -> Result<u64> {
        let n = self
            .seq()?
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("进度版本超限"))?;
        self.put("seq", &n)?;
        Ok(n)
    }
    pub fn book(&self, id: &str) -> Result<Option<Book>> {
        if !self.link.books.contains(id) || self.private.contains(id) {
            return Ok(None);
        }
        // Source-linked archives also have a per-edition position and vault.
        // Never duplicate them as stand-alone local books.
        let b = self
            .db
            .query_row(
                "SELECT page_count,current_page,page_fraction,progress_at IS NOT NULL
            FROM shelf.books b WHERE id=?1 AND removed=0 AND page_count>0
              AND NOT EXISTS(SELECT 1 FROM shelf.chapter_links WHERE book_id=b.id)
              AND NOT EXISTS(SELECT 1 FROM shelf.chapter_aliases WHERE book_id=b.id)
              AND NOT EXISTS(SELECT 1 FROM download_tasks WHERE book_id=b.id)
              AND NOT EXISTS(SELECT 1 FROM book_extras WHERE book_id=b.id AND
                (deleted_at IS NOT NULL OR explicitly_unread<>0 OR completed<>0))",
                [id],
                |r| {
                    let pos = Position {
                        page: r.get(1)?,
                        page_fraction: r.get::<_, f64>(2)? as f32,
                    };
                    Ok(Book {
                        count: r.get(0)?,
                        current: r.get::<_, bool>(3)?.then_some(pos),
                    })
                },
            )
            .optional()?;
        if let Some(b) = &b {
            ensure!(b.current.is_none_or(|v| v.valid(b.count)), "本机进度异常")
        }
        Ok(b)
    }
    pub fn project(&mut self, id: &str, b: &Book, v: Option<Position>) -> Result<()> {
        ensure!(v.is_none_or(|p| p.valid(b.count)), "页码超出原卷");
        if b.current == v {
            return Ok(());
        }
        let time = now_millis();
        let pos = v.unwrap_or(Position {
            page: 0,
            page_fraction: 0.0,
        });
        let written = self.db.execute(
            "UPDATE shelf.books SET current_page=?2,page_fraction=?3,
            last_read_at=?4,progress_at=?4,updated_at=?5 WHERE id=?1 AND removed=0",
            params![
                id,
                pos.page,
                pos.page_fraction as f64,
                v.map(|_| time),
                time
            ],
        )?;
        ensure!(written == 1, "本机漫画状态已改变");
        self.changed = true;
        Ok(())
    }
    pub fn settled(&self, conflict: &Conflict, head: &Head) -> Result<()> {
        self.put(
            &format!("resolved:{}", conflict.conflict_id),
            &(conflict, head, "resolved"),
        )
    }
}
