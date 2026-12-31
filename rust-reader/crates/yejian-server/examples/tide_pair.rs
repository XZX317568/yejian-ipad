//! End-to-end developer fixture. Ephemeral mTLS identities ONLY for these two
//! temporary libraries, never compiled into the product as a pairing path.
//! stdout is a private pipe for scripts/tide-flow.mjs. Do not log entry URLs.
use anyhow::{Result, ensure};
use mangayomi_sync_host::{Identity, PeerClient};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    io::{self, BufRead, IsTerminal, Write},
    net::Ipv4Addr,
    path::PathBuf,
    time::Duration,
};
use yejian_server::{
    ServerConfig,
    continuity::{Device, Grant, Invite, Role},
    start_server,
};
async fn wait_until(mut check: impl FnMut() -> bool) -> Result<()> {
    tokio::time::timeout(Duration::from_secs(18), async {
        while !check() {
            tokio::time::sleep(Duration::from_millis(75)).await;
        }
    })
    .await?;
    Ok(())
}
fn id() -> String {
    hex::encode(rand::random::<[u8; 16]>())
}
#[tokio::main(worker_threads = 2)]
async fn main() -> Result<()> {
    ensure!(!io::stdout().is_terminal(), "Run via scripts/tide-flow.mjs");
    let root = tempfile::tempdir()?;
    let config = |name: &str| ServerConfig {
        data_dir: root.path().join(name),
        ui_dir: PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../web-ui"),
        ..Default::default()
    };
    let mut a = start_server(config("pad")).await?;
    let mut b = start_server(config("phone")).await?;
    yejian_server::demo::seed_demo_books_if_empty(&a.state.library)?;
    let books = a.state.library.list_books("")?;
    let book = books.iter().find(|b| b.page_count == 6).unwrap();
    let other = books.iter().find(|b| b.page_count == 4).unwrap();
    let mut selection = BTreeSet::new();
    for item in &books {
        let file = root.path().join(format!("{}.cbz", item.title));
        std::fs::copy(&item.archive_path, &file)?;
        let local = b.state.library.import(&file)?;
        ensure!(local.id == item.id);
        selection.insert(item.id.clone());
    }
    let aid = Identity::generate()?;
    let bid = Identity::generate()?;
    let (ah, bh) = (id(), id());
    let slot_a = id();
    let slot_b = id();
    let host = Device {
        id: ah.clone(),
        name: "书房平板".into(),
    };
    let phone = Device {
        id: bh.clone(),
        name: "随身阅读".into(),
    };
    let window = a
        .invite_positions(aid.clone(), host.clone(), (Ipv4Addr::LOCALHOST, 0).into())
        .await?;
    let scanned = Invite::parse(&window.invite.to_uri())?;
    let addr = scanned.addresses()[0];
    let url = format!("https://{addr}");
    let peer = PeerClient::new(&bid, &url, &aid.fingerprint, Duration::from_secs(10))?;
    let status = |bytes: Vec<u8>| peer.sync(bytes);
    ensure!(status(b"{}".to_vec()).await?.status == 403);
    let verify = async {
        let prompt = window.request().await?;
        ensure!(prompt.device().name == phone.name && prompt.device().id == bh);
        ensure!(prompt.address().is_loopback() && prompt.fingerprint() == bid.fingerprint);
        ensure!(status(b"{}".to_vec()).await?.status == 403);
        let grant = Grant {
            role: Role::Host,
            ledger_slot: slot_a,
            device_id: ah.clone(),
            paired_device_id: prompt.device().id.clone(),
            peer_fingerprint: prompt.fingerprint().to_owned(),
            books: selection.clone(),
        };
        a.approve_position_peer(prompt, grant)
    };
    let (joined, ()) = tokio::try_join!(scanned.join(&bid, &phone, &aid.fingerprint), verify)?;
    ensure!(joined.host.id == ah && joined.host.name == host.name && joined.address == addr);
    let grant_b = || Grant {
        role: Role::Joiner,
        ledger_slot: slot_b.clone(),
        device_id: bh.clone(),
        paired_device_id: joined.host.id.clone(),
        peer_fingerprint: joined.fingerprint.clone(),
        books: selection.clone(),
    };
    ensure!(status(br#"{"records":[]}"#.to_vec()).await?.status == 426);
    ensure!(status(br#"{"format_version":3}"#.to_vec()).await?.status == 426);
    ensure!(status(vec![0u8; 65537]).await?.status == 413);
    // Let the real foreground controller transfer the first position, then
    // disconnect before both devices diverge, with no test-only sync API.
    a.state.library.save_position(&book.id, 0, 0.0, false)?;
    b.follow_positions(grant_b(), &bid, addr).await?;
    wait_until(|| {
        b.state
            .library
            .get_book(&book.id)
            .is_ok_and(|b| b.last_read_at.is_some())
    })
    .await?;
    b.stop_positions().await;
    a.state.library.save_position(&book.id, 1, 0.0, false)?;
    b.state.library.save_position(&book.id, 3, 0.0, false)?;
    b.state.library.save_position(&other.id, 1, 0.375, false)?;
    b.follow_positions(grant_b(), &bid, addr).await?;
    wait_until(|| {
        a.state
            .library
            .get_book(&other.id)
            .is_ok_and(|b| b.page_fraction == 0.375)
    })
    .await?;
    let send = |v: Value| -> Result<()> {
        println!("{v}");
        io::stdout().flush()?;
        Ok(())
    };
    send(json!({"a":a.entry_url(),"b":b.entry_url(),"book":book.id,"other":other.id,"seed":true}))?;
    let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(8);
    std::thread::spawn(move || {
        for line in io::stdin().lock().lines().map_while(|r| r.ok()) {
            if tx.blocking_send(line).is_err() {
                break;
            }
        }
    });
    let timeout = tokio::time::sleep(Duration::from_secs(20 * 60));
    tokio::pin!(timeout);
    loop {
        let command = tokio::select! {v=rx.recv()=>v,_=&mut timeout=>None};
        match command.as_deref() {
            Some("pause") => {
                b.stop_positions().await;
                send(json!({"stopped":true}))?;
            }
            Some("resume") => {
                b.follow_positions(grant_b(), &bid, addr).await?;
                send(json!({"started":true}))?;
            }
            Some("revoke") => {
                a.stop_positions().await;
                ensure!(status(b"{}".to_vec()).await.is_err());
                ensure!(tokio::net::TcpStream::connect(addr).await.is_err());
                send(json!({"stopped":true}))?;
            }
            Some("stop") | None => break,
            _ => anyhow::bail!("unknown fixture command"),
        }
    }
    b.stop_positions().await;
    a.shutdown().await;
    b.shutdown().await;
    Ok(())
}
