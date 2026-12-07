//! Shared HTTP body, query parsing, JSON/error response, and filesystem helpers.

use std::collections::HashMap;
use std::convert::Infallible;
use std::path::Path;

use bytes::Bytes;
use http::{HeaderValue, Request, Response, StatusCode, header};
use http_body_util::{BodyExt, Full, Limited, combinators::UnsyncBoxBody};
use hyper::body::Incoming;
use serde::Serialize;
use serde::de::DeserializeOwned;

/// Unified response body supporting both buffered responses and SSE streams.
pub type ServerBody = UnsyncBoxBody<Bytes, Infallible>;

/// Default JSON request body limit (16 MiB).
pub const MAX_JSON_BODY_BYTES: usize = 16 * 1024 * 1024;
/// Binary upload limit for CBZ/CBR/ZIP/backup uploads (512 MiB).
pub const MAX_UPLOAD_BODY_BYTES: usize = 512 * 1024 * 1024;

pub fn full_body(bytes: impl Into<Bytes>) -> ServerBody {
    Full::new(bytes.into()).boxed_unsync()
}

pub fn json_response<T: Serialize>(status: StatusCode, value: &T) -> Response<ServerBody> {
    match serde_json::to_vec(value) {
        Ok(buf) => Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-store")
            .body(full_body(buf))
            .expect("valid JSON response"),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "serialize_error",
            format!("failed to serialize response: {err}"),
        ),
    }
}

pub fn ok_json<T: Serialize>(value: &T) -> Response<ServerBody> {
    json_response(StatusCode::OK, value)
}

pub fn error_response(
    status: StatusCode,
    code: &str,
    message: impl Into<String>,
) -> Response<ServerBody> {
    let body = serde_json::json!({
        "error": message.into(),
        "code": code,
    });
    let bytes = serde_json::to_vec(&body).unwrap_or_else(|_| b"{\"error\":\"internal\"}".to_vec());
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(full_body(bytes))
        .expect("valid error response")
}

pub fn empty_response(status: StatusCode) -> Response<ServerBody> {
    Response::builder()
        .status(status)
        .body(full_body(Bytes::new()))
        .expect("valid empty response")
}

pub fn bytes_response(
    status: StatusCode,
    content_type: &str,
    bytes: impl Into<Bytes>,
) -> Response<ServerBody> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .body(full_body(bytes))
        .expect("valid bytes response")
}

/// Attaches a `Set-Cookie` header to an existing response.
pub fn attach_cookie(resp: &mut Response<ServerBody>, cookie_value: &str) {
    if let Ok(val) = HeaderValue::from_str(cookie_value) {
        resp.headers_mut().append(header::SET_COOKIE, val);
    }
}

/// Reads the full incoming HTTP body up to `max_bytes`.
pub async fn read_body_limited(
    req: Request<Incoming>,
    max_bytes: usize,
) -> Result<Bytes, Response<ServerBody>> {
    let limited = Limited::new(req.into_body(), max_bytes);
    match limited.collect().await {
        Ok(collected) => Ok(collected.to_bytes()),
        Err(err) => {
            let msg = err.to_string();
            if msg.contains("length limit exceeded") {
                Err(error_response(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "payload_too_large",
                    format!("request body exceeds {max_bytes} bytes"),
                ))
            } else {
                Err(error_response(
                    StatusCode::BAD_REQUEST,
                    "body_read_error",
                    format!("failed to read request body: {msg}"),
                ))
            }
        }
    }
}

/// Reads and parses a JSON request body.
pub async fn read_json_body<T: DeserializeOwned>(
    req: Request<Incoming>,
) -> Result<T, Response<ServerBody>> {
    let bytes = read_body_limited(req, MAX_JSON_BODY_BYTES).await?;
    serde_json::from_slice(&bytes).map_err(|err| {
        error_response(
            StatusCode::BAD_REQUEST,
            "invalid_json",
            format!("invalid JSON body: {err}"),
        )
    })
}

/// Reads an optional JSON request body; empty body yields `T::default()`.
pub async fn read_optional_json_body<T: DeserializeOwned + Default>(
    req: Request<Incoming>,
) -> Result<T, Response<ServerBody>> {
    let bytes = read_body_limited(req, MAX_JSON_BODY_BYTES).await?;
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(T::default());
    }
    serde_json::from_slice(&bytes).map_err(|err| {
        error_response(
            StatusCode::BAD_REQUEST,
            "invalid_json",
            format!("invalid JSON body: {err}"),
        )
    })
}

/// Parses URL query string into a key/value map (last value wins for duplicate keys).
pub fn parse_query(query: Option<&str>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Some(q) = query {
        for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
            map.insert(k.into_owned(), v.into_owned());
        }
    }
    map
}

/// Percent-decodes a single URL path segment.
pub fn decode_segment(seg: &str) -> String {
    percent_encoding::percent_decode_str(seg)
        .decode_utf8_lossy()
        .into_owned()
}

/// Percent-encodes a URL query value.
pub fn encode_query_component(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

/// Detects common comic image MIME types from magic bytes.
pub fn detect_image_mime(bytes: &[u8]) -> &'static str {
    if bytes.len() >= 8 && bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        "image/png"
    } else if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        "image/jpeg"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else if bytes.len() >= 6 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        "image/gif"
    } else if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        "image/avif"
    } else {
        "application/octet-stream"
    }
}

/// Current Unix timestamp in milliseconds.
pub fn now_millis() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Recursively computes total file size under `path`, returning 0 if absent.
pub fn dir_size_bytes(path: &Path) -> u64 {
    if !path.exists() {
        return 0;
    }
    if path.is_file() {
        return std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    }
    let mut total = 0u64;
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            total = total.saturating_add(dir_size_bytes(&entry.path()));
        } else if ft.is_file() {
            total = total.saturating_add(entry.metadata().map(|m| m.len()).unwrap_or(0));
        }
    }
    total
}

/// Computes available disk space in bytes for the filesystem containing `path`.
pub fn disk_free_bytes(path: &Path) -> u64 {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetDiskFreeSpaceExW(
                lp_directory_name: *const u16,
                lp_free_bytes_available_to_caller: *mut u64,
                lp_total_number_of_bytes: *mut u64,
                lp_total_number_of_free_bytes: *mut u64,
            ) -> i32;
        }
        let target = if path.exists() {
            path.to_path_buf()
        } else {
            path.parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| Path::new(".").to_path_buf())
        };
        let wide: Vec<u16> = target
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut avail = 0u64;
        let mut total = 0u64;
        let mut free = 0u64;
        // SAFETY: `wide` is NUL-terminated UTF-16 and output pointers are valid stack locals.
        let ok = unsafe {
            GetDiskFreeSpaceExW(wide.as_ptr(), &mut avail, &mut total, &mut free)
        };
        if ok != 0 { avail } else { 0 }
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        0
    }
}

/// Computes an ETag string from raw bytes or identifiers using SHA-256 prefix.
pub fn compute_etag(parts: &[&[u8]]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    for p in parts {
        hasher.update(p);
        hasher.update(b"\0");
    }
    let digest = hex::encode(hasher.finalize());
    format!("\"{}\"", &digest[..24])
}

/// Checks whether the request's `If-None-Match` header matches `etag`.
pub fn if_none_match_matches(headers: &http::HeaderMap, etag: &str) -> bool {
    let Some(raw) = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    raw.split(',').any(|candidate| {
        let c = candidate.trim();
        c == "*" || c == etag || c.strip_prefix("W/") == Some(etag)
    })
}
