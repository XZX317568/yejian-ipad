use super::rank::{Ranked, rank};
use super::{
    DedupMangaGroup, DedupRankContext, compact_alphanumeric, has_bracket_annotation,
    normalize_manga_title,
};
use crate::unified::{GlobalSearchSourceResult, SourceEcosystem};
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};

#[derive(Default)]
struct Identity {
    authors: HashSet<String>,
    language: Option<String>,
}

impl Identity {
    fn from(entry: &Ranked) -> Self {
        let authors = entry
            .item
            .authors
            .iter()
            .map(|name| compact_alphanumeric(name))
            .filter(|name| {
                !matches!(
                    name.as_str(),
                    "" | "未知" | "佚名" | "未知作者" | "unknown" | "na"
                )
            })
            .collect();
        let language = entry
            .item
            .site_key
            .rsplit_once('#')
            .map(|(_, lang)| lang.to_owned());
        // Some multilingual catalogues distinguish editions only in the title.
        let edition = entry
            .item
            .title
            .split(['[', '【', '(', '（'])
            .skip(1)
            .find_map(|part| {
                let (tag, _) = part.split_once([']', '】', ')', '）'])?;
                match tag.trim().to_ascii_lowercase().as_str() {
                    "en" | "english" | "英文" | "英语" | "英文版" => Some("en"),
                    "ja" | "jp" | "japanese" | "日文" | "日语" | "日版" => Some("ja"),
                    "繁中" | "繁体" | "繁體" | "zh-hant" => Some("zh-hant"),
                    "简中" | "简体" | "簡體" | "zh-hans" => Some("zh-hans"),
                    "中文" | "zh" | "chinese" | "中文版" => Some("zh"),
                    _ => None,
                }
            });
        Self {
            authors,
            language: edition.map(str::to_owned).or(language),
        }
    }

    fn compatible(&self, other: &Self) -> bool {
        let different_languages =
            matches!((&self.language, &other.language), (Some(a), Some(b)) if a != b);
        !different_languages
            && (self.authors.is_empty()
                || other.authors.is_empty()
                || !self.authors.is_disjoint(&other.authors))
    }

    fn refine(&mut self, other: Self) {
        self.language = self.language.take().or(other.language);
        if self.authors.is_empty() {
            self.authors = other.authors;
        } else if !other.authors.is_empty() {
            self.authors.retain(|author| other.authors.contains(author));
        }
    }
}

struct Hit {
    position: usize,
    identity: Identity,
    ranked: Ranked,
}

#[derive(Default)]
struct Work {
    identity: Identity,
    entries: Vec<Hit>,
}

// Resolve the most specific hits first. Missing metadata must not connect
// incompatible authors/languages, even if the unknown hit arrived first.
fn partition(mut hits: Vec<Hit>) -> Vec<Work> {
    hits.sort_by_key(|hit| {
        Reverse((
            !hit.identity.authors.is_empty(),
            hit.identity.language.is_some(),
        ))
    });
    let mut works: Vec<Work> = Vec::new();
    for mut hit in hits {
        let mut candidates = works.iter_mut().filter(|work| {
            if !work.identity.compatible(&hit.identity) {
                return false;
            }
            let item = &hit.ranked.item;
            // A filename alone is weak evidence across private libraries.
            item.ecosystem != SourceEcosystem::OpdsServer
                || work.entries.iter().all(|other| {
                    let prior = &other.ranked.item;
                    prior.ecosystem != SourceEcosystem::OpdsServer
                        || prior.source_id == item.source_id
                        || (!hit.identity.authors.is_empty() && !prior.authors.is_empty())
                })
        });
        let target = candidates.next();
        let work = if candidates.next().is_none() {
            target
        } else {
            None
        };
        if let Some(work) = work {
            work.identity.refine(std::mem::take(&mut hit.identity));
            work.entries.push(hit);
        } else {
            works.push(Work {
                identity: std::mem::take(&mut hit.identity),
                entries: vec![hit],
            });
        }
    }
    works
}

fn finish(normalized_title: String, mut work: Work) -> (usize, DedupMangaGroup) {
    let entries = &mut work.entries;
    let first_seen = entries.iter().map(|hit| hit.position).min().unwrap();
    let canonical_title = entries
        .iter()
        .min_by_key(|hit| (has_bracket_annotation(&hit.ranked.item.title), hit.position))
        .unwrap()
        .ranked
        .item
        .title
        .trim()
        .to_owned();
    entries.sort_by_key(|hit| (Reverse(hit.ranked.order), hit.position));
    let mut items: Vec<_> = entries
        .drain(..)
        .map(|hit| {
            let mut item = hit.ranked.item;
            // The optional language qualified the work match, not the physical
            // site. A multilingual adapter and a matching edition count once.
            if let Some(index) = item.site_key.rfind('#') {
                item.site_key.truncate(index);
            }
            item
        })
        .collect();
    let source_count = items
        .iter()
        .map(|item| &item.source_id)
        .collect::<HashSet<_>>()
        .len();
    let site_count = items
        .iter()
        .map(|item| &item.site_key)
        .collect::<HashSet<_>>()
        .len();
    let cover_url = items.iter().find_map(|item| item.cover_url.clone());
    let best = &mut items[0];
    best.is_recommended = true;
    let group = DedupMangaGroup {
        normalized_title,
        canonical_title,
        cover_url,
        site_count,
        source_count,
        is_duplicate: source_count > 1,
        best_source_id: best.source_id.clone(),
        best_source_name: best.source_name.clone(),
        best_score: best.score,
        best_reasons: best.reasons.clone(),
        items,
    };
    (first_seen, group)
}

/// Keep every distinct adapter/work key, including alternatives at the same
/// site. Order groups by independent coverage, then adapter count and quality.
pub fn group_and_rank_global_search(
    results: &[GlobalSearchSourceResult],
    ctx: &DedupRankContext,
) -> Vec<DedupMangaGroup> {
    let mut buckets: HashMap<String, Vec<Hit>> = HashMap::new();
    let mut seen = HashSet::new();
    let mut position = 0;
    for source in results {
        for manga in &source.entries {
            let normalized = normalize_manga_title(&manga.title);
            // Entries without a usable title or key stay in the raw results.
            if normalized.is_empty()
                || manga.key.trim().is_empty()
                || !seen.insert((&source.source_id, &manga.key))
            {
                continue;
            }
            let ranked = rank(source, manga, ctx);
            buckets.entry(normalized).or_default().push(Hit {
                position,
                identity: Identity::from(&ranked),
                ranked,
            });
            position += 1;
        }
    }
    let mut groups = Vec::new();
    for (title, hits) in buckets {
        for work in partition(hits) {
            groups.push(finish(title.clone(), work));
        }
    }
    groups.sort_by_key(|(index, group)| {
        (
            Reverse(group.site_count),
            Reverse(group.source_count),
            Reverse(group.best_score),
            *index,
        )
    });
    groups.into_iter().map(|(_, group)| group).collect()
}
