//! Native foreground API. No WebView routes, persistent identities, implicit
//! approval, or ability for a remote peer to choose the shared books.
use super::{Grant, Invite, Role, denied, handler, invite, runtime, wire};
use crate::RunningServer;
use anyhow::{Result, bail, ensure};
use mangayomi_sync_host::{
    Handler, Host, HostConfig, HostResponse, Identity, PeerClient, RequestKind,
};
use serde::{Deserialize, Serialize};
use std::{
    net::{IpAddr, SocketAddr},
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot},
    time::{Instant, timeout_at},
};

const APPROVAL: Duration = Duration::from_secs(60);

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Device {
    pub id: String,
    pub name: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Hello {
    format_version: u32,
    device: Device,
}

impl Device {
    fn hello(&self) -> Result<String> {
        ensure!(
            wire::valid_id(&self.id)
                && !self.name.trim().is_empty()
                && self.name.trim() == self.name
                && self.name.chars().count() <= 40
                && !self.name.chars().any(|c| c.is_control()
                    || matches!(c,
                '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' |
                '\u{2060}'..='\u{206f}' | '\u{feff}')),
            "设备名或设备编号不正确"
        );
        let payload = serde_json::to_string(&Hello {
            format_version: wire::VERSION,
            device: self.clone(),
        })?;
        ensure!(payload.len() <= 200, "请使用较短的设备名");
        Ok(payload)
    }
    fn parse(payload: &[u8], own_id: &str) -> Result<Self> {
        ensure!(payload.len() <= 200, "配对信息过长");
        let hello: Hello =
            serde_json::from_slice(payload).map_err(|_| anyhow::anyhow!("无法识别另一台设备"))?;
        ensure!(hello.format_version == wire::VERSION, "配对版本不兼容");
        hello.device.hello()?;
        ensure!(hello.device.id != own_id, "请使用另一台设备");
        Ok(hello.device)
    }
}

pub struct Joined {
    pub host: Device,
    pub address: SocketAddr,
    pub fingerprint: String,
}

impl Invite {
    /// Called only after comparing the displayed fingerprint. A definitive
    /// response consumes this attempt; do not retry rejection on another IP.
    pub async fn join(
        self,
        identity: &Identity,
        device: &Device,
        confirmed: &str,
    ) -> Result<Joined> {
        ensure!(
            confirmed == self.host_fingerprint() && confirmed != identity.fingerprint,
            "主机指纹不一致，请重新核对"
        );
        let hello = device.hello()?;
        let expires = Instant::now() + self.remaining()?;
        for addr in self.addresses() {
            let limit = self.remaining()?.min(APPROVAL + Duration::from_secs(8));
            let peer = PeerClient::new(identity, &format!("https://{addr}"), confirmed, limit)
                .map_err(|_| anyhow::anyhow!("无法读取本机身份"))?;
            let response = timeout_at(expires, peer.pair(&self.code, &hello))
                .await
                .map_err(|_| anyhow::anyhow!("邀请已过期，请重新生成"))?;
            let Ok(reply) = response else { continue };
            match reply.status {
                200 => {
                    self.remaining()?;
                    let host = Device::parse(&reply.body, &device.id)?;
                    return Ok(Joined {
                        host,
                        address: *addr,
                        fingerprint: confirmed.to_owned(),
                    });
                }
                401 => bail!("配对码不正确，请重新扫描"),
                403 => bail!("邀请已关闭或主机拒绝了请求"),
                503 => bail!("确认超时，请重新邀请"),
                _ => bail!("配对未完成，请核对两端版本"),
            }
        }
        bail!("无法确认主机，请核对网络、地址和指纹")
    }
}

pub struct Window {
    pub invite: Invite,
    requests: mpsc::Receiver<Pending>,
    deadline: Instant,
}

impl Window {
    pub async fn request(mut self) -> Result<Pending> {
        timeout_at(self.deadline, self.requests.recv())
            .await
            .ok()
            .flatten()
            .ok_or_else(|| anyhow::anyhow!("邀请已关闭或过期，请重新邀请"))
    }
}

/// A single unforgeable answer channel per displayed confirmation. Dropping
/// the prompt declines it. Credentials never travel over this channel.
pub struct Pending {
    device: Device,
    address: IpAddr,
    fingerprint: String,
    window: Weak<()>,
    host_id: String,
    deadline: Instant,
    answer: oneshot::Sender<bool>,
}
impl Pending {
    pub fn device(&self) -> &Device {
        &self.device
    }
    pub fn address(&self) -> IpAddr {
        self.address
    }
    pub fn fingerprint(&self) -> &str {
        &self.fingerprint
    }
    pub fn reject(self) {
        let _ = self.answer.send(false);
    }
}

fn accepting(
    regular: Handler,
    window: Weak<()>,
    tx: mpsc::Sender<Pending>,
    host: Device,
    hello: String,
    fingerprint: String,
    expires: Instant,
) -> Handler {
    Arc::new(move |req| {
        let RequestKind::Pair { device_name } = &req.kind else {
            return regular(req);
        };
        let incoming = Device::parse(device_name.as_bytes(), &host.id);
        let address = req.peer_address.parse::<IpAddr>();
        let tx = tx.clone();
        let window = window.clone();
        let host_id = host.id.clone();
        let hello = hello.clone();
        let same = fingerprint == req.peer_fingerprint;
        Box::pin(async move {
            let (Ok(device), Ok(address)) = (incoming, address) else {
                return denied(400);
            };
            if same
                || !runtime::local(address)
                || !invite::fingerprint(&req.peer_fingerprint)
                || window.upgrade().is_none()
                || Instant::now() >= expires
            {
                return denied(403);
            }
            let (answer, rx) = oneshot::channel();
            let deadline = expires.min(Instant::now() + APPROVAL);
            let prompt = Pending {
                device,
                address,
                fingerprint: req.peer_fingerprint,
                window,
                host_id,
                deadline,
                answer,
            };
            if tx.try_send(prompt).is_err() {
                return denied(403);
            }
            match timeout_at(deadline, rx).await {
                Ok(Ok(true)) => HostResponse {
                    status: 200,
                    body: hello.into_bytes(),
                    approve_peer: true,
                },
                Ok(_) => denied(403),
                Err(_) => denied(503),
            }
        })
    })
}

impl RunningServer {
    /// A platform with secure storage supplies the identity and stable ID.
    /// Merely creating or scanning the invite never authorizes a peer.
    pub async fn invite_positions(
        &mut self,
        identity: Identity,
        device: Device,
        addr: SocketAddr,
    ) -> Result<Window> {
        ensure!(
            !self.state.lan_mode
                && runtime::local(addr.ip())
                && addr.ip() == addr.ip().to_canonical(),
            "请选择本地网络地址"
        );
        let hello = device.hello()?;
        let fingerprint = identity.fingerprint.clone();
        self.stop_positions().await;
        let (tx, requests) = mpsc::channel(1);
        let session = Arc::new(());
        let deadline = Instant::now() + invite::LIFETIME;
        let accept = accepting(
            handler(&self.state),
            Arc::downgrade(&session),
            tx,
            device,
            hello,
            fingerprint.clone(),
            deadline,
        );
        let host = Arc::new(
            Host::start(
                HostConfig {
                    identity,
                    address: addr.ip(),
                    port: addr.port(),
                    paired: vec![],
                    allow_public_networks: false,
                    max_body_bytes: wire::MAX_BODY,
                    response_timeout: APPROVAL + Duration::from_secs(2),
                },
                accept,
            )
            .await?,
        );
        let invite = Invite::issue(host.local_addr(), &fingerprint)?;
        host.open_pairing(
            &invite.code,
            deadline.saturating_duration_since(Instant::now()),
        )?;
        let live = Arc::downgrade(&session);
        let listener = Arc::downgrade(&host);
        tokio::spawn(async move {
            tokio::time::sleep_until(deadline).await;
            if live.upgrade().is_some()
                && let Some(h) = listener.upgrade()
            {
                h.close_pairing();
                h.stop().await;
            }
        });
        self.foreground.host = Some(host);
        self.foreground.invitation = Some(session);
        Ok(Window {
            invite,
            requests,
            deadline,
        })
    }

    /// The native owner binds a verified prompt to a local grant only after
    /// explicit approval and successful storage. No automatic trust on pair.
    pub fn approve_position_peer(&mut self, request: Pending, grant: Grant) -> Result<()> {
        ensure!(
            self.foreground
                .invitation
                .as_ref()
                .is_some_and(|v| request.window.ptr_eq(&Arc::downgrade(v)))
                && Instant::now() < request.deadline
                && !request.answer.is_closed(),
            "邀请已关闭或过期"
        );
        ensure!(
            grant.role == Role::Host
                && grant.device_id == request.host_id
                && grant.paired_device_id == request.device.id
                && grant.peer_fingerprint == request.fingerprint,
            "待批准的设备已变化"
        );
        self.state.continuity.activate(grant)?;
        if request.answer.send(true).is_err() {
            self.state.continuity.stop();
            bail!("设备已离开，请重新邀请")
        }
        self.foreground.invitation.take();
        Ok(())
    }
}
