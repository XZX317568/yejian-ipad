//! Suwayomi embeds the REST chapter *index* in a page URL. It is not
//! the GraphQL chapter id. Validate the entire manifest before returning it.
use super::{SourceDiagnosis, UnifiedPage};
use anyhow::Result;
use url::Url;

const PAGE_IMAGE_TIMEOUT_MS: u64 = 45_000;

// A server can be mounted under a path shared with other applications.
// Inspect the resolved path, never a substring in a query or a CDN URL.
pub(super) fn image_timeout_ms(base: &str, image: &str) -> u64 {
    let (Ok(server), Ok(url)) = (Url::parse(base), Url::parse(image)) else {
        return super::DEFAULT_TIMEOUT_MS;
    };
    if server.origin() != url.origin() {
        return super::DEFAULT_TIMEOUT_MS;
    }
    let Some(tail) = url
        .path()
        .strip_prefix(server.path().trim_end_matches('/'))
        .and_then(|path| path.strip_prefix("/api/v1/manga/"))
    else {
        return super::DEFAULT_TIMEOUT_MS;
    };
    let mut parts = tail.split('/');
    let number =
        |value: &str| value.bytes().all(|b| b.is_ascii_digit()) && value.parse::<u32>().is_ok();
    if parts.next().is_some_and(number)
        && parts.next() == Some("chapter")
        && parts.next().is_some_and(number)
        && parts.next() == Some("page")
        && parts.next().is_some_and(number)
        && parts.next().is_none()
    {
        PAGE_IMAGE_TIMEOUT_MS
    } else {
        super::DEFAULT_TIMEOUT_MS
    }
}

fn invalid() -> SourceDiagnosis {
    SourceDiagnosis::broken("章节图片的作品、章节或页序不一致，请重新加载目录")
}

pub(super) fn validate(
    pages: Vec<UnifiedPage>,
    manga: &str,
    rest_index: Option<&str>,
) -> Result<Vec<UnifiedPage>> {
    let mut route: Option<(url::Origin, String, String)> = None;
    for (i, page) in pages.iter().enumerate() {
        let url = Url::parse(page.url.as_deref().ok_or_else(invalid)?).map_err(|_| invalid())?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err(invalid().into());
        }
        let Some((base, tail)) = url.path().split_once("/api/v1/manga/") else {
            // Older adapters can provide an independent CDN manifest, but
            // not a mixture of upstream and server-proxied pages.
            if route.is_some() {
                return Err(invalid().into());
            }
            continue;
        };
        let parts: Vec<_> = tail.split('/').collect();
        let [work, "chapter", chapter, "page", index] = parts.as_slice() else {
            return Err(invalid().into());
        };
        if *work != manga
            || chapter.parse::<i32>().is_err()
            || rest_index.is_some_and(|expected| *chapter != expected)
            || *index != i.to_string()
        {
            return Err(invalid().into());
        }
        match &route {
            None if i == 0 => route = Some((url.origin(), base.to_owned(), chapter.to_string())),
            Some((origin, prefix, expected))
                if *origin == url.origin() && prefix == base && expected.as_str() == *chapter =>
            {
                ()
            }
            _ => return Err(invalid().into()),
        }
    }
    Ok(pages)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn only_standard_page_images_in_the_configured_deployment_wait_longer() {
        let base = "https://reader.invalid/shelf";
        let page = "/api/v1/manga/303/chapter/4/page/0";
        for (server, image) in [
            (base, format!("{base}{page}")),
            (
                base,
                format!("https://READER.invalid:443/shelf{page}?format=webp"),
            ),
            (
                "http://127.0.0.1:4567/",
                format!("http://127.0.0.1:4567{page}"),
            ),
        ] {
            assert_eq!(image_timeout_ms(server, &image), 45_000);
        }
        for image in [
            format!("https://reader.invalid{page}"),
            format!("https://reader.invalid/other{page}"),
            format!("https://reader.invalid/shelf2{page}"),
            format!("https://cdn.invalid/shelf{page}"),
            format!("http://reader.invalid/shelf{page}"),
            format!("https://reader.invalid:444/shelf{page}"),
            format!("{base}/api/v1/manga/303/thumbnail"),
            format!("{base}/api/v1/manga/303/chapter/4"),
            format!("{base}/api/v1/manga/303/chapters?onlineFetch=true"),
            format!("{base}/api/graphql"),
            format!("{base}/cover?next={page}"),
            format!("{base}{page}/thumb"),
            format!("{base}{page}x"),
            format!("{base}/api/v1/manga//chapter/4/page/0"),
            format!("{base}/api/v1/manga/303/chapter/-1/page/0"),
            format!("{base}/api/v1/manga/303/chapter/4/page/%2F"),
        ] {
            assert_eq!(image_timeout_ms(base, &image), 20_000, "{image}");
        }
    }

    fn sample(second: &str) -> Vec<UnifiedPage> {
        [
            "https://reader.invalid/shelf/api/v1/manga/303/chapter/4/page/0?format=webp",
            second,
        ]
        .into_iter()
        .enumerate()
        .map(|(index, s)| UnifiedPage {
            index,
            url: Some(s.into()),
            base64_data: None,
            headers: BTreeMap::new(),
        })
        .collect()
    }
    #[test]
    fn rejects_mixed_paths_and_repeated_pages_but_keeps_query_and_prefix() {
        let second = "https://reader.invalid/shelf/api/v1/manga/303/chapter/4/page/1?format=webp";
        assert!(validate(sample(second), "303", None).is_ok());
        assert!(validate(sample(second), "303", Some("4")).is_ok());
        assert!(validate(sample(second), "303", Some("809")).is_err());
        for s in [
            second.replace("303", "999"),
            second.replace("/4/", "/7/"),
            second.replace("1?", "0?"),
            second.replace("shelf", "other"),
            second.replace("reader.", "another."),
            "https://cdn.invalid/page.png".into(),
        ] {
            let broken = sample(&s);
            assert!(validate(broken, "303", None).is_err());
        }
    }
}
