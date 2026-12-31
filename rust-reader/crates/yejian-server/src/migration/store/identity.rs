use std::collections::{BTreeSet, HashMap};

use anyhow::{Result, ensure};
use rusqlite::{Connection, params};
use sha2::{Digest, Sha256};
use url::Url;

use super::{Entry, Origin, Work};

// Keep digits, volume markers and punctuation that can distinguish works.
pub(super) fn normalized(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            '！'..='～' => char::from_u32(c as u32 - 0xfee0).unwrap_or(c),
            _ => c,
        })
        .filter(|c| !c.is_whitespace() && !matches!(c, '·' | '・' | '-' | '_' | ':' | '—'))
        .flat_map(char::to_lowercase)
        .collect()
}

// Only retain public identifiers. In particular, never persist userinfo,
// fragments, signed query strings, cookies or arbitrary URL schemes.
pub(super) fn locator(raw: &str) -> String {
    let raw = raw.trim();
    if raw.contains(char::is_control) || raw.contains('\\') {
        return String::new();
    }
    let lower = raw.to_ascii_lowercase();
    if [
        "bearer ",
        "cookie:",
        "authorization:",
        "basic ",
        "token=",
        "password=",
        "apikey=",
    ]
    .iter()
    .any(|s| lower.starts_with(s))
    {
        return String::new();
    }
    let path = raw.split(['?', '#']).next().unwrap_or_default();
    let mut clean = if path.contains("://") || path.starts_with("//") {
        let absolute = if path.starts_with("//") {
            format!("https:{path}")
        } else {
            path.to_owned()
        };
        let Ok(mut url) = Url::parse(&absolute) else {
            return String::new();
        };
        if !matches!(url.scheme(), "http" | "https") || !url.has_host() {
            return String::new();
        }
        let _ = url.set_username("");
        let _ = url.set_password(None);
        url.to_string()
    } else {
        if path.contains('@') || lower.starts_with("data:") || lower.starts_with("javascript:") {
            return String::new();
        }
        path.to_owned()
    };
    // Some sites have a single /reader endpoint for every chapter.
    if let Some((_, query)) = raw.split('#').next().unwrap_or_default().split_once('?') {
        let mut ids = BTreeSet::new();
        for (name, value) in url::form_urlencoded::parse(query.as_bytes()) {
            if matches!(
                name.as_ref(),
                "id" | "mid" | "cid" | "manga_id" | "comic_id" | "chapter_id"
            ) && !value.is_empty()
                && value.len() <= 20
                && value.bytes().all(|b| b.is_ascii_digit())
            {
                ids.insert(format!("{name}={value}"));
            }
        }
        for (i, part) in ids.into_iter().enumerate() {
            clean.push(if i == 0 { '?' } else { '&' });
            clean.push_str(&part);
        }
    }
    clean
}

fn token(parts: &[&str]) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update((part.len() as u64).to_be_bytes());
        hash.update(part.as_bytes());
    }
    hex::encode(hash.finalize())
}

impl Origin {
    fn site(&self) -> Option<(String, String)> {
        let url = [&self.url, &self.key]
            .into_iter()
            .find_map(|s| Url::parse(s).ok().filter(Url::has_host))?;
        let host = &url[url::Position::BeforeHost..url::Position::AfterPort];
        let path = url[url::Position::BeforePath..].trim_end_matches('/');
        (!path.is_empty()).then(|| (host.to_owned(), path.to_owned()))
    }

    fn work_key(&self) -> &str {
        if self.format == "Aidoku" {
            return &self.key;
        }
        if self.key.is_empty() {
            &self.url
        } else {
            &self.key
        }
        .trim_end_matches('/')
    }

    fn source_key(&self) -> &str {
        if self.source_id.is_empty() {
            &self.source
        } else {
            &self.source_id
        }
    }
}

pub(super) struct Identity {
    pub(super) origin: Origin,
    pub(super) id: String,
    strong: Vec<String>,
    names: BTreeSet<String>,
    authors: Vec<String>,
    ambiguous: bool,
    conflicting_locator: bool,
}

fn known_author(name: &str) -> bool {
    !matches!(
        name,
        "" | "unknown" | "未知" | "佚名" | "暂无" | "n/a" | "无"
    )
}

impl Identity {
    // Reject a textual match if either app supplies several distinct candidates,
    // including entries that sort after the current one in this transaction.
    pub(super) fn prepare<'a>(inputs: Vec<(&str, &'a Entry)>) -> Result<Vec<(Self, &'a Entry)>> {
        let mut prepared = Vec::with_capacity(inputs.len());
        let mut seen = HashMap::new();
        let mut ambiguous = BTreeSet::new();
        let mut locators = HashMap::new();
        let mut conflicts = BTreeSet::new();
        for (format, entry) in inputs {
            let identity = Self::new(format, entry)?;
            // Within one app two distinct entries may share a recycled key or
            // a redacted public path. Quarantine the whole group before the
            // first lookup, including a potential bridge from the other app.
            for key in &identity.strong {
                let previous = locators.insert((format, key.clone()), identity.id.clone());
                if previous.is_some_and(|id| id != identity.id) {
                    conflicts.insert(key.clone());
                }
            }
            for author in &identity.authors {
                let previous = seen.insert((format, author.clone()), identity.id.clone());
                if previous.is_some_and(|id| id != identity.id) {
                    ambiguous.insert(author.clone());
                }
            }
            prepared.push((identity, entry));
        }
        for (identity, _) in &mut prepared {
            identity.ambiguous = identity.authors.iter().any(|a| ambiguous.contains(a));
            identity.conflicting_locator = identity.strong.iter().any(|k| conflicts.contains(k));
        }
        Ok(prepared)
    }

    fn new(format: &str, entry: &Entry) -> Result<Self> {
        let title = normalized(&entry.title);
        ensure!(!entry.title.trim().is_empty(), "missing work title");
        let origin = Origin {
            format: format.to_owned(),
            source: locator(&entry.source),
            source_id: locator(&entry.source_id),
            key: if format == "Aidoku" {
                entry.key.clone()
            } else {
                locator(&entry.key)
            },
            url: locator(&entry.url),
        };
        let key = origin.work_key();
        let mut strong = Vec::new();
        if !key.is_empty() && !origin.source_key().is_empty() {
            // Numeric source IDs belong to each app's private namespace.
            strong.push(token(&["source", format, origin.source_key(), key]));
        }
        if format != "Aidoku"
            && let Some((host, path)) = origin.site()
        {
            strong.push(token(&["site", &host, &path]));
        }
        let names: BTreeSet<_> = entry
            .authors
            .iter()
            .map(|a| normalized(a))
            .filter(|a| known_author(a))
            .collect();
        let authors = if title.is_empty() || format == "Aidoku" {
            Vec::new()
        } else {
            names
                .iter()
                .map(|name| token(&["author", &title, name]))
                .collect()
        };
        // Even a weak record can be replayed without granting its title alone
        // the power to absorb another source's entry.
        // An extension's own identifiers are opaque. A renamed manga is
        // still the same book; a similarly named sibling is not.
        let id = if format == "Aidoku" {
            token(&["aidoku-work", origin.source_key(), key])
        } else {
            token(&[
                "entry",
                format,
                origin.source_key(),
                key,
                &origin.url,
                &title,
                &serde_json::to_string(&names)?,
            ])
        };
        Ok(Self {
            origin,
            id,
            strong,
            names,
            authors,
            ambiguous: false,
            conflicting_locator: false,
        })
    }

    pub(super) fn register(&self, db: &Connection, id: &str) -> Result<bool> {
        let mut exists = db.prepare_cached("SELECT 1 FROM aliases WHERE token=?1 AND id=?2")?;
        let mut insert = db.prepare_cached("INSERT INTO aliases(token,id) VALUES (?1,?2)")?;
        let mut changed = false;
        for key in std::iter::once(&self.id)
            .chain(&self.strong)
            .chain(&self.authors)
        {
            if !exists.exists(params![key, id])? {
                insert.execute(params![key, id])?;
                changed = true;
            }
        }
        Ok(changed)
    }

    // A catalogue may recycle a key, or several URLs may collapse to one public
    // locator. An exact 1.0 entry alias still wins for replay. For other matches
    // check the evidence before attaching a new alias to an existing work.
    fn compatible(&self, work: &Work, textual: bool) -> bool {
        if self.origin.format == "Aidoku" {
            return work.origins.iter().any(|old| {
                old.format == "Aidoku"
                    && old.source_id == self.origin.source_id
                    && old.key == self.origin.key
            });
        }
        let site = self.origin.site();
        for old in &work.origins {
            let same_catalogue = old.format == self.origin.format
                && !old.source_key().is_empty()
                && old.source_key() == self.origin.source_key();
            let old_site = old.site();
            if textual && old.format == self.origin.format {
                return false;
            }
            if let (Some((host, path)), Some((other, prior))) = (&site, &old_site) {
                if host == other && (textual || path != prior) {
                    return false;
                }
            }
            if same_catalogue && !old.work_key().is_empty() && !self.origin.work_key().is_empty() {
                if old.work_key() != self.origin.work_key() {
                    // Allow only spelling changes of the actual public URL.
                    if site.is_none()
                        || site != old_site
                        || !old.key.contains("://")
                        || !self.origin.key.contains("://")
                    {
                        return false;
                    }
                } else if site.is_some() && old_site.is_some() && site != old_site {
                    return false;
                }
            }
        }
        if !textual && !self.names.is_empty() {
            let mut authors = work
                .authors
                .iter()
                .map(|a| normalized(a))
                .filter(|a| known_author(a))
                .peekable();
            return authors.peek().is_none() || authors.any(|a| self.names.contains(&a));
        }
        true
    }

    pub(super) fn find(&self, db: &Connection) -> Result<Option<String>> {
        // LIMIT 2 is enough to reject ambiguity even for very common names.
        let mut query = db.prepare_cached("SELECT id FROM aliases WHERE token=?1 LIMIT 2")?;
        for (level, keys) in [
            std::slice::from_ref(&self.id),
            &self.strong[..],
            &self.authors[..],
        ]
        .into_iter()
        .enumerate()
        {
            if level > 0 && self.conflicting_locator {
                return Ok(None);
            }
            let mut candidate = None;
            for key in keys {
                let mut rows = query.query([key])?;
                while let Some(row) = rows.next()? {
                    let id: String = row.get(0)?;
                    if candidate.as_ref().is_some_and(|old| old != &id) {
                        return Ok(None);
                    }
                    candidate = Some(id);
                }
            }
            if let Some(id) = candidate {
                if level == 0 {
                    return Ok(Some(id));
                }
                if level == 2 && self.ambiguous {
                    return Ok(None);
                }
                let summary: String = db
                    .prepare_cached("SELECT summary FROM works WHERE id=?1")?
                    .query_row([&id], |row| row.get(0))?;
                let work: Work = serde_json::from_str(&summary)?;
                return Ok(self.compatible(&work, level == 2).then_some(id));
            }
        }
        Ok(None)
    }
}
