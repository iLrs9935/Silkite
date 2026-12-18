use anyhow::{Context, Result, ensure};
use serde_yaml_ng::Value;

pub fn local_profile(input: String) -> Result<String> {
    ensure!(input.len() <= 8 * 1024 * 1024, "配置超过 8 MiB");
    let mut doc: Value = serde_yaml_ng::from_str(&input)
        .map_err(|_| anyhow::anyhow!("无法读取 YAML / JSON 配置"))?;
    let map = doc.as_mapping().context("配置必须是 YAML 或 JSON 对象")?;
    if map.contains_key("proxy-providers")
        || map.contains_key("proxy-groups")
        || map.contains_key("rules")
    {
        return Ok(input);
    }
    // A bare list has no outbound rule. Leave existing routing configurations untouched.
    let nodes = doc["proxies"]
        .as_sequence()
        .filter(|v| !v.is_empty())
        .context("缺少节点或路由配置")?;
    let mut group = "Silkite".to_owned();
    let names = nodes
        .iter()
        .map(|n| n["name"].as_str().context("节点缺少名称"))
        .collect::<Result<Vec<_>>>()?;
    while names.contains(&group.as_str()) {
        group.push('_')
    }
    let groups = serde_json::json!([{"type":"select","name":group,"proxies":names}]);
    doc["proxy-groups"] = serde_yaml_ng::to_value(groups)?;
    doc["rules"] = Value::Sequence(vec![Value::String(format!("MATCH,{group}"))]);
    Ok(crate::config::mihomo_yaml::serialize_for_export(&doc)?)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn keeps_existing_policy() -> Result<()> {
        let text = "proxies: []\nproxy-groups: []\nrules: [MATCH,DIRECT]\n";
        assert_eq!(local_profile(text.into())?, text);
        let bare = local_profile("proxies: [{name: Silkite, type: direct}]".into())?;
        let doc: Value = serde_yaml_ng::from_str(&bare)?;
        assert_eq!(doc["rules"][0].as_str(), Some("MATCH,Silkite_"));
        assert!(local_profile("invalid".into()).is_err());
        Ok(())
    }
}
