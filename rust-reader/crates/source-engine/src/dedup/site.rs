use crate::unified::{SourceEcosystem, UnifiedSourceInfo};
use url::Url;

/// Identify a catalogue, never by its display name or by a shared relay. Keep
/// the language in the context key because search results omit source.lang.
/// No credentials, paths, query strings or fragments are copied from the URL.
pub fn site_key(source: &UnifiedSourceInfo) -> String {
    let host = public_site(source).unwrap_or_else(|| fallback(&source.id));
    let lang = source.lang.trim().to_ascii_lowercase().replace('_', "-");
    let language = match lang.as_str() {
        "" | "all" | "multi" | "unknown" | "und" | "other" => return host,
        "zh-cn" | "zh-hans" | "zh-sg" => "zh-hans",
        "zh-tw" | "zh-hant" | "zh-hk" => "zh-hant",
        "jp" => "ja",
        _ if lang.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') => &lang,
        _ => return host,
    };
    format!("{host}#{language}")
}

pub(super) fn fallback(id: &str) -> String {
    // Reserve '#' for the language discriminator even in third-party IDs.
    format!("source:{}", id.replace('%', "%25").replace('#', "%23"))
}

fn public_site(source: &UnifiedSourceInfo) -> Option<String> {
    // Even the same OPDS endpoint can expose different libraries by account.
    if source.ecosystem == SourceEcosystem::OpdsServer {
        return None;
    }
    let raw = source.base_url.as_deref()?.trim();
    if raw.contains(['\\', '\n', '\r', '\t']) {
        return None;
    }
    let url = if raw.starts_with("//") {
        Url::parse(&format!("https:{raw}"))
    } else {
        Url::parse(raw)
    }
    .ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    // url::Url handles IDNA, case and default ports. Never fold arbitrary
    // subdomains or guess a registrable suffix. IPs and LAN names are local.
    let domain = url.domain()?.trim_end_matches('.');
    let host = domain.strip_prefix("www.").unwrap_or(domain);
    if !host.contains('.')
        || host.split('.').any(|part| part.is_empty())
        || [
            ".localhost",
            ".local",
            ".lan",
            ".internal",
            ".home.arpa",
            ".invalid",
        ]
        .iter()
        .any(|suffix| host.ends_with(suffix))
    {
        return None;
    }
    if source.ecosystem == SourceEcosystem::SuwayomiMihon {
        // parse_source_info substitutes the Suwayomi server for a missing
        // upstream baseUrl. Its own extension icon/API and relay names are hints.
        let server_icon = source.icon_url.as_deref().and_then(|u| Url::parse(u).ok());
        if host
            .split('.')
            .any(|s| matches!(s, "suwayomi" | "tachidesk"))
            || url.path().starts_with("/api/")
            || server_icon
                .is_some_and(|icon| icon.origin() == url.origin() && icon.path().contains("/api/"))
        {
            return None;
        }
    }
    Some(match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    })
}
