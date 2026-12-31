//! Keep the page context native and scoped to one page of one chapter response.
use super::*;
use crate::wasm::models::{AidokuRequest, AidokuResponse, PageContext};
use std::sync::Weak;

const PREFIX: &str = "yejian-page:";
const MAX_PAGES: usize = 4096;
const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_LISTS: usize = 128;

#[derive(Clone)]
struct Input {
    url: String,
    context: Option<PageContext>,
    member: Option<(String, Arc<parcel::Slot>)>,
}

// Each invocation of get_page_list has an independent random namespace.
// Neither a reused chapter key nor a repeated URL identifies a picture.
struct PageList {
    engine: Weak<SourceEngine>,
    entries: HashMap<String, Input>,
    bytes: usize,
}

#[derive(Default)]
pub(super) struct PageTable {
    archives: parcel::Cache,
    lists: VecDeque<PageList>,
    count: usize,
    bytes: usize,
}

pub(super) fn expired() -> anyhow::Error {
    SourceDiagnosis::not_found("本次页图已失效，请重新打开章节").into()
}

impl PageTable {
    fn publish(&mut self, list: PageList) -> Result<()> {
        if list.entries.is_empty() {
            return Ok(());
        }
        if list.entries.len() > MAX_PAGES || list.bytes > MAX_BYTES {
            return Err(SourceDiagnosis::broken("章节页图参数超出容量").into());
        }
        // Evict whole lists; never return a partially stale chapter.
        while self.lists.len() >= MAX_LISTS
            || self.count + list.entries.len() > MAX_PAGES
            || self.bytes + list.bytes > MAX_BYTES
        {
            let oldest = self.lists.pop_front().expect("nonempty page table");
            self.count -= oldest.entries.len();
            self.bytes -= oldest.bytes;
        }
        self.bytes += list.bytes;
        self.count += list.entries.len();
        self.lists.push_back(list);
        Ok(())
    }

    fn resolve(&self, engine: &Arc<SourceEngine>, key: &str) -> Result<Input> {
        let owner = Arc::downgrade(engine);
        self.lists
            .iter()
            .rev()
            .filter(|list| list.engine.ptr_eq(&owner))
            .find_map(|list| list.entries.get(key).cloned())
            .ok_or_else(expired)
    }
}

impl UnifiedSourceHub {
    pub fn is_page_reference(url: &str) -> bool {
        url.starts_with(PREFIX)
    }

    fn page_table(&self) -> &Mutex<PageTable> {
        self.trial
            .as_ref()
            .map_or(&self.inner.aidoku_pages, |t| &t.pages)
    }

    pub(super) fn bind_aidoku_pages(
        &self,
        engine: &Arc<SourceEngine>,
        pages: Vec<Page>,
    ) -> Result<Vec<UnifiedPage>> {
        let mut list = PageList {
            engine: Arc::downgrade(engine),
            entries: HashMap::new(),
            bytes: 0,
        };
        let mut nonce = String::new();
        let features = engine.features();
        let mut archives = HashMap::<String, Arc<parcel::Slot>>::new();
        let mut output = Vec::with_capacity(pages.len());
        for (index, page) in pages.into_iter().enumerate() {
            let mut public = aidoku_page_to_unified(index, &page);
            let input = match page.content {
                PageContent::Url { url, context }
                    if context.is_some()
                        || features.provides_image_requests
                        || features.processes_pages
                        || features.processes_covers
                        || url.contains(['?', '@', '#'])
                        || url.starts_with(PREFIX) =>
                {
                    Some(Input {
                        url,
                        context,
                        member: None,
                    })
                }
                PageContent::ZipFile { url, file_path } => {
                    if !parcel::valid_path(&file_path) {
                        return Err(SourceDiagnosis::broken("压缩包页路径不正确").into());
                    }
                    let slot = archives.entry(url.clone()).or_default().clone();
                    Some(Input {
                        url,
                        context: None,
                        member: Some((file_path, slot)),
                    })
                }
                _ => None,
            };
            if let Some(input) = input {
                if nonce.is_empty() {
                    let mut random = [0; 16];
                    rustls::crypto::aws_lc_rs::default_provider()
                        .secure_random
                        .fill(&mut random)
                        .map_err(|_| anyhow!("无法创建章节临时引用"))?;
                    nonce = hex::encode(random);
                }
                let key = format!("{PREFIX}{nonce}:{index}");
                list.bytes += input.url.len()
                    + input.member.as_ref().map_or(0, |(p, _)| p.len())
                    + input
                        .context
                        .iter()
                        .flatten()
                        .map(|(k, v)| k.len() + v.len() + std::mem::size_of::<(String, String)>())
                        .sum::<usize>();
                public.url = Some(key.clone());
                list.entries.insert(key, input);
            }
            output.push(public);
        }
        self.page_table().lock().publish(list)?;
        Ok(output)
    }

    pub(super) fn fetch_aidoku_image(
        &self,
        engine: &Arc<SourceEngine>,
        url: &str,
        headers: &BTreeMap<String, String>,
    ) -> Result<(Vec<u8>, String)> {
        // For extensions with image hooks, plain URLs are covers.
        let cover = !Self::is_page_reference(url);
        let input = if cover {
            Input {
                url: url.to_owned(),
                context: None,
                member: None,
            }
        } else {
            self.page_table().lock().resolve(engine, url)?
        };
        let features = engine.features();
        let process = if cover {
            features.processes_covers
        } else {
            features.processes_pages
        };
        let fetch = || -> Result<_> {
            let mut request = if features.provides_image_requests {
                block_on_future(engine.resolve_image_request(&input.url, input.context.clone()))
                    .map_err(|_| SourceDiagnosis::broken("书源生成图片请求失败"))?
                    .ok_or_else(|| SourceDiagnosis::broken("书源未返回图片请求"))?
            } else {
                NetRequestData {
                    method: "GET".into(),
                    url: input.url,
                    headers: Vec::new(),
                    body: None,
                    timeout_ms: 20_000,
                }
            };
            if cover {
                request
                    .headers
                    .extend(headers.iter().map(|(k, v)| (k.clone(), v.clone())));
            }
            if !matches!(request.method.as_str(), "GET" | "POST") {
                return Err(SourceDiagnosis::broken("该图片请求方法不受支持").into());
            }
            if engine.is_closed() {
                return Err(expired());
            }
            let metadata = process.then(|| AidokuRequest {
                url: Some(request.url.clone()),
                headers: request.headers.clone(),
            });
            let origin = url::Url::parse(&request.url)
                .ok()
                .map(|u| u.origin().ascii_serialization())
                .unwrap_or_default();
            let http = shared_http()?;
            let resp = if request.method == "POST" {
                http.send_mutation(request)
            } else {
                http.send(request)
            };
            if let Some(err) = &resp.error {
                return Err(SourceDiagnosis::network(image_transport_message(err)).into());
            }
            check_http_response(&origin, &resp)?;
            if engine.is_closed() {
                return Err(expired());
            }
            let mime = resp
                .header("content-type")
                .and_then(|ct| ct.split(';').next())
                .map(str::trim)
                .filter(|ct| ct.starts_with("image/"))
                .map(str::to_owned);
            let response = metadata.map(|request| AidokuResponse {
                code: resp.status_code,
                headers: resp.headers,
                request,
                image: 0, // assigned by the worker that owns the image store
            });
            Ok((resp.body, response, mime))
        };
        let (body, response, mime) = if let Some((path, slot)) = input.member {
            let (body, meta) = slot.read(
                &path,
                || fetch().map(|(body, meta, _)| (body, meta)),
                |bundle| self.page_table().lock().archives.retain(bundle),
            )?;
            (body, meta, None)
        } else {
            fetch()?
        };
        if engine.is_closed() {
            return Err(expired());
        }
        if let Some(response) = response {
            let bytes = block_on_future(engine.render_image(cover, body, input.context, response))
                .map_err(|_| {
                    SourceDiagnosis::broken(if cover {
                        "书源处理封面失败"
                    } else {
                        "书源处理正文图片失败"
                    })
                })?;
            return Ok((bytes, "image/png".into()));
        }
        let mime = mime.unwrap_or_else(|| sniff_image_mime(&body).to_owned());
        Ok((body, mime))
    }
}

fn image_transport_message(error: &str) -> &'static str {
    if error.starts_with("reading response body failed:") {
        "图片传输中断"
    } else if error.starts_with("connection timed out") {
        "连接图片服务器超时"
    } else if error.contains("timed out") {
        "图片服务器响应超时"
    } else {
        "无法连接图片服务器"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SourceManifest;

    #[test]
    fn image_stage_never_includes_transport_details() {
        for (input, expected) in [
            ("request timed out: private", "图片服务器响应超时"),
            ("connection timed out", "连接图片服务器超时"),
            ("reading response body failed: timed out", "图片传输中断"),
            ("connection failed: private", "无法连接图片服务器"),
        ] {
            assert_eq!(image_transport_message(input), expected);
        }
    }

    fn engine() -> Arc<SourceEngine> {
        let manifest = SourceManifest {
            id: "test.prism".into(),
            name: "Page references".into(),
            version: 1,
            alt_names: vec![],
            languages: vec![],
            urls: vec![],
            content_rating: 0,
            listings: vec![],
            allows_base_url_select: false,
            hides_filters_while_searching: false,
        };
        let wasm = wat::parse_str(r#"(module (memory (export "memory") 1))"#).unwrap();
        Arc::new(SourceEngine::load_wasm(manifest, wasm, EngineOptions::default()).unwrap())
    }

    fn pages(url: &str, key: &str) -> Vec<Page> {
        vec![Page {
            content: PageContent::Url {
                url: url.into(),
                context: Some(vec![("name".to_owned(), key.to_owned())]),
            },
            thumbnail: None,
            has_description: false,
            description: None,
        }]
    }

    #[test]
    fn same_url_is_not_identity_and_eviction_is_atomic() {
        let dir = tempfile::tempdir().unwrap();
        let hub = UnifiedSourceHub::open(dir.path()).unwrap();
        let first = engine();
        let second = engine();
        let url = "https://example.invalid/private?query";
        let batch = |key: &str| {
            let list = hub.bind_aidoku_pages(&first, pages(url, key)).unwrap();
            let json = serde_json::to_string(&list).unwrap();
            assert!(!json.contains("private") && !json.contains("context"));
            list[0].url.clone().unwrap()
        };
        let a = batch("first");
        let b = batch("second");
        assert_ne!(a, b);
        let resolve = |k: &str| hub.page_table().lock().resolve(&first, k);
        assert_eq!(resolve(&a).unwrap().context.unwrap()[0].1, "first");
        assert!(hub.page_table().lock().resolve(&second, &a).is_err());
        assert!(
            hub.bind_aidoku_pages(&first, pages(url, &"x".repeat(MAX_BYTES)))
                .is_err()
        );
        assert!(resolve(&a).is_ok());
        for _ in 1..MAX_LISTS {
            batch("filler");
        }
        assert!(resolve(&a).is_err());
        assert_eq!(resolve(&b).unwrap().context.unwrap()[0].1, "second");
        assert!(
            hub.fetch_image("js:elsewhere", &b, &BTreeMap::new())
                .is_err()
        );
    }
}
