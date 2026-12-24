use super::{Chapter, Library, archive, metadata};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags, PrepFlags, Row, Statement, config::DbConfig, ffi};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

const MAX_FOLDERS: usize = 512;
const MAX_CHAPTERS: usize = 200_000;

fn open(path: &Path) -> Result<Connection> {
    // Never participate in journal recovery or open adjacent WAL/SHM files.
    let mut uri = url::Url::from_file_path(path.canonicalize()?)
        .map_err(|_| anyhow::anyhow!("Venera: invalid scratch path"))?;
    uri.set_query(Some("mode=ro&immutable=1"));
    let db = Connection::open_with_flags(
        uri.as_str(),
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_PRIVATE_CACHE,
    )?;
    db.set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true)?;
    db.set_db_config(DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA, false)?;
    db.set_db_config(DbConfig::SQLITE_DBCONFIG_ENABLE_TRIGGER, false)?;
    db.set_db_config(DbConfig::SQLITE_DBCONFIG_ENABLE_VIEW, false)?;
    db.set_db_config(DbConfig::SQLITE_DBCONFIG_DQS_DML, false)?;
    // rusqlite's safe limits wrapper is feature-gated. SAFETY: this freshly
    // opened connection is exclusively owned here, and no handle escapes.
    for (limit, value) in [
        (ffi::SQLITE_LIMIT_LENGTH, 512 * 1024),
        (ffi::SQLITE_LIMIT_SQL_LENGTH, 16 * 1024),
        (ffi::SQLITE_LIMIT_COLUMN, 64),
        (ffi::SQLITE_LIMIT_EXPR_DEPTH, 32),
        (ffi::SQLITE_LIMIT_ATTACHED, 0),
        (ffi::SQLITE_LIMIT_COMPOUND_SELECT, 4),
    ] {
        unsafe { ffi::sqlite3_limit(db.handle(), limit, value) };
    }
    db.pragma_update(None, "query_only", true)?;
    Ok(db)
}

fn query<'a>(db: &'a Connection, sql: &str) -> Result<Statement<'a>> {
    let stmt = db.prepare_with_flags(sql, PrepFlags::SQLITE_PREPARE_NO_VTAB)?;
    ensure!(stmt.readonly(), "Venera: expected read-only statement");
    Ok(stmt)
}

// Only identifiers obtained from the real table list are interpolated. Never
// copy SQL from sqlite_schema. Exclude views, virtual/shadow tables and any
// table with generated columns before selecting even a single data row.
fn tables(db: &Connection) -> Result<BTreeSet<String>> {
    // table_list can ask a virtual table module for column metadata. Reject
    // rootless tables and executable schema objects before that introspection.
    let mut schema = query(db, "SELECT type, rootpage FROM main.sqlite_schema")?;
    let mut objects = schema.query([])?;
    let mut count = 0;
    while let Some(row) = objects.next()? {
        count += 1;
        ensure!(
            count <= 2048
                && matches!(text(row, 0, 16)?.as_str(), "table" | "index")
                && row.get::<_, i64>(1)? > 0,
            "Venera: unexpected schema object"
        );
    }
    let mut stmt = query(db, "PRAGMA main.table_list")?;
    let mut rows = stmt.query([])?;
    let mut names = BTreeSet::new();
    while let Some(row) = rows.next()? {
        let name = text(row, 1, 256)?;
        if name.starts_with("sqlite_") {
            continue;
        }
        ensure!(
            text(row, 2, 16)? == "table" && !name.is_empty() && !name.contains(char::is_control),
            "Venera: unexpected table"
        );
        names.insert(name);
        ensure!(names.len() <= MAX_FOLDERS + 2, "Venera: too many tables");
    }
    Ok(names)
}

fn identifier(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn columns(db: &Connection, name: &str) -> Result<BTreeSet<String>> {
    let mut stmt = query(
        db,
        &format!("PRAGMA main.table_xinfo({})", identifier(name)),
    )?;
    let mut rows = stmt.query([])?;
    let mut columns = BTreeSet::new();
    while let Some(row) = rows.next()? {
        ensure!(
            row.get::<_, i64>(6)? == 0,
            "Venera: unexpected computed column"
        );
        columns.insert(text(row, 1, 128)?.to_ascii_lowercase());
    }
    Ok(columns)
}

fn text(row: &Row<'_>, index: usize, max: usize) -> Result<String> {
    let value = row.get::<_, Option<String>>(index)?.unwrap_or_default();
    ensure!(
        value.len() <= max && !value.contains('\0'),
        "Venera: invalid text field"
    );
    Ok(value)
}

// v1.20 favorites_repository.dart stores the hierarchy separately from the
// per-folder tables. Earlier releases can have incomplete flat order metadata.
fn folder_paths(db: &Connection) -> Result<BTreeMap<String, String>> {
    let cols = columns(db, "folder_order")?;
    ensure!(
        cols.contains("folder_name") && cols.contains("order_value"),
        "Venera: invalid folder order"
    );
    if !cols.contains("folder_id") {
        return Ok(BTreeMap::new());
    }
    let mut stmt = query(
        db,
        "SELECT folder_id, folder_name, parent_id FROM main.folder_order NOT INDEXED",
    )?;
    let mut folders = BTreeMap::new();
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let id = text(row, 0, 128)?;
        let pair = (text(row, 1, 256)?, text(row, 2, 128)?);
        ensure!(
            folders.len() < MAX_FOLDERS && !id.is_empty() && folders.insert(id, pair).is_none(),
            "Venera: invalid folder tree"
        );
    }
    let mut paths = BTreeMap::new();
    for (name, parent) in folders.values() {
        let mut parts = vec![name.as_str()];
        let mut next = parent;
        while !next.is_empty() {
            let (ancestor, parent) = folders.get(next).context("Venera: unknown parent")?;
            ensure!(parts.len() < 32, "Venera: cyclic or deep folder tree");
            parts.push(ancestor);
            next = parent;
        }
        parts.reverse();
        let path = parts.join(" / ");
        ensure!(path.len() <= 1024, "Venera: long folder path");
        paths.insert(name.clone(), path);
    }
    Ok(paths)
}

pub(super) fn favorites(path: &Path, library: &mut Library) -> Result<()> {
    let db = open(path)?;
    let mut folders = tables(&db)?;
    let ordered = folders.remove("folder_order");
    let paths = if ordered {
        folder_paths(&db)?
    } else {
        BTreeMap::new()
    };
    if folders.remove("folder_sync") {
        columns(&db, "folder_sync")?;
        let mut stmt = query(&db, "SELECT source_key FROM main.folder_sync NOT INDEXED")?;
        for (i, row) in stmt
            .query_map([], |row| row.get::<_, Option<String>>(0))?
            .enumerate()
        {
            ensure!(i < MAX_FOLDERS, "Venera: too many source mappings");
            if let Some(key) = row? {
                archive::add_source(&mut library.sources, &key);
            }
        }
    }
    ensure!(
        ordered || !folders.is_empty(),
        "Venera: missing favorites tables"
    );
    for folder in folders {
        let cols = columns(&db, &folder)?;
        ensure!(cols.contains("tags"), "Venera: unknown favorites schema");
        let sql = format!(
            "SELECT id, type, name, author, cover_path, time FROM main.{} NOT INDEXED",
            identifier(&folder)
        );
        let mut stmt = query(&db, &sql)?;
        let mut rows = stmt.query([])?;
        let category = paths.get(&folder).unwrap_or(&folder);
        while let Some(row) = rows.next()? {
            let entry = library.entry(row.get(1)?, text(row, 0, 1024)?)?;
            entry.favorite = true;
            if entry.title.is_empty() {
                entry.title = text(row, 2, 4096)?;
            }
            let author = text(row, 3, 1024)?;
            if !author.trim().is_empty() && !entry.authors.contains(&author) {
                entry.authors.push(author);
            }
            if entry.cover.is_empty() {
                entry.cover = metadata::cover(&text(row, 4, 8192)?);
            }
            if !entry.categories.contains(category) {
                entry.categories.push(category.clone());
            }
            // FavoriteItem.time is a local wall clock with no stored offset.
            if let Ok(time) =
                chrono::NaiveDateTime::parse_from_str(&text(row, 5, 64)?, "%Y-%m-%d %H:%M:%S")
            {
                entry.updated_ms = entry.updated_ms.max(time.and_utc().timestamp_millis());
            }
        }
    }
    Ok(())
}

pub(super) fn history(path: &Path, library: &mut Library) -> Result<()> {
    let db = open(path)?;
    ensure!(
        tables(&db)?.contains("history"),
        "Venera: missing history table"
    );
    let cols = columns(&db, "history")?;
    let optional = |name: &'static str| if cols.contains(name) { name } else { "NULL" };
    let sql = format!(
        "SELECT id, type, title, cover, time, ep, page, readEpisode, max_page, {}, {}, {} FROM main.history NOT INDEXED",
        optional("chapter_group"),
        optional("chapter_title"),
        optional("group_title")
    );
    let mut stmt = query(&db, &sql)?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let updated_ms = row.get::<_, i64>(4)?.max(0);
        let chapters = progress(row, updated_ms, &mut library.chapters)?;
        let entry = library.entry(row.get(1)?, text(row, 0, 1024)?)?;
        if entry.title.is_empty() {
            entry.title = text(row, 2, 4096)?;
        }
        if entry.cover.is_empty() {
            entry.cover = metadata::cover(&text(row, 3, 8192)?);
        }
        entry.updated_ms = entry.updated_ms.max(updated_ms);
        ensure!(entry.chapters.is_empty(), "Venera: duplicate history");
        entry.chapters = chapters;
    }
    Ok(())
}

fn coordinate(value: &str) -> Result<u32> {
    let n = value.parse::<u32>()?;
    ensure!(
        (1..=1_000_000).contains(&n),
        "Venera: invalid chapter coordinate"
    );
    Ok(n)
}

fn progress(row: &Row<'_>, updated_ms: i64, count: &mut usize) -> Result<Vec<Chapter>> {
    let ep = row.get::<_, u32>(5)?;
    let page = row.get::<_, u32>(6)?;
    let total = row.get::<_, Option<u32>>(8)?.unwrap_or_default();
    let group = row.get::<_, Option<u32>>(9)?.filter(|&n| n > 0);
    ensure!(
        ep <= 1_000_000
            && group.unwrap_or(0) <= 1_000_000
            && page <= 1_000_000
            && total <= 1_000_000,
        "Venera: invalid progress"
    );
    let current = (group, ep);
    let mut seen = BTreeSet::new();
    for token in text(row, 7, 256 * 1024)?
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let item = if let Some((group, ep)) = token.split_once('-') {
            (Some(coordinate(group)?), coordinate(ep)?)
        } else {
            (None, coordinate(token)?)
        };
        seen.insert(item);
        ensure!(seen.len() <= 20_000, "Venera: too many chapters in comic");
    }
    // history_progress.dart records visits even before reaching the end.
    // Only the last position has page data. Preserve it as the last chapter.
    seen.remove(&current);
    let active = ep > 0 || page > 0;
    *count += seen.len() + usize::from(active);
    ensure!(*count <= MAX_CHAPTERS, "Venera: too many chapters");
    let mut result = Vec::with_capacity(seen.len() + usize::from(active));
    for (volume, number) in seen.into_iter().chain(active.then_some(current)) {
        let last = (volume, number) == current;
        let key = volume.map_or_else(|| number.to_string(), |v| format!("{v}-{number}"));
        let mut chapter = Chapter {
            title: key.clone(),
            key,
            number: (number > 0).then_some(f64::from(number)),
            volume: volume.map(f64::from),
            read: !last || (total > 0 && page >= total),
            ..Default::default()
        };
        if last {
            let title = text(row, 10, 1024)?;
            let group_title = text(row, 11, 512)?;
            if !title.is_empty() {
                chapter.title = title;
            }
            if !group_title.is_empty() {
                chapter.title = format!("{group_title} / {}", chapter.title);
            }
            chapter.updated_ms = updated_ms;
            chapter.total = total as usize;
            chapter.page =
                if total > 0 { page.min(total) } else { page }.saturating_sub(1) as usize;
        }
        result.push(chapter);
    }
    Ok(result)
}
