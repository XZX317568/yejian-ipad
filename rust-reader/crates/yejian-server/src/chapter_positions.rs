//! Local-only per-chapter fractions. The old state/wire/backup models stay unchanged.
//! No backfill: absence means unknown, while zero is an actual saved fraction.
use crate::extra_db::ChapterReadState;
use crate::extra_db::ExtraDb;
use anyhow::{Result, ensure};
use rusqlite::{Connection, params};

pub(crate) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS chapter_positions (
    work_key TEXT NOT NULL,
    chapter_key TEXT NOT NULL,
    page INTEGER NOT NULL,
    page_count INTEGER NOT NULL,
    state_updated_at INTEGER NOT NULL,
    page_fraction REAL NOT NULL CHECK(page_fraction >= 0 AND page_fraction <= 1),
    PRIMARY KEY(work_key, chapter_key),
    FOREIGN KEY(work_key, chapter_key) REFERENCES chapter_read_states(work_key, chapter_key)
        ON DELETE CASCADE
);
CREATE TRIGGER IF NOT EXISTS invalidate_chapter_position
AFTER UPDATE ON chapter_read_states
BEGIN
    DELETE FROM chapter_positions WHERE work_key=OLD.work_key AND chapter_key=OLD.chapter_key;
END;
";

pub(crate) fn init(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

// Called after the chapter/anchor writes in the same progress transaction.
// All legacy state writers invalidate their old tuple via the trigger; they
// must not implicitly claim a fraction they did not supply.
pub(crate) fn write(conn: &Connection, state: &ChapterReadState, fraction: f32) -> Result<()> {
    ensure!(
        fraction.is_finite() && (0.0..=1.0).contains(&fraction),
        "invalid page fraction"
    );
    conn.execute(
        "INSERT INTO chapter_positions(work_key,chapter_key,page,page_count,state_updated_at,page_fraction)
         VALUES(?1,?2,?3,?4,?5,?6)
         ON CONFLICT(work_key,chapter_key) DO UPDATE SET
             page=excluded.page,page_count=excluded.page_count,
             state_updated_at=excluded.state_updated_at,page_fraction=excluded.page_fraction",
        params![state.work_key, state.chapter_key, state.current_page as i64,
            state.page_count as i64, state.updated_at, f64::from(fraction)],
    )?;
    Ok(())
}

impl ExtraDb {
    // A local archive's primary chapter link is also a real position writer.
    // Keep the old flag-only upsert separate: it cannot supply a new fraction.
    pub(crate) fn upsert_chapter_position(
        &self,
        state: &ChapterReadState,
        fraction: f32,
    ) -> Result<()> {
        ensure!(
            fraction.is_finite() && (0.0..=1.0).contains(&fraction),
            "invalid page fraction"
        );
        let mut state = state.clone();
        let fraction = if state.explicitly_unread {
            state.current_page = 0;
            state.completed = false;
            0.0
        } else {
            fraction
        };
        let mut guard = self.lock_conn()?;
        let tx = guard.transaction()?;
        Self::write_chapter_state(&tx, &state)?;
        crate::page_anchors::write(&tx, &state, None)?;
        write(&tx, &state, fraction)?;
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
