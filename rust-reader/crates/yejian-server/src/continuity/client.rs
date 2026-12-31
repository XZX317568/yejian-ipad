use super::{store::*, wire::*};
use anyhow::{Result, ensure};
use std::collections::{BTreeMap, BTreeSet};

pub(super) struct Batch {
    pub request: Request,
    // Snapshot does not travel: a page changed during transport is another
    // local edit based on the observed revision, never an acknowledgement.
    before: BTreeMap<String, (Option<Position>, Row)>,
}
pub(super) fn prepare(s: &mut Store<'_>, books: &[String]) -> Result<Batch> {
    let mut request = Request {
        format_version: VERSION,
        device_id: s.link.device.clone(),
        request_id: nonce(),
        cursor: s.get::<u64>("cursor")?.unwrap_or_default().to_string(),
        books: Vec::new(),
        changes: Vec::new(),
    };
    let mut before = BTreeMap::new();
    for id in books {
        let Some(b) = s.book(id)? else { continue };
        let mut row = s.row(id)?;
        let previous = row.peer();
        if row.pending.is_none() && b.current.is_some() && b.current != previous {
            row.pending = Some(Change::new(id, row.revision(), b.current, None));
            row.expected = b.current;
            s.put(&format!("book:{id}"), &row)?;
        }
        if let Some(c) = &row.pending {
            request.changes.push(c.clone())
        }
        request.books.push(id.clone());
        before.insert(id.clone(), (b.current, row));
    }
    Ok(Batch { request, before })
}

fn valid_head(remote: &Remote, fork: Option<&Conflict>, b: &Book, old: &Row, next: u64) -> bool {
    let Some(head) = &remote.head else {
        return old.head.is_none() && fork.is_none();
    };
    if let Some(f) = fork {
        if f.proposal.resolves.is_some()
            || f.proposal.base_revision >= Some(head.revision)
            || f.base_revision >= Some(head.revision)
            || f.proposal.value.is_some_and(|p| !p.valid(b.count))
            || head.resolved.as_ref() == Some(&f.conflict_id)
        {
            return false;
        }
    }
    if let Some(prior) = &old.fork {
        match fork {
            Some(f) if f.conflict_id == prior.conflict_id => {
                if f.created_at != prior.created_at || f.base_revision != prior.base_revision {
                    return false;
                }
            }
            _ if head.resolved.as_ref() != Some(&prior.conflict_id) => return false,
            _ => {}
        }
    }
    head.revision > 0
        && head.revision <= next
        && valid_id(&head.change_id)
        && head.resolved.as_deref().is_none_or(valid_id)
        && head.value.is_none_or(|p| p.valid(b.count))
        && old
            .head
            .as_ref()
            .is_none_or(|o| head.revision > o.revision || (head == o && fork == old.fork.as_ref()))
}

// A lost response may be replayed after the host kept reading or resolved
// a conflict. Check the original result *and* its relation to today's head.
fn valid_outcome(remote: &Remote, fork: Option<&Conflict>, old: &Row, code: Option<&str>) -> bool {
    let Some(c) = &old.pending else {
        return remote.outcome.is_none();
    };
    let Some(h) = &remote.head else { return false };
    if code == Some("stale_choice") {
        return remote.outcome.is_none()
            && c.resolves.is_some()
            && Some(h.revision) > c.base_revision
            && h.change_id != c.change_id;
    }
    let Some(result) = &remote.outcome else {
        return false;
    };
    if result.revision == 0
        || result.revision > h.revision
        || Some(result.revision) < c.base_revision
    {
        return false;
    }
    match (&result.conflict_id, code) {
        (Some(id), Some("conflict")) if c.resolves.is_none() => {
            if let Some(f) = fork {
                id == &f.conflict_id
                    && f.proposal.value == c.value
                    && (f.proposal == *c || old.peer() == c.value)
            } else {
                h.resolved.as_ref() == Some(id) && h.revision > result.revision
            }
        }
        (None, None) if fork.is_none() => {
            if let Some(id) = &c.resolves {
                if h.resolved.as_ref() != Some(id) || Some(result.revision) <= c.base_revision {
                    return false;
                }
            }
            if h.change_id == c.change_id {
                h.from_joiner && h.value == c.value && h.revision == result.revision
            } else if h.revision == result.revision {
                // Both sides independently reached exactly the same page.
                c.resolves.is_none() && h.value == c.value
            } else {
                !h.from_joiner
            }
        }
        _ => false,
    }
}
/// Verify the whole receipt before making the new cursor durable. A bounded
/// intersection is returned in full on every exchange, also after a retry.
pub(super) fn finish(s: &mut Store<'_>, batch: Batch, out: Response) -> Result<super::Summary> {
    let req = batch.request;
    let next = out.next_cursor.parse::<u64>()?;
    ensure!(
        out.format_version == VERSION
            && out.request_id == req.request_id
            && !out.has_more
            && next >= req.cursor.parse::<u64>()?
            && s.get::<u64>("cursor")?.unwrap_or(0) == req.cursor.parse::<u64>()?,
        "服务器同步版本不匹配"
    );
    let mut answered = BTreeSet::new();
    let sent: BTreeSet<_> = req.changes.iter().map(|v| &v.change_id).collect();
    for id in out
        .accepted_change_ids
        .iter()
        .chain(out.rejected_changes.iter().map(|r| &r.change_id))
    {
        ensure!(sent.contains(id) && answered.insert(id), "更改回执重复");
    }
    ensure!(answered == sent, "更改回执不完整");
    let mut summary = super::Summary::default();
    let mut seen = BTreeSet::new();
    let mut conflicts = BTreeMap::new();
    for fork in out.conflicts {
        ensure!(
            valid_id(&fork.conflict_id)
                && fork.proposal.valid()
                && fork.proposal.entity_key == fork.entity_key
                && conflicts.insert(fork.entity_key.clone(), fork).is_none(),
            "待选进度无效"
        );
    }
    for remote in out.remote_changes {
        let id = &remote.entity_key;
        ensure!(seen.insert(id.clone()), "同步进度重复");
        let (before, old) = batch
            .before
            .get(id)
            .ok_or_else(|| anyhow::anyhow!("未选择的漫画"))?;
        let fork = conflicts.remove(id);
        let Some(b) = s.book(id)? else {
            summary.skipped += 1;
            continue;
        };
        let mut row = s.row(id)?;
        ensure!(
            row.pending == old.pending && row.head == old.head && row.fork == old.fork,
            "本机进度已更新，请重新同步"
        );
        ensure!(
            valid_head(&remote, fork.as_ref(), &b, old, next),
            "同步页码或版本无效"
        );
        let code = old.pending.as_ref().and_then(|change| {
            out.rejected_changes
                .iter()
                .find(|r| r.change_id == change.change_id)
                .map(|r| r.code.as_str())
        });
        if !matches!(code, None | Some("conflict" | "stale_choice")) {
            ensure!(remote.outcome.is_none(), "回执相互矛盾");
            summary.skipped += 1;
            continue;
        }
        ensure!(
            valid_outcome(&remote, fork.as_ref(), old, code),
            "同步结果与提交不符"
        );
        let mut advanced = b.current != *before;
        if old.pending.is_some() {
            // The choice can include a page not yet sent as a reading edit.
            // A decision on the other device only settled the old proposal.
            advanced |= code == Some("stale_choice") && b.current != old.peer();
            advanced |= row.expected != b.current;
            row.pending = None;
            row.expected = None;
        }
        if row.fork.as_ref().map(|f| &f.conflict_id) != fork.as_ref().map(|f| &f.conflict_id) {
            if let (Some(resolved), Some(head)) = (&row.fork, &remote.head) {
                s.settled(resolved, head)?;
            }
        }
        row.fork = fork;
        row.head = remote.head;
        if advanced && b.current != row.peer() && b.current.is_some() {
            // A fresh edit while a request was in flight is a descendant of
            // the submitted change only if that exact submission is current.
            let ours = row.head.as_ref().is_some_and(|h| {
                old.pending
                    .as_ref()
                    .is_some_and(|p| p.change_id == h.change_id)
            });
            let base = if ours { row.revision() } else { old.revision() };
            row.pending = Some(Change::new(id, base, b.current, None));
            row.expected = b.current;
            summary.queued += 1;
        } else if row.fork.is_none() && row.head.is_some() {
            if b.current != row.host() {
                summary.applied += 1
            }
            s.project(id, &b, row.host())?;
        }
        if row.fork.is_some() {
            summary.conflicts += 1
        }
        if row.fork != old.fork || row.head != old.head || row.pending != old.pending {
            s.save(id, &row)?
        }
    }
    ensure!(conflicts.is_empty(), "未关联的待选进度");
    for change in &req.changes {
        if !seen.contains(&change.entity_key) {
            ensure!(
                out.rejected_changes
                    .iter()
                    .any(|r| r.change_id == change.change_id && r.code == "unavailable"),
                "缺少已接收的进度"
            )
        }
    }
    summary.skipped += req.books.len() - seen.len();
    if summary.skipped == 0 && req.cursor != out.next_cursor {
        s.put("cursor", &next)?;
    }
    Ok(summary)
}
