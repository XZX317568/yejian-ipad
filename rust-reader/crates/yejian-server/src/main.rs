//! `yejian-desktop`: Windows / desktop development & optional LAN companion server
//! for Yejian v6.

use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;

use anyhow::{Context, Result, bail};
use yejian_server::{ServerConfig, detect_lan_ipv4, start_server};

#[derive(Debug)]
struct CliArgs {
    data_dir: PathBuf,
    ui_dir: PathBuf,
    port: u16,
    lan: bool,
    no_open: bool,
    seed_demo: bool,
    token: Option<String>,
}

#[tokio::main]
async fn main() -> Result<()> {
    let args = parse_cli_args()?;
    let host = if args.lan {
        IpAddr::V4(Ipv4Addr::UNSPECIFIED)
    } else {
        IpAddr::V4(Ipv4Addr::LOCALHOST)
    };

    let cfg = ServerConfig {
        data_dir: args.data_dir.clone(),
        ui_dir: args.ui_dir.clone(),
        host,
        port: args.port,
        token_override: args.token,
        seed_demo: args.seed_demo,
    };

    let running = start_server(cfg).await?;
    let entry_url = running.entry_url();

    println!("============================================================");
    println!("  页间 Yejian v6 本地核心服务已启动");
    println!("============================================================");
    println!("  数据目录 : {}", args.data_dir.display());
    println!("  前端目录 : {}", args.ui_dir.display());
    println!("  本机访问 : {entry_url}");
    if args.lan {
        if let Some(ip) = detect_lan_ipv4() {
            println!(
                "  局域网   : http://{ip}:{}/?token={}",
                running.port, running.token
            );
        } else {
            println!(
                "  局域网   : http://<本机局域网IP>:{}/?token={}",
                running.port, running.token
            );
        }
    }
    println!("  健康探针 : {}/api/health", running.base_url());
    println!("  按 Ctrl+C 退出服务");
    println!("============================================================");

    if !args.no_open {
        open_in_browser(&entry_url);
    }

    // Keep serving until terminated by the OS / user (Ctrl+C).
    std::future::pending::<()>().await;
    drop(running);
    Ok(())
}

fn parse_cli_args() -> Result<CliArgs> {
    let mut data_dir = PathBuf::from("data");
    let mut ui_dir = detect_default_ui_dir();
    let mut port: u16 = 18620;
    let mut lan = false;
    let mut no_open = false;
    let mut seed_demo = false;
    let mut token: Option<String> = None;

    let mut iter = std::env::args().skip(1);
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--help" | "-h" => {
                print_help();
                std::process::exit(0);
            }
            "--data-dir" => {
                let val = iter.next().context("--data-dir requires a directory path")?;
                data_dir = PathBuf::from(val);
            }
            "--ui-dir" => {
                let val = iter.next().context("--ui-dir requires a directory path")?;
                ui_dir = PathBuf::from(val);
            }
            "--port" => {
                let val = iter.next().context("--port requires a port number (0-65535)")?;
                port = val
                    .parse::<u16>()
                    .with_context(|| format!("invalid port number: {val}"))?;
            }
            "--token" => {
                let val = iter.next().context("--token requires a token string")?;
                token = Some(val);
            }
            "--lan" => {
                lan = true;
            }
            "--no-open" => {
                no_open = true;
            }
            "--seed-demo" => {
                seed_demo = true;
            }
            other => {
                bail!("unknown argument: {other} (run with --help for usage)");
            }
        }
    }

    Ok(CliArgs {
        data_dir,
        ui_dir,
        port,
        lan,
        no_open,
        seed_demo,
        token,
    })
}

fn detect_default_ui_dir() -> PathBuf {
    let candidates = [
        PathBuf::from("web-ui"),
        PathBuf::from("rust-reader/web-ui"),
        PathBuf::from("../web-ui"),
        PathBuf::from("../../web-ui"),
    ];
    for c in candidates {
        if c.join("index.html").is_file() {
            return c;
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for rel in ["web-ui", "../web-ui", "../../web-ui", "../../../web-ui"] {
                let p = dir.join(rel);
                if p.join("index.html").is_file() {
                    return p;
                }
            }
        }
    }
    PathBuf::from("web-ui")
}

fn print_help() {
    println!(
        "yejian-desktop — Yejian v6 local HTTP/SSE core server\n\
         \n\
         USAGE:\n\
         \tyejian-desktop [OPTIONS]\n\
         \n\
         OPTIONS:\n\
         \t--data-dir <DIR>   Library & state directory (default: ./data)\n\
         \t--ui-dir <DIR>     Static WebUI directory (default: auto-detected web-ui/)\n\
         \t--port <PORT>      TCP port to bind; 0 assigns a free port (default: 18620)\n\
         \t--lan              Bind 0.0.0.0 so iPad devices on LAN can connect\n\
         \t--token <TOKEN>    Override random session token (dev/testing only)\n\
         \t--no-open          Do not open the browser automatically\n\
         \t--seed-demo        Generate 3 original demo CBZ volumes if library is empty\n\
         \t-h, --help         Show this help message"
    );
}

fn open_in_browser(url: &str) {
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("cmd")
            .args(["/C", "start", "", url])
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(url).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("xdg-open").arg(url).spawn();
    }
}
