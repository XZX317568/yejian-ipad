use super::*;

#[test]
fn conflict_cannot_disappear_or_change_at_the_same_revision() -> Result<()> {
    let p = Pair::new()?;
    p.split()?;
    let original = p.row(&p.b)?.fork;
    let cursor = p.begin()?.request.cursor;
    for case in 0..3 {
        let q = p.begin()?;
        let mut out = p.send(&q)?;
        if case == 0 {
            out.conflicts[0].proposal.value.as_mut().unwrap().page = 0;
        } else {
            out.conflicts.clear();
            if case == 2 {
                let rev = out.remote_changes[0].head.as_mut().unwrap();
                rev.revision += 1;
                out.next_cursor = rev.revision.to_string();
            }
        }
        assert!(p.finish(q, out).is_err(), "invalid fork {case} was applied");
        assert_eq!(p.row(&p.b)?.fork, original);
        assert_eq!(p.begin()?.request.cursor, cursor);
        assert_eq!(p.b.library.get_book(&p.ids[0])?.current_page, 3);
    }
    Ok(())
}

#[test]
fn incorrect_acceptance_or_omitted_fork_cannot_acknowledge_an_edit() -> Result<()> {
    for split in [false, true] {
        let p = Pair::new()?;
        let id = &p.ids[0];
        p.b.library.save_progress(id, 3, false)?;
        if split {
            p.a.library.save_progress(id, 2, false)?;
        }
        let q = p.begin()?;
        let mut out = p.send(&q)?;
        if split {
            assert_eq!(out.rejected_changes[0].code, "conflict");
            out.conflicts.clear();
        } else {
            out.remote_changes[0]
                .head
                .as_mut()
                .unwrap()
                .value
                .as_mut()
                .unwrap()
                .page = 1;
        }
        assert!(
            p.finish(q, out).is_err(),
            "ack without matching value, split={split}"
        );
        assert!(p.row(&p.b)?.pending.is_some());
        assert_eq!(p.b.library.get_book(id)?.current_page, 3);
        assert_eq!(p.begin()?.request.cursor, "0");
        assert_eq!(p.sync()?.conflicts, usize::from(split));
    }
    Ok(())
}

#[test]
fn a_stale_pick_cannot_discard_an_unsent_page_read_after_the_split() -> Result<()> {
    let p = Pair::new()?;
    p.split()?;
    let id = &p.ids[0];
    // Joiner reads further and chooses its *new* position before it goes out.
    p.b.library.save_position(id, 4, 0.8125, false)?;
    assert!(p.decide(&p.b, "keep_local")?);
    assert!(!p.decide(&p.a, "keep_local")?);
    assert_eq!(p.sync()?.queued, 1);
    assert_eq!(p.b.library.get_book(id)?.current_page, 4);
    assert_eq!(p.sync()?.conflicts, 1);
    assert_eq!(p.a.library.get_book(id)?.current_page, 1);
    assert_eq!(p.row(&p.a)?.peer().unwrap().page_fraction, 0.8125);
    assert!(p.decide(&p.b, "keep_local")?);
    assert_eq!(p.sync()?.conflicts, 0);
    assert_eq!(p.a.library.get_book(id)?.page_fraction, 0.8125);
    Ok(())
}

#[test]
fn lost_reply_followed_by_host_decision_and_more_reading_is_legitimate() -> Result<()> {
    for divergent in [false, true] {
        let p = Pair::new()?;
        let id = &p.ids[0];
        p.b.library.save_position(id, 3, 0.75, false)?;
        if divergent {
            p.a.library.save_progress(id, 1, false)?;
        }
        let q = p.begin()?;
        let _lost = p.send(&q)?;
        if divergent {
            p.decide(&p.a, "keep_remote")?;
        }
        p.a.library.save_position(id, 0, 0.25, false)?;
        assert_eq!(p.sync()?.applied, 1);
        assert_eq!(p.b.library.get_book(id)?.page_fraction, 0.25);
        assert!(p.row(&p.b)?.pending.is_none());
        assert!(p.row(&p.b)?.fork.is_none());
    }
    Ok(())
}

#[test]
fn lost_resolution_reply_then_new_reads_on_both_sides_split_again() -> Result<()> {
    let p = Pair::new()?;
    p.split()?;
    let id = &p.ids[0];
    assert!(p.decide(&p.b, "keep_remote")?);
    let _lost = p.send(&p.begin()?)?;
    p.a.library.save_position(id, 4, 0.2, false)?;
    p.b.library.save_position(id, 4, 0.875, false)?;
    assert_eq!(p.sync()?.queued, 1);
    assert_eq!(p.sync()?.conflicts, 1);
    assert_eq!(p.b.library.get_book(id)?.page_fraction, 0.875);
    assert_eq!(p.row(&p.b)?.host().unwrap().page_fraction, 0.2);
    Ok(())
}
