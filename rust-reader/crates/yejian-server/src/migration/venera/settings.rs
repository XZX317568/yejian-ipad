//! Venera-Next v1.20.0: foundation/appdata.dart, reader_settings.dart,
//! features/reader/reader_mode_labels.dart and comic_source/source_repositories.dart.
//! Only decode named fields. No settings payload is staged or written to disk.
use super::{Library, archive, metadata};
use serde::{
    Deserialize, Deserializer,
    de::{IgnoredAny, MapAccess, Visitor},
};
use std::{collections::BTreeMap, fmt, marker::PhantomData};

#[derive(Deserialize)]
pub(super) struct AppData {
    settings: Settings,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Settings {
    #[serde(deserialize_with = "records")]
    comic_specific_settings: BTreeMap<String, Comic>,
    #[serde(deserialize_with = "records")]
    comic_source_origins: BTreeMap<String, IgnoredAny>,
    comic_source_repositories: Vec<Repo>,
    comic_source_list_url: Option<String>,
    comic_source_repositories_migrated: bool,
    reader_mode: Option<String>,
    auto_reader_mode: bool,
}

#[derive(Deserialize)]
struct Repo {
    #[serde(rename = "id")]
    _id: String,
    #[serde(rename = "name")]
    _name: String,
    url: String,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Comic {
    enabled: bool,
    reader_mode: Option<String>,
    // An explicit default/null override suppresses even an enabled legacy mode.
    #[serde(deserialize_with = "override_mode")]
    reader_mode_override: Option<String>,
}

fn override_mode<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Ok(Some(Option::<String>::deserialize(d)?.unwrap_or_default()))
}

// Reject duplicate scopes instead of letting JSON field order choose a winner.
fn records<'de, D, V>(d: D) -> Result<BTreeMap<String, V>, D::Error>
where
    D: Deserializer<'de>,
    V: Deserialize<'de>,
{
    struct Records<V>(PhantomData<V>);
    impl<'de, V: Deserialize<'de>> Visitor<'de> for Records<V> {
        type Value = BTreeMap<String, V>;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("unique Venera scopes")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut out = BTreeMap::new();
            while let Some((key, value)) = map.next_entry::<String, V>()? {
                if out.len() >= 50_000 || out.insert(key, value).is_some() {
                    return Err(serde::de::Error::custom("invalid Venera scopes"));
                }
            }
            Ok(out)
        }
    }
    d.deserialize_map(Records(PhantomData))
}

fn mode(raw: Option<&str>) -> &'static str {
    match raw.unwrap_or_default() {
        "galleryRightToLeft" | "continuousRightToLeft" => "rtl",
        "galleryLeftToRight" | "continuousLeftToRight" => "ltr",
        "galleryTopToBottom" | "continuousTopToBottom" | "waterfallTopToBottom" => "vertical",
        _ => "",
    }
}

impl Comic {
    fn viewer(&self) -> &'static str {
        let legacy = if self.enabled {
            mode(self.reader_mode.as_deref())
        } else {
            ""
        };
        match self.reader_mode_override.as_deref() {
            None => legacy,
            Some(raw) => {
                let current = mode(Some(raw));
                if !legacy.is_empty() && current != legacy {
                    ""
                } else {
                    current
                }
            }
        }
    }
}

impl AppData {
    pub(super) fn collect(&self, library: &mut Library, hints: &mut metadata::Hints) {
        let settings = &self.settings;
        for key in settings.comic_source_origins.keys() {
            archive::add_source(&mut library.sources, key);
        }
        for scope in settings.comic_specific_settings.keys() {
            if let Some((_, key)) = scope.rsplit_once('@') {
                archive::add_source(&mut library.sources, key);
            }
        }
        if !settings.auto_reader_mode {
            hints.viewer = mode(settings.reader_mode.as_deref());
        }
        for repo in &settings.comic_source_repositories {
            hints.add_repo(&repo.url);
        }
        if settings.comic_source_repositories.is_empty()
            && !settings.comic_source_repositories_migrated
        {
            if let Some(url) = &settings.comic_source_list_url {
                hints.add_repo(url);
            }
        }
    }

    pub(super) fn apply(&self, library: &mut Library) {
        for ((_, id), entry) in &mut library.entries {
            // Only matched source names or the reserved local type. Never use
            // a redacted locator to join potentially distinct scoped settings.
            if !entry.source.starts_with("Venera/") {
                let scope = format!("{id}@{}", entry.source);
                if let Some(comic) = self.settings.comic_specific_settings.get(&scope) {
                    entry.viewer = comic.viewer().into();
                }
            }
        }
    }
}
