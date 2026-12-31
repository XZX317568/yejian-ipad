//! Suwayomi-Server v2.4.2373: GraphQL FilterChangeInput <-> the stateless
//! REST quick-search format. Never mutate a server's shared filter cache.
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};

pub(super) fn filter_query() -> String {
    // A GraphQL field's response type must agree across fragments. "default"
    // is an Int, String, Boolean, enum or object depending on the extension.
    let leaf = r#"__typename
        ... on TextFilter { name textDefault: default }
        ... on CheckBoxFilter { name checkDefault: default }
        ... on TriStateFilter { name triDefault: default }
        ... on SelectFilter { name values selectDefault: default }
        ... on SortFilter { name values sortDefault: default { index ascending } }
        ... on HeaderFilter { name }"#;
    let mut fields = leaf.to_owned();
    for _ in 0..3 {
        fields = format!("{leaf} ... on GroupFilter {{ name filters {{ {fields} }} }}");
    }
    format!(
        "query SourceFilters($id: LongString!) {{ source(id: $id) {{ id filters {{ {fields} }} }} }}"
    )
}

pub(super) fn rest_change(input: &Value) -> Result<Value> {
    let position = input["position"]
        .as_u64()
        .filter(|&i| i <= i32::MAX as u64)
        .ok_or_else(|| anyhow::anyhow!("无效的筛选位置"))?;
    let state = if let Some(child) = input.get("groupChange") {
        ensure!(
            child.get("groupChange").is_none() && child.get("sortState").is_none(),
            "旧版服务不支持多层分组或组内排序"
        );
        rest_change(child)?.to_string()
    } else if let Some(text) = input["textState"].as_str() {
        text.to_string()
    } else if let Some(index) = input["selectState"].as_u64() {
        index.to_string()
    } else if let Some(checked) = input["checkBoxState"].as_bool() {
        checked.to_string()
    } else if let Some(sort) = input.get("sortState") {
        ensure!(
            sort["index"].as_u64().is_some() && sort["ascending"].is_boolean(),
            "无效的排序选项"
        );
        sort.to_string()
    } else {
        match input["triState"].as_str() {
            Some("INCLUDE") => "1",
            Some("EXCLUDE") => "2",
            Some("IGNORE") => "0",
            _ => bail!("旧版服务不支持此筛选条件"),
        }
        .to_string()
    };
    Ok(json!({"position":position,"state":state}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rest_group_and_sort_use_string_states() -> Result<()> {
        let nested =
            rest_change(&json!({"position":4,"groupChange":{"position":1,"triState":"EXCLUDE"}}))?;
        let value: Value = serde_json::from_str(nested["state"].as_str().unwrap())?;
        assert_eq!(value, json!({"position":1,"state":"2"}));
        let sort = json!({"index":2,"ascending":false});
        let row = rest_change(&json!({"position":6,"sortState":sort}))?;
        assert_eq!(
            serde_json::from_str::<Value>(row["state"].as_str().unwrap())?,
            sort
        );
        assert!(rest_change(&json!({"position":5,"otherState":"x"})).is_err());
        Ok(())
    }
}
