//! Optional public catalogue probe, no raw URLs, body, user data or headers.
use pollster::block_on;
use std::sync::Arc;
use yejian_sources::{EngineOptions, NativeHttp, SourceCatalog, SourceEngine, SourceError};

#[test]
#[ignore = "requires the public MANGA Plus extension and Internet access"]
fn public_catalogue() {
    let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../target/confluence/multi.mangaplus-v6.aix");
    let tmp = tempfile::tempdir().unwrap();
    let installed = SourceCatalog::new(tmp.path())
        .install_aix_bytes(&std::fs::read(path).unwrap())
        .unwrap();
    assert_eq!(installed.manifest.id, "multi.mangaplus");
    let http = NativeHttp::new().unwrap();
    let engine = SourceEngine::load_installed_with(
        &installed,
        EngineOptions {
            request_handler: Some(Arc::new(move |req| {
                let response = http.send(req);
                let timed_out = response
                    .error
                    .as_ref()
                    .is_some_and(|e| e.contains("timed out"));
                println!(
                    "catalogue: status={} bytes={} timeout={timed_out}",
                    response.status_code,
                    response.body.len()
                );
                response
            })),
            ..Default::default()
        },
    )
    .unwrap();
    let mut passed = 0;
    for (name, page) in [
        ("updates", block_on(engine.browse("Updates", 1))),
        ("ranking", block_on(engine.browse("Ranking", 1))),
        ("search", block_on(engine.search("One Piece"))),
    ] {
        match page {
            Ok(p) => {
                println!("{name} entries={}", p.entries.len());
                if !p.entries.is_empty() {
                    passed += 1;
                }
            }
            Err(e) => println!(
                "{name} failed: {}",
                match e {
                    SourceError::Network(_) => "network",
                    SourceError::Deserialize(_) => "deserialize",
                    SourceError::Message(_) => "source message",
                    SourceError::FuelExhausted { .. } => "fuel",
                    SourceError::Unimplemented(_) => "unimplemented",
                    _ => "other",
                }
            ),
        }
    }
    assert_eq!(passed, 3);
}
