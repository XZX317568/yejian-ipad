use super::*;
use crate::{RunningServer, ServerConfig, http_util::now_millis, start_server};
use mangayomi_sync_host::Identity;
use std::{
    net::{Ipv4Addr, SocketAddr},
    time::Duration,
};

fn addr() -> SocketAddr {
    (Ipv4Addr::LOCALHOST, 0).into()
}
fn device(id: &str) -> Device {
    Device {
        id: id.repeat(32),
        name: format!("读者 {id}"),
    }
}

#[test]
fn scan_and_paste_keep_priority_and_reject_ambiguous_invites() -> Result<()> {
    let now = now_millis();
    let uri = format!(
        "yejian-sync://pair?u=https://192.168.1.8:9001&u=https://[fd00::1]:9002&f={}&c=K7Q2-M9XD-4TPA&p=2&e={}",
        "A".repeat(64),
        now + 120000
    );
    let invite = Invite::parse(&uri)?;
    assert_eq!(invite.addresses().len(), 2);
    assert_eq!(invite.addresses()[0].port(), 9001);
    assert_eq!(
        Invite::parse(&invite.to_uri())?.addresses(),
        invite.addresses()
    );
    for target in [
        "host.local:81",
        "0.0.0.0:80",
        "8.8.8.8:443",
        "127.0.0.1:0",
        "[::]:99",
        "127.0.0.1:9001/",
        "[::ffff:127.0.0.1]:80",
        "[fe80::1%252]:99",
        "user@192.168.0.2:9090",
        "127.0.0.1:42?x",
        "192.168.1.8:9001%23",
        "192.168.1.8:9001%2f..",
    ] {
        assert!(Invite::parse(&uri.replace("192.168.1.8:9001", target)).is_err());
    }
    for extra in [
        "&e=0",
        "&p=2",
        "&c=ABCD23",
        "&f=x",
        "&u=https://192.168.1.8:9001",
        "&other=1",
        "#",
    ] {
        assert!(Invite::parse(&format!("{uri}{extra}")).is_err());
    }
    for time in [now - 10, now + 350000] {
        assert!(
            Invite::parse(&uri.replace(&(now + 120000).to_string(), &time.to_string())).is_err()
        );
    }
    for (old, new) in [
        ("https:", "http:"),
        ("p=2", "p=3"),
        ("K7Q2", "KOQ2"),
        ("f=A", "f=a"),
        ("pair?", "pair/?"),
    ] {
        assert!(Invite::parse(&uri.replace(old, new)).is_err());
    }
    Ok(())
}
async fn server(t: &TempDir) -> Result<RunningServer> {
    start_server(ServerConfig {
        data_dir: t.path().join("pair"),
        ui_dir: t.path().into(),
        ..Default::default()
    })
    .await
}

#[tokio::test]
async fn explicit_rejection_consumes_window_and_does_not_allow_sync() -> Result<()> {
    let t = tempfile::tempdir()?;
    let mut s = server(&t).await?;
    let a = Identity::generate()?;
    let b = Identity::generate()?;
    let w = s.invite_positions(a.clone(), device("a"), addr()).await?;
    let uri = w.invite.to_uri();
    let peer = PeerClient::new(
        &b,
        &format!("https://{}", w.invite.addresses()[0]),
        &a.fingerprint,
        Duration::from_secs(3),
    )?;
    assert_eq!(peer.sync(vec![]).await?.status, 403);
    assert!(
        Invite::parse(&uri)?
            .join(&b, &device("b"), &"F".repeat(64))
            .await
            .is_err()
    );
    let mut bad = device("b");
    bad.name = "平板\u{202e}A".into();
    assert!(
        Invite::parse(&uri)?
            .join(&b, &bad, &a.fingerprint)
            .await
            .is_err()
    );
    let scanner = Invite::parse(&uri)?;
    let phone = device("b");
    let decline = async {
        let pending = w.request().await?;
        assert_eq!(pending.device().id, phone.id);
        assert!(pending.address().is_loopback() && pending.fingerprint() == b.fingerprint);
        assert!(!s.state.continuity.connected());
        pending.reject();
        Ok::<_, anyhow::Error>(())
    };
    let (result, declined) = tokio::time::timeout(Duration::from_secs(6), async {
        tokio::join!(scanner.join(&b, &phone, &a.fingerprint), decline)
    })
    .await?;
    declined?;
    assert!(result.is_err());
    assert_eq!(peer.sync(vec![]).await?.status, 403);
    assert_eq!(
        peer.pair(&Invite::parse(&uri)?.code, "again").await?.status,
        403
    );
    assert!(!s.state.continuity.connected());
    s.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn five_wrong_codes_close_the_window_and_old_prompt_cannot_grant() -> Result<()> {
    let t = tempfile::tempdir()?;
    let mut s = server(&t).await?;
    let a = Identity::generate()?;
    let b = Identity::generate()?;
    let w = s.invite_positions(a.clone(), device("a"), addr()).await?;
    let peer = PeerClient::new(
        &b,
        &format!("https://{}", w.invite.addresses()[0]),
        &a.fingerprint,
        Duration::from_secs(3),
    )?;
    for _ in 0..5 {
        assert_eq!(peer.pair("bad", "test").await?.status, 401);
    }
    assert_eq!(peer.pair(&w.invite.code, "correct").await?.status, 403);
    let w = s.invite_positions(a.clone(), device("a"), addr()).await?;
    let invite = Invite::parse(&w.invite.to_uri())?;
    let fp = a.fingerprint.clone();
    let peer_fp = b.fingerprint.clone();
    let joining = tokio::spawn(async move { invite.join(&b, &device("b"), &fp).await });
    let pending = tokio::time::timeout(Duration::from_secs(5), w.request()).await??;
    let _next = s.invite_positions(a, device("a"), addr()).await?;
    let grant = Grant {
        role: Role::Host,
        ledger_slot: nonce(),
        device_id: device("a").id,
        paired_device_id: device("b").id,
        peer_fingerprint: peer_fp,
        books: ["a".repeat(64)].into(),
    };
    assert!(s.approve_position_peer(pending, grant).is_err());
    assert!(joining.await?.is_err());
    assert!(!s.state.continuity.connected());
    s.shutdown().await;
    Ok(())
}
