use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_yaml_ng::{Mapping, Value};
use std::collections::HashSet;

#[derive(Deserialize)]
struct RuleSet {
    profile: String,
    id: String,
    target: String,
    enabled: bool,
    behavior: String,
    format: String,
    source: String,
}

pub fn render_net_rules(
    config: &mut Mapping,
    current: Option<&str>,
    data: &serde_json::Value,
) -> Result<()> {
    let Some(current) = current else {
        return Ok(());
    };
    let sets: Vec<RuleSet> = serde_json::from_value(data.clone())?;
    let mut providers = Mapping::new();
    let mut rules = Vec::new();
    let mut urls = HashSet::new();
    for set in sets.iter().filter(|s| s.enabled && s.profile == current) {
        ensure!(
            !set.id.is_empty()
                && set.id.len() <= 64
                && set
                    .id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-'),
            "Invalid rule set ID"
        );
        ensure!(
            matches!(set.behavior.as_str(), "classical" | "domain" | "ipcidr"),
            "Invalid rule behavior"
        );
        ensure!(
            !set.target.contains([',', '\n', '\r']),
            "Invalid rule target"
        );
        // A subscription refresh may remove a group. Keep the original routes usable.
        if !matches!(set.target.as_str(), "DIRECT" | "REJECT")
            && !config
                .get("proxy-groups")
                .and_then(Value::as_sequence)
                .is_some_and(|groups| {
                    groups
                        .iter()
                        .any(|g| g.get("name").and_then(Value::as_str) == Some(set.target.as_str()))
                })
        {
            continue;
        }
        let key = format!("silkite-{}", set.id);
        ensure!(
            !providers.contains_key(&key)
                && !config
                    .get("rule-providers")
                    .is_some_and(|p| p.get(&key).is_some()),
            "Duplicate rule set ID"
        );
        let mut provider = Mapping::new();
        provider.insert("behavior".into(), set.behavior.clone().into());
        ensure!(
            !set.source.trim().is_empty() && set.source.len() <= 1048576,
            "Invalid rule source"
        );
        if set.format == "inline" {
            let payload = if set.source.trim_start().starts_with("payload:") {
                #[derive(Deserialize)]
                struct List {
                    payload: Vec<String>,
                }
                serde_yaml_ng::from_str::<List>(&set.source)?.payload
            } else {
                set.source
                    .lines()
                    .map(str::trim)
                    .filter(|line| !line.is_empty() && !line.starts_with('#'))
                    .map(str::to_owned)
                    .collect()
            };
            ensure!(!payload.is_empty(), "Empty rule set");
            provider.insert("type".into(), "inline".into());
            provider.insert("payload".into(), serde_yaml_ng::to_value(payload)?);
        } else {
            ensure!(
                matches!(set.format.as_str(), "yaml" | "text" | "mrs")
                    && !(set.format == "mrs" && set.behavior == "classical"),
                "Invalid rule format"
            );
            let url = tauri::Url::parse(&set.source)?;
            ensure!(
                url.scheme() == "https"
                    && url.has_host()
                    && url.username().is_empty()
                    && url.password().is_none(),
                "Invalid HTTPS URL"
            );
            ensure!(urls.insert(url), "Duplicate rule URL");
            provider.insert("type".into(), "http".into());
            provider.insert("url".into(), set.source.clone().into());
            provider.insert("format".into(), set.format.clone().into());
            provider.insert("interval".into(), 86400.into());
            provider.insert("size-limit".into(), 16777216.into());
        }
        rules.push(Value::String(format!("RULE-SET,{key},{}", set.target)));
        providers.insert(key.into(), Value::Mapping(provider));
    }
    if rules.is_empty() {
        return Ok(());
    }
    let entries = config
        .entry("rule-providers".into())
        .or_insert(Value::Mapping(Mapping::new()))
        .as_mapping_mut()
        .context("Invalid rule-providers")?;
    for (key, provider) in providers {
        entries.insert(key, provider);
    }
    config
        .entry("rules".into())
        .or_insert(Value::Sequence(vec![]))
        .as_sequence_mut()
        .context("Invalid rules")?
        .splice(0..0, rules);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn applies_only_enabled_sets_in_order_before_subscription_rules() {
        let mut config: Mapping = serde_yaml_ng::from_str(
            "rules: ['MATCH,DIRECT']\nrule-providers: {original: {}}\nproxy-groups: [{name: Test}]",
        )
        .unwrap();
        let make = |id: &str, profile: &str, target: &str, enabled: bool| json!({"id":id,"profile":profile,"enabled":enabled,"target":target,"format":"inline","behavior":"domain","source":"payload:\n  - example.org"});
        let data = json!([
            make("a", "p", "Test", true),
            make("b", "q", "DIRECT", true),
            make("c", "p", "REJECT", false),
            make("d", "p", "REJECT", true),
            make("e", "p", "missing", true)
        ]);
        render_net_rules(&mut config, Some("p"), &data).unwrap();
        assert_eq!(
            config["rules"],
            serde_yaml_ng::to_value([
                "RULE-SET,silkite-a,Test",
                "RULE-SET,silkite-d,REJECT",
                "MATCH,DIRECT"
            ])
            .unwrap()
        );
        assert_eq!(config["rule-providers"].as_mapping().unwrap().len(), 3);
        assert_eq!(
            config["rule-providers"]["silkite-a"]["payload"][0],
            "example.org"
        );
    }
}
