//! Transfer identities for the local download queue, never exposed by HTTP.
//! Random native page handles expire with their engine; URL alone can refer
//! to a different processed image. Bind the actual inputs before redaction.
use super::*;
use sha2::{Digest, Sha256};

fn scope(
    source: &str,
    manga: &str,
    chapter: &str,
    index: usize,
    inputs: impl Serialize,
) -> Result<[u8; 32]> {
    let encoded = serde_json::to_vec(&("page-v1", source, manga, chapter, index, inputs))?;
    Ok(Sha256::digest(encoded).into())
}

fn native_inputs(content: &PageContent) -> Result<[u8; 32]> {
    let data = match content {
        PageContent::Url { url, context } => serde_json::to_vec(&("url", url, context))?,
        PageContent::ZipFile { url, file_path } => serde_json::to_vec(&("zip", url, file_path))?,
        PageContent::Image {
            image_data: Some(data),
            ..
        } => return Ok(Sha256::digest(data).into()),
        _ => return Err(SourceDiagnosis::broken("下载页缺少可读取的图片").into()),
    };
    Ok(Sha256::digest(data).into())
}

impl UnifiedSourceHub {
    /// Refresh native chapter metadata on a cold queue, not for every page
    /// request. Keep the ordinary get_pages API and its temporary URLs intact.
    pub fn download_pages(
        &self,
        source_id: &str,
        manga_key: &str,
        chapter_key: &str,
    ) -> Result<Vec<(UnifiedPage, [u8; 32])>> {
        let SourceRef::Aidoku(raw_id) = parse_source_ref(source_id)? else {
            return self
                .get_pages(source_id, manga_key, chapter_key)?
                .into_iter()
                .enumerate()
                .map(|(index, page)| {
                    let stamp = scope(source_id, manga_key, chapter_key, index, &page)?;
                    Ok((page, stamp))
                })
                .collect();
        };
        let result = with_source_context(source_id, || {
            let engine = self.get_aidoku_engine(&raw_id)?;
            let preferences = self
                .inner
                .state
                .lock()
                .reading_options
                .get(source_id)
                .cloned();
            let pages = block_on_future(engine.download_pages_for(manga_key, chapter_key))
                .map_err(|e| anyhow::Error::new(SourceDiagnosis::from_source_error(&e)))?;
            if engine.is_closed() {
                return Err(aidoku_images::expired());
            }
            let inputs = pages
                .iter()
                .map(|page| {
                    Ok((
                        native_inputs(&page.content)?,
                        matches!(page.content, PageContent::ZipFile { .. }),
                    ))
                })
                .collect::<Result<Vec<_>>>()?;
            self.bind_aidoku_pages(&engine, pages)?
                .into_iter()
                .zip(inputs)
                .enumerate()
                .map(|(index, (page, (input, archive)))| {
                    // An archive can be replaced at the same URL. Its version
                    // proof is private to one page list, so keep its temporary
                    // handle in the scope: never mix members from two lists.
                    let parcel = archive.then_some(&page.url);
                    let stamp = scope(
                        source_id,
                        manga_key,
                        chapter_key,
                        index,
                        (engine.manifest().version, &preferences, input, parcel),
                    )?;
                    Ok((page, stamp))
                })
                .collect()
        });
        self.record_outcome(source_id, result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transfer_scope_includes_origin_and_native_parameters() {
        let url = |value: &str| PageContent::Url {
            url: "https://fixture.invalid/image".into(),
            context: Some(vec![("part".into(), value.into())]),
        };
        let archive = |name: &str| PageContent::ZipFile {
            url: "https://fixture.invalid/book".into(),
            file_path: name.into(),
        };
        let first = native_inputs(&url("left")).unwrap();
        assert_eq!(first, native_inputs(&url("left")).unwrap());
        assert_ne!(first, native_inputs(&url("right")).unwrap());
        assert_ne!(
            native_inputs(&archive("a")).unwrap(),
            native_inputs(&archive("b")).unwrap()
        );
        let base = scope("src", "m", "c", 0, first).unwrap();
        for (s, m, c, i) in [
            ("other", "m", "c", 0),
            ("src", "m2", "c", 0),
            ("src", "m", "c2", 0),
            ("src", "m", "c", 1),
        ] {
            assert_ne!(base, scope(s, m, c, i, first).unwrap());
        }
    }
}
