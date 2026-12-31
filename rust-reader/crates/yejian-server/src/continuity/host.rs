use super::{store::*, wire::*};
use crate::http_util::now_millis;
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
#[derive(Serialize, Deserialize)]
struct Receipt {
    change: Change,
    outcome: Outcome,
}

pub(super) fn replace(
    s: &Store<'_>,
    r: &mut Row,
    change: &Change,
    from_joiner: bool,
) -> Result<()> {
    let head = Head {
        revision: s.advance()?,
        value: change.value,
        change_id: change.change_id.clone(),
        from_joiner,
        resolved: r
            .fork
            .as_ref()
            .map(|f| f.conflict_id.clone())
            .or_else(|| r.head.as_ref()?.resolved.clone()),
    };
    if let Some(fork) = r.fork.take() {
        s.settled(&fork, &head)?;
    }
    r.head = Some(head);
    Ok(())
}
// Sample actual reader writes under the same lock as merge. Neither the wall
// clock nor the furthest page determines the winner. A missing row isn't a delete.
pub(super) fn observe(s: &mut Store<'_>, id: &str, b: &Book, r: &mut Row) -> Result<()> {
    if b.current == r.host() || b.current.is_none() {
        return Ok(());
    }
    let local = Change::new(id, r.revision(), b.current, None);
    r.head = Some(Head {
        revision: s.advance()?,
        value: b.current,
        change_id: local.change_id,
        from_joiner: false,
        resolved: r.head.as_ref().and_then(|h| h.resolved.clone()),
    });
    s.save(id, r)
}
fn apply(
    s: &mut Store<'_>,
    b: &Book,
    r: &mut Row,
    c: &Change,
    out: &mut Response,
) -> Result<Option<Outcome>> {
    let name = format!("receipt:{}", c.change_id);
    if let Some(receipt) = s.get::<Receipt>(&name)? {
        if receipt.change != *c {
            out.reject(c, "id_reused", "此更改编号已用于其他内容");
            return Ok(None);
        } else if receipt.outcome.conflict_id.is_none() {
            out.accepted_change_ids.push(c.change_id.clone())
        } else {
            out.reject(c, "conflict", "此进度已交由两端选择")
        }
        return Ok(Some(receipt.outcome));
    }
    if c.value.is_some_and(|v| !v.valid(b.count)) {
        out.reject(c, "page_out_of_range", "页码和本地漫画不符");
        return Ok(None);
    }
    if c.base_revision > r.revision() {
        out.reject(c, "unknown_revision", "未找到共同版本，请重新连接");
        return Ok(None);
    }
    let same = c.base_revision == r.revision();
    let resolving = if let Some(wanted) = &c.resolves {
        if !same || r.fork.as_ref().is_none_or(|f| f.conflict_id != *wanted) {
            out.reject(c, "stale_choice", "进度已变化，请重新选择");
            return Ok(None);
        }
        true
    } else {
        false
    };
    let accepted = if resolving || (r.fork.is_none() && same) {
        if resolving || r.head.is_none() || c.value != r.host() {
            replace(s, r, c, true)?;
            s.project(&c.entity_key, b, c.value)?;
            s.save(&c.entity_key, r)?;
        }
        true
    } else if r.fork.is_none() && c.value == r.host() {
        true
    } else {
        // Keep both branches. Reading further updates only that device's
        // side, and changes the revision so an old dialog can no longer win.
        let current = r
            .head
            .as_mut()
            .ok_or_else(|| anyhow::anyhow!("未找到共同进度"))?;
        if let Some(fork) = &mut r.fork {
            if fork.proposal.value != c.value {
                fork.proposal = c.clone();
                current.revision = s.advance()?;
            }
        } else {
            current.revision = s.advance()?;
            r.fork = Some(Conflict {
                conflict_id: nonce(),
                entity_key: c.entity_key.clone(),
                base_revision: c.base_revision,
                created_at: now_millis(),
                proposal: c.clone(),
            });
        }
        s.save(&c.entity_key, r)?;
        false
    };
    let outcome = Outcome {
        revision: r
            .revision()
            .ok_or_else(|| anyhow::anyhow!("未找到新版本"))?,
        conflict_id: r.fork.as_ref().map(|f| f.conflict_id.clone()),
    };
    s.put(
        &name,
        &Receipt {
            change: c.clone(),
            outcome: outcome.clone(),
        },
    )?;
    if accepted {
        out.accepted_change_ids.push(c.change_id.clone())
    } else {
        out.reject(c, "conflict", "两端都读过这本漫画，请选择续读位置")
    }
    Ok(Some(outcome))
}
pub(super) fn exchange(s: &mut Store<'_>, req: &Request) -> Result<Response> {
    let mut out = Response::new(req);
    ensure!(req.cursor.parse::<u64>()? <= s.seq()?, "同步记录不匹配");
    for id in &req.books {
        let change = req.changes.iter().find(|v| v.entity_key == *id);
        let Some(b) = s.book(id)? else {
            if let Some(c) = change {
                out.reject(c, "unavailable", "这本漫画暂时不能同步")
            }
            continue;
        };
        let mut row = s.row(id)?;
        observe(s, id, &b, &mut row)?;
        let outcome = match change {
            Some(c) => apply(s, &b, &mut row, c, &mut out)?,
            None => None,
        };
        if let Some(f) = row.fork {
            out.conflicts.push(f)
        }
        out.remote_changes.push(Remote {
            entity_key: id.clone(),
            head: row.head,
            outcome,
        });
    }
    out.next_cursor = s.seq()?.to_string();
    Ok(out)
}
