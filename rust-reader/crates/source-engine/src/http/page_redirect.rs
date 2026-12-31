//! GET-only redirect handling for chapter images with a scoped deadline.
//! All hops use the route selected by NativeHttp. A redirect can only
//! shorten the original budget; waiting for headers already consumed time.
use reqwest::blocking::{Client, Request, Response};
use reqwest::header::{
    AUTHORIZATION, COOKIE, HOST, LOCATION, PROXY_AUTHORIZATION, REFERER, WWW_AUTHENTICATE,
};
use std::time::{Duration, Instant};
use url::Url;

fn retarget(request: &mut Request, next: Url) -> Result<(), String> {
    if !matches!(next.scheme(), "http" | "https") {
        return Err("unsupported image redirect".into());
    }
    let mut previous = request.url().clone();
    let headers = request.headers_mut();
    // Match the transport's cross-origin redirect isolation. Cookies for
    // the new location are selected by the client's jar, never copied.
    if previous.origin() != next.origin() {
        for name in [
            AUTHORIZATION,
            COOKIE,
            PROXY_AUTHORIZATION,
            WWW_AUTHENTICATE,
            HOST,
        ] {
            headers.remove(name);
        }
        headers.remove("cookie2");
    }
    headers.remove(REFERER);
    if !(previous.scheme() == "https" && next.scheme() == "http") {
        let _ = previous.set_username("");
        let _ = previous.set_password(None);
        previous.set_fragment(None);
        if let Ok(referer) = previous.as_str().parse() {
            headers.insert(REFERER, referer);
        }
    }
    *request.url_mut() = next;
    Ok(())
}

pub(super) fn execute(
    client: &Client,
    mut request: Request,
    budget_ms: &dyn Fn(&str) -> u64,
) -> Result<Response, String> {
    debug_assert_eq!(request.method(), reqwest::Method::GET);
    let start = Instant::now();
    let mut budget = request.timeout().copied().ok_or("missing image deadline")?;
    for hop in 0..=10 {
        budget = budget.min(Duration::from_millis(budget_ms(request.url().as_str())));
        let remaining = budget
            .checked_sub(start.elapsed())
            .filter(|t| !t.is_zero())
            .ok_or("image request timed out")?;
        *request.timeout_mut() = Some(remaining);
        let outgoing = request.try_clone().ok_or("invalid image request body")?;
        let response = client
            .execute(outgoing)
            .map_err(|e| super::describe_transport_error(&e))?;
        if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            return Ok(response);
        }
        let Some(target) = response
            .headers()
            .get(LOCATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| response.url().join(s).ok())
        else {
            return Ok(response);
        };
        if hop == 10 {
            return Err("too many image redirects".into());
        }
        retarget(&mut request, target)?;
    }
    unreachable!()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_redirect_keeps_relative_location_but_not_cross_origin_headers() {
        let mut req = Request::new(
            reqwest::Method::GET,
            "https://reader.invalid/shelf/page/0".parse().unwrap(),
        );
        req.headers_mut()
            .insert(AUTHORIZATION, "test".parse().unwrap());
        req.headers_mut().insert(COOKIE, "test".parse().unwrap());
        let same = req.url().join("1").unwrap();
        retarget(&mut req, same).unwrap();
        assert_eq!(req.url().path(), "/shelf/page/1");
        assert!(req.headers().contains_key(AUTHORIZATION));
        retarget(
            &mut req,
            "https://reader.invalid:8443/other".parse().unwrap(),
        )
        .unwrap();
        assert!(!req.headers().contains_key(AUTHORIZATION));
        assert!(!req.headers().contains_key(COOKIE));
        retarget(&mut req, "http://reader.invalid/file".parse().unwrap()).unwrap();
        assert!(!req.headers().contains_key(REFERER));
        assert!(retarget(&mut req, "file:///tmp/test".parse().unwrap()).is_err());
    }
}
