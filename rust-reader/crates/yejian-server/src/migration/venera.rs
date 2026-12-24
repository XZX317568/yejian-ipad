//! VeneraNext application snapshots (.venera), not comic archives or Pica exports.
//! https://github.com/CyrilPeng/Venera-Next/tree/v1.20.0/lib/features/sync
//! See app_data_snapshot.dart and app_data_archive.dart for the ZIP layout.

use super::{Chapter, Entry, metadata};
use anyhow::{Result, ensure};
use std::{collections::BTreeMap, path::Path};

mod archive;
mod database;
mod settings;
#[cfg(test)]
mod tests;

#[cfg(test)]
fn parse(data: &[u8], scratch: &Path) -> Result<Vec<Entry>> {
    parse_with_hints(data, scratch, &mut metadata::Hints::default())
}

pub(super) fn parse_with_hints(
    data: &[u8],
    scratch: &Path,
    hints: &mut metadata::Hints,
) -> Result<Vec<Entry>> {
    let snapshot = archive::extract(data, scratch)?;
    let mut library = Library {
        sources: snapshot.sources,
        ..Default::default()
    };
    if let Some(app) = &snapshot.app {
        app.collect(&mut library, hints);
    }
    if let Some(path) = snapshot.favorites {
        database::favorites(&path, &mut library)?;
    }
    if let Some(path) = snapshot.history {
        database::history(&path, &mut library)?;
    }
    if let Some(app) = snapshot.app {
        app.apply(&mut library);
    }
    Ok(library.entries.into_values().collect())
}

#[derive(Default)]
struct Library {
    entries: BTreeMap<(i64, String), Entry>,
    sources: BTreeMap<i64, String>,
    rows: usize,
    chapters: usize,
}

impl Library {
    fn entry(&mut self, kind: i64, id: String) -> Result<&mut Entry> {
        self.rows += 1;
        ensure!(self.rows <= 50_000, "Venera: too many records");
        ensure!(
            !id.trim().is_empty() && id.len() <= 1024 && !id.contains(char::is_control),
            "Venera: invalid comic id"
        );
        // Merge on the original identity, never on a redacted URL shared by
        // several books. Only the public locator leaves this parser.
        let key = comic_key(&id)?;
        let url = if key.contains("://") {
            key.clone()
        } else {
            String::new()
        };
        Ok(self.entries.entry((kind, id)).or_insert_with(|| Entry {
            key,
            url,
            source_id: kind.to_string(),
            source: if kind == 0 {
                "local".into()
            } else {
                self.sources
                    .get(&kind)
                    .filter(|s| !s.is_empty())
                    .cloned()
                    .unwrap_or_else(|| format!("Venera/{kind}"))
            },
            ..Default::default()
        }))
    }
}

fn comic_key(id: &str) -> Result<String> {
    let id = id.trim();
    let path = id.split(['?', '#']).next().unwrap_or_default();
    let mut key = if path.contains("://") || path.starts_with("//") {
        safe_url(path)
    } else {
        let lower = path.to_ascii_lowercase();
        ensure!(
            !path.contains(['@', '\\'])
                && ![
                    "javascript:",
                    "data:",
                    "file:",
                    "cookie:",
                    "authorization:",
                    "bearer ",
                    "basic ",
                    "token=",
                    "password=",
                    "apikey="
                ]
                .iter()
                .any(|p| lower.starts_with(p)),
            "Venera: unsafe comic id"
        );
        path.to_owned()
    };
    ensure!(!key.is_empty(), "Venera: invalid comic locator");
    if let Some((_, query)) = id.split('#').next().unwrap_or_default().split_once('?') {
        for (name, value) in url::form_urlencoded::parse(query.as_bytes()) {
            if matches!(
                name.as_ref(),
                "id" | "mid" | "cid" | "comic_id" | "manga_id"
            ) && (1..=20).contains(&value.len())
                && value.bytes().all(|b| b.is_ascii_digit())
            {
                key.push(if key.contains('?') { '&' } else { '?' });
                key.push_str(&format!("{name}={value}"));
            }
        }
    }
    Ok(key)
}

// Keep public links only. No local paths, custom source schemes, URL credentials,
// signed query strings, fragments or source-specific request headers.
fn safe_url(value: &str) -> String {
    if value.len() > 4096 || value.contains(char::is_control) {
        return String::new();
    }
    let value = value.trim();
    let parsed = if value.starts_with("//") {
        url::Url::parse(&format!("https:{value}"))
    } else {
        url::Url::parse(value)
    };
    let Ok(mut url) = parsed else {
        return String::new();
    };
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return String::new();
    }
    url.set_query(None);
    url.set_fragment(None);
    url.into()
}
