//! A directory is evidence, never reading history. The index in `known` is a
//! permanent notice ID within one subscription, independent of provider order.
use super::super::{Work, locator};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet};
use yejian_sources::unified::UnifiedChapter;

const LIMIT: usize = 20_000;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(super) struct Episode {
    pub key: String,
    pub title: String,
    pub number: Option<f64>,
    pub volume: Option<f64>,
    pub group: Option<String>,
    pub lang: Option<String>,
    url: Option<String>,
}

#[derive(Clone, Default, Debug, Serialize, Deserialize)]
pub(super) struct Catalogue {
    pub known: Vec<Episode>,
    pub pending: BTreeSet<usize>,
    pub held: Vec<Episode>,
    #[serde(default)]
    prior_keys: HashMap<String, usize>,
    longest: usize,
}

// Do not persist raw signed URLs, URL credentials, arbitrary queries or
// adapter-generated ordinal keys. A cleaned key cannot stand in for a raw key.
pub(super) fn public_key(key: &str, base: &url::Url) -> bool {
    !key.is_empty()
        && key.len() <= 1024
        && locator(key) == key
        && !key.chars().any(char::is_whitespace)
        && !key.split('/').any(|p| matches!(p, "." | ".."))
        && base.join(key).is_ok_and(|u| u.origin() == base.origin())
}

impl Episode {
    fn from_source(ch: &UnifiedChapter, base: &url::Url) -> Option<Self> {
        if !public_key(&ch.key, base)
            || ch
                .key
                .strip_prefix("ch-")
                .is_some_and(|n| n.parse::<usize>().is_ok())
            || ch.chapter_number.is_some_and(|n| !n.is_finite())
            || ch.volume_number.is_some_and(|n| !n.is_finite())
            || ch.chapter_number.is_none() && ch.title.trim().is_empty()
            || [Some(&ch.title), ch.scanlator.as_ref(), ch.lang.as_ref()]
                .into_iter()
                .flatten()
                .any(|s| s.len() > 512 || s.contains("://") || s.contains(char::is_control))
        {
            return None;
        }
        Some(Self {
            key: ch.key.clone(),
            title: ch.title.trim().to_owned(),
            number: ch.chapter_number,
            volume: ch.volume_number,
            group: ch.scanlator.clone(),
            lang: ch.lang.clone(),
            url: ch.url.as_ref().filter(|url| public_key(url, base)).cloned(),
        })
    }

    fn coordinate(&self) -> (Option<u64>, Option<u64>, &str) {
        (
            self.volume.map(f64::to_bits),
            self.number.map(f64::to_bits),
            if self.number.is_none() {
                &self.title
            } else {
                ""
            },
        )
    }

    fn same_public_page(&self, other: &Self) -> bool {
        self.url.is_some()
            && self.url == other.url
            && self.coordinate() == other.coordinate()
            && self.title == other.title
            && self.group == other.group
            && self.lang == other.lang
    }
}

pub(super) fn directory(
    rows: &[UnifiedChapter],
    base: &url::Url,
) -> Result<Vec<Episode>, &'static str> {
    if rows.is_empty() {
        return Err("empty");
    }
    if rows.len() > LIMIT {
        return Err("limit");
    }
    let mut keys = HashSet::new();
    let mut coords = HashSet::new();
    let mut urls = HashSet::new();
    let catalogue = rows
        .iter()
        .map(|ch| Episode::from_source(ch, base))
        .collect::<Option<Vec<_>>>()
        .ok_or("identity")?;
    for ch in &catalogue {
        if !keys.insert(&ch.key)
            || !coords.insert(ch.coordinate())
            || ch.url.as_ref().is_some_and(|url| !urls.insert(url))
        {
            return Err("identity");
        }
    }
    Ok(catalogue)
}

impl Catalogue {
    pub fn can_open(&self, work: &Work, chapters: Vec<Episode>, chapter: &Episode) -> bool {
        // A read may verify the directory, but never advance the baseline or
        // consume a notification. A newly renamed key needs an explicit check.
        chapters.contains(chapter) && self.clone().merge(work, chapters).is_ok()
    }

    pub fn merge(&mut self, work: &Work, chapters: Vec<Episode>) -> Result<(), &'static str> {
        if self.known.is_empty() {
            let position = work.progress.as_ref().ok_or("identity")?;
            if chapters.len() < work.chapter_count {
                return Err("short");
            }
            if !chapters.iter().any(|c| {
                c.key == position.key
                    && c.number == position.number
                    && c.volume == position.volume
                    && (c.number.is_some() || c.title == position.title)
            }) {
                return Err("identity");
            }
            self.longest = chapters.len();
            self.known = chapters;
            return Ok(());
        }
        let by_key: HashMap<_, _> = self
            .known
            .iter()
            .enumerate()
            .map(|(i, c)| (c.key.as_str(), i))
            .collect();
        let by_number: HashMap<_, _> = self
            .known
            .iter()
            .enumerate()
            .map(|(i, c)| (c.coordinate(), i))
            .collect();
        let urls: HashSet<_> = self.known.iter().filter_map(|c| c.url.as_deref()).collect();
        let size = chapters.len();
        let mut additions = Vec::new();
        let mut aliases = Vec::new();
        let mut conflict = false;
        for c in chapters {
            if let Some(&i) = by_key.get(c.key.as_str()) {
                conflict |= self.known[i] != c;
            } else if let Some(&i) = by_number.get(&c.coordinate()) {
                // A number or a title alone cannot prove a replacement key.
                if !self.known[i].same_public_page(&c)
                    || self.prior_keys.get(&c.key).is_some_and(|&old| old != i)
                {
                    conflict = true;
                } else {
                    aliases.push((i, c));
                }
            } else if self.prior_keys.contains_key(&c.key)
                || c.url.as_deref().is_some_and(|url| urls.contains(url))
            {
                conflict = true;
            } else {
                additions.push(c);
            }
        }
        if self.known.len() + additions.len() > LIMIT
            || self.prior_keys.len() + aliases.len() > LIMIT
        {
            return Err("limit");
        }
        conflict |= size == additions.len();
        if conflict || size < self.longest {
            // Retain possible new chapters separately. Neither stale identities
            // nor truncated responses can overwrite a validated directory.
            let mut seen: HashSet<_> = self.held.iter().map(|c| c.key.clone()).collect();
            for c in additions {
                if seen.insert(c.key.clone()) && self.held.len() < LIMIT {
                    self.held.push(c);
                }
            }
            return Err(if conflict { "identity" } else { "short" });
        }
        // Reordering or a chapter disappearing never removes known keys or
        // pending notifications. A same-size replacement can include real news.
        let fresh: HashMap<_, _> = additions.iter().map(|c| (c.key.as_str(), c)).collect();
        let by_pos: HashMap<_, _> = additions.iter().map(|c| (c.coordinate(), c)).collect();
        for c in &self.held {
            if fresh.get(c.key.as_str()).is_some_and(|&new| c != new)
                || by_pos
                    .get(&c.coordinate())
                    .is_some_and(|&new| c != new && !c.same_public_page(new))
            {
                return Err("identity");
            }
        }
        self.held.retain(|c| !by_pos.contains_key(&c.coordinate()));
        for (i, c) in aliases {
            self.prior_keys.insert(self.known[i].key.clone(), i);
            self.known[i] = c;
        }
        self.longest = size;
        self.pending
            .extend(self.known.len()..self.known.len() + additions.len());
        self.known.extend(additions);
        Ok(())
    }
}
