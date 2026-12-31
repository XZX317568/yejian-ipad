//! Confirm read flags across sources. Page numbers and visual anchors belong to one edition.
use std::collections::{HashMap, HashSet};

use anyhow::{Result, ensure};
use rusqlite::{OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Serialize;
use yejian_sources::unified::{MigrationPreview, UnifiedChapter, UnifiedSourceHub};

use super::{MigrationChapterInput, MigrationRequest, now_millis};
use crate::{extra_db::ExtraDb, online_shelf::make_work_key};

#[cfg(test)]
mod tests;

fn valid_key(key: &str) -> bool {
    !key.is_empty() && key.trim() == key && !key.contains('\0')
}

pub(super) fn valid_works(body: &MigrationRequest) -> bool {
    let valid_source = |s: &str| valid_key(s) && !s.contains("::") && !s.ends_with(':');
    valid_source(&body.from_source_id)
        && valid_source(&body.to_source_id)
        && valid_key(&body.from_manga_key)
        && valid_key(&body.to_manga_key)
        && make_work_key(&body.from_source_id, &body.from_manga_key)
            != make_work_key(&body.to_source_id, &body.to_manga_key)
}

pub(super) fn valid_chapters(old: &[MigrationChapterInput], new: &[UnifiedChapter]) -> bool {
    let mut old_ids = HashSet::new();
    let mut new_ids = HashSet::new();
    !new.is_empty()
        && old
            .iter()
            .all(|c| valid_key(&c.chapter_id) && old_ids.insert(&c.chapter_id))
        && new
            .iter()
            .all(|c| valid_key(&c.key) && new_ids.insert(&c.key))
}

#[derive(Serialize)]
pub(super) struct Outcome {
    ok: bool,
    complete: bool,
    pub(super) migrated_chapters: usize,
    already_present: usize,
    conflicts: usize,
    needs_confirmation: usize,
    preserved_unmatched: usize,
    omitted_source_chapters: usize,
    old_follow_removed: bool,
    pub(super) preview: MigrationPreview,
}

// A work_key is concatenated, so also verify the stored identity before touching either work.
fn known_keys(tx: &Transaction<'_>, source: &str, manga: &str) -> Result<Option<Vec<String>>> {
    let key = make_work_key(source, manga);
    let mismatched: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM online_works
                       WHERE work_key=?1 AND (source_id<>?2 OR manga_key<>?3)
                       UNION ALL SELECT 1 FROM followed_works
                       WHERE work_key=?1 AND (source_id<>?2 OR manga_key<>?3))",
        params![key, source, manga],
        |row| row.get(0),
    )?;
    ensure!(!mismatched, "inconsistent migration identity");
    let json: Option<String> = tx
        .query_row(
            "SELECT known_chapters_json FROM followed_works WHERE work_key=?1",
            [&key],
            |row| row.get(0),
        )
        .optional()?;
    Ok(json.map(|raw| serde_json::from_str(&raw)).transpose()?)
}

// Compare semantic states only: page numbers cannot be compared across editions.
fn states(tx: &Transaction<'_>, work: &str) -> Result<HashMap<String, &'static str>> {
    let mut stmt = tx.prepare(
        "SELECT chapter_key, completed, explicitly_unread, current_page
         FROM chapter_read_states WHERE work_key=?1",
    )?;
    let rows = stmt.query_map([work], |row| {
        let state = if row.get::<_, bool>(2)? {
            "explicitly_unread"
        } else if row.get::<_, bool>(1)? {
            "completed"
        } else if row.get::<_, i64>(3)? > 0 {
            "in_progress"
        } else {
            "untouched"
        };
        Ok((row.get::<_, String>(0)?, state))
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

// The wire format carries only a zero-based page index. A page-zero row
// can still have progress; never invent a page offset to communicate that.
fn first_pages(
    conn: &rusqlite::Connection,
    work: &str,
    preview: &mut MigrationPreview,
) -> Result<HashSet<String>> {
    let mut stmt = conn.prepare(
        "SELECT s.chapter_key FROM chapter_read_states s
         LEFT JOIN online_works w ON w.work_key=s.work_key AND w.last_chapter_key=s.chapter_key
         LEFT JOIN chapter_anchors a ON a.work_key=s.work_key AND a.chapter_key=s.chapter_key
             AND a.page=s.current_page AND a.page_count=s.page_count
         LEFT JOIN chapter_positions p ON p.work_key=s.work_key AND p.chapter_key=s.chapter_key
             AND p.page=s.current_page AND p.page_count=s.page_count AND p.state_updated_at=s.updated_at
         WHERE s.work_key=?1 AND s.current_page=0 AND s.completed=0 AND s.explicitly_unread=0
           AND (p.page_fraction>0 OR
             (p.page_fraction IS NULL AND w.last_page=s.current_page AND w.last_page_count=s.page_count AND w.last_page_fraction>0)
             OR length(trim(a.visual_anchor))>0)",
    )?;
    let keys = stmt
        .query_map([work], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<HashSet<_>>>()?;
    for item in &mut preview.items {
        if item.preserve_read_state == "untouched" && keys.contains(&item.old_chapter_id) {
            item.preserve_read_state = "in_progress".into();
            let note = "原作第 1 页已有阅读位置，请在目标版本重新确认画面。";
            item.warning = Some(match item.warning.take() {
                Some(reason) => format!("{reason} {note}"),
                None => note.into(),
            });
        }
    }
    Ok(keys)
}

pub(super) fn preview(
    db: &ExtraDb,
    body: &MigrationRequest,
    old: &[MigrationChapterInput],
    new: &[UnifiedChapter],
) -> Result<MigrationPreview> {
    let mut result =
        UnifiedSourceHub::preview_migration(&body.from_source_id, &body.to_source_id, old, new);
    // Keep supporting stateless previews without a manga key.
    if !body.from_manga_key.is_empty() {
        let from = make_work_key(&body.from_source_id, &body.from_manga_key);
        let conn = db.lock_conn()?;
        first_pages(&conn, &from, &mut result)?;
    }
    Ok(result)
}

pub(super) fn apply(
    db: &ExtraDb,
    body: &MigrationRequest,
    old: &[MigrationChapterInput],
    new: &[UnifiedChapter],
) -> Result<Outcome> {
    let mut preview =
        UnifiedSourceHub::preview_migration(&body.from_source_id, &body.to_source_id, old, new);
    let from = make_work_key(&body.from_source_id, &body.from_manga_key);
    let to = make_work_key(&body.to_source_id, &body.to_manga_key);
    let mut conn = db.lock_conn()?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let now = now_millis();
    let origin = known_keys(&tx, &body.from_source_id, &body.from_manga_key)?;
    let target = known_keys(&tx, &body.to_source_id, &body.to_manga_key)?;
    let mut original = states(&tx, &from)?;
    // Recheck under the same transaction as the writes, even for explicit input.
    for key in first_pages(&tx, &from, &mut preview)? {
        original.insert(key, "in_progress");
    }
    let existing = states(&tx, &to)?;
    let submitted: HashSet<_> = old.iter().map(|c| &c.chapter_id).collect();
    // Explicit input may be just one downloaded chapter, not the entire tracked series.
    let omitted = origin
        .iter()
        .flatten()
        .chain(original.keys())
        .filter(|key| !submitted.contains(*key))
        .collect::<HashSet<_>>();
    let mut result = Outcome {
        ok: true,
        complete: false,
        migrated_chapters: 0,
        already_present: 0,
        conflicts: 0,
        needs_confirmation: 0,
        preserved_unmatched: preview.unmatched_count,
        omitted_source_chapters: omitted.len(),
        old_follow_removed: false,
        preview,
    };
    {
        let mut insert = tx.prepare(
            "INSERT INTO chapter_read_states
             (work_key,chapter_key,completed,explicitly_unread,updated_at)
             VALUES (?1,?2,?3,?4,?5)",
        )?;
        for item in &result.preview.items {
            let Some(key) = item.new_chapter_key.as_deref() else {
                continue;
            };
            let state = item.preserve_read_state.as_str();
            if original
                .get(&item.old_chapter_id)
                .is_some_and(|&saved| saved != state)
            {
                result.conflicts += 1;
                continue;
            }
            // A title suggestion is not a confirmed mapping, even if both sides look alike.
            if item.match_kind == "title_fuzzy" {
                result.needs_confirmation += 1;
                continue;
            }
            if state == "untouched" {
                continue;
            }
            if let Some(&saved) = existing.get(key) {
                if saved == state && state != "in_progress" {
                    result.already_present += 1;
                } else {
                    result.conflicts += 1;
                }
                continue;
            }
            if state == "in_progress" {
                result.needs_confirmation += 1;
                continue;
            }
            ensure!(
                matches!(state, "completed" | "explicitly_unread"),
                "unknown read state"
            );
            let count = insert.execute(params![
                to,
                key,
                state == "completed",
                state == "explicitly_unread",
                now
            ])?;
            ensure!(count == 1, "chapter not written");
            result.migrated_chapters += 1;
        }
    }
    save_follow(&tx, body, &to, new, target.unwrap_or_default(), now)?;

    result.complete = result.preview.matched_count > 0
        && result.preserved_unmatched == 0
        && result.conflicts == 0
        && result.needs_confirmation == 0
        && result.omitted_source_chapters == 0;
    if body.remove_old_follow && result.complete && origin.is_some() {
        let removed = tx.execute(
            "DELETE FROM followed_works WHERE work_key=?1 AND source_id=?2 AND manga_key=?3",
            params![from, body.from_source_id, body.from_manga_key],
        )?;
        ensure!(removed == 1, "original follow not changed");
        result.old_follow_removed = true;
    }
    tx.commit()?;
    Ok(result)
}

fn save_follow(
    tx: &Transaction<'_>,
    body: &MigrationRequest,
    work: &str,
    new: &[UnifiedChapter],
    previous: Vec<String>,
    now: i64,
) -> Result<()> {
    // A partial catalog must not truncate the destination's existing update history.
    let mut keys: Vec<_> = new.iter().map(|c| c.key.as_str()).collect();
    let mut seen: HashSet<_> = keys.iter().copied().collect();
    keys.extend(
        previous
            .iter()
            .map(String::as_str)
            .filter(|&key| seen.insert(key)),
    );
    let actual = states(tx, work)?;
    let unread = keys
        .iter()
        .filter(|&&k| actual.get(k) != Some(&"completed"))
        .count();
    let title = body
        .to_title
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&body.to_manga_key);
    let latest = crate::updates::latest_chapter(new)
        .ok_or_else(|| anyhow::anyhow!("empty migration catalog"))?;
    let written = tx.execute(
        "INSERT INTO followed_works
         (work_key,source_id,manga_key,title,cover_url,unread_count,latest_chapter,
          latest_chapter_key,known_chapters_json,updated_at,last_checked_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?10)
         ON CONFLICT(work_key) DO UPDATE SET
           unread_count=excluded.unread_count, known_chapters_json=excluded.known_chapters_json,
           updated_at=CASE WHEN followed_works.unread_count=excluded.unread_count
                             AND followed_works.known_chapters_json=excluded.known_chapters_json
                           THEN followed_works.updated_at
                           ELSE MAX(followed_works.updated_at,excluded.updated_at) END",
        params![
            work,
            body.to_source_id,
            body.to_manga_key,
            title,
            body.to_cover_url,
            unread as i64,
            latest.title,
            latest.key,
            serde_json::to_string(&keys)?,
            now
        ],
    )?;
    ensure!(written == 1, "target follow not saved");
    tx.execute(
        "UPDATE online_works SET unread_count=?2, total_chapters=MAX(total_chapters,?3)
         WHERE work_key=?1",
        params![work, unread as i64, keys.len() as i64],
    )?;
    Ok(())
}
