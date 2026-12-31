//! Lossless mobile controls alongside the legacy UnifiedFilterSpec projection.
//! A position addresses a filter on the wire, not a localized display label.
use crate::{Filter, FilterTypeConfig, FilterValue};
use serde_json::{Value, json};

pub(super) fn aidoku_controls(filters: &[Filter]) -> Vec<Value> {
    filters.iter().map(|f|{
        let name = f.title.as_deref().unwrap_or(&f.id);
        let value = crate::default_filter_values(std::slice::from_ref(f)).pop();
        let mut c=match (&f.config, value) {
            (FilterTypeConfig::Text{placeholder},_)=>json!({"kind":"text","placeholder":placeholder,"default":""}),
            (FilterTypeConfig::Check{name,can_exclude,..},Some(FilterValue::Check{value,..}))=>
                json!({"kind":"check","label":name,"exclude":can_exclude,"default":value}),
            (FilterTypeConfig::Sort{options,can_ascend,..},Some(FilterValue::Sort(v)))=>
                json!({"kind":"sort","options":options,"ascend":can_ascend,"default":{"index":v.index,"ascending":v.ascending}}),
            (FilterTypeConfig::Select(cfg),Some(FilterValue::Select{value,..}))=>
                json!({"kind":"select","options":cfg.options,"values":cfg.ids.as_ref().unwrap_or(&cfg.options),"default":value}),
            (FilterTypeConfig::MultiSelect(cfg),Some(FilterValue::MultiSelect{included,excluded,..}))=>
                json!({"kind":"multi","options":cfg.options,"values":cfg.ids.as_ref().unwrap_or(&cfg.options),
                    "exclude":cfg.can_exclude,"default":{"included":included,"excluded":excluded}}),
            (FilterTypeConfig::Range{min,max,decimal},_)=>json!({"kind":"range","min":min,"max":max,"decimal":decimal,
                "default":{"from":null,"to":null}}),
            (FilterTypeConfig::Note(text),_)=>json!({"kind":"note","text":text}),
            _=>unreachable!("default_filter_values follows FilterTypeConfig"),
        };
        c["id"]=json!(f.id);
        c["name"]=json!(name);
        c
    }).collect()
}

pub(super) fn suwayomi_controls(items: &[Value]) -> Vec<Value> {
    let mut controls = Vec::new();
    visit(items, &mut vec![], &mut vec![], &mut controls);
    controls
}

fn visit(items: &[Value], path: &mut Vec<usize>, groups: &mut Vec<String>, out: &mut Vec<Value>) {
    for (i, node) in items.iter().enumerate() {
        let kind = node
            .get("__typename")
            .or_else(|| node.get("type"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim_end_matches("Filter")
            .to_ascii_lowercase();
        let f = node.get("filter").unwrap_or(node);
        let name = f["name"].as_str().unwrap_or("").trim();
        let default = f
            .get("default")
            .or_else(|| f.get("state"))
            .unwrap_or(&Value::Null);
        let values = f
            .get("values")
            .or_else(|| f.get("displayValues"))
            .unwrap_or(&Value::Null);
        path.push(i);
        let control = match kind.as_str() {
            "text" => json!({"kind":"text","default":f.get("textDefault").unwrap_or(default)}),
            "select" => {
                json!({"kind":"select","default":f.get("selectDefault").unwrap_or(default),"options":values})
            }
            "checkbox" => {
                json!({"kind":"toggle","default":f.get("checkDefault").unwrap_or(default)})
            }
            "tristate" => {
                let state = match f.get("triDefault").unwrap_or(default) {
                    Value::String(s) if s == "EXCLUDE" || s == "2" => 2,
                    Value::String(s) if s == "INCLUDE" || s == "1" => 1,
                    s => s.as_u64().filter(|n| *n <= 2).unwrap_or(0),
                };
                json!({"kind":"check","default":state,"exclude":true})
            }
            "sort" => {
                json!({"kind":"sort","ascend":true,"default":f.get("sortDefault").unwrap_or(default),"options":values})
            }
            "group" => {
                if path.len() <= 3
                    && let Some(items) = f
                        .get("filters")
                        .or_else(|| f.get("state"))
                        .and_then(Value::as_array)
                {
                    groups.push(name.to_owned());
                    visit(items, path, groups, out);
                    groups.pop();
                }
                Value::Null
            }
            "header" if !name.is_empty() => json!({"kind":"note","text":name}),
            _ => Value::Null,
        };
        if !control.is_null() {
            let mut row = control;
            row["name"] = json!(name);
            row["path"] = json!(path);
            row["group"] = json!(groups.join(" · "));
            out.push(row);
        }
        path.pop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn static_filters_use_wire_ids_and_resolved_defaults() {
        let list =
            crate::parse_filters_json(include_str!("../../tests/fixtures/browser/filters.json"))
                .unwrap();
        let c = aidoku_controls(&list);
        assert_eq!(c[0]["default"], "");
        assert_eq!(c[0]["placeholder"], "作品名");
        assert_eq!(c[2]["default"], 2);
        assert_eq!(c[3]["values"][1], "adv");
        assert_eq!(c[4]["default"]["included"][0], "hot");
        assert_eq!(c[5]["kind"], "note");
        assert_eq!(c[6]["min"], 1980.0);
    }
    #[test]
    fn positions_are_not_compacted_and_defaults_are_typed() {
        let items = json!([{"__typename":"SeparatorFilter"},{"__typename":"GroupFilter","name":"类型","filters":[
          {"__typename":"SeparatorFilter"},{"__typename":"TriStateFilter","name":"动作","triDefault":"EXCLUDE"},
          {"__typename":"SelectFilter","name":"地区","values":["全","中"],"selectDefault":1}]}]);
        let c = suwayomi_controls(items.as_array().unwrap());
        assert_eq!(c[0]["path"], json!([1, 1]));
        assert_eq!(c[0]["default"], 2);
        assert_eq!(c[1]["path"], json!([1, 2]));
        assert_eq!(c[1]["default"], 1);
    }
}
