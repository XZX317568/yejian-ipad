//! Pin a separately configured connection for migration's read-only preview.

use super::*;
use crate::unified::hmac_sha256_hex;

#[derive(Serialize)]
enum Connection<'a> {
    Suwayomi(&'a SuwayomiServerConfig, &'a str),
    Opds(&'a OpdsServerConfig),
}

impl<'a> Connection<'a> {
    fn resolve(state: &'a HubStateFile, source: &'a SourceRef) -> Option<Self> {
        match source {
            SourceRef::Suwayomi {
                server_id,
                raw_source_id,
            } => {
                let cfg = unique(
                    state
                        .suwayomi_servers
                        .iter()
                        .filter(|cfg| &cfg.id == server_id),
                )?;
                Some(Self::Suwayomi(cfg, raw_source_id))
            }
            SourceRef::Opds(server_id) => {
                let cfg = unique(state.opds_servers.iter().filter(|cfg| &cfg.id == server_id))?;
                Some(Self::Opds(cfg))
            }
            // Extension code and its mutable settings are not a pinned connection.
            SourceRef::Aidoku(_) | SourceRef::Js(_) => None,
        }
    }

    fn enabled(&self, state: &HubStateFile, source_id: &str) -> bool {
        let default = match self {
            Self::Suwayomi(cfg, _) => {
                let Some(info) =
                    unique(state.suwayomi_sources.iter().filter(|s| s.id == source_id))
                else {
                    return false;
                };
                if info.ecosystem != SourceEcosystem::SuwayomiMihon
                    || info.server_id.as_deref() != Some(cfg.id.as_str())
                {
                    return false;
                }
                info.enabled
            }
            Self::Opds(cfg) => cfg.enabled,
        };
        state
            .enabled_overrides
            .get(source_id)
            .copied()
            .unwrap_or(default)
    }

    fn guard(&self, source_id: &str, key: &[u8]) -> String {
        // Include the full connection (including auth) without returning it or
        // allowing an offline password guess using a public, unkeyed digest.
        let material = serde_json::to_vec(&(source_id, self)).expect("serializable connection");
        hmac_sha256_hex(key, &material)
    }

    fn pin(self, hub: &UnifiedSourceHub) -> Result<Pinned> {
        match self {
            Self::Suwayomi(cfg, raw) => {
                // Share GraphQL/REST preference only for the exact verified config;
                // upsert can update the ID cache and state in separate steps.
                let cached = hub
                    .inner
                    .suwayomi_clients
                    .lock()
                    .get(&cfg.id)
                    .filter(|client| client.config() == cfg)
                    .cloned();
                let client = match cached {
                    Some(client) => client,
                    None => SuwayomiClient::new(cfg.clone())?,
                };
                Ok(Pinned::Suwayomi(client, raw.into()))
            }
            Self::Opds(cfg) => Ok(Pinned::Opds(OpdsClient::new(cfg.clone())?)),
        }
    }
}

fn unique<T>(mut items: impl Iterator<Item = T>) -> Option<T> {
    let first = items.next()?;
    items.next().is_none().then_some(first)
}

enum Pinned {
    Suwayomi(SuwayomiClient, String),
    Opds(OpdsClient),
}

impl UnifiedSourceHub {
    /// The sources, relay settings, and offered guards describe one state snapshot.
    pub fn list_sources_with_batch_guards(
        &self,
        key: &[u8],
    ) -> (
        Vec<UnifiedSourceInfo>,
        Vec<SuwayomiServerConfig>,
        BTreeMap<String, String>,
    ) {
        let state = self.inner.state.lock().clone();
        let sources = self.sources_in(&state);
        let guards = sources
            .iter()
            .filter(|s| s.enabled)
            .filter_map(|s| {
                let source = parse_source_ref(&s.id).ok()?;
                let connection = Connection::resolve(&state, &source)?;
                if !connection.enabled(&state, &s.id) {
                    return None;
                }
                Some((s.id.clone(), connection.guard(&s.id, key)))
            })
            .collect();
        (sources, state.suwayomi_servers, guards)
    }

    /// `Ok(None)` means the target is disabled, unavailable, or no longer the
    /// connection approved in the preview. An already accepted request uses
    /// its own pinned client; it can never pick up a replacement from the cache.
    pub fn browse_batch_preview(
        &self,
        source_id: &str,
        guard: &str,
        key: &[u8],
        query: &str,
    ) -> Result<Option<UnifiedMangaPage>> {
        let Ok(source) = parse_source_ref(source_id) else {
            return Ok(None);
        };
        let pin = {
            let state = self.inner.state.lock();
            let Some(connection) = Connection::resolve(&state, &source) else {
                return Ok(None);
            };
            if !connection.enabled(&state, source_id) || connection.guard(source_id, key) != guard {
                return Ok(None);
            }
            // Resolve and pin within the same state lock. No I/O until after it
            // is released, and no later lookup by server ID at dispatch.
            connection.pin(self)?
        };
        let page = with_source_context(source_id, || match pin {
            Pinned::Suwayomi(client, raw) => {
                client.browse(source_id, &raw, Some(query), None, &Value::Null, 1)
            }
            Pinned::Opds(client) => client.browse(source_id, Some(query), None, 1),
        });
        // A change while a request was in flight must not publish stale results.
        let state = self.inner.state.lock();
        if !Connection::resolve(&state, &source).is_some_and(|connection| {
            connection.enabled(&state, source_id) && connection.guard(source_id, key) == guard
        }) {
            return Ok(None);
        }
        page.map(Some)
    }
}
