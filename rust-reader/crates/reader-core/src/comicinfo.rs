//! Zero-dependency `ComicInfo.xml` metadata parser for CBZ/ZIP, CBT/TAR,
//! and local image folder comic archives.
//!
//! Compatible with Komga, Kavita, Mihon, Yōkai, and ComicRack `ComicInfo.xml`
//! schemas, including `<Pages><Page .../></Pages>` page-type metadata.

use std::fs::File;
use std::io::Read;
use std::path::Path;

use anyhow::Result;
use serde::{Deserialize, Serialize};
use zip::ZipArchive;

/// Maximum `ComicInfo.xml` byte size read from an archive (2 MiB).
const MAX_COMICINFO_BYTES: u64 = 2 * 1024 * 1024;

/// Parsed page-level metadata from `<Pages><Page .../></Pages>`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ComicPageInfo {
    pub image: usize,
    pub page_type: Option<String>,
    pub double_page: bool,
    pub image_width: Option<u32>,
    pub image_height: Option<u32>,
    pub bookmark: Option<String>,
}

/// Parsed `ComicInfo.xml` metadata for a local manga/comic volume.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ComicInfo {
    pub title: Option<String>,
    pub series: Option<String>,
    pub localized_series: Option<String>,
    pub number: Option<String>,
    pub volume: Option<i32>,
    pub count: Option<i32>,
    pub year: Option<i32>,
    pub month: Option<i32>,
    pub day: Option<i32>,
    pub summary: Option<String>,
    pub notes: Option<String>,
    pub writer: Option<String>,
    pub penciller: Option<String>,
    pub inker: Option<String>,
    pub colorist: Option<String>,
    pub translator: Option<String>,
    pub publisher: Option<String>,
    pub genre: Vec<String>,
    pub tags: Vec<String>,
    pub characters: Vec<String>,
    pub language_iso: Option<String>,
    pub age_rating: Option<String>,
    pub manga: Option<String>,
    pub format: Option<String>,
    pub series_group: Option<String>,
    pub story_arc: Option<String>,
    pub story_arc_number: Option<String>,
    pub web: Option<String>,
    pub pages: Vec<ComicPageInfo>,
}

impl ComicInfo {
    /// Infers the preferred reading direction (`"webtoon"`, `"rtl"`, or `"ltr"`)
    /// from `Format`, `Tags`, `Genre`, `Manga`, and `LanguageISO`.
    pub fn inferred_direction(&self) -> Option<&'static str> {
        let format_lower = self.format.as_deref().unwrap_or("").to_ascii_lowercase();
        if format_lower.contains("webtoon") || format_lower.contains("long strip") {
            return Some("webtoon");
        }
        let has_webtoon_tag = self
            .tags
            .iter()
            .chain(self.genre.iter())
            .any(|t| {
                let l = t.to_ascii_lowercase();
                l == "webtoon" || l == "long strip" || l == "manhwa" || l == "条漫"
            });
        if has_webtoon_tag {
            return Some("webtoon");
        }
        if let Some(manga) = self.manga.as_deref() {
            let m = manga.trim().to_ascii_lowercase();
            if m == "yesandrighttoleft" {
                return Some("rtl");
            }
            if m == "yes" {
                let lang = self
                    .language_iso
                    .as_deref()
                    .unwrap_or("")
                    .trim()
                    .to_ascii_lowercase();
                if lang.is_empty()
                    || lang.starts_with("ja")
                    || lang.starts_with("zh")
                    || lang.starts_with("jp")
                {
                    return Some("rtl");
                }
                return Some("rtl");
            }
            if m == "no" {
                return Some("ltr");
            }
        }
        None
    }

    /// Returns `true` when `<Format>` explicitly marks this book as a One-Shot.
    pub fn is_oneshot(&self) -> bool {
        let f = self.format.as_deref().unwrap_or("").to_ascii_lowercase();
        f == "one-shot" || f == "oneshot" || f == "one shot" || f == "短篇"
    }

    /// Returns the 0-based page index explicitly marked `Type="FrontCover"`.
    pub fn front_cover_index(&self) -> Option<usize> {
        self.pages.iter().find_map(|p| {
            let t = p.page_type.as_deref()?.to_ascii_lowercase();
            if t == "frontcover" {
                Some(p.image)
            } else {
                None
            }
        })
    }

    /// Returns sorted 0-based page indices explicitly marked `DoublePage="true"`.
    pub fn double_page_indices(&self) -> Vec<usize> {
        let mut out: Vec<usize> = self
            .pages
            .iter()
            .filter(|p| p.double_page)
            .map(|p| p.image)
            .collect();
        out.sort_unstable();
        out.dedup();
        out
    }

    /// Returns `(page_index, title)` table-of-contents entries defined via `<Page Bookmark="..."/>`.
    pub fn toc_bookmarks(&self) -> Vec<(usize, String)> {
        let mut out: Vec<(usize, String)> = self
            .pages
            .iter()
            .filter_map(|p| {
                let label = p.bookmark.as_deref()?.trim();
                if label.is_empty() {
                    None
                } else {
                    Some((p.image, label.to_string()))
                }
            })
            .collect();
        out.sort_by_key(|(idx, _)| *idx);
        out
    }
}

/// Reads and parses `ComicInfo.xml` from a local directory, CBZ/ZIP archive, or CBT/TAR archive.
/// Returns `None` gracefully when absent or unreadable.
pub fn read_comic_info(path: &Path) -> Option<ComicInfo> {
    if path.is_dir() {
        let xml = read_comic_info_from_dir(path)?;
        return parse_comic_info_xml(&xml).ok();
    }
    if !path.is_file() {
        return None;
    }

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    let xml = match ext.as_str() {
        "cbz" | "zip" => read_comic_info_from_zip(path),
        "cbt" | "tar" => read_comic_info_from_tar(path),
        _ => read_comic_info_from_zip(path).or_else(|| read_comic_info_from_tar(path)),
    }?;
    parse_comic_info_xml(&xml).ok()
}

fn is_comicinfo_filename(name: &str) -> bool {
    let normalized = name.replace('\\', "/");
    let trimmed = normalized.trim_start_matches("./").trim_start_matches('/');
    let parts: Vec<&str> = trimmed.split('/').filter(|s| !s.is_empty()).collect();
    if parts.is_empty() || parts.len() > 2 {
        return false;
    }
    parts
        .last()
        .map(|base| base.eq_ignore_ascii_case("comicinfo.xml"))
        .unwrap_or(false)
}

fn read_comic_info_from_dir(dir: &Path) -> Option<String> {
    let entries = std::fs::read_dir(dir).ok()?;
    let mut subdirs = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_file() {
            if p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.eq_ignore_ascii_case("comicinfo.xml"))
                .unwrap_or(false)
            {
                return read_limited_string(File::open(&p).ok()?);
            }
        } else if p.is_dir() {
            subdirs.push(p);
        }
    }
    for sub in subdirs {
        if let Ok(sub_entries) = std::fs::read_dir(sub) {
            for entry in sub_entries.flatten() {
                let p = entry.path();
                if p.is_file()
                    && p.file_name()
                        .and_then(|n| n.to_str())
                        .map(|n| n.eq_ignore_ascii_case("comicinfo.xml"))
                        .unwrap_or(false)
                {
                    return read_limited_string(File::open(&p).ok()?);
                }
            }
        }
    }
    None
}

fn read_comic_info_from_zip(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut archive = ZipArchive::new(file).ok()?;
    let mut candidate: Option<usize> = None;
    for idx in 0..archive.len() {
        let entry = archive.by_index(idx).ok()?;
        if entry.is_dir() {
            continue;
        }
        if is_comicinfo_filename(entry.name()) {
            // Prefer root-level ComicInfo.xml over nested one.
            let is_root = !entry.name().trim_start_matches("./").contains('/');
            candidate = Some(idx);
            if is_root {
                break;
            }
        }
    }
    let idx = candidate?;
    let entry = archive.by_index(idx).ok()?;
    if entry.size() > MAX_COMICINFO_BYTES {
        return None;
    }
    read_limited_string(entry)
}

fn read_comic_info_from_tar(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut archive = tar::Archive::new(file);
    let entries = archive.entries().ok()?;
    for entry_res in entries {
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };
        let name = entry
            .path()
            .ok()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        if is_comicinfo_filename(&name) && entry.size() <= MAX_COMICINFO_BYTES {
            return read_limited_string(entry);
        }
    }
    None
}

fn read_limited_string<R: Read>(reader: R) -> Option<String> {
    let mut buf = Vec::new();
    let mut limited = reader.take(MAX_COMICINFO_BYTES + 1);
    limited.read_to_end(&mut buf).ok()?;
    if buf.len() as u64 > MAX_COMICINFO_BYTES {
        return None;
    }
    Some(String::from_utf8_lossy(&buf).into_owned())
}

/// Parses a `ComicInfo.xml` document string into [`ComicInfo`].
pub fn parse_comic_info_xml(xml: &str) -> Result<ComicInfo> {
    let stripped = strip_xml_comments_and_bom(xml);
    let mut info = ComicInfo::default();

    info.title = extract_tag_text(&stripped, "Title");
    info.series = extract_tag_text(&stripped, "Series");
    info.localized_series = extract_tag_text(&stripped, "LocalizedSeries");
    info.number = extract_tag_text(&stripped, "Number");
    info.volume = extract_tag_text(&stripped, "Volume").and_then(|s| s.parse::<i32>().ok());
    info.count = extract_tag_text(&stripped, "Count").and_then(|s| s.parse::<i32>().ok());
    info.year = extract_tag_text(&stripped, "Year").and_then(|s| s.parse::<i32>().ok());
    info.month = extract_tag_text(&stripped, "Month").and_then(|s| s.parse::<i32>().ok());
    info.day = extract_tag_text(&stripped, "Day").and_then(|s| s.parse::<i32>().ok());
    info.summary = extract_tag_text(&stripped, "Summary");
    info.notes = extract_tag_text(&stripped, "Notes");
    info.writer = extract_tag_text(&stripped, "Writer");
    info.penciller = extract_tag_text(&stripped, "Penciller");
    info.inker = extract_tag_text(&stripped, "Inker");
    info.colorist = extract_tag_text(&stripped, "Colorist");
    info.translator = extract_tag_text(&stripped, "Translator");
    info.publisher = extract_tag_text(&stripped, "Publisher");
    info.genre = split_csv(extract_tag_text(&stripped, "Genre").as_deref());
    info.tags = split_csv(extract_tag_text(&stripped, "Tags").as_deref());
    info.characters = split_csv(extract_tag_text(&stripped, "Characters").as_deref());
    info.language_iso = extract_tag_text(&stripped, "LanguageISO");
    info.age_rating = extract_tag_text(&stripped, "AgeRating");
    info.manga = extract_tag_text(&stripped, "Manga");
    info.format = extract_tag_text(&stripped, "Format");
    info.series_group = extract_tag_text(&stripped, "SeriesGroup");
    info.story_arc = extract_tag_text(&stripped, "StoryArc");
    info.story_arc_number = extract_tag_text(&stripped, "StoryArcNumber");
    info.web = extract_tag_text(&stripped, "Web");
    info.pages = parse_pages_block(&stripped);

    Ok(info)
}

fn strip_xml_comments_and_bom(input: &str) -> String {
    let s = input.strip_prefix('\u{feff}').unwrap_or(input);
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        if let Some(end) = rest[start + 4..].find("-->") {
            rest = &rest[start + 4 + end + 3..];
        } else {
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    out
}

fn extract_tag_text(xml: &str, tag: &str) -> Option<String> {
    let bytes = xml.as_bytes();
    let tag_lower = tag.to_ascii_lowercase();
    let mut pos = 0;

    while pos < bytes.len() {
        let rel = xml[pos..].find('<')?;
        let lt = pos + rel;
        let after = &xml[lt + 1..];
        // Skip closing, declaration, CDATA
        if after.starts_with('/') || after.starts_with('?') || after.starts_with('!') {
            let gt = xml[lt + 1..].find('>')?;
            pos = lt + 1 + gt + 1;
            continue;
        }
        let gt_rel = xml[lt + 1..].find('>')?;
        let open_inner = &xml[lt + 1..lt + 1 + gt_rel];
        let trimmed_open = open_inner.trim();
        let self_closing = trimmed_open.ends_with('/');
        let name_end = trimmed_open
            .find(|c: char| c.is_ascii_whitespace() || c == '/')
            .unwrap_or(trimmed_open.len());
        let found_name = &trimmed_open[..name_end];
        let content_start = lt + 1 + gt_rel + 1;

        if found_name.eq_ignore_ascii_case(&tag_lower) {
            if self_closing {
                return None;
            }
            // Locate matching closing tag (case-insensitive)
            if let Some(close_pos) = find_closing_tag(&xml[content_start..], &tag_lower) {
                let raw = &xml[content_start..content_start + close_pos];
                let decoded = decode_xml_text(raw).trim().to_string();
                if decoded.is_empty() {
                    return None;
                }
                return Some(decoded);
            }
            return None;
        }
        pos = content_start;
    }
    None
}

fn find_closing_tag(haystack: &str, tag_lower: &str) -> Option<usize> {
    let mut offset = 0;
    while let Some(rel) = haystack[offset..].find("</") {
        let pos = offset + rel;
        let after = &haystack[pos + 2..];
        let gt = after.find('>')?;
        let name = after[..gt].trim();
        if name.eq_ignore_ascii_case(tag_lower) {
            return Some(pos);
        }
        offset = pos + 2 + gt + 1;
    }
    None
}

fn parse_pages_block(xml: &str) -> Vec<ComicPageInfo> {
    let Some(pages_inner) = extract_raw_block(xml, "pages") else {
        return Vec::new();
    };
    let mut pages = Vec::new();
    let mut pos = 0;
    while let Some(rel) = pages_inner[pos..].find('<') {
        let lt = pos + rel;
        let rest = &pages_inner[lt + 1..];
        let Some(gt_rel) = rest.find('>') else {
            break;
        };
        let inner = rest[..gt_rel].trim();
        pos = lt + 1 + gt_rel + 1;

        if inner.starts_with('/') || inner.starts_with('!') || inner.starts_with('?') {
            continue;
        }
        let name_end = inner
            .find(|c: char| c.is_ascii_whitespace() || c == '/')
            .unwrap_or(inner.len());
        if !inner[..name_end].eq_ignore_ascii_case("page") {
            continue;
        }
        let attr_str = inner[name_end..].trim_end_matches('/').trim();
        let attrs = parse_xml_attributes(attr_str);
        let Some(image_idx) = get_attr(&attrs, "image").and_then(|s| s.parse::<usize>().ok()) else {
            continue;
        };
        let page_type = get_attr(&attrs, "type")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let double_page = get_attr(&attrs, "doublepage")
            .map(|s| s.eq_ignore_ascii_case("true") || s == "1")
            .unwrap_or(false);
        let image_width = get_attr(&attrs, "imagewidth").and_then(|s| s.parse::<u32>().ok());
        let image_height = get_attr(&attrs, "imageheight").and_then(|s| s.parse::<u32>().ok());
        let bookmark = get_attr(&attrs, "bookmark")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        pages.push(ComicPageInfo {
            image: image_idx,
            page_type,
            double_page,
            image_width,
            image_height,
            bookmark,
        });
    }
    pages.sort_by_key(|p| p.image);
    pages
}

fn extract_raw_block<'a>(xml: &'a str, tag_lower: &str) -> Option<&'a str> {
    let mut pos = 0;
    while let Some(rel) = xml[pos..].find('<') {
        let lt = pos + rel;
        let rest = &xml[lt + 1..];
        let gt_rel = rest.find('>')?;
        let inner = rest[..gt_rel].trim();
        let content_start = lt + 1 + gt_rel + 1;
        if !inner.starts_with('/') && !inner.starts_with('!') && !inner.starts_with('?') {
            let self_closing = inner.ends_with('/');
            let name_end = inner
                .find(|c: char| c.is_ascii_whitespace() || c == '/')
                .unwrap_or(inner.len());
            if inner[..name_end].eq_ignore_ascii_case(tag_lower) {
                if self_closing {
                    return None;
                }
                let close_pos = find_closing_tag(&xml[content_start..], tag_lower)?;
                return Some(&xml[content_start..content_start + close_pos]);
            }
        }
        pos = content_start;
    }
    None
}

fn parse_xml_attributes(input: &str) -> Vec<(String, String)> {
    let mut attrs = Vec::new();
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let key_start = i;
        while i < bytes.len() && bytes[i] != b'=' && !bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let key = input[key_start..i].trim().to_ascii_lowercase();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1; // skip '='
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let quote = bytes[i];
        let val = if quote == b'"' || quote == b'\'' {
            i += 1;
            let val_start = i;
            while i < bytes.len() && bytes[i] != quote {
                i += 1;
            }
            let slice = &input[val_start..i];
            if i < bytes.len() {
                i += 1;
            }
            decode_xml_entities(slice)
        } else {
            let val_start = i;
            while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            decode_xml_entities(&input[val_start..i])
        };
        if !key.is_empty() {
            attrs.push((key, val));
        }
    }
    attrs
}

fn get_attr<'a>(attrs: &'a [(String, String)], name: &str) -> Option<&'a str> {
    attrs
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

fn decode_xml_text(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(inner) = trimmed
        .strip_prefix("<![CDATA[")
        .and_then(|s| s.strip_suffix("]]>"))
    {
        return inner.to_string();
    }
    decode_xml_entities(trimmed)
}

fn decode_xml_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        if let Some(semi) = after.find(';') {
            let entity = &after[..semi];
            let decoded = match entity {
                "amp" => Some("&".to_string()),
                "lt" => Some("<".to_string()),
                "gt" => Some(">".to_string()),
                "quot" => Some("\"".to_string()),
                "apos" => Some("'".to_string()),
                s if s.starts_with("#x") || s.starts_with("#X") => u32::from_str_radix(&s[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
                    .map(|c| c.to_string()),
                s if s.starts_with('#') => s[1..]
                    .parse::<u32>()
                    .ok()
                    .and_then(char::from_u32)
                    .map(|c| c.to_string()),
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push_str(&ch);
                rest = &after[semi + 1..];
                continue;
            }
        }
        out.push('&');
        rest = after;
    }
    out.push_str(rest);
    out
}

fn split_csv(raw: Option<&str>) -> Vec<String> {
    let Some(s) = raw else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for part in s.split([',', '，', ';']) {
        let t = part.trim();
        if !t.is_empty() && !out.iter().any(|existing: &String| existing.eq_ignore_ascii_case(t)) {
            out.push(t.to_string());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn parses_full_comicinfo_xml_with_entities_cdata_and_pages() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
        <!-- generated by Komga -->
        <ComicInfo xmlns:xsd="http://www.w3.org/2001/XMLSchema">
          <Title>葬送的芙莉莲 Vol.01</Title>
          <Series>Sousou no Frieren</Series>
          <LocalizedSeries>葬送的芙莉莲</LocalizedSeries>
          <Number>1</Number>
          <Volume>1</Volume>
          <Count>13</Count>
          <Year>2020</Year>
          <Writer>山田钟人</Writer>
          <Penciller>阿部司</Penciller>
          <Summary><![CDATA[勇者辛美尔去世后 & 芙莉莲踏上了解人类之旅。]]></Summary>
          <Genre>Fantasy, Adventure, Drama</Genre>
          <Tags>Elf, Slice of Life, Fantasy</Tags>
          <Characters>Frieren, Fern, Stark</Characters>
          <LanguageISO>ja</LanguageISO>
          <Manga>YesAndRightToLeft</Manga>
          <Format>Tankobon</Format>
          <SeriesGroup>Frieren Universe</SeriesGroup>
          <Notes>Scan &amp; cleaned &lt;HQ&gt;</Notes>
          <Pages>
            <Page Image="0" Type="FrontCover" ImageWidth="1200" ImageHeight="1700" />
            <Page Image="2" Type="Story" Bookmark="第 1 话 冒险的终点" />
            <Page Image="8" Type="Story" DoublePage="true" ImageWidth="2400" ImageHeight="1700" />
            <Page Image="18" Type="Story" Bookmark="第 2 话 没必要说谎" />
          </Pages>
        </ComicInfo>"#;

        let info = parse_comic_info_xml(xml).expect("parse ComicInfo.xml");
        assert_eq!(info.title.as_deref(), Some("葬送的芙莉莲 Vol.01"));
        assert_eq!(info.localized_series.as_deref(), Some("葬送的芙莉莲"));
        assert_eq!(info.volume, Some(1));
        assert_eq!(info.year, Some(2020));
        assert_eq!(info.writer.as_deref(), Some("山田钟人"));
        assert_eq!(info.notes.as_deref(), Some("Scan & cleaned <HQ>"));
        assert!(info.summary.as_deref().unwrap().contains("勇者辛美尔"));
        assert_eq!(info.inferred_direction(), Some("rtl"));
        assert!(!info.is_oneshot());
        assert_eq!(info.front_cover_index(), Some(0));
        assert_eq!(info.double_page_indices(), vec![8]);
        assert_eq!(
            info.toc_bookmarks(),
            vec![
                (2, "第 1 话 冒险的终点".to_string()),
                (18, "第 2 话 没必要说谎".to_string())
            ]
        );
    }

    #[test]
    fn infers_webtoon_and_oneshot_flags() {
        let xml = r#"<ComicInfo><Format>One-Shot</Format><Tags>Webtoon, Action</Tags></ComicInfo>"#;
        let info = parse_comic_info_xml(xml).unwrap();
        assert!(info.is_oneshot());
        assert_eq!(info.inferred_direction(), Some("webtoon"));
    }

    #[test]
    fn reads_comicinfo_from_real_cbz_archive() {
        let dir = tempfile::tempdir().unwrap();
        let cbz_path = dir.path().join("sample.cbz");
        let file = File::create(&cbz_path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        zip.start_file("ComicInfo.xml", opts).unwrap();
        zip.write_all(
            br#"<ComicInfo><Title>Test CBZ</Title><Manga>YesAndRightToLeft</Manga><Pages><Page Image="1" DoublePage="true"/></Pages></ComicInfo>"#,
        )
        .unwrap();
        zip.finish().unwrap();

        let parsed = read_comic_info(&cbz_path).expect("should read ComicInfo from CBZ");
        assert_eq!(parsed.title.as_deref(), Some("Test CBZ"));
        assert_eq!(parsed.inferred_direction(), Some("rtl"));
        assert_eq!(parsed.double_page_indices(), vec![1]);
    }
}
