//! Local-book continuation between two *already approved* devices. No
//! automatic listening, pairing, identity creation, or insecure fallback.
//! A native owner supplies an in-memory grant from its secure peer store;
//! the normal browser session may decide conflicts, never exchange data.
mod client;
mod decisions;
mod host;
mod invite;
mod pairing;
pub use invite::Invite;
pub use pairing::{Device, Joined, Pending, Window};
mod runtime;
pub(crate) use runtime::Foreground;
mod store;
#[cfg(test)]
mod tests;
mod wire;
use crate::state::AppState;
use anyhow::{Result, ensure};
pub(crate) use decisions::{handle, listed};
use mangayomi_sync_host::{Handler, HostRequest, HostResponse, PeerClient, RequestKind};
use parking_lot::RwLock;
use std::{collections::BTreeSet, sync::Arc};
use store::transact;
use wire::{BATCH, MAX_BODY, Request, Response, book_id, valid_id};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Host,
    Joiner,
}

/// IDs are independent random 128-bit hex strings; slot is an opaque,
/// role-specific local ledger namespace, not a certificate fingerprint.
/// The secure owner reuses it only for the same approved pair and roles.
pub struct Grant {
    pub role: Role,
    pub ledger_slot: String,
    pub device_id: String,
    pub paired_device_id: String,
    pub peer_fingerprint: String,
    pub books: BTreeSet<String>,
}
struct Link {
    role: Role,
    slot: String,
    device: String,
    peer: String,
    fingerprint: String,
    books: BTreeSet<String>,
    gate: tokio::sync::Mutex<()>,
    wake: tokio::sync::Notify,
    issue: RwLock<Option<&'static str>>,
}
#[derive(Default)]
pub struct Continuity(RwLock<Option<Arc<Link>>>);
#[derive(Default, Debug)]
pub struct Summary {
    pub applied: usize,
    pub conflicts: usize,
    pub queued: usize,
    pub skipped: usize,
}
impl Continuity {
    pub(crate) fn wake(&self) {
        if let Some(l) = self.get() {
            l.wake.notify_one();
        }
    }
    fn activate(&self, g: Grant) -> Result<()> {
        ensure!(
            valid_id(&g.ledger_slot)
                && valid_id(&g.device_id)
                && valid_id(&g.paired_device_id)
                && g.device_id != g.paired_device_id
                && invite::fingerprint(&g.peer_fingerprint)
                && !g.books.is_empty()
                && g.books.len() <= 100_000
                && g.books.iter().all(|id| book_id(id)),
            "同步授权无效"
        );
        *self.0.write() = Some(Arc::new(Link {
            role: g.role,
            slot: g.ledger_slot,
            device: g.device_id,
            peer: g.paired_device_id,
            fingerprint: g.peer_fingerprint,
            books: g.books,
            gate: tokio::sync::Mutex::new(()),
            wake: tokio::sync::Notify::new(),
            issue: RwLock::new(None),
        }));
        Ok(())
    }
    pub(crate) fn connected(&self) -> bool {
        self.0.read().is_some()
    }
    pub(crate) fn issue(&self) -> Option<&'static str> {
        self.get().and_then(|l| *l.issue.read())
    }
    pub(crate) fn stop(&self) {
        self.0.write().take();
    }
    fn active(&self, link: &Link) -> bool {
        self.0
            .read()
            .as_deref()
            .is_some_and(|l| std::ptr::eq(l, link))
    }
    fn get(&self) -> Option<Arc<Link>> {
        self.0.read().clone()
    }
}

fn denied(status: u16) -> HostResponse {
    let code = match status {
        400 => "invalid_payload",
        403 => "peer_not_allowed",
        413 => "body_too_large",
        426 => "unsupported_protocol",
        507 => "storage_full",
        _ => "host_unavailable",
    };
    HostResponse {
        status,
        approve_peer: false,
        body: format!(r#"{{"code":"{code}"}}"#).into_bytes(),
    }
}
fn dispatch(state: &AppState, incoming: HostRequest) -> HostResponse {
    let Some(link) = state.continuity.get() else {
        return denied(403);
    };
    if link.role != Role::Host
        || incoming.kind != RequestKind::Sync
        || incoming.peer_fingerprint != link.fingerprint
    {
        return denied(403);
    }
    let req = match Request::parse(&incoming.body, &link.peer) {
        Ok(v) => v,
        Err(code) => return denied(code),
    };
    match transact(state, &link, |s| {
        let bytes = serde_json::to_vec(&host::exchange(s, &req)?)?;
        ensure!(bytes.len() <= MAX_BODY, "同步结果过大");
        Ok(bytes)
    }) {
        Ok(body) => HostResponse {
            status: 200,
            approve_peer: false,
            body,
        },
        Err(e) => {
            if matches!(
                e.downcast_ref::<rusqlite::Error>()
                    .and_then(|e| e.sqlite_error_code()),
                Some(rusqlite::ErrorCode::DiskFull)
            ) {
                denied(507)
            } else {
                denied(503)
            }
        }
    }
}
/// Install only on the pinned mTLS transport, never the WebView router.
fn handler(state: &Arc<AppState>) -> Handler {
    let weak = Arc::downgrade(state);
    Arc::new(move |request| {
        let state = weak.upgrade();
        Box::pin(async move {
            let Some(state) = state else {
                return denied(503);
            };
            tokio::task::spawn_blocking(move || dispatch(&state, request))
                .await
                .unwrap_or_else(|_| denied(503))
        })
    })
}

/// A connector is bound to one grant; replacing the grant invalidates old
/// clients even before the TLS connection is dropped.
struct Connector {
    link: Arc<Link>,
    peer: PeerClient,
}
impl Connector {
    pub fn new(
        state: &AppState,
        identity: &mangayomi_sync_host::Identity,
        address: std::net::SocketAddr,
    ) -> Result<Self> {
        let link = state
            .continuity
            .get()
            .ok_or_else(|| anyhow::anyhow!("请先批准设备"))?;
        let local = runtime::local(address.ip());
        ensure!(
            link.role == Role::Joiner && local && address.port() > 0,
            "需要本地网络地址"
        );
        let peer = PeerClient::new(
            identity,
            &format!("https://{address}"),
            &link.fingerprint,
            std::time::Duration::from_secs(12),
        )?;
        Ok(Self { link, peer })
    }
    async fn exchange(&self, state: &Arc<AppState>) -> Result<Summary> {
        let _guard = self.link.gate.lock().await;
        let mut total = Summary::default();
        let selected: Vec<_> = self.link.books.iter().cloned().collect();
        for ids in selected.chunks(BATCH) {
            let books = ids.to_vec();
            let current = state.clone();
            let link = self.link.clone();
            let batch = tokio::task::spawn_blocking(move || {
                transact(&current, &link, |s| client::prepare(s, &books))
            })
            .await??;
            if batch.request.books.is_empty() {
                continue;
            }
            let body = serde_json::to_vec(&batch.request)?;
            ensure!(
                body.len() <= MAX_BODY && state.continuity.active(&self.link),
                "同步已停止"
            );
            let result = self
                .peer
                .sync(body)
                .await
                .map_err(|_| anyhow::anyhow!("暂时无法连接另一台设备"))?;
            if result.status != 200 {
                anyhow::bail!(match result.status {
                    403 => "配对已撤销，请重新配对",
                    413 => "同步批次过大",
                    426 => "请升级另一台设备的页间",
                    507 => "另一台设备的存储空间不足",
                    _ => "同步尚未完成，请稍后重试",
                })
            }
            ensure!(result.body.len() <= MAX_BODY, "同步响应过大");
            let out: Response = serde_json::from_slice(&result.body)?;
            let current = state.clone();
            let link = self.link.clone();
            let summary = tokio::task::spawn_blocking(move || {
                transact(&current, &link, |s| client::finish(s, batch, out))
            })
            .await??;
            total.applied += summary.applied;
            total.conflicts += summary.conflicts;
            total.queued += summary.queued;
            total.skipped += summary.skipped;
        }
        Ok(total)
    }
}
