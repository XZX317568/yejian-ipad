use super::store::*;
use super::wire::*;
use super::*;
use serde_json::json;
use std::io::Write;
use tempfile::TempDir;
use zip::{ZipWriter, write::SimpleFileOptions};

mod pairing;
mod races;

struct Pair {
    a: Arc<AppState>,
    b: Arc<AppState>,
    ids: Vec<String>,
    _tmp: TempDir,
}
impl Pair {
    fn new() -> Result<Self> {
        let tmp = tempfile::tempdir()?;
        let open = |name: &str| {
            AppState::open(tmp.path().join(name), tmp.path().into(), false, None, false)
        };
        let a = open("a")?;
        let b = open("b")?;
        let mut ids = vec![];
        for n in 0..2 {
            let path = tmp.path().join(format!("本地作品-{n}.cbz"));
            let mut z = ZipWriter::new(std::fs::File::create(&path)?);
            for i in 0..5 {
                z.start_file(format!("{i}.png"), SimpleFileOptions::default())?;
                let img = image::RgbImage::from_pixel(4, 4, image::Rgb([i * 30, n * 42, 123]));
                let mut png = std::io::Cursor::new(vec![]);
                img.write_to(&mut png, image::ImageFormat::Png)?;
                z.write_all(png.get_ref())?;
            }
            z.finish()?;
            let id = a.library.import(&path)?.id;
            assert_eq!(b.library.import(&path)?.id, id);
            ids.push(id);
        }
        let pair = Self {
            a,
            b,
            ids,
            _tmp: tmp,
        };
        pair.grant()?;
        Ok(pair)
    }
    fn grant(&self) -> Result<()> {
        for (s, role, i, j) in [
            (&self.a, Role::Host, "a", "b"),
            (&self.b, Role::Joiner, "b", "a"),
        ] {
            s.continuity.activate(Grant {
                role,
                ledger_slot: "c".repeat(32),
                device_id: i.repeat(32),
                paired_device_id: j.repeat(32),
                peer_fingerprint: "A".repeat(64),
                books: self.ids.iter().cloned().collect(),
            })?;
        }
        Ok(())
    }
    fn begin(&self) -> Result<client::Batch> {
        transact(&self.b, &self.b.continuity.get().unwrap(), |s| {
            client::prepare(s, &self.ids)
        })
    }
    fn send(&self, batch: &client::Batch) -> Result<Response> {
        let req = &batch.request;
        let bytes = serde_json::to_vec(&req)?;
        assert!(!String::from_utf8_lossy(&bytes).contains("本地作品"));
        let req = Request::parse(&bytes, &"b".repeat(32)).unwrap();
        transact(&self.a, &self.a.continuity.get().unwrap(), |s| {
            host::exchange(s, &req)
        })
    }
    fn finish(&self, batch: client::Batch, out: Response) -> Result<Summary> {
        transact(&self.b, &self.b.continuity.get().unwrap(), |s| {
            client::finish(s, batch, out)
        })
    }
    fn sync(&self) -> Result<Summary> {
        let q = self.begin()?;
        let out = self.send(&q)?;
        self.finish(q, out)
    }
    fn row(&self, state: &AppState) -> Result<Row> {
        transact(state, &state.continuity.get().unwrap(), |s| {
            s.row(&self.ids[0])
        })
    }
    fn split(&self) -> Result<()> {
        let id = &self.ids[0];
        self.a.library.save_position(id, 2, 0.45, false)?;
        self.sync()?;
        self.a.library.save_position(id, 1, 0.125, false)?;
        self.b.library.save_position(id, 3, 0.375, false)?;
        assert_eq!(self.sync()?.conflicts, 1);
        Ok(())
    }
    fn decide(&self, state: &AppState, pick: &str) -> Result<bool> {
        let key = &self.ids[0];
        let list = listed(state, &self.ids)?;
        let mut v = serde_json::to_value(&list[key])?;
        let m = v.as_object_mut().unwrap();
        m.remove("waiting");
        m.remove("host");
        m.insert("pick".into(), json!(pick));
        decisions::choose(state, key, serde_json::from_value(v)?)
    }
}
#[test]
fn receipts_survive_lost_response_restart_and_reused_id() -> Result<()> {
    let mut pair = Pair::new()?;
    let id = pair.ids[0].clone();
    pair.b.library.save_position(&id, 3, 0.625, false)?;
    let batch = pair.begin()?;
    let first = pair.send(&batch)?;
    assert_eq!(first.accepted_change_ids.len(), 1);
    let reopen =
        |s: &AppState| AppState::open(s.data_dir.clone(), s.ui_dir.clone(), false, None, false);
    pair.a = reopen(&pair.a)?;
    pair.b = reopen(&pair.b)?;
    pair.grant()?;
    let mut retry = pair.begin()?;
    assert_eq!(retry.request.changes, batch.request.changes);
    let again = pair.send(&retry)?;
    assert_eq!(again.next_cursor, first.next_cursor);
    assert_eq!(again.accepted_change_ids, first.accepted_change_ids);
    retry.request.changes[0].value.as_mut().unwrap().page = 2;
    assert_eq!(pair.send(&retry)?.rejected_changes[0].code, "id_reused");
    // A late response for a different HTTP attempt must be refused, even
    // though the durable change id is reused.
    assert!(pair.finish(batch, pair.send(&retry)?).is_err());
    retry.request.changes[0].value.as_mut().unwrap().page = 3;
    pair.finish(retry, again)?;
    assert_eq!(pair.a.library.get_book(&id)?.page_fraction, 0.625);
    assert!(pair.begin()?.request.changes.is_empty());
    Ok(())
}
#[test]
fn divergent_positions_are_durable_and_do_not_block_another_book() -> Result<()> {
    let pair = Pair::new()?;
    pair.split()?;
    let id = &pair.ids[0];
    let fork = pair.row(&pair.a)?.fork.unwrap();
    assert_eq!(pair.row(&pair.b)?.fork.as_ref(), Some(&fork));
    pair.b.library.save_progress(&pair.ids[1], 2, false)?;
    assert_eq!(pair.sync()?.conflicts, 1);
    assert_eq!(pair.a.library.get_book(&pair.ids[1])?.current_page, 2);
    assert_eq!(pair.a.library.get_book(id)?.current_page, 1);
    assert_eq!(pair.b.library.get_book(id)?.current_page, 3);
    assert_eq!(pair.row(&pair.a)?.fork.unwrap(), fork);
    assert!(!pair.decide(&pair.a, "keep_remote")?);
    assert_eq!(pair.sync()?.conflicts, 0);
    assert_eq!(pair.a.library.get_book(id)?.page_fraction, 0.375);
    assert!(pair.row(&pair.b)?.fork.is_none());
    Ok(())
}
#[test]
fn waiting_choice_is_not_applied_if_host_kept_reading() -> Result<()> {
    let pair = Pair::new()?;
    pair.split()?;
    assert!(pair.decide(&pair.b, "keep_local")?);
    let id = &pair.ids[0];
    pair.a.library.save_progress(id, 4, false)?;
    assert_eq!(pair.sync()?.conflicts, 1);
    assert_eq!(pair.b.library.get_book(id)?.current_page, 3);
    assert_eq!(pair.a.library.get_book(id)?.current_page, 4);
    assert!(pair.decide(&pair.b, "keep_remote")?);
    assert_eq!(pair.sync()?.conflicts, 0);
    assert_eq!(pair.b.library.get_book(id)?.current_page, 4);
    Ok(())
}
#[test]
fn edits_during_flight_never_get_clobbered() -> Result<()> {
    let p = Pair::new()?;
    let id = &p.ids[0];
    p.a.library.save_progress(id, 3, false)?;
    let q = p.begin()?;
    let out = p.send(&q)?;
    p.b.library.save_progress(id, 1, false)?;
    assert_eq!(p.finish(q, out)?.queued, 1);
    assert_eq!(p.sync()?.conflicts, 1);
    assert_eq!(p.b.library.get_book(id)?.current_page, 1);
    Ok(())
}
#[test]
fn deleting_a_position_is_not_deleting_an_archive() -> Result<()> {
    let p = Pair::new()?;
    let id = &p.ids[0];
    p.a.library.save_progress(id, 2, false)?;
    p.sync()?;
    let mut q = p.begin()?;
    q.request
        .changes
        .push(Change::new(id, p.row(&p.b)?.revision(), None, None));
    p.a.library.save_progress(id, 1, false)?;
    let out = p.send(&q)?;
    assert_eq!(out.conflicts.len(), 1);
    assert_eq!(p.a.library.get_book(id)?.current_page, 1);
    assert!(!p.decide(&p.a, "keep_remote")?);
    p.sync()?;
    for st in [&p.a, &p.b] {
        assert!(st.library.get_book(id)?.last_read_at.is_none());
        assert_eq!(st.library.get_book(id)?.page_count, 5);
        assert_eq!(p.row(st)?.host(), None);
        assert!(p.row(st)?.head.is_some());
    }
    Ok(())
}
#[test]
fn out_of_range_and_wrong_version_cannot_mutate_progress() -> Result<()> {
    let p = Pair::new()?;
    let id = &p.ids[0];
    let mut q = p.begin()?;
    q.request.changes.push(Change::new(
        id,
        None,
        Some(Position {
            page: 5,
            page_fraction: 0.0,
        }),
        None,
    ));
    let out = p.send(&q)?;
    assert_eq!(out.rejected_changes[0].code, "page_out_of_range");
    assert!(p.row(&p.a)?.head.is_none());
    let mut json = serde_json::to_value(&q.request)?;
    for (key, value, status) in [
        ("format_version", json!(1), 426),
        ("format_version", json!(3), 426),
        ("device_id", json!("untrusted"), 403),
        ("cookie", json!("test"), 400),
    ] {
        let mut bad = json.clone();
        bad[key] = value;
        assert_eq!(
            Request::parse(&serde_json::to_vec(&bad)?, &"b".repeat(32)).unwrap_err(),
            status
        );
    }
    json["changes"][0]["value"]["path"] = json!("forbidden");
    assert_eq!(
        Request::parse(&serde_json::to_vec(&json)?, &"b".repeat(32)).unwrap_err(),
        400
    );
    assert_eq!(
        Request::parse(&vec![0; MAX_BODY + 1], &"b".repeat(32)).unwrap_err(),
        413
    );
    Ok(())
}
#[test]
fn malformed_response_rolls_back_the_entire_projection() -> Result<()> {
    let p = Pair::new()?;
    for id in &p.ids {
        p.a.library.save_progress(id, 1, false)?;
    }
    let q = p.begin()?;
    let mut out = p.send(&q)?;
    out.remote_changes[1]
        .head
        .as_mut()
        .unwrap()
        .value
        .as_mut()
        .unwrap()
        .page = 9;
    assert!(p.finish(q, out).is_err());
    assert!(p.b.library.get_book(&p.ids[0])?.last_read_at.is_none());
    assert_eq!(p.begin()?.request.cursor, "0");
    assert_eq!(p.sync()?.applied, 2);
    Ok(())
}
#[test]
fn private_or_missing_book_is_not_a_reset() -> Result<()> {
    let p = Pair::new()?;
    let id = &p.ids[0];
    p.b.library.save_position(id, 2, 0.5, true)?;
    assert!(p.begin()?.request.changes.is_empty());
    p.b.library.save_progress(id, 2, false)?;
    let q = p.begin()?;
    p.a.library.remove_from_library(id)?;
    let out = p.send(&q)?;
    assert_eq!(out.rejected_changes[0].code, "unavailable");
    assert_eq!(p.finish(q, out)?.skipped, 1);
    assert!(p.row(&p.b)?.pending.is_some());
    assert_eq!(p.b.library.get_book(id)?.current_page, 2);
    let mut ex = p.b.extra_db.get_book_extra(id)?;
    ex.book_id = id.to_owned();
    ex.explicitly_unread = true;
    p.b.extra_db.upsert_book_extra(&ex)?;
    assert!(!p.begin()?.request.books.contains(id));
    p.b.incognito
        .store(true, std::sync::atomic::Ordering::Release);
    assert!(p.begin().is_err());
    Ok(())
}
