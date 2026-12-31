//! One user-authorized foreground session per RunningServer. Platform owners
//! supply a previously approved grant and an in-memory identity, and must call
//! stop on loss of foreground. No new endpoint on the WebView listener.
use super::{Connector, Grant, Role, handler, wire::MAX_BODY};
use crate::{RunningServer, state::AppState};
use anyhow::{Result, ensure};
use mangayomi_sync_host::{Host, HostConfig, Identity};
use std::{
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::Duration,
};
use tokio::task::JoinHandle;

pub(super) fn local(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(a) => a.is_private() || a.is_loopback() || a.is_link_local(),
        IpAddr::V6(a) => a.is_unique_local() || a.is_loopback() || a.is_unicast_link_local(),
    }
}

#[derive(Default)]
pub(crate) struct Foreground {
    pub(super) host: Option<Arc<Host>>,
    pub(super) invitation: Option<Arc<()>>,
    client: Option<JoinHandle<()>>,
}
impl Foreground {
    pub(crate) fn cancel(&mut self) {
        self.invitation.take();
        if let Some(t) = self.client.take() {
            t.abort()
        }
        self.host.take();
    }
}
impl Drop for Foreground {
    fn drop(&mut self) {
        self.cancel()
    }
}
impl RunningServer {
    /// An address must have been explicitly selected on this device.
    pub async fn host_positions(
        &mut self,
        grant: Grant,
        identity: Identity,
        addr: SocketAddr,
    ) -> Result<SocketAddr> {
        ensure!(
            !self.state.lan_mode && grant.role == Role::Host && local(addr.ip()),
            "请使用本机回环页面和局域网地址"
        );
        self.stop_positions().await;
        let peer = grant.peer_fingerprint.clone();
        self.state.continuity.activate(grant)?;
        let config = HostConfig {
            identity,
            address: addr.ip(),
            port: addr.port(),
            paired: vec![peer],
            allow_public_networks: false,
            max_body_bytes: MAX_BODY,
            response_timeout: Duration::from_secs(10),
        };
        let host = match Host::start(config, handler(&self.state)).await {
            Ok(host) => host,
            Err(e) => {
                self.state.continuity.stop();
                return Err(e);
            }
        };
        let addr = host.local_addr();
        self.foreground.host = Some(Arc::new(host));
        Ok(addr)
    }
    /// Run only for an already-approved pair. No platform timer or service.
    /// Wake promptly on a local decision; otherwise pull on a bounded cadence
    /// so remote changes also arrive when the local device is idle.
    pub async fn follow_positions(
        &mut self,
        grant: Grant,
        identity: &Identity,
        addr: SocketAddr,
    ) -> Result<()> {
        ensure!(
            !self.state.lan_mode
                && grant.role == Role::Joiner
                && local(addr.ip())
                && addr.port() > 0,
            "请输入已配对设备的本地地址"
        );
        self.stop_positions().await;
        self.state.continuity.activate(grant)?;
        let c = match Connector::new(&self.state, identity, addr) {
            Ok(c) => c,
            Err(e) => {
                self.state.continuity.stop();
                return Err(e);
            }
        };
        let state = self.state.clone();
        self.foreground.client = Some(tokio::spawn(drive(state, c)));
        Ok(())
    }
    pub async fn stop_positions(&mut self) {
        self.foreground.invitation.take();
        self.state.continuity.stop();
        if let Some(task) = self.foreground.client.take() {
            task.abort();
            let _ = task.await;
        }
        if let Some(host) = self.foreground.host.take() {
            host.stop().await;
        }
    }
}
async fn drive(state: Arc<AppState>, client: Connector) {
    let mut delay = Duration::from_secs(2);
    while state.continuity.active(&client.link) {
        let result = client.exchange(&state).await;
        if !state.continuity.active(&client.link) {
            break;
        }
        let issue = match &result {
            Ok(summary) if summary.skipped > 0 => Some("partial"),
            Ok(_) => None,
            Err(_) => Some("unavailable"),
        };
        if *client.link.issue.read() != issue {
            *client.link.issue.write() = issue;
            state.sse.emit(
                "library_changed",
                serde_json::json!({"kind":"continuity_status"}),
            );
        }
        delay = if result.is_ok() {
            Duration::from_secs(5)
        } else {
            (delay * 2).min(Duration::from_secs(60))
        };
        if result.is_ok_and(|s| s.queued > 0) {
            client.link.wake.notify_one();
        }
        tokio::select! {
            _=tokio::time::sleep(delay)=>{},
            _=client.link.wake.notified()=>{tokio::time::sleep(Duration::from_millis(300)).await;},
        }
    }
}
