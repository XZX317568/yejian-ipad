use super::super::{Binding, Work, identity::normalized};
use super::{
    AppState,
    catalogue::{self, Episode},
    registry::{self, Record, Snapshot},
};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::sync::atomic::Ordering;
use url::Url;
use yejian_sources::unified::{JsDialect, SourceEcosystem, UnifiedSourceHub, UnifiedSourceInfo};

// Installation IDs are scoped to one process. Never store them in the shelf.
pub(super) use crate::routes::sources::js_instance_tag as instance_tag;

fn selected(hub: &UnifiedSourceHub, binding: &Binding) -> Option<(UnifiedSourceInfo, u64)> {
    let (sources, instances) = hub.list_sources_with_js_instances();
    let instance = *instances.get(&binding.source_id)?;
    let mut candidates = sources.into_iter().filter(|s| s.id == binding.source_id);
    let source = candidates.next()?;
    if candidates.next().is_some()
        || !source.enabled
        || source.ecosystem != SourceEcosystem::JsExtension
        || source.js_dialect != Some(JsDialect::YejianVenera)
        || !source.id.starts_with("js:")
    {
        return None;
    }
    let url = Url::parse(source.base_url.as_ref()?).ok()?;
    if !matches!(url.scheme(), "https" | "http")
        || !url.has_host()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || !catalogue::public_key(&binding.manga_key, &url)
    {
        return None;
    }
    Some((source, instance))
}

pub(super) fn prepare(hub: &UnifiedSourceHub, work: &Work) -> Option<(Record, u64)> {
    let binding = work.binding.clone()?;
    let (source, instance) = selected(hub, &binding)?;
    let base = source.base_url?;
    let progress = work.progress.as_ref()?;
    if progress.total <= progress.page
        || !catalogue::public_key(&progress.key, &Url::parse(&base).ok()?)
    {
        return None;
    }
    Some((
        Record {
            binding,
            base,
            version: source.version,
            language: source.lang,
            catalogue: Default::default(),
            last_attempt: None,
            last_success: None,
            issue: None,
            attempt: None,
        },
        instance,
    ))
}

pub(super) fn resolve(hub: &UnifiedSourceHub, record: &Record) -> Option<(UnifiedSourceInfo, u64)> {
    selected(hub, &record.binding).filter(|(source, _)| {
        source.base_url.as_ref() == Some(&record.base)
            && record.version == source.version
            && record.language == source.lang
    })
}

fn validate(state: &AppState, item: &Snapshot, instance: u64) -> Result<()> {
    ensure!(!state.incognito.load(Ordering::Acquire), "private");
    let latest = registry::checked(&state.data_dir, &item.work.id, &item.ticket)?;
    ensure!(
        latest.stamp() == item.stamp()
            && latest.record.binding == item.record.binding
            && resolve(&state.sources, &item.record).is_some_and(|(_, n)| n == instance),
        "changed"
    );
    Ok(())
}

pub(super) enum Fetched {
    Directory(Vec<Episode>),
    Reading(Value),
}

pub(super) fn fetch(
    state: &AppState,
    item: &Snapshot,
    notice: Option<usize>,
    instance: u64,
) -> Result<Fetched, &'static str> {
    let (origin, _) = resolve(&state.sources, &item.record)
        .filter(|(_, n)| *n == instance)
        .ok_or("source")?;
    let base = Url::parse(&item.record.base).map_err(|_| "source")?;
    let key = &item.record.binding.manga_key;
    let selected = if let Some(id) = notice {
        if !item.record.catalogue.pending.contains(&id) {
            return Err("stale");
        }
        Some(&item.record.catalogue.known[id])
    } else {
        None
    };
    validate(state, item, instance).map_err(|_| "stale")?;
    // Each stage uses a single pinned instance. Even when global failover is on,
    // there is no search, browsing, credential prompt or second source here.
    state
        .sources
        .with_watch_source(&origin, instance, |adapter| {
            validate(state, item, instance)?;
            let manga = adapter.get_watch_manga_details(key)?;
            let title = normalized(&manga.title);
            if manga.key != *key
                || title.is_empty()
                || title == "untitled"
                || title != normalized(&item.work.title)
                || (!manga.authors.is_empty()
                    && !item.work.authors.is_empty()
                    && !manga.authors.iter().any(|a| {
                        item.work
                            .authors
                            .iter()
                            .any(|b| normalized(a) == normalized(b))
                    }))
            {
                return Ok(Err("identity"));
            }
            validate(state, item, instance)?;
            let chapters = adapter.get_chapters(key)?;
            let directory = match catalogue::directory(&chapters, &base) {
                Ok(chapters) => chapters,
                Err(reason) => return Ok(Err(reason)),
            };
            let Some(chapter) = selected else {
                return Ok(Ok(Fetched::Directory(directory)));
            };
            // No automatic fallback to the same ordinal, title or chapter number.
            if !item
                .record
                .catalogue
                .can_open(&item.work, directory, chapter)
            {
                return Ok(Err("identity"));
            }
            validate(state, item, instance)?;
            let pages = adapter.get_pages(key, &chapter.key)?;
            if pages.is_empty()
                || pages[0].index != 0
                || [pages[0].url.as_deref(), pages[0].base64_data.as_deref()]
                    .into_iter()
                    .flatten()
                    .all(|s| s.trim().is_empty())
            {
                return Ok(Err("pages"));
            }
            validate(state, item, instance)?;
            Ok(Ok(Fetched::Reading(
                json!({"id":item.work.id,"generation":item.ticket.generation,
            "revision":item.ticket.revision, "stamp":item.stamp(), "notice":notice, "instance":instance_tag(instance),
            "source_id":origin.id,"manga_key":key,"chapter_key":chapter.key,
            "chapters":chapters,"pages":pages}),
            )))
        })
        .unwrap_or(Err("network"))
}
