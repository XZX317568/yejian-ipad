use crate::online_shelf::make_work_key;
use anyhow::Result;
use rusqlite::Connection;
use std::collections::{HashMap, HashSet};
use yejian_core::ChapterLink;

// Public URL-shaped source keys exist. Reject embedded credentials, queries,
// device paths and executable payloads instead of silently changing identity.
pub(super) fn safe(s: &str) -> bool {
    if s.len() > 4096 || s.chars().any(char::is_control) || s.contains('\\') {
        return false;
    }
    let lower = s.to_ascii_lowercase();
    ![
        "file:",
        "data:",
        "content://",
        "javascript:",
        "registersource(",
        "bearer ",
        "cookie:",
        "authorization:",
        "token=",
        "key=",
        "sig=",
        "password=",
        "signature=",
        "/users/",
        "/home/",
        "/storage/emulated/",
        "/data/user/",
        "/private/var/",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
        && (lower.contains("://")
            || !lower
                .as_bytes()
                .windows(3)
                .any(|x| x[0].is_ascii_alphabetic() && x[1..] == *b":/"))
        && (!s.contains("://")
            || (!s.contains(['?', '#', '@'])
                && (lower.contains("https://") || lower.contains("http://"))))
}

pub(super) fn valid_identity(key: &str, source: &str, manga: &str) -> bool {
    !source.is_empty()
        && !manga.is_empty()
        && !source.contains("::")
        && !source.ends_with(':')
        && key == make_work_key(source, manga)
        && safe(source)
        && safe(manga)
        && manga == manga.trim()
        && source == source.trim()
}
pub(super) fn valid_key(key: &str) -> bool {
    key.split_once("::")
        .is_some_and(|(s, m)| valid_identity(key, s, m))
}

// Identity graph includes the many-to-one cached-download aliases as well as
// the native chapter link. Hiding any vertex protects its whole component.
pub(crate) fn exclusions(
    conn: &Connection,
    links: &[ChapterLink],
    ids: Vec<String>,
) -> Result<HashSet<String>> {
    let mut hidden = HashSet::new();
    for id in ids {
        if let Some(key) = id.strip_prefix("online::") {
            hidden.insert(key.to_owned());
        }
        hidden.insert(id);
    }
    let mut graph = HashMap::<String, Vec<String>>::new();
    let mut link = |a: String, b: String| {
        graph.entry(a.clone()).or_default().push(b.clone());
        graph.entry(b).or_default().push(a);
    };
    for item in links {
        let m = &item.metadata;
        link(
            item.book_id.clone(),
            make_work_key(&m.source_id, &m.manga_id),
        );
    }
    if hidden.is_empty() {
        return Ok(hidden);
    }
    let mut stmt = conn.prepare("SELECT work_key, stable_key FROM online_editions
        UNION ALL SELECT book_id, source_id || '::' || manga_key FROM download_tasks WHERE book_id IS NOT NULL AND book_id <> ''")?;
    let mut rows = stmt.query([])?;
    while let Some(r) = rows.next()? {
        link(r.get(0)?, r.get(1)?);
    }
    let mut stack: Vec<_> = hidden.iter().cloned().collect();
    while let Some(key) = stack.pop() {
        if let Some(neighbors) = graph.remove(&key) {
            for other in neighbors {
                if hidden.insert(other.clone()) {
                    stack.push(other);
                }
            }
        }
    }
    Ok(hidden)
}
