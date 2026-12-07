//! Secure static file host for `web-ui/` with path-traversal defense,
//! ETag caching, MIME mapping, SPA `index.html` fallback, and session cookie issuance.

use std::path::{Component, Path, PathBuf};

use http::{HeaderMap, Response, StatusCode, header};

use crate::http_util::{
    ServerBody, attach_cookie, bytes_response, compute_etag, empty_response, error_response,
    if_none_match_matches,
};

/// Serves a static WebUI file or SPA fallback `index.html`.
///
/// If `issue_cookie` is `Some(cookie_value)`, appends `Set-Cookie` to the response.
pub fn serve_static(
    ui_dir: &Path,
    raw_path: &str,
    req_headers: &HeaderMap,
    head_only: bool,
    issue_cookie: Option<&str>,
) -> Response<ServerBody> {
    let mut resp = serve_static_inner(ui_dir, raw_path, req_headers, head_only);
    if let Some(cookie) = issue_cookie {
        attach_cookie(&mut resp, cookie);
    }
    resp
}

fn serve_static_inner(
    ui_dir: &Path,
    raw_path: &str,
    req_headers: &HeaderMap,
    head_only: bool,
) -> Response<ServerBody> {
    let decoded = percent_encoding::percent_decode_str(raw_path)
        .decode_utf8_lossy()
        .into_owned();

    // Reject control characters, backslashes, or traversal segments outright.
    if decoded.contains('\0')
        || decoded.contains('\\')
        || decoded.bytes().any(|b| b < 0x20)
    {
        return error_response(StatusCode::BAD_REQUEST, "invalid_path", "invalid static path");
    }

    let trimmed = decoded.trim_start_matches('/');
    let rel_path = match sanitize_relative_path(trimmed) {
        Some(p) => p,
        None => {
            return error_response(
                StatusCode::FORBIDDEN,
                "path_traversal_blocked",
                "path traversal is forbidden",
            );
        }
    };

    let Ok(canon_root) = ui_dir.canonicalize() else {
        // Fallback when running headless/tests without web-ui directory.
        return fallback_placeholder_html(head_only);
    };

    let requested_is_index = trimmed.is_empty() || trimmed == "index.html";
    let candidate = if requested_is_index {
        canon_root.join("index.html")
    } else {
        canon_root.join(&rel_path)
    };

    let target = match resolve_safe_file(&canon_root, &candidate) {
        Some(file) => file,
        None => {
            // If path has a file extension (e.g., .js, .css, .png), return 404 rather than HTML.
            let has_ext = rel_path.extension().is_some();
            if has_ext && !requested_is_index {
                return error_response(StatusCode::NOT_FOUND, "not_found", "static asset not found");
            }
            // SPA client-side route fallback to index.html.
            match resolve_safe_file(&canon_root, &canon_root.join("index.html")) {
                Some(idx) => idx,
                None => return fallback_placeholder_html(head_only),
            }
        }
    };

    let Ok(bytes) = std::fs::read(&target) else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "read_error",
            "failed to read static asset",
        );
    };

    let mime = mime_for_path(&target);
    let etag = compute_etag(&[bytes.as_slice()]);
    let is_html = mime.starts_with("text/html");

    if if_none_match_matches(req_headers, &etag) {
        let mut resp = empty_response(StatusCode::NOT_MODIFIED);
        if let Ok(val) = http::HeaderValue::from_str(&etag) {
            resp.headers_mut().insert(header::ETAG, val);
        }
        return resp;
    }

    let body_bytes = if head_only { Vec::new() } else { bytes };
    let mut resp = bytes_response(StatusCode::OK, mime, body_bytes);
    if let Ok(val) = http::HeaderValue::from_str(&etag) {
        resp.headers_mut().insert(header::ETAG, val);
    }
    let cache_ctrl = if is_html {
        "no-cache"
    } else {
        "public, max-age=300"
    };
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        http::HeaderValue::from_static(cache_ctrl),
    );
    resp.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        http::HeaderValue::from_static("nosniff"),
    );
    resp
}

fn sanitize_relative_path(raw: &str) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for segment in raw.split('/') {
        if segment.is_empty() {
            continue;
        }
        if segment == "." || segment == ".." || segment.contains("..") {
            return None;
        }
        let seg_path = Path::new(segment);
        let mut comps = seg_path.components();
        match comps.next() {
            Some(Component::Normal(os)) if comps.next().is_none() => out.push(os),
            _ => return None,
        }
    }
    Some(out)
}

fn resolve_safe_file(canon_root: &Path, candidate: &Path) -> Option<PathBuf> {
    let canon = candidate.canonicalize().ok()?;
    if !canon.starts_with(canon_root) || !canon.is_file() {
        return None;
    }
    Some(canon)
}

fn mime_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js" | "mjs") => "application/javascript; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("txt") => "text/plain; charset=utf-8",
        Some("map") => "application/json; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn fallback_placeholder_html(head_only: bool) -> Response<ServerBody> {
    const HTML: &str = r#"<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>页间 Yejian v6</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#FAF7F2;color:#2C2621;padding:40px;">
<h1>页间 Yejian v6 本地核心服务已启动</h1>
<p>未找到前端静态资源目录（web-ui/index.html），但 HTTP/SSE API 已就绪。</p>
</body>
</html>"#;
    let body = if head_only {
        Vec::new()
    } else {
        HTML.as_bytes().to_vec()
    };
    bytes_response(StatusCode::OK, "text/html; charset=utf-8", body)
}
