//! Check a chapter's backing media against the index that the reader uses.
//! Never manufacture replacement pages or change any library state.
use crate::{
    Library, db,
    pages::{SourceKind, scan_source},
};
use anyhow::{Result, ensure};
use std::fs::File;

impl Library {
    /// Validate the archive directory, including page order, sizes and the
    /// original ZIP directory CRCs. Payload checks still run on page read.
    pub fn check_chapter_media(&self, id: &str) -> Result<()> {
        let stored = {
            let conn = self.lock_db()?;
            db::require_book(&conn, &self.root, id, false)?
        };
        let kind = SourceKind::from_db(&stored.kind)?;
        let path = &stored.book.archive_path;
        let entries = scan_source(kind, path)?;
        ensure!(
            entries.len() == stored.book.page_count && !entries.is_empty(),
            "chapter page count changed"
        );
        let expected = {
            let conn = self.lock_db()?;
            let mut stmt = conn.prepare_cached(
                "SELECT page_index,entry_index,entry_name,size,crc32 FROM pages
                 WHERE book_id=?1 ORDER BY page_index",
            )?;
            let mut rows = stmt.query([id])?;
            for (page, entry) in entries.iter().enumerate() {
                let row = rows
                    .next()?
                    .ok_or_else(|| anyhow::anyhow!("incomplete page index"))?;
                let crc = row.get::<_, Option<i64>>(4)?.map(|value| value as u32);
                ensure!(
                    row.get::<_, usize>(0)? == page
                        && row.get::<_, usize>(1)? == entry.entry_index
                        && row.get::<_, String>(2)? == entry.entry_name
                        && row.get::<_, u64>(3)? == entry.size
                        && crc == entry.crc32,
                    "chapter directory changed"
                );
            }
            rows.next()?.is_none()
        };
        ensure!(expected, "extra indexed page");
        if kind == SourceKind::Directory {
            for entry in entries {
                let path = crate::util::safe_join(path, &entry.entry_name)?;
                ensure!(
                    File::open(path)?.metadata()?.len() == entry.size,
                    "page unavailable"
                );
            }
        }
        Ok(())
    }
}
