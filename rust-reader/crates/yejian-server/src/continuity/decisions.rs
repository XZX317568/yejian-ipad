//! WebView control plane. Never accept peer payloads, arbitrary book ids,
//! revisions to install, or trust material on the HTTP listener.
use super::{Role, host, store::*, wire::*};
use crate::{
    http_util::{ServerBody, error_response, ok_json, read_json_body},
    state::AppState,
};
use anyhow::{Result, ensure};
use http::{Request, Response, StatusCode};
use hyper::body::Incoming;
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, sync::Arc};

#[derive(Serialize, Clone)]
pub(crate) struct Choice {
    conflict_id: String,
    revision: String,
    local: Option<Position>,
    remote: Option<Position>,
    host: bool,
    waiting: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Pick {
    KeepLocal,
    KeepRemote,
    Edit,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Decision {
    conflict_id: String,
    revision: String,
    local: Option<Position>,
    remote: Option<Position>,
    pick: Pick,
    #[serde(default)]
    edited: Option<Position>,
}
fn view(s: &Store<'_>, r: &Row, b: &Book) -> Option<Choice> {
    let fork = r.fork.as_ref()?;
    let host = s.link.role == Role::Host;
    Some(Choice {
        conflict_id: fork.conflict_id.clone(),
        revision: r.revision()?.to_string(),
        local: b.current,
        remote: if host { fork.proposal.value } else { r.host() },
        host,
        waiting: r.pending.is_some(),
    })
}

pub(crate) fn listed(state: &AppState, ids: &[String]) -> Result<BTreeMap<String, Choice>> {
    let Some(link) = state.continuity.get() else {
        return Ok(BTreeMap::new());
    };
    if state.lan_mode || state.incognito.load(std::sync::atomic::Ordering::Acquire) {
        return Ok(BTreeMap::new());
    }
    transact(state, &link, |s| {
        let mut result = BTreeMap::new();
        for id in ids.iter().filter(|id| link.books.contains(*id)) {
            let r = s.row(id)?;
            if r.fork.is_none() {
                continue;
            }
            if let Some(b) = s.book(id)?
                && let Some(c) = view(s, &r, &b)
            {
                result.insert(id.clone(), c);
            }
        }
        Ok(result)
    })
}

pub(super) fn choose(state: &AppState, id: &str, decision: Decision) -> Result<bool> {
    let link = state
        .continuity
        .get()
        .ok_or_else(|| anyhow::anyhow!("未连接"))?;
    transact(state, &link, |s| {
        let b = s
            .book(id)?
            .ok_or_else(|| anyhow::anyhow!("无法同步此漫画"))?;
        let mut r = s.row(id)?;
        let choice = view(s, &r, &b).ok_or_else(|| anyhow::anyhow!("已处理"))?;
        ensure!(
            choice.conflict_id == decision.conflict_id
                && choice.revision == decision.revision
                && choice.local == decision.local
                && choice.remote == decision.remote
                && !choice.waiting,
            "进度已变更"
        );
        let selected = match decision.pick {
            Pick::KeepLocal => choice.local,
            Pick::KeepRemote => choice.remote,
            Pick::Edit => Some(
                decision
                    .edited
                    .filter(|p| p.valid(b.count))
                    .ok_or_else(|| anyhow::anyhow!("页码不正确"))?,
            ),
        };
        let change = Change::new(id, r.revision(), selected, Some(choice.conflict_id));
        if choice.host {
            host::replace(s, &mut r, &change, false)?;
            s.project(id, &b, selected)?;
        } else {
            r.pending = Some(change);
            r.expected = b.current;
        }
        s.save(id, &r)?;
        Ok(!choice.host)
    })
}
pub(crate) async fn handle(
    state: Arc<AppState>,
    id: &str,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    if state.lan_mode || !book_id(id) {
        return error_response(StatusCode::NOT_FOUND, "unavailable", "此位置不可用");
    }
    let decision: Decision = match read_json_body(req).await {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let live = state.clone();
    let key = id.to_owned();
    match tokio::task::spawn_blocking(move || choose(&state, &key, decision)).await {
        Ok(Ok(waiting)) => {
            if waiting {
                live.continuity.wake();
            }
            ok_json(&serde_json::json!({"waiting":waiting}))
        }
        _ => error_response(
            StatusCode::CONFLICT,
            "position_changed",
            "位置或连接已变化，请刷新书架后重选。",
        ),
    }
}
