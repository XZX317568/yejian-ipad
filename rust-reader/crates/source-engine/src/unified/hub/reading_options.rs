//! Only presentation options cross the mobile API. Never expose WASM runtime
//! state, login fields, network settings or extension-defined actions here.
use super::*;
use crate::settings::{SettingKind, SettingValue, source_settings};
use crate::wasm::host_defaults::{DefaultValue, LocalDefaults};

#[derive(Clone, Default, Debug, Serialize, Deserialize)]
pub(super) struct Preferences {
    revision: u64,
    values: BTreeMap<String, Value>,
}

#[derive(Debug, PartialEq)]
pub enum ReadingOptionsError {
    Missing,
    Invalid,
    Changed,
    Storage,
}

#[derive(Serialize)]
struct Field {
    key: String,
    title: &'static str,
    kind: &'static str,
    choices: Vec<String>,
    labels: Vec<String>,
    default: Value,
    value: Value,
}

impl Field {
    fn parse(&self, v: &Value) -> Option<DefaultValue> {
        match self.kind {
            "toggle" => v.as_bool().map(DefaultValue::Bool),
            "select" => v
                .as_str()
                .filter(|x| self.choices.iter().any(|s| s == x))
                .map(|x| DefaultValue::Str(x.to_string())),
            "languages" => {
                let items = v.as_array()?;
                if items.is_empty() || items.len() > self.choices.len() {
                    return None;
                }
                let selected: Vec<_> = self
                    .choices
                    .iter()
                    .filter(|v| items.iter().any(|item| item == *v))
                    .cloned()
                    .collect();
                (selected.len() == items.len()).then_some(DefaultValue::StrList(selected))
            }
            _ => None,
        }
    }
}

fn fields(installed: &InstalledSource, prefs: &Preferences) -> Vec<Field> {
    let mut fields = Vec::new();
    let manifest = &installed.manifest;
    let mut seen = std::collections::BTreeSet::new();
    for item in source_settings(manifest, installed.settings_json().as_deref()) {
        let key = item.key;
        if !seen.insert(key.clone()) {
            continue;
        }
        let toggle = match key.as_str() {
            "showLocked" => Some("显示锁定章节"),
            "optionalPages" => Some("显示附加页"),
            "canvasSeries" => Some("显示 Canvas 作品"),
            "split" => Some("拆分跨页"),
            _ => None,
        };
        let (title, kind, choices, labels, default) = match (item.kind, item.default) {
            (SettingKind::Toggle, Some(SettingValue::Bool(b))) if toggle.is_some() => {
                (toggle.unwrap(), "toggle", vec![], vec![], json!(b))
            }
            (SettingKind::MultiSelect { values, titles }, _)
                if key == "languages"
                    && values == manifest.languages
                    && values.len() > 1
                    && values.len() <= 128
                    && values.iter().all(|s| {
                        !s.is_empty()
                            && s.len() <= 32
                            && s.bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                    }) =>
            {
                (
                    "阅读语言",
                    "languages",
                    values,
                    titles,
                    json!(manifest.languages),
                )
            }
            (SettingKind::Select { values, titles }, Some(SettingValue::Str(d)))
                if key == "imgQuality"
                    && values.contains(&d)
                    && values.len() <= 32
                    && values
                        .iter()
                        .chain(&titles)
                        .all(|x| !x.trim().is_empty() && x.len() <= 96) =>
            {
                ("图片质量", "select", values, titles, json!(d))
            }
            _ => continue,
        };
        let mut field = Field {
            key,
            title,
            kind,
            choices,
            labels,
            default: default.clone(),
            value: default,
        };
        if field.parse(&field.default).is_none() {
            continue;
        }
        if let Some(saved) = prefs
            .values
            .get(&field.key)
            .filter(|v| field.parse(v).is_some())
        {
            field.value = saved.clone();
        }
        fields.push(field);
    }
    fields
}

pub(super) fn defaults(installed: &InstalledSource, prefs: &Preferences) -> LocalDefaults {
    fields(installed, prefs)
        .into_iter()
        .filter_map(|f| {
            let value = f.parse(&f.value)?;
            Some((f.key, value))
        })
        .collect()
}

impl UnifiedSourceHub {
    fn source_for_reading(&self, id: &str) -> Result<InstalledSource, ReadingOptionsError> {
        let raw = id
            .strip_prefix("aidoku:")
            .filter(|s| !s.is_empty())
            .ok_or(ReadingOptionsError::Missing)?;
        self.inner
            .aidoku_catalog
            .get(raw)
            .map_err(|_| ReadingOptionsError::Missing)
    }

    fn reading_view(&self, id: &str, source: &InstalledSource) -> Value {
        let prefs = self
            .inner
            .state
            .lock()
            .reading_options
            .get(id)
            .cloned()
            .unwrap_or_default();
        json!({"source_id":id,"version":source.manifest.version,"revision":prefs.revision,
            "fields":fields(source,&prefs)})
    }

    pub fn reading_options(&self, id: &str) -> Result<Value, ReadingOptionsError> {
        let _writer = self.inner.install_writer.lock();
        let source = self.source_for_reading(id)?;
        Ok(self.reading_view(id, &source))
    }

    pub fn save_reading_options(
        &self,
        id: &str,
        version: i64,
        revision: u64,
        values: BTreeMap<String, Value>,
    ) -> Result<Value, ReadingOptionsError> {
        use ReadingOptionsError::*;
        let _writer = self.inner.install_writer.lock();
        let source = self.source_for_reading(id)?;
        let old = self
            .inner
            .state
            .lock()
            .reading_options
            .get(id)
            .cloned()
            .unwrap_or_default();
        if version != source.manifest.version || old.revision != revision {
            return Err(Changed);
        }
        let schema = fields(&source, &old);
        if !values.is_empty()
            && (schema.len() != values.len()
                || schema
                    .iter()
                    .any(|f| values.get(&f.key).and_then(|v| f.parse(v)).is_none()))
        {
            return Err(Invalid);
        }
        let mut next = Preferences {
            revision: revision.checked_add(1).ok_or(Changed)?,
            ..Default::default()
        };
        for field in schema {
            if let Some(value) = values.get(&field.key).filter(|v| **v != field.default) {
                next.values.insert(field.key, value.clone());
            }
        }
        if old.values == next.values {
            return Ok(self.reading_view(id, &source));
        }
        // Publish to the in-memory hub only after the new file is in place.
        // Hold the state lock across this small write so other saves cannot
        // observe a preference change that later rolls back.
        {
            let _persist = self.inner.state_writer.lock();
            let mut state = self.inner.state.lock();
            let mut snapshot = state.clone();
            snapshot.reading_options.insert(id.to_string(), next);
            let path = &self.inner.state_path;
            let tmp = path.with_extension("json.tmp");
            let bytes = serde_json::to_vec_pretty(&snapshot).map_err(|_| Storage)?;
            std::fs::write(&tmp, bytes)
                .and_then(|()| std::fs::rename(&tmp, path))
                .map_err(|_| Storage)?;
            state.reading_options = snapshot.reading_options;
        }
        let previous = self.inner.aidoku_engines.lock().remove(&source.manifest.id);
        if let Some(engine) = previous {
            engine.close();
        }
        self.inner.probes.forget(id);
        Ok(self.reading_view(id, &source))
    }
}
