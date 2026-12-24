//! Anonymous, same-origin covers for works on the joined shelf.
use std::{
    io::Cursor,
    net::IpAddr,
    path::Path,
    sync::{Arc, atomic::Ordering},
    time::Duration,
};

use http::{HeaderValue, Response, StatusCode, header};
use image::{ImageFormat, ImageReader, Limits};
use rusqlite::{Connection, OpenFlags};
use tokio::{net::lookup_host, sync::Semaphore, task::spawn_blocking, time::timeout};
use url::Url;

use crate::http_util::{ServerBody, bytes_response, error_response};
use crate::state::AppState;


const MAX_BYTES: usize = 4 * 1024 * 1024;
static LOADS: Semaphore = Semaphore::const_new(4);

fn source_id(query: Option<&str>) -> Option<String> {
    let mut pairs = url::form_urlencoded::parse(query?.as_bytes());
    let (key, value) = pairs.next()?;
    (key == "source_id"
        && pairs.next().is_none()
        && (1..=1024).contains(&value.len())
        && !value.contains(char::is_control))
    .then(|| value.into_owned())
}

fn shelf_cover(dir: &Path, id: &str) -> Option<String> {
    let db = Connection::open_with_flags(
        dir.join("joined-shelf.sqlite3"),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .ok()?;
    db.busy_timeout(Duration::from_millis(500)).ok()?;
    db.query_row(
        "SELECT json_extract(summary, '$.cover') FROM works WHERE id = ?1",
        [id],
        |row| row.get(0),
    )
    .ok()
}

fn public_cover(base: &str, raw: &str) -> Option<Url> {
    let url = Url::parse(&crate::migration::public_cover(raw)).ok()?;
    let host = url.domain()?;
    if matches!(host.rsplit('.').next()?, "test" | "example" | "alt")
        || base.contains(['?', '#', '\\'])
        || base.contains(char::is_whitespace)
        || base.contains(char::is_control)
    {
        return None;
    }
    // Compare the entire authority, excluding only an explicit default port.
    // This also rejects userinfo (including empty userinfo) and escaped hosts.
    let authority = base.strip_prefix("https://")?.split('/').next()?;
    let domain = authority.strip_suffix(":443").unwrap_or(authority);
    (domain.eq_ignore_ascii_case(host) && url.port_or_known_default() == Some(443)).then_some(url)
}

fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            !ip.is_private()
                && !ip.is_link_local()
                && !ip.is_documentation()
                && !matches!(
                    ip.octets(),
                    [0 | 127 | 224..=255, ..]
                        | [100, 64..=127, ..]
                        | [192, 0, 0, _]
                        | [192, 88, 99, _]
                        | [198, 18 | 19, ..]
                )
        }
        IpAddr::V6(ip) => {
            // Only global unicast 2000::/3, excluding special-use, documentation
            // and transition ranges. This also excludes IPv4-mapped addresses.
            let [a, b, ..] = ip.segments();
            (0x2000..=0x3fff).contains(&a)
                && !matches!((a, b), (0x2001, 0..=0x1ff | 0xdb8) | (0x2002 | 0x3fff, _))
        }
    }
}

async fn fetch(state: &AppState, url: Url) -> Option<Vec<u8>> {
    let host = url.domain()?;
    let addr = timeout(Duration::from_secs(2), lookup_host((host, 443)))
        .await
        .ok()?
        .ok()?
        .find(|addr| public_ip(addr.ip()))?;
    // Per request, with no cookie provider or source-engine session. Keep the
    // hostname for TLS verification and pin the connection to the checked IP.
    let client = reqwest::Client::builder()
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .no_gzip()
        .no_brotli()
        .resolve(host, addr)
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(7))
        .build()
        .ok()?;
    if state.incognito.load(Ordering::Acquire) {
        return None;
    }
    let mut response = client
        .get(url)
        .header(header::ACCEPT, "image/jpeg, image/png, image/webp")
        .send()
        .await
        .ok()?;
    if response.status() != StatusCode::OK
        || response
            .content_length()
            .is_some_and(|n| n > MAX_BYTES as u64)
    {
        return None;
    }
    let mime = response
        .headers()
        .get(header::CONTENT_TYPE)?
        .to_str()
        .ok()?;
    let format = ImageFormat::from_mime_type(mime.split(';').next()?.trim())?;
    if !matches!(
        format,
        ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::WebP
    ) {
        return None;
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if chunk.len() > MAX_BYTES - data.len() {
            return None;
        }
        data.extend_from_slice(&chunk);
    }
    (image::guess_format(&data).ok()? == format).then_some(data)
}

// Decode under limits and return only pixels, stripping metadata and trailing data.
fn thumbnail(data: &[u8]) -> Option<Vec<u8>> {
    let mut reader = ImageReader::new(Cursor::new(data))
        .with_guessed_format()
        .ok()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(4096);
    limits.max_image_height = Some(4096);
    limits.max_alloc = Some(32 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().ok()?;
    let image = if image.width() > 640 || image.height() > 960 {
        image.thumbnail(640, 960)
    } else {
        image
    };
    let image = image.into_rgb8();
    let mut jpeg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 85)
        .encode_image(&image)
        .ok()?;
    Some(jpeg)
}

pub(super) async fn handle(
    state: Arc<AppState>,
    id: String,
    query: Option<&str>,
) -> Response<ServerBody> {
    let private = || {
        error_response(
            StatusCode::CONFLICT,
            "private_reading",
            "无痕模式下不加载迁入封面",
        )
    };
    let unavailable = || error_response(StatusCode::NOT_FOUND, "cover_unavailable", "封面不可用");
    if state.incognito.load(Ordering::Acquire) {
        return private();
    }
    let Some(source_id) = source_id(query) else {
        return error_response(StatusCode::BAD_REQUEST, "invalid_source", "请指定一个来源");
    };
    if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return unavailable();
    }
    let Ok(Ok(permit)) = timeout(Duration::from_secs(4), LOADS.acquire()).await else {
        return error_response(StatusCode::SERVICE_UNAVAILABLE, "cover_busy", "请稍后重试");
    };
    let app = state.clone();
    let Ok(Some(url)) = spawn_blocking(move || {
        let raw = shelf_cover(&app.data_dir, &id)?;
        let source = app
            .sources
            .list_sources()
            .into_iter()
            .find(|s| s.enabled && s.id == source_id)?;
        public_cover(source.base_url.as_deref()?, &raw)
    })
    .await
    else {
        return unavailable();
    };
    if state.incognito.load(Ordering::Acquire) {
        return private();
    }
    let Some(data) = fetch(&state, url).await else {
        return unavailable();
    };
    let Ok(Some(jpeg)) = spawn_blocking(move || {
        let _permit = permit;
        thumbnail(&data)
    })
    .await
    else {
        return unavailable();
    };
    if state.incognito.load(Ordering::Acquire) {
        return private();
    }
    let mut response = bytes_response(StatusCode::OK, "image/jpeg", jpeg);
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_one_source_and_an_exact_public_origin() {
        assert_eq!(source_id(Some("source_id=js%3Aa")).as_deref(), Some("js:a"));
        assert!(source_id(Some("source_id=a&url=x")).is_none());
        assert!(source_id(Some("source_id=a&source_id=b")).is_none());
        let cover = "https://books.example.org/c/1.jpg";
        assert!(public_cover("https://BOOKS.example.org:443/api", cover).is_some());
        for base in [
            "http://books.example.org",
            "https://books.example.org:8443",
            "https://example.org",
            "https://@books.example.org",
            "https://books.example.org.evil.org",
        ] {
            assert!(public_cover(base, cover).is_none());
        }
        assert!(public_cover(cover, &format!("{cover}?token=x")).is_none());
        assert!(public_cover("https://a.local", "https://a.local/c.jpg").is_none());
    }

    #[test]
    fn public_addresses_only() {
        for addr in [
            "0.0.0.0",
            "127.0.0.1",
            "10.0.0.1",
            "100.64.0.1",
            "169.254.1.1",
            "192.0.2.1",
            "198.18.1.1",
            "224.0.0.1",
            "::1",
            "::ffff:127.0.0.1",
            "fc00::1",
            "fe80::1",
            "2001:db8::1",
            "2002::1",
        ] {
            assert!(!public_ip(addr.parse().unwrap()));
        }
        assert!(public_ip("1.1.1.1".parse().unwrap()));
        assert!(public_ip("2606:4700:4700::1111".parse().unwrap()));
    }

    #[test]
    fn reads_only_the_selected_summary_cover() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("joined-shelf.sqlite3");
        assert!(shelf_cover(dir.path(), "a").is_none());
        assert!(!path.exists());
        Connection::open(path)?.execute_batch(
            r#"CREATE TABLE works(id TEXT PRIMARY KEY, summary TEXT);
               INSERT INTO works VALUES ('a', '{"cover":"https://books.example.org/1.jpg"}'),
                                        ('b', '{"url":"https://books.example.org/2.jpg"}');"#,
        )?;
        assert_eq!(
            shelf_cover(dir.path(), "a").as_deref(),
            Some("https://books.example.org/1.jpg")
        );
        assert!(shelf_cover(dir.path(), "b").is_none());
        assert!(shelf_cover(dir.path(), "missing").is_none());
        assert!(thumbnail(b"\xff\xd8\xff<html>").is_none());
        Ok(())
    }
}
