//! Session token authentication for the local Yejian v6 HTTP/SSE server.
//!
//! Each server launch generates a cryptographically random 32-byte (64 hex chars)
//! session token unless explicitly overridden for development/testing.
//! Clients may authenticate via:
//! - `X-Yejian-Token: <token>` header
//! - `Authorization: Bearer <token>` header
//! - `?token=<token>` query parameter (useful for `<img>` and `EventSource`)
//! - `yejian_token=<token>` HttpOnly cookie (set automatically when loading `/` with `?token=`)

use http::HeaderMap;
use rand::RngCore;

pub const TOKEN_HEADER: &str = "x-yejian-token";
pub const TOKEN_COOKIE: &str = "yejian_token";

/// Session token validator and cookie issuer.
#[derive(Debug, Clone)]
pub struct AuthManager {
    token: String,
}

impl AuthManager {
    /// Creates an [`AuthManager`], preferring `override_token`, then `YEJIAN_TOKEN` env var,
    /// and otherwise generating 32 random bytes encoded as lowercase hex.
    pub fn new(override_token: Option<String>) -> Self {
        let token = override_token
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .or_else(|| {
                std::env::var("YEJIAN_TOKEN")
                    .ok()
                    .map(|t| t.trim().to_string())
                    .filter(|t| !t.is_empty())
            })
            .unwrap_or_else(generate_session_token);
        Self { token }
    }

    /// Returns the active session token.
    pub fn token(&self) -> &str {
        &self.token
    }

    /// Checks whether the incoming request presents a matching session token.
    pub fn is_authorized(&self, headers: &HeaderMap, query: Option<&str>) -> bool {
        if let Some(candidate) = extract_header_token(headers) {
            if constant_time_eq(&candidate, &self.token) {
                return true;
            }
        }
        if let Some(candidate) = extract_query_token(query) {
            if constant_time_eq(&candidate, &self.token) {
                return true;
            }
        }
        if let Some(candidate) = extract_cookie_token(headers) {
            if constant_time_eq(&candidate, &self.token) {
                return true;
            }
        }
        false
    }

    /// Returns true if the request carries a valid `?token=` query parameter.
    pub fn has_valid_query_token(&self, query: Option<&str>) -> bool {
        extract_query_token(query)
            .is_some_and(|candidate| constant_time_eq(&candidate, &self.token))
    }

    /// Formats the `Set-Cookie` header value that persists the session token for browser tabs.
    pub fn cookie_header_value(&self) -> String {
        format!(
            "{TOKEN_COOKIE}={}; Path=/; HttpOnly; SameSite=Strict",
            self.token
        )
    }
}

/// Generates a 32-byte cryptographically random lowercase hex token (64 ASCII chars).
pub fn generate_session_token() -> String {
    let mut raw = [0u8; 32];
    rand::rng().fill_bytes(&mut raw);
    hex::encode(raw)
}

fn extract_header_token(headers: &HeaderMap) -> Option<String> {
    if let Some(val) = headers.get(TOKEN_HEADER).and_then(|v| v.to_str().ok()) {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    if let Some(auth) = headers
        .get(http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        let trimmed = auth.trim();
        if let Some(rest) = trimmed
            .strip_prefix("Bearer ")
            .or_else(|| trimmed.strip_prefix("bearer "))
        {
            let tok = rest.trim();
            if !tok.is_empty() {
                return Some(tok.to_string());
            }
        }
    }
    None
}

pub fn extract_query_token(query: Option<&str>) -> Option<String> {
    let q = query?;
    for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
        if k == "token" {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn extract_cookie_token(headers: &HeaderMap) -> Option<String> {
    for val in headers.get_all(http::header::COOKIE) {
        let Ok(raw) = val.to_str() else {
            continue;
        };
        for pair in raw.split(';') {
            let Some((name, value)) = pair.split_once('=') else {
                continue;
            };
            if name.trim() == TOKEN_COOKIE {
                let v = value.trim().trim_matches('"');
                if !v.is_empty() {
                    return Some(v.to_string());
                }
            }
        }
    }
    None
}

/// Constant-time equality comparison to avoid timing side-channels on token validation.
fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::HeaderValue;

    #[test]
    fn generates_64_char_hex_tokens() {
        let t1 = generate_session_token();
        let t2 = generate_session_token();
        assert_eq!(t1.len(), 64);
        assert!(t1.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(t1, t2);
    }

    #[test]
    fn validates_header_query_and_cookie() {
        let auth = AuthManager::new(Some("deadbeef123456".to_string()));
        let empty = HeaderMap::new();
        assert!(!auth.is_authorized(&empty, None));
        assert!(!auth.is_authorized(&empty, Some("token=wrong")));
        assert!(auth.is_authorized(&empty, Some("foo=1&token=deadbeef123456")));

        let mut h = HeaderMap::new();
        h.insert(TOKEN_HEADER, HeaderValue::from_static("deadbeef123456"));
        assert!(auth.is_authorized(&h, None));

        let mut c = HeaderMap::new();
        c.insert(
            http::header::COOKIE,
            HeaderValue::from_static("other=1; yejian_token=deadbeef123456; x=2"),
        );
        assert!(auth.is_authorized(&c, None));
    }
}
