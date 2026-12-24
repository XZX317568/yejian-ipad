use super::*;
use crate::migration::store::{
    self, Binding, Chapter,
    tests::{book, chapter},
};
use catalogue::{Episode, directory};
use registry::{Record, Snapshot};
use std::path::Path;
use tempfile::tempdir;
use yejian_sources::unified::UnifiedChapter;

const SOURCE: &str = "js:qa.watch";
const BASE: &str = "https://watch.invalid";
const KEY: &str = "/book/one";

fn seed(dir: &Path) -> Result<String> {
    store::merge(
        dir,
        &[("Komikku", &[book(KEY, "Lin"), book("/book/two", "Han")])],
    )?;
    let id = store::list(dir)?["works"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let current = Chapter {
        total: 7,
        bookmarked: true,
        ..chapter(3, 2, 100)
    };
    store::progress(dir, &id, &current, SOURCE, KEY, false)?;
    Ok(id)
}

fn record() -> Record {
    Record {
        binding: Binding {
            source_id: SOURCE.into(),
            manga_key: KEY.into(),
        },
        base: BASE.into(),
        language: "zh".into(),
        version: "1.0.0".into(),
        catalogue: Default::default(),
        last_attempt: None,
        last_success: None,
        issue: None,
        attempt: None,
    }
}

fn rows(numbers: &[f64]) -> Vec<UnifiedChapter> {
    numbers
        .iter()
        .map(|n| UnifiedChapter {
            key: format!("/chapter/{n}"),
            title: format!("第 {n} 话"),
            chapter_number: Some(*n),
            volume_number: None,
            lang: None,
            scanlator: None,
            date_uploaded: None,
            url: Some(format!("{BASE}/chapter/{n}")),
        })
        .collect()
}

fn parse(rows: &[UnifiedChapter]) -> Result<Vec<Episode>, &'static str> {
    directory(rows, &url::Url::parse(BASE).unwrap())
}

fn snapshot(dir: &Path, id: &str) -> Snapshot {
    registry::status(dir, id).unwrap().unwrap()
}

fn check(dir: &Path, id: &str, rows: &[UnifiedChapter]) -> Result<Value> {
    let prev = snapshot(dir, id);
    let claim = registry::claim(dir, id, &prev.ticket, "test".into())?;
    registry::finish(dir, id, &claim.ticket, claim.stamp(), parse(rows))
}

#[test]
fn restart_missing_chapter_increment_and_ack_preserve_history() -> Result<()> {
    let tmp = tempdir()?;
    let dir = tmp.path();
    assert_eq!(registry::list(dir)?["watches"], json!([]));
    assert!(!dir.join(store::SHELF).exists());
    let id = seed(dir)?;
    let before = store::get(dir, &id)?;
    let overview = store::overview(dir)?;
    assert!(
        registry::list(dir)?["watches"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(registry::enable(dir, &id, 80, record()).is_err());
    registry::enable(dir, &id, 100, record())?;
    assert!(registry::enable(dir, &id, 100, record()).is_err());
    assert_eq!(check(dir, &id, &[])?["issue"], "empty");
    assert_eq!(check(dir, &id, &rows(&[4., 5.]))?["issue"], "identity");
    let first = check(dir, &id, &rows(&[5., 4., 3.5, 3., 2., 1.]))?;
    assert!(first["last_success"].is_number());
    assert_eq!(first["pending"], json!([]));
    // #4: publication and removal in one snapshot, with unchanged length.
    let second = check(dir, &id, &rows(&[6., 5., 4., 3.5, 2., 1.]))?;
    assert_eq!(second["pending"][0]["number"], 6.);
    let restarted = registry::list(dir)?;
    assert_eq!(restarted["watches"], json!([second]));
    let old = snapshot(dir, &id);
    let prior = &old.record.catalogue;
    assert!(!prior.can_open(&old.work, parse(&rows(&[7., 6.])).unwrap(), &prior.known[6]));
    assert!(prior.can_open(
        &old.work,
        parse(&rows(&[6., 5., 4., 3.5, 2., 1.])).unwrap(),
        &prior.known[6]
    ));
    let shorter = check(dir, &id, &rows(&[7., 6.]))?;
    assert_eq!(shorter["issue"], "short");
    assert_eq!(shorter["held"], 1);
    assert_eq!(shorter["last_success"], second["last_success"]);
    assert_eq!(shorter["pending"], second["pending"]);
    let recovered = rows(&[1., 2., 3., 3.5, 4., 5., 6., 7.]);
    let next = check(dir, &id, &recovered)?;
    assert_eq!(next["held"], 0);
    assert_eq!(next["pending"].as_array().unwrap().len(), 2);
    let acked = registry::ack(dir, &id, &old.ticket, &[6])?;
    assert_eq!(acked["pending"][0]["number"], 7.);
    assert_eq!(acked["pending"].as_array().unwrap().len(), 1);
    assert_eq!(check(dir, &id, &recovered)?["pending"], acked["pending"]);
    assert_eq!(store::get(dir, &id)?, before);
    assert_eq!(store::overview(dir)?, overview);
    Ok(())
}

#[test]
fn replacement_keys_need_an_independent_locator_and_ambiguous_rows_fail_closed() -> Result<()> {
    let tmp = tempdir()?;
    let dir = tmp.path();
    let id = seed(dir)?;
    registry::enable(dir, &id, 100, record())?;
    check(dir, &id, &rows(&[3., 4.]))?;
    let mut updated = rows(&[3., 4., 4.5]);
    updated[1].key = "renamed".into();
    let success = check(dir, &id, &updated)?;
    assert_eq!(success["pending"].as_array().unwrap().len(), 1);
    assert_eq!(success["pending"][0]["number"], 4.5);
    updated[2].key = "another".into();
    updated[2].url = None;
    assert_eq!(check(dir, &id, &updated)?["issue"], "identity");
    for key in [
        "/chapter/3",
        "ch-2",
        "/chapter/5?token=unsafe",
        "https://other.invalid/c",
    ] {
        updated[2].key = key.into();
        assert!(parse(&updated).is_err());
    }
    updated[2].key = "5".into();
    updated[2].chapter_number = Some(4.);
    assert!(parse(&updated).is_err());
    let mut reused = rows(&[3., 4., 5.]);
    reused[2].key = "/chapter/4.5".into();
    assert_eq!(check(dir, &id, &reused)?["issue"], "identity");
    reused[1].key = "renamed".into();
    reused[2].key = "/chapter/4".into();
    assert_eq!(check(dir, &id, &reused)?["issue"], "identity");
    assert_eq!(snapshot(dir, &id).public()["pending"], success["pending"]);
    Ok(())
}

#[test]
fn stop_cancel_retry_rebind_and_late_replies_cannot_revive_or_overwrite() -> Result<()> {
    let tmp = tempdir()?;
    let dir = tmp.path();
    let id = seed(dir)?;
    registry::enable(dir, &id, 100, record())?;
    let start = snapshot(dir, &id);
    let first = registry::claim(dir, &id, &start.ticket, "one".into())?;
    registry::cancel(dir, &id, &start.ticket, "two")?;
    assert_eq!(snapshot(dir, &id).ticket, first.ticket);
    registry::cancel(dir, &id, &start.ticket, "one")?;
    assert!(registry::finish(dir, &id, &first.ticket, first.stamp(), parse(&rows(&[3.]))).is_err());
    let retry = registry::claim(dir, &id, &snapshot(dir, &id).ticket, "retry".into())?;
    check(dir, &id, &rows(&[3., 4.]))?;
    assert!(registry::finish(dir, &id, &retry.ticket, retry.stamp(), Err("network")).is_err());
    let old = snapshot(dir, &id);
    registry::stop(dir, &id, &old.ticket.generation)?;
    assert!(registry::checked(dir, &id, &old.ticket).is_err());
    registry::enable(dir, &id, 100, record())?;
    assert!(registry::stop(dir, &id, &old.ticket.generation).is_err());
    let reopened = snapshot(dir, &id);
    assert_ne!(old.ticket.generation, reopened.ticket.generation);
    let in_flight = registry::claim(dir, &id, &reopened.ticket, "late".into())?;
    store::progress(dir, &id, &chapter(4, 1, 110), SOURCE, KEY, false)?;
    assert_eq!(snapshot(dir, &id).ticket, in_flight.ticket);
    let late = registry::finish(
        dir,
        &id,
        &in_flight.ticket,
        in_flight.stamp(),
        parse(&rows(&[3., 4.])),
    )?;
    assert_eq!(late["issue"], "stale");
    assert!(late["last_success"].is_null());
    let changing = registry::claim(dir, &id, &snapshot(dir, &id).ticket, "change".into())?;
    store::progress(dir, &id, &chapter(5, 1, 120), SOURCE, "new", false)?;
    store::progress(dir, &id, &chapter(6, 1, 130), SOURCE, KEY, false)?;
    assert_eq!(registry::list(dir)?["watches"], json!([]));
    assert!(
        registry::finish(
            dir,
            &id,
            &changing.ticket,
            changing.stamp(),
            parse(&rows(&[6.]))
        )
        .is_err()
    );
    Ok(())
}

#[test]
fn manual_js_source_checks_and_open_with_no_external_requests() -> Result<()> {
    let tmp = tempdir()?;
    let dir = tmp.path();
    let state = AppState::open(dir.to_owned(), dir.to_owned(), false, None, false)?;
    let id = seed(dir)?;
    let install = |numbers: &[f64]| -> Result<()> {
        let script = format!(
            r#"registerSource({{
            id:'qa.watch', name:'Local', lang:'zh', baseUrl:'{BASE}',
            manga(k){{if(k!=='{KEY}')throw Error('unexpected work');return {{key:k,title:'星海 １'}}}},
            chapters(k){{if(k!=='{KEY}')throw Error('unexpected work');return {}}},
            pages(k,c){{if(k!=='{KEY}'||c!=='/chapter/6')throw Error('wrong chapter');return [{{index:0,base64_data:'synthetic'}}]}}
        }});"#,
            serde_json::to_string(&rows(numbers))?
        );
        state.sources.import_js_source(&script, Some("watch.js"))?;
        Ok(())
    };
    install(&[5., 4., 3.5, 3., 2., 1.])?;
    let mut selection = local(&state, &id, Method::GET, "", &[])?["selection"].clone();
    selection["stamp"] = json!(100);
    local(
        &state,
        &id,
        Method::PUT,
        "",
        &serde_json::to_vec(&selection)?,
    )?;
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()?;
    let run = |notice: Option<usize>| {
        let token = if notice.is_some() {
            local(&state, &id, Method::GET, "", &[]).unwrap()["instance"]
                .as_str()
                .unwrap_or_default()
                .to_owned()
        } else {
            "abc".to_owned()
        };
        rt.block_on(remote(
            state.clone(),
            id.clone(),
            snapshot(dir, &id).ticket,
            notice,
            token,
        ))
    };
    assert_eq!(run(None)?["watch"]["pending"], json!([]));
    let old = local(&state, &id, Method::GET, "", &[])?["instance"]
        .as_str()
        .unwrap()
        .to_owned();
    install(&[6., 5., 4., 3.5, 2., 1.])?;
    assert_eq!(run(None)?["watch"]["pending"][0]["number"], 6.);
    assert!(
        rt.block_on(remote(
            state.clone(),
            id.clone(),
            snapshot(dir, &id).ticket,
            Some(6),
            old
        ))
        .is_err()
    );
    assert_eq!(run(Some(6))?["chapter_key"], "/chapter/6");
    install(&[7., 6.])?;
    assert!(run(Some(6)).is_err());
    assert_eq!(run(None)?["watch"]["issue"], "short");
    state.sources.import_js_source(
        r#"registerSource({
        id:'qa.watch', name:'Local', lang:'zh', baseUrl:'https://watch.invalid',
        manga(){return {title:'星海 １'}}, chapters(){throw Error('missing key')}
    });"#,
        Some("watch.js"),
    )?;
    assert_eq!(run(None)?["watch"]["issue"], "identity");
    state.sources.set_source_enabled(SOURCE, false)?;
    assert!(run(Some(6)).is_err());
    assert_eq!(run(None)?["watch"]["issue"], "source");
    state.incognito.store(true, Ordering::Release);
    assert!(run(None).is_err());
    assert_eq!(snapshot(dir, &id).record.catalogue.pending.len(), 1);
    Ok(())
}
