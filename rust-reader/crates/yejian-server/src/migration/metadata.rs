//! Display-only import metadata. Never resolve hosts, fetch images, install a
//! repository or derive a binding from any of these values.
use std::collections::BTreeSet;
use url::Url;

#[derive(Default)]
pub(super) struct Hints {
    pub repos: BTreeSet<String>,
    pub viewer: &'static str,
}

impl Hints {
    pub fn add_repo(&mut self, raw: &str) {
        if self.repos.len() < 32 {
            if let Some(url) = public_url(raw) {
                // Only a catalogue, not an arbitrary landing page, JS or APK.
                if url.path().ends_with(".json") {
                    self.repos.insert(url.into());
                }
            }
        }
    }
}

pub(super) fn viewer(mode: &str) -> &str {
    match mode {
        "ltr" | "rtl" | "vertical" => mode,
        _ => "",
    }
}

pub(super) fn cover(raw: &str) -> String {
    let Some(url) = public_url(raw) else {
        return String::new();
    };
    let file = url.path().rsplit('/').next().unwrap_or_default();
    let ext = file
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase());
    if matches!(
        ext.as_deref(),
        Some("jpg" | "jpeg" | "png" | "webp" | "avif" | "gif")
    ) || (file.len() <= 20 && file.bytes().all(|b| b.is_ascii_digit()))
    {
        url.into()
    } else {
        String::new()
    }
}

// Check the original spelling *before* WHATWG normalization. Never strip a
// signature, credentials, a fragment or a dot segment to manufacture a public URL.
// Syntax alone can't establish DNS routing or access rights; these are inert hints.
fn public_url(raw: &str) -> Option<Url> {
    if raw.len() > 2048 || !raw.starts_with("https://") || !raw.is_ascii() {
        return None;
    }
    let (host, path) = raw[8..].split_once('/')?;
    if host.len() > 253 || !host.contains('.') || path.is_empty() {
        return None;
    }
    let host = host.to_ascii_lowercase();
    if !host.split('.').all(|label| {
        (1..=63).contains(&label.len())
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    }) {
        return None;
    }
    let suffix = host.rsplit('.').next()?;
    if suffix.len() < 2
        || !suffix.bytes().all(|b| b.is_ascii_alphabetic())
        || matches!(
            suffix,
            "localhost"
                | "local"
                | "internal"
                | "home"
                | "lan"
                | "arpa"
                | "onion"
                | "invalid"
                | "intranet"
                | "corp"
                | "private"
        )
        || ["nip.io", "sslip.io", "localtest.me", "lvh.me"]
            .iter()
            .any(|s| host == *s || host.ends_with(&format!(".{s}")))
    {
        return None;
    }
    // No escaped delimiters, path parameters, headers, backslashes or opaque
    // long capabilities. Prefer losing an optional hint over copying private data.
    for part in path.split('/') {
        if part.is_empty()
            || part.starts_with('.')
            || part.len() > 128
            || !part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            || part.split('.').any(|p| p.len() > 48)
        {
            return None;
        }
    }
    let lower = raw[8..].to_ascii_lowercase();
    if [
        "token",
        "secret",
        "session",
        "cookie",
        "password",
        "passwd",
        "credential",
        "authorization",
        "bearer",
        "api_key",
        "api-key",
        "apikey",
        "private",
        "signed",
        "signature",
        "access_key",
        "x-amz-",
        "x-goog-",
        "eyj",
        "oauth",
        "authkey",
    ]
    .iter()
    .any(|&word| lower.contains(word))
        || lower.split(['/', '.', '_', '-']).any(|word| {
            matches!(
                word,
                "auth"
                    | "login"
                    | "sid"
                    | "sig"
                    | "key"
                    | "jwt"
                    | "localhost"
                    | "internal"
                    | "webdav"
                    | "local"
                    | "account"
                    | "users"
                    | "profile"
                    | "personal"
                    | "member"
                    | "members"
                    | "avatar"
            )
        })
    {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    (url.domain()? == host && url.path().strip_prefix('/')? == path).then_some(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn original_address_must_be_public_before_normalization() {
        for raw in [
            "https://user@example.org/a.jpg",
            "https://@example.org/a.jpg",
            "//example.org/a.jpg",
            "http://example.org/a.jpg",
            "file:///a.jpg",
            "https://localhost/a.jpg",
            "https://printer.local/a.jpg",
            "https://host.home.arpa/a.jpg",
            "https://192.168.0.1/a.jpg",
            "https://[::1]/a.jpg",
            "https://0x7f000001/a.jpg",
            "https://127.0.0.1.nip.io/a.jpg",
            "https://example.org:8443/a.jpg",
            "https://example.org/a.jpg?id=4",
            "https://example.org/a.jpg#fragment",
            "https://example.org/a.jpg?",
            "https://example.org/a.jpg\n",
            "https://example.org/%2e%2e/a.jpg",
            "https://example.org/../a.jpg",
            "https://example.org/private/a.jpg",
            "https://example.org/token/abc/a.jpg",
            "https://example.org/a.jpg;sid=123",
            "https://example.org/abc%3Fkey.jpg",
            "https://example.org/a.jpg|Cookie:discard",
            "https://example.org/a.svg",
        ] {
            assert!(cover(raw).is_empty(), "{raw}");
            let mut hints = Hints::default();
            hints.add_repo(&raw.replace("a.jpg", "index.json"));
            assert!(hints.repos.is_empty(), "{raw}");
        }
        assert_eq!(
            cover("https://CDN.example.org/c/1.jpg"),
            "https://cdn.example.org/c/1.jpg"
        );
    }
}
