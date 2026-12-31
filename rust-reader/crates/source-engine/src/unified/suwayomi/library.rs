//! A Suwayomi server's saved books. A library read must never run an
//! extension's search, mark a chapter read, or substitute a popular listing.
use super::{GraphqlOutcome, SourceDiagnosis, SuwayomiClient, UnifiedManga, value_to_string};
use anyhow::Result;
use serde::Serialize;
use serde_json::{Value, json};

const LIBRARY: &str = r#"query ReaderLibrary($first:Int!, $after:Cursor, $filter:MangaFilterInput) {
  mangas(condition:{inLibrary:true}, filter:$filter, first:$first, after:$after,
         order:[{by:ID,byType:ASC}]) {
    totalCount pageInfo { hasNextPage endCursor }
    nodes {
      id sourceId inLibrary title thumbnailUrl author artist status unreadCount
      source { id name }
      lastReadChapter { id mangaId name isRead lastPageRead lastReadAt pageCount }
      firstUnreadChapter { id mangaId name isRead lastPageRead pageCount }
    }
  }
}"#;

#[derive(Debug, Serialize)]
pub struct LibraryPage {
    pub entries: Vec<LibraryEntry>,
    pub total: usize,
    pub next: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct LibraryEntry {
    pub manga: UnifiedManga,
    pub source_name: String,
    pub available: bool,
    pub unread: usize,
    pub resume: Option<LibraryPosition>,
    pub position_unavailable: bool,
}

#[derive(Debug, Serialize)]
pub struct LibraryPosition {
    pub chapter_key: String,
    pub title: String,
    pub page: usize,
    pub count: usize,
    pub next: bool,
}

fn invalid() -> SourceDiagnosis {
    SourceDiagnosis::broken("服务器书架内容不完整，请刷新后重试")
}

fn number(value: &Value) -> Result<usize> {
    value
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .ok_or_else(|| invalid().into())
}

fn id(value: &Value) -> Result<i32> {
    let raw = value_to_string(value).ok_or_else(invalid)?;
    raw.parse::<i32>()
        .ok()
        .filter(|n| *n > 0 && n.to_string() == raw)
        .ok_or_else(|| invalid().into())
}

fn position(node: &Value, manga: i32) -> Result<Option<LibraryPosition>> {
    let last = &node["lastReadChapter"];
    // No reading history means no claim of a reading position.
    if last.is_null() {
        return Ok(None);
    }
    if id(&last["mangaId"])? != manga {
        return Err(invalid().into());
    }
    let last_id = id(&last["id"])?;
    let next = last["isRead"].as_bool().ok_or_else(invalid)?;
    // LocalSource may select the first *untouched* chapter with epoch 0.
    let timestamp = value_to_string(&last["lastReadAt"])
        .and_then(|s| s.parse::<u64>().ok())
        .ok_or_else(invalid)?;
    if timestamp == 0 && !next && last["lastPageRead"] == 0 {
        return Ok(None);
    }
    let ch = if next {
        &node["firstUnreadChapter"]
    } else {
        last
    };
    if ch.is_null() {
        return Ok(None);
    }
    let key = id(&ch["id"])?;
    if id(&ch["mangaId"])? != manga || ch["isRead"] != false || (next && last_id == key) {
        return Err(invalid().into());
    }
    let page = number(&ch["lastPageRead"])?;
    let count = if next && ch["pageCount"] == -1 && page == 0 {
        0 // Suwayomi uses -1 until the first fetch of an unread chapter.
    } else {
        number(&ch["pageCount"])?
    };
    // An unopened chapter may not have a page manifest yet.
    if count > 100_000 || (count == 0 && page != 0) || (count > 0 && page >= count) {
        return Err(invalid().into());
    }
    let title = ch["name"]
        .as_str()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .ok_or_else(invalid)?;
    Ok(Some(LibraryPosition {
        chapter_key: key.to_string(),
        title: title.to_owned(),
        page,
        count,
        next,
    }))
}

impl SuwayomiClient {
    pub(crate) fn library_page(
        &self,
        q: &str,
        first: usize,
        after: Option<i32>,
    ) -> Result<LibraryPage> {
        let filter = if q.is_empty() {
            Value::Null
        } else {
            json!({"title":{"includesInsensitive":q}})
        };
        let args = json!({"first":first,"after":after.map(|n| n.to_string()),"filter":filter});
        let GraphqlOutcome::Data(data) = self.graphql_request(LIBRARY, args)? else {
            return Err(SourceDiagnosis::broken("当前服务不支持读取书架").into());
        };
        self.parse_library(&data["mangas"], first, after)
    }

    fn parse_library(&self, data: &Value, first: usize, after: Option<i32>) -> Result<LibraryPage> {
        let rows = data["nodes"].as_array().ok_or_else(invalid)?;
        let total = number(&data["totalCount"])?;
        let more = data["pageInfo"]["hasNextPage"]
            .as_bool()
            .ok_or_else(invalid)?;
        if rows.len() > first
            || rows.len() > total
            || (rows.is_empty() && (more || (after.is_none() && total > 0)))
            || (after.is_none() && more != (rows.len() < total))
        {
            return Err(invalid().into());
        }
        let mut entries = Vec::with_capacity(rows.len());
        let mut previous = after.unwrap_or_default();
        for node in rows {
            let key = id(&node["id"])?;
            let sid = value_to_string(&node["sourceId"]).ok_or_else(invalid)?;
            if sid.parse::<i64>().ok().map(|n| n.to_string()).as_deref() != Some(&sid)
                || key <= previous
                || node["inLibrary"] != true
                || node["title"].as_str().is_none_or(|t| t.trim().is_empty())
            {
                return Err(invalid().into());
            }
            previous = key;
            let installed = &node["source"];
            if !installed.is_null() && value_to_string(&installed["id"]).as_deref() != Some(&sid) {
                return Err(invalid().into());
            }
            let full = format!("mihon:{}:{sid}", self.server_id());
            let mut manga = self.parse_manga(&full, node);
            // This is a directory, not an arbitrary URL relay.
            manga.cover_url = manga.cover_url.filter(|url| {
                self.is_same_origin(url)
                    && url::Url::parse(url).is_ok_and(|u| {
                        u.username().is_empty()
                            && u.path()
                                .ends_with(&format!("/api/v1/manga/{key}/thumbnail"))
                            && u.password().is_none()
                            && u.query().is_none()
                            && u.fragment().is_none()
                    })
            });
            manga.url = None;
            let source_name = if sid == "0" {
                "本地漫画"
            } else {
                installed["name"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("未连接的来源")
            };
            let resume = position(node, key);
            entries.push(LibraryEntry {
                manga,
                source_name: source_name.to_owned(),
                available: !installed.is_null(),
                unread: number(&node["unreadCount"])?,
                position_unavailable: resume.is_err(),
                resume: resume.unwrap_or_default(),
            });
        }
        let next = if more {
            let cursor = data["pageInfo"]["endCursor"].as_str().ok_or_else(invalid)?;
            if cursor != previous.to_string() {
                return Err(invalid().into());
            }
            Some(cursor.to_owned())
        } else {
            None
        };
        Ok(LibraryPage {
            entries,
            total,
            next,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::unified::SuwayomiServerConfig;

    fn client() -> SuwayomiClient {
        SuwayomiClient::new(SuwayomiServerConfig {
            id: "nas".into(),
            name: "NAS".into(),
            base_url: "https://s.invalid/base".into(),
            auth_mode: "none".into(),
            username: None,
            password: None,
            token: None,
        })
        .unwrap()
    }

    fn sample() -> Value {
        json!({"totalCount":1,"pageInfo":{"endCursor":"32","hasNextPage":false},"nodes":[{
            "sourceId":"9007199254740993","source":{"id":"9007199254740993","name":"山"},
            "id":32,"title":"海灯纪事","inLibrary":true,"unreadCount":2,
            "thumbnailUrl":"/api/v1/manga/32/thumbnail",
            "lastReadChapter":{"id":84,"mangaId":32,"name":"一","isRead":false,"pageCount":8,"lastPageRead":3,"lastReadAt":"821"},
            "firstUnreadChapter":{"id":93,"mangaId":32,"name":"二","isRead":false,"pageCount":0,"lastPageRead":0}
        }]})
    }

    #[test]
    fn original_server_and_source_own_the_position() {
        let mut page = sample();
        let c = client();
        let entry = c.parse_library(&page, 24, None).unwrap().entries.remove(0);
        assert_eq!(entry.manga.source_id, "mihon:nas:9007199254740993");
        assert_eq!(
            entry.manga.cover_url.as_deref(),
            Some("https://s.invalid/base/api/v1/manga/32/thumbnail")
        );
        let resume = entry.resume.unwrap();
        assert_eq!(
            (
                resume.chapter_key.as_str(),
                resume.page,
                resume.count,
                resume.next
            ),
            ("84", 3, 8, false)
        );
        page["nodes"][0]["lastReadChapter"]["isRead"] = json!(true);
        let next = c
            .parse_library(&page, 24, None)
            .unwrap()
            .entries
            .remove(0)
            .resume
            .unwrap();
        assert_eq!(
            (next.chapter_key.as_str(), next.page, next.next),
            ("93", 0, true)
        );
        page["nodes"][0]["firstUnreadChapter"] = Value::Null;
        assert!(
            c.parse_library(&page, 24, None).unwrap().entries[0]
                .resume
                .is_none()
        );
    }

    #[test]
    fn bad_progress_does_not_retarget_another_chapter() {
        for (field, value) in [
            ("mangaId", json!(7)),
            ("id", Value::Null),
            ("lastPageRead", json!(8)),
            ("pageCount", json!(0)),
            ("lastPageRead", json!(-1)),
        ] {
            let mut page = sample();
            page["nodes"][0]["lastReadChapter"][field] = value;
            let row = client()
                .parse_library(&page, 24, None)
                .unwrap()
                .entries
                .remove(0);
            assert!(row.position_unavailable && row.resume.is_none());
        }
    }

    #[test]
    fn epoch_and_unfetched_sentinels_do_not_imply_progress() {
        let mut page = sample();
        let c = client();
        let row = &mut page["nodes"][0];
        row["lastReadChapter"]["lastReadAt"] = json!("0");
        row["lastReadChapter"]["lastPageRead"] = json!(0);
        row["lastReadChapter"]["pageCount"] = json!(-1);
        let item = c.parse_library(&page, 24, None).unwrap().entries.remove(0);
        assert!(!item.position_unavailable && item.resume.is_none());
        page["nodes"][0]["lastReadChapter"]["isRead"] = json!(true);
        page["nodes"][0]["firstUnreadChapter"]["pageCount"] = json!(-1);
        let pos = c
            .parse_library(&page, 24, None)
            .unwrap()
            .entries
            .remove(0)
            .resume
            .unwrap();
        assert!(pos.next && pos.page == 0 && pos.count == 0);
    }

    #[test]
    fn mixed_inventory_and_stuck_cursors_are_refused() {
        let c = client();
        let mut page = sample();
        page["totalCount"] = json!(2);
        page["pageInfo"]["hasNextPage"] = json!(true);
        assert_eq!(
            c.parse_library(&page, 1, None).unwrap().next.as_deref(),
            Some("32")
        );
        assert!(c.parse_library(&page, 1, Some(32)).is_err());
        for (target, value) in [
            ("/nodes/0/source/id", json!("1")),
            ("/nodes/0/inLibrary", json!(false)),
            ("/pageInfo/endCursor", json!("31")),
            ("/nodes/0/id", Value::Null),
            ("/nodes/0/sourceId", json!("x:y")),
        ] {
            let mut broken = page.clone();
            *broken.pointer_mut(target).unwrap() = value;
            assert!(c.parse_library(&broken, 1, None).is_err(), "{target}");
        }
        let duplicate = page["nodes"][0].clone();
        page["nodes"].as_array_mut().unwrap().push(duplicate);
        page["pageInfo"]["hasNextPage"] = json!(false);
        assert!(c.parse_library(&page, 2, None).is_err());
    }

    #[test]
    fn missing_source_and_external_cover_do_not_disclose_paths() {
        let mut page = sample();
        let row = &mut page["nodes"][0];
        row["source"] = Value::Null;
        row["url"] = json!("private-path");
        row["thumbnailUrl"] = json!("https://foreign.invalid/private-path?key=private-value");
        let entry = client()
            .parse_library(&page, 24, None)
            .unwrap()
            .entries
            .remove(0);
        assert!(!entry.available && entry.manga.cover_url.is_none() && entry.manga.url.is_none());
        assert!(!serde_json::to_string(&entry).unwrap().contains("private-"));
    }
}
