use std::path::PathBuf;
use anyhow::{Context, Result, bail};
use rusqlite::{OptionalExtension, params};

use crate::book::{Book, sanitize_fraction};
use crate::{DEFAULT_CATEGORY, Library, db};

impl Library {
    /// Lists visible books, newest read first, then newest update, then title.
    ///
    /// A non-empty `query` matches title, author or category with a
    /// case-insensitive SQLite `LIKE` pattern. `%`, `_` and `\` are escaped.
    pub fn list_books(&self, query: &str) -> Result<Vec<Book>> {
        let connection = self.lock_db()?;
        let trimmed = query.trim();
        let pattern = like_pattern(trimmed);
        let mut statement = connection
            .prepare(&format!(
                "SELECT {columns}
                 FROM books
                 WHERE removed = 0
                   AND (?1 = ''
                        OR title LIKE ?2 ESCAPE '\\'
                        OR author LIKE ?2 ESCAPE '\\'
                        OR category LIKE ?2 ESCAPE '\\')
                 ORDER BY last_read_at IS NULL ASC,
                          last_read_at DESC,
                          updated_at DESC,
                          title COLLATE NOCASE ASC",
                columns = db::BOOK_COLUMNS
            ))
            .context("prepare library list")?;
        let books = statement
            .query_map(params![trimmed, pattern], |row| {
                db::stored_from_row(&self.root, row)
            })
            .context("query library")?
            .collect::<rusqlite::Result<Vec<_>>>()
            .context("read library rows")?
            .into_iter()
            .map(|stored| stored.book)
            .collect();
        Ok(books)
    }

    /// Returns one visible book.
    pub fn get_book(&self, book_id: &str) -> Result<Book> {
        let connection = self.lock_db()?;
        let book = connection
            .query_row(
                &format!(
                    "SELECT {columns} FROM books WHERE id = ?1 AND removed = 0",
                    columns = db::BOOK_COLUMNS
                ),
                params![book_id],
                |row| db::stored_from_row(&self.root, row),
            )
            .optional()
            .context("read book")?
            .ok_or_else(|| anyhow::anyhow!("book not found: {book_id}"))?;
        Ok(book.book)
    }

    /// Saves reading progress at the top of a page.
    ///
    /// This keeps the original contract and stores `page_fraction = 0.0`.
    /// Callers that track continuous scrolling use [`Library::save_position`].
    pub fn save_progress(&self, book_id: &str, page: usize, private: bool) -> Result<()> {
        self.save_position(book_id, page, 0.0, private)
    }

    /// Saves reading progress, including the position inside the page.
    ///
    /// `page` is zero-based and may move backwards. `page_fraction` is the top
    /// edge of the viewport relative to the full image height: `0.0` is the
    /// top of the page, `1.0` is the bottom. Finite values outside that range
    /// are clamped, because continuous scrolling can overshoot by a rounding
    /// error; `NaN` and infinite values are rejected.
    ///
    /// When `private` is true the call validates the book, page and fraction
    /// but writes nothing: incognito reading must not change the saved page,
    /// fraction or `last_read_at`.
    pub fn save_position(
        &self,
        book_id: &str,
        page: usize,
        page_fraction: f32,
        private: bool,
    ) -> Result<()> {
        if !page_fraction.is_finite() {
            bail!("page_fraction must be a finite number");
        }
        let page_fraction = sanitize_fraction(page_fraction);
        let connection = self.lock_db()?;
        let stored = db::require_book(&connection, &self.root, book_id, false)?;
        if page >= stored.book.page_count {
            bail!(
                "page {page} is out of range for a {}-page book",
                stored.book.page_count
            );
        }
        if private {
            return Ok(());
        }
        connection
            .execute(
                "UPDATE books
                 SET current_page = ?1, page_fraction = ?2, last_read_at = ?3,
                     updated_at = ?3, progress_at = ?3
                 WHERE id = ?4 AND removed = 0",
                params![
                    page as i64,
                    page_fraction as f64,
                    crate::util::now_millis(),
                    book_id
                ],
            )
            .context("save reading progress")?;
        Ok(())
    }

    /// The first render can finish after a different reader or a paired
    /// device changed the position. A passive open only touches the exact
    /// snapshot it displayed; it can never assign a page or fraction.
    pub fn touch_position_if_current(
        &self,
        book_id: &str,
        page: usize,
        fraction: f32,
        last_read_at: Option<i64>,
    ) -> Result<bool> {
        let connection = self.lock_db()?;
        let changed = connection.execute(
            "UPDATE books SET last_read_at=?1, updated_at=?1, progress_at=?1
             WHERE id=?2 AND removed=0 AND current_page=?3 AND page_fraction=?4
               AND last_read_at IS ?5 AND current_page < page_count",
            params![crate::util::now_millis(), book_id, page, fraction as f64, last_read_at],
        ).context("confirm displayed reading position")?;
        Ok(changed == 1)
    }

    /// Moves a book to a category. An empty name stores the default category.
    pub fn set_category(&self, book_id: &str, category: &str) -> Result<()> {
        let category = category.trim();
        let category = if category.is_empty() {
            DEFAULT_CATEGORY
        } else {
            category
        };
        let connection = self.lock_db()?;
        let changed = connection
            .execute(
                "UPDATE books SET category = ?1, updated_at = ?2
                 WHERE id = ?3 AND removed = 0",
                params![category, crate::util::now_millis(), book_id],
            )
            .context("set book category")?;
        if changed == 0 {
            bail!("book not found: {book_id}");
        }
        Ok(())
    }

    /// Hides a book from the library without deleting its archive copy.
    ///
    /// Importing the same content again restores the row, keeping its saved
    /// progress and category.
    pub fn remove_from_library(&self, book_id: &str) -> Result<()> {
        let connection = self.lock_db()?;
        connection
            .execute(
                "UPDATE books SET removed = 1, updated_at = ?1
                 WHERE id = ?2 AND removed = 0",
                params![crate::util::now_millis(), book_id],
            )
            .context("remove book from library")?;
        Ok(())
    }

    /// Hard-purges an auto-cached chapter from disk and database with strict whitelist checks.
    ///
    /// Refuses to purge any book without a `chapter_links` association (local imports).
    /// Files are only deleted if strictly located within managed library directories.
    pub fn purge_auto_cached_chapter(&self, book_id: &str, downloads_cbz_name: Option<&str>) -> Result<bool> {
        let connection = self.lock_db()?;
        let is_linked: bool = connection
            .query_row("SELECT 1 FROM chapter_links WHERE book_id = ?1 LIMIT 1", params![book_id], |_| Ok(true))
            .optional()?.unwrap_or(false);
        if !is_linked { bail!("cannot purge book {book_id}: not an auto-cached source chapter link"); }

        let paths: Option<(String, Option<String>)> = connection
            .query_row("SELECT archive_path, cover_path FROM books WHERE id = ?1", params![book_id], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()?;
        let Some((archive_str, cover_opt)) = paths else { return Ok(false); };

        let safe_remove = |rel: &str, dir: PathBuf| {
            let path = crate::book::resolve_stored_path(&self.root, rel);
            if let (Ok(p), Ok(d)) = (path.canonicalize(), dir.canonicalize()) {
                if p.starts_with(&d) && p != d { let _ = std::fs::remove_file(&p); }
            } else if path.starts_with(&dir) && path != dir { let _ = std::fs::remove_file(&path); }
        };
        safe_remove(&archive_str, self.archives_dir());
        if let Some(cover_str) = cover_opt { safe_remove(&cover_str, self.covers_dir()); }

        if let Some(name) = downloads_cbz_name.filter(|n| !n.is_empty() && !n.contains('/') && !n.contains('\\') && !n.contains("..")) {
            let dl = self.root.join("downloads").join(name);
            if dl.is_file() { let _ = std::fs::remove_file(&dl); }
        }
        connection.execute("DELETE FROM books WHERE id = ?1", params![book_id])?;
        Ok(true)
    }

    /// Stores a string setting.
    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        let connection = self.lock_db()?;
        connection
            .execute(
                "INSERT INTO settings(key, value) VALUES(?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )
            .context("store setting")?;
        Ok(())
    }

    /// Reads a string setting. Missing keys return `None`.
    pub fn get_setting(&self, key: &str) -> Result<Option<String>> {
        let connection = self.lock_db()?;
        connection
            .query_row(
                "SELECT value FROM settings WHERE key = ?1",
                params![key],
                |row| row.get(0),
            )
            .optional()
            .context("read setting")
    }
}

fn like_pattern(query: &str) -> String {
    let mut pattern = String::with_capacity(query.len() + 2);
    pattern.push('%');
    for character in query.chars() {
        match character {
            '\\' | '%' | '_' => {
                pattern.push('\\');
                pattern.push(character);
            }
            other => pattern.push(other),
        }
    }
    pattern.push('%');
    pattern
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_pattern_escapes_sql_wildcards() {
        assert_eq!(like_pattern("a%b_c\\d"), "%a\\%b\\_c\\\\d%");
    }

    #[test]
    fn purge_auto_cached_chapter_deletes_only_managed_linked_files_and_rejects_local_imports() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let lib = Library::open(dir.path()).unwrap();

        // 1. Create a dummy comic archive and import as local book (unlinked)
        let archive_src = dir.path().join("local.cbz");
        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_pixel(2, 2, image::Rgb([128, 64, 32])).write_to(&mut png, image::ImageFormat::Png).unwrap();
        let mut writer = zip::ZipWriter::new(std::fs::File::create(&archive_src).unwrap());
        writer.start_file("01.png", zip::write::SimpleFileOptions::default()).unwrap();
        writer.write_all(png.get_ref()).unwrap();
        writer.finish().unwrap();
        let local_book = lib.import(&archive_src).unwrap();

        // Must reject local book without link!
        assert!(lib.purge_auto_cached_chapter(&local_book.id, None).is_err());
        assert!(lib.get_book(&local_book.id).is_ok());

        // 2. Now link the book as a source chapter
        let meta = crate::ChapterMetadata {
            source_id: "src".into(),
            manga_id: "manga".into(),
            manga_title: "Title".into(),
            chapter_id: "c1".into(),
            chapter_title: "Chapter 1".into(),
            chapter_number: Some(1.),
            volume_number: None,
        };
        lib.link_chapter(&local_book.id, &meta).unwrap();

        // 3. Create a downloads file with normal name vs path traversal
        let dl_dir = dir.path().join("downloads");
        std::fs::create_dir_all(&dl_dir).unwrap();
        let cbz_file = dl_dir.join("c1.cbz");
        std::fs::write(&cbz_file, b"downloaded").unwrap();

        // Traversal attempt "../something" should be ignored and not crash
        assert!(lib.purge_auto_cached_chapter(&local_book.id, Some("../escape")).is_ok());
        // Book was deleted from SQLite
        assert!(lib.get_book(&local_book.id).is_err());
        assert!(cbz_file.exists()); // not deleted by bad name

        // 4. Test deletion with valid cbz_name
        let book2 = lib.import(&archive_src).unwrap();
        lib.link_chapter(&book2.id, &meta).unwrap();
        assert!(lib.purge_auto_cached_chapter(&book2.id, Some("c1.cbz")).unwrap());
        assert!(!cbz_file.exists());
    }
}
