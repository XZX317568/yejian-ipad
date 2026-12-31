//! Durable on-device chapter identity. A queue entry is never a media file.
//! Backfill only the completed, still readable downloads of older clients.
use crate::{
    extra_db::{DownloadTaskRecord, ExtraDb},
    online_shelf::make_work_key,
};
use anyhow::Result;
use std::collections::{HashMap, HashSet};
use yejian_core::{Book, ChapterLink, ChapterMetadata, Library};

/// Cache only successful directory checks, never file access failures. A new
/// handle on every lookup is essential: Windows sharing violations do not
/// change metadata. Folders have no single reliable revision and are rescanned.
#[derive(Default)]
pub(crate) struct MediaIndex {
    valid: parking_lot::Mutex<HashMap<String, (u64, std::time::SystemTime, usize)>>,
}
impl MediaIndex {
    pub(crate) fn available(&self, lib: &Library, book: &Book) -> bool {
        if book.page_count == 0 {
            return false;
        }
        if book.archive_path.is_dir() {
            return lib.check_chapter_media(&book.id).is_ok();
        }
        let Ok(file) = std::fs::File::open(&book.archive_path) else {
            return false;
        };
        let Ok(meta) = file.metadata() else {
            return false;
        };
        if !meta.is_file() || meta.len() == 0 {
            return false;
        }
        let Ok(time) = meta.modified() else {
            return lib.check_chapter_media(&book.id).is_ok();
        };
        let revision = (meta.len(), time, book.page_count);
        if self.valid.lock().get(&book.id) == Some(&revision) {
            return true;
        }
        if lib.check_chapter_media(&book.id).is_err() {
            return false;
        }
        let mut valid = self.valid.lock();
        if valid.len() >= 16_384 {
            valid.clear();
        }
        valid.insert(book.id.clone(), revision);
        true
    }
}

fn complete(task: &DownloadTaskRecord, book: &Book) -> bool {
    task.status == "completed"
        && task.failed_pages == 0
        && task.completed_pages == task.total_pages
        && task.total_pages == book.page_count
        && task.book_id.as_deref() == Some(book.id.as_str())
        && book.page_count > 0
}

pub(crate) fn metadata(task: &DownloadTaskRecord) -> ChapterMetadata {
    ChapterMetadata {
        source_id: task.source_id.clone(),
        manga_id: task.manga_key.clone(),
        manga_title: task.manga_title.clone(),
        chapter_id: task.chapter_key.clone(),
        chapter_title: task.chapter_title.clone(),
        chapter_number: task.chapter_number,
        volume_number: task.volume_number,
    }
}

pub(crate) fn backfill(library: &Library, db: &ExtraDb) -> Result<usize> {
    let tasks = db.list_download_tasks()?;
    if !tasks
        .iter()
        .any(|t| t.status == "completed" && t.book_id.is_some())
    {
        return Ok(0);
    }
    let mut linked = HashSet::new();
    for link in library.list_all_chapter_links()? {
        let m = link.metadata;
        linked.insert((m.source_id, m.manga_id, m.chapter_id));
    }
    let mut count = 0;
    // list_download_tasks is newest first. Existing durable associations win.
    for task in tasks.iter().filter(|t| t.status == "completed") {
        let key = (
            task.source_id.clone(),
            task.manga_key.clone(),
            task.chapter_key.clone(),
        );
        if linked.contains(&key) {
            continue;
        }
        let Some(id) = task.book_id.as_deref() else {
            continue;
        };
        let Ok(book) = library.get_book(id) else {
            continue;
        };
        if !complete(task, &book) || library.check_chapter_media(id).is_err() {
            continue;
        }
        if library.link_downloaded_chapter(id, &metadata(task)).is_ok() {
            linked.insert(key);
            count += 1;
        } else {
            log::warn!("retained a legacy download record whose chapter could not be attached");
        }
    }
    Ok(count)
}

/// Never use an alternate link to read a private edition through a shared CBZ.
pub(crate) struct Inventory {
    pub aliases: HashMap<String, Vec<ChapterLink>>,
    pub blocked: HashSet<String>,
}

impl Inventory {
    pub fn load(
        lib: &Library,
        db: &ExtraDb,
        primary: &HashMap<String, ChapterLink>,
    ) -> Result<Self> {
        let mut aliases = HashMap::<String, Vec<ChapterLink>>::new();
        for item in lib.list_chapter_aliases()? {
            aliases.entry(item.book_id.clone()).or_default().push(item);
        }
        let mut blocked = HashSet::new();
        let hidden = private_works(db)?;
        if !hidden.is_empty() {
            for link in primary.values().chain(aliases.values().flatten()) {
                let m = &link.metadata;
                if hidden.contains(&link.book_id)
                    || hidden.contains(&make_work_key(&m.source_id, &m.manga_id))
                {
                    blocked.insert(link.book_id.clone());
                }
            }
        }
        Ok(Self { aliases, blocked })
    }
}

pub(crate) fn private_works(db: &ExtraDb) -> Result<HashSet<String>> {
    let conn = db.lock_conn()?;
    let mut hidden = crate::vault::local_ids(&conn)?;
    if hidden.is_empty() {
        return Ok(hidden);
    }
    let mut stmt = conn.prepare("SELECT work_key, stable_key FROM online_editions")?;
    let entries = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (key, root) in &entries {
        if hidden.contains(key) {
            hidden.insert(root.clone());
        }
    }
    for (key, root) in entries {
        if hidden.contains(&root) {
            hidden.insert(key);
        }
    }
    Ok(hidden)
}

/// A cached WebView response is not proof the backing file still exists.
pub(crate) fn check_progress(
    state: &crate::state::AppState,
    id: &str,
    input: &crate::online_shelf::OnlineProgressInput,
) -> Result<()> {
    let book = state.library.get_book(id)?;
    anyhow::ensure!(
        book.page_count == input.page_count && input.page < book.page_count,
        "download page changed"
    );
    anyhow::ensure!(
        state.extra_db.get_book_extra(id)?.deleted_at.is_none(),
        "download removed"
    );
    let hidden = private_works(&state.extra_db)?;
    anyhow::ensure!(!hidden.contains(id), "download hidden");
    let mut found = false;
    for link in state.library.chapter_links_for_book(id)? {
        let m = &link.metadata;
        anyhow::ensure!(
            !hidden.contains(&make_work_key(&m.source_id, &m.manga_id)),
            "download hidden"
        );
        found |= m.source_id == input.source_id
            && m.manga_id == input.manga_key
            && m.chapter_id == input.chapter_key;
    }
    anyhow::ensure!(
        found && state.media.available(&state.library, &book),
        "download no longer readable"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn backfill_is_conservative_idempotent_and_not_a_queue_dependency() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let library = Library::open(dir.path())?;
        let db = ExtraDb::open(dir.path())?;
        crate::vault::initialize(&db, false)?;
        let archive = dir.path().join("a.cbz");
        {
            let mut zip = zip::ZipWriter::new(std::fs::File::create(&archive)?);
            zip.start_file("1.png", zip::write::SimpleFileOptions::default())?;
            let mut png = std::io::Cursor::new(Vec::new());
            image::DynamicImage::new_rgb8(25, 25).write_to(&mut png, image::ImageFormat::Png)?;
            zip.write_all(&png.into_inner())?;
            zip.finish()?;
        }
        let book = library.import(&archive)?;
        for (key, status, pages) in [
            ("first", "completed", 1),
            ("second", "completed", 1),
            ("bad", "completed", 2),
            ("partial", "failed", 1),
        ] {
            db.lock_conn()?.execute(
                "INSERT INTO download_tasks(
                id,source_id,manga_key,manga_title,chapter_key,chapter_title,status,book_id,
                total_pages,completed_pages,created_at,updated_at)
                VALUES(?1,'demo','m','book',?1,?1,?2,?3,?4,?4,1,1)",
                rusqlite::params![key, status, book.id, pages],
            )?;
        }
        assert_eq!(backfill(&library, &db)?, 2);
        assert_eq!(backfill(&library, &db)?, 0);
        db.delete_download_task("first")?;
        db.delete_download_task("second")?;
        assert_eq!(library.list_all_chapter_links()?.len(), 2);
        assert_eq!(library.list_chapter_aliases()?.len(), 1);
        library.remove_from_library(&book.id)?;
        assert!(library.list_all_chapter_links()?.is_empty());
        Ok(())
    }
}
