//! Opt-in manual chapter notifications, isolated from library/updates and from
//! every reading/progress write. Only `check` and `open` can contact a source.
mod catalogue;
mod registry;
mod source;

use crate::http_util::{ServerBody, error_response, ok_json, read_body_limited};
use crate::state::AppState;
use anyhow::{Context, Result, ensure};
use http::{Method, Request, Response, StatusCode};
use hyper::body::Incoming;
use registry::Ticket;
use serde::Deserialize;
use serde_json::{Value, json};
use source::Fetched;
use std::{
    sync::{Arc, atomic::Ordering},
    time::Duration,
};
use tokio::{sync::Semaphore, task::spawn_blocking};

pub(super) use registry::binding_changed;
static SLOTS: Semaphore = Semaphore::const_new(2);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Enable {
    stamp: i64,
    base: String,
    version: String,
    source_id: String,
    instance: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Stop {
    generation: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Acknowledge {
    ticket: Ticket,
    seen: Vec<usize>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Open {
    ticket: Ticket,
    notice: usize,
    instance: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Check {
    ticket: Ticket,
    attempt: String,
}

fn local(state: &AppState, id: &str, method: Method, action: &str, bytes: &[u8]) -> Result<Value> {
    let dir = &state.data_dir;
    if method == Method::GET {
        let item = registry::status(dir, id)?;
        let db = super::connect(dir, true)?;
        let work = registry::work(&db, id)?;
        let eligible = source::prepare(&state.sources, &work);
        let instance = item
            .as_ref()
            .and_then(|i| source::resolve(&state.sources, &i.record))
            .map(|(_, n)| source::instance_tag(n));
        return Ok(
            json!({"id":work.id, "watch":item.as_ref().map(|i|i.public()), "available":instance.is_some(), "instance":instance,
            "stamp":work.progress.as_ref().map(|c| c.updated_ms),
            "selection":eligible.map(|(r,n)|json!({"base":r.base,"version":r.version,"source_id":r.binding.source_id,"instance":source::instance_tag(n)}))}),
        );
    }
    ensure!(!state.incognito.load(Ordering::Acquire), "private");
    let result = match (method, action) {
        (Method::PUT, "") => {
            let expect: Enable = serde_json::from_slice(bytes)?;
            let work = registry::work(&super::connect(dir, true)?, id)?;
            let (record, instance) =
                source::prepare(&state.sources, &work).context("unavailable")?;
            ensure!(
                expect.source_id == record.binding.source_id
                    && expect.instance == source::instance_tag(instance)
                    && expect.base == record.base
                    && expect.version == record.version,
                "changed"
            );
            registry::enable(dir, id, expect.stamp, record)?
        }
        (Method::DELETE, "") => {
            let stop: Stop = serde_json::from_slice(bytes)?;
            registry::stop(dir, id, &stop.generation)?;
            Value::Null
        }
        (Method::POST, "ack") => {
            let ack: Acknowledge = serde_json::from_slice(bytes)?;
            registry::ack(dir, id, &ack.ticket, &ack.seen)?
        }
        (Method::POST, "cancel") => {
            let check: Check = serde_json::from_slice(bytes)?;
            registry::cancel(dir, id, &check.ticket, &check.attempt)?;
            return Ok(json!({"ok":true}));
        }
        _ => anyhow::bail!("bad action"),
    };
    Ok(json!({"watch":result}))
}

async fn remote(
    state: Arc<AppState>,
    id: String,
    ticket: Ticket,
    notice: Option<usize>,
    token: String,
) -> Result<Value> {
    let permit = SLOTS.try_acquire()?;
    let guard = state.clone();
    let name = id.clone();
    let (item, instance) = spawn_blocking(move || -> Result<_> {
        ensure!(!guard.incognito.load(Ordering::Acquire), "private");
        let item = if notice.is_some() {
            registry::checked(&guard.data_dir, &name, &ticket)?
        } else {
            registry::claim(&guard.data_dir, &name, &ticket, token.clone())?
        };
        let instance = source::resolve(&guard.sources, &item.record).map(|(_, n)| n);
        if notice.is_some() {
            ensure!(
                instance.is_some_and(|n| source::instance_tag(n) == token),
                "changed installation"
            );
        }
        Ok((item, instance))
    })
    .await??;
    let revision = item.ticket.clone();
    let stamp = item.stamp();
    let guard = state.clone();
    // A detached blocking task cannot publish late results. Keep its permit
    // until the adapter actually finishes even if HTTP times out or disconnects.
    let fetch = spawn_blocking(move || {
        let _permit = permit;
        source::fetch(&guard, &item, notice, instance.ok_or("source")?)
    });
    let result = match tokio::time::timeout(Duration::from_secs(25), fetch).await {
        Ok(Ok(result)) => result,
        _ => Err("network"),
    };
    spawn_blocking(move || {
        ensure!(!state.incognito.load(Ordering::Acquire), "private");
        let current = registry::checked(&state.data_dir, &id, &revision)?;
        let valid = current.stamp() == stamp
            && source::resolve(&state.sources, &current.record)
                .is_some_and(|(_, n)| Some(n) == instance);
        if let Some(index) = notice {
            ensure!(
                valid && current.record.catalogue.pending.contains(&index),
                "changed"
            );
            return match result {
                Ok(Fetched::Reading(response)) => Ok(response),
                _ => anyhow::bail!("could not verify chapter"),
            };
        }
        let directory = match result {
            _ if !valid => Err("source"),
            Ok(Fetched::Directory(rows)) => Ok(rows),
            Err(reason) => Err(reason),
            _ => anyhow::bail!("bad action"),
        };
        let watch = registry::finish(&state.data_dir, &id, &revision, stamp, directory)?;
        Ok(json!({"watch":watch}))
    })
    .await?
}

pub(in crate::migration) async fn list(state: Arc<AppState>) -> Response<ServerBody> {
    match spawn_blocking(move || registry::list(&state.data_dir)).await {
        Ok(Ok(data)) => ok_json(&data),
        _ => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "watch_list",
            "暂时无法读取迁入追更",
        ),
    }
}

pub(in crate::migration) async fn handle(
    state: Arc<AppState>,
    id: String,
    method: Method,
    rest: &[&str],
    req: Request<Incoming>,
) -> Response<ServerBody> {
    if method != Method::GET && state.incognito.load(Ordering::Acquire) {
        return error_response(
            StatusCode::CONFLICT,
            "private_reading",
            "请退出无痕模式后再操作追更",
        );
    }
    let bytes = match read_body_limited(req, 256 * 1024).await {
        Ok(b) => b,
        Err(e) => return e,
    };
    let invalid = || {
        error_response(
            StatusCode::BAD_REQUEST,
            "watch_request",
            "请重新选择追更作品",
        )
    };
    let result = match (method, rest) {
        (Method::POST, ["check"]) => {
            let Ok(check) = serde_json::from_slice::<Check>(&bytes) else {
                return invalid();
            };
            if check.attempt.is_empty()
                || check.attempt.len() > 96
                || !check
                    .attempt
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() || b == b'-')
            {
                return invalid();
            }
            remote(state, id, check.ticket, None, check.attempt).await
        }
        (Method::POST, ["open"]) => {
            let Ok(open) = serde_json::from_slice::<Open>(&bytes) else {
                return invalid();
            };
            remote(state, id, open.ticket, Some(open.notice), open.instance).await
        }
        (method @ (Method::GET | Method::PUT | Method::DELETE), [])
        | (method @ Method::POST, ["ack" | "cancel"]) => {
            let action = rest.first().copied().unwrap_or_default().to_owned();
            spawn_blocking(move || local(&state, &id, method, &action, &bytes))
                .await
                .unwrap_or_else(|e| Err(e.into()))
        }
        _ => return invalid(),
    };
    match result {
        Ok(value) => ok_json(&value),
        Err(_) => error_response(
            StatusCode::CONFLICT,
            "watch_changed",
            "暂时无法核对来源或章节，请刷新后重试",
        ),
    }
}

#[cfg(test)]
mod tests;
