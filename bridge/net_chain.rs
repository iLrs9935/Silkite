use anyhow::{Context, Result, ensure};
use serde_yaml_ng::{Mapping, Value};

use crate::config::{Config, IProfiles};
use crate::utils::{dirs, help};
use std::collections::HashSet;
use std::path::Component;

pub(super) async fn profile_nodes(profiles: &IProfiles, uid: &str) -> Result<Mapping> {
    let item = profiles
        .items
        .iter()
        .flatten()
        .find(|p| {
            p.uid.as_deref() == Some(uid) && matches!(p.itype.as_deref(), Some("remote" | "local"))
        })
        .context("找不到链式代理来源订阅")?;
    let file = item.file.as_deref().context("订阅尚未下载")?;
    let mut parts = std::path::Path::new(file).components();
    ensure!(
        matches!(parts.next(), Some(Component::Normal(_))) && parts.next().is_none(),
        "订阅文件名无效"
    );
    let path = dirs::app_profiles_dir()?.join(file);
    help::read_mapping(&path)
        .await
        .map_err(|_| anyhow::anyhow!("读取订阅失败，请先刷新来源订阅"))
}

fn usable(node: &Value) -> bool {
    node.get("dialer-proxy").is_none()
        && node
            .get("server")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        && node
            .get("type")
            .and_then(Value::as_str)
            .is_some_and(|t| !matches!(t, "direct" | "reject" | "pass" | "dns"))
}

fn nodes(config: &Mapping) -> &[Value] {
    config
        .get("proxies")
        .and_then(Value::as_sequence)
        .map(Vec::as_slice)
        .unwrap_or_default()
}

fn names(config: &Mapping) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut repeated = HashSet::new();
    for name in nodes(config).iter().filter_map(|p| p.get("name")?.as_str()) {
        if !seen.insert(name) {
            repeated.insert(name);
        }
    }
    nodes(config)
        .iter()
        .filter(|p| usable(p))
        .filter_map(|p| p.get("name")?.as_str())
        .filter(|n| !n.is_empty() && !repeated.contains(n))
        .map(str::to_owned)
        .collect()
}

// Do not send source credentials or subscription contents to the webview.
pub async fn net_chain_nodes(profile: &str) -> Result<Vec<String>> {
    let profiles = Config::profiles().await.data_arc();
    if profiles.current.as_deref() == Some(profile) {
        let runtime = Config::runtime().await.data_arc();
        if let Some(config) = runtime.config.as_ref() {
            return Ok(names(config));
        }
    }
    Ok(names(&profile_nodes(&profiles, profile).await?))
}

fn resolve(config: &Mapping, name: &str) -> Result<Value> {
    let mut found = nodes(config)
        .iter()
        .filter(|p| p.get("name").and_then(Value::as_str) == Some(name));
    let node = found.next().context("来源订阅中找不到该节点，请重新选择")?;
    ensure!(
        found.next().is_none() && usable(node),
        "节点重复或已有前置代理"
    );
    Ok(node.clone())
}

fn inject(
    config: &mut Mapping,
    group: &str,
    tag: &str,
    mut entry: Value,
    mut exit: Value,
) -> Result<()> {
    ensure!(
        tag.starts_with("NS-")
            && tag.len() <= 48
            && tag.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'),
        "无效链路标识"
    );
    let first = format!("{tag}-in");
    let last = format!("{tag}-out");
    for node in nodes(config).iter().chain(
        config
            .get("proxy-groups")
            .and_then(Value::as_sequence)
            .into_iter()
            .flatten(),
    ) {
        if let Some(name) = node.get("name").and_then(Value::as_str) {
            ensure!(name != first && name != last, "链路名称冲突，请重试");
        }
    }
    entry["name"] = Value::String(first.clone());
    exit["name"] = Value::String(first.clone());
    ensure!(entry != exit, "入口和出口是同一个代理，请更换节点");
    exit["name"] = Value::String(last.clone());
    exit["dialer-proxy"] = Value::String(first);
    if !config.contains_key("proxies") {
        config.insert("proxies".into(), Value::Sequence(vec![]));
    }
    ensure!(
        config.get("proxies").is_some_and(Value::is_sequence),
        "代理列表格式错误"
    );
    let selector = config
        .get_mut("proxy-groups")
        .and_then(Value::as_sequence_mut)
        .into_iter()
        .flatten()
        .find(|g| g.get("name").and_then(Value::as_str) == Some(group));
    if let Some(selector) = selector {
        ensure!(
            selector.get("type").and_then(Value::as_str) == Some("select"),
            "请选择手动代理组"
        );
        if selector.get("proxies").is_none() {
            selector["proxies"] = Value::Sequence(vec![]);
        }
        selector["proxies"]
            .as_sequence_mut()
            .context("代理组格式错误")?
            .push(Value::String(last));
    } else {
        ensure!(group == "GLOBAL", "手动代理组已失效");
    }
    config
        .get_mut("proxies")
        .and_then(Value::as_sequence_mut)
        .context("缺少代理列表")?
        .extend([entry, exit]);
    Ok(())
}

pub async fn render_net_chain(
    config: &mut Mapping,
    profiles: &IProfiles,
    chain: &[String],
) -> Result<()> {
    let active = profiles.current.as_deref();
    if chain.len() <= 4 {
        return apply_net_chain(config, active, chain);
    }
    let [owner, group, entry, exit, entry_id, exit_id, tag, _] = chain else {
        anyhow::bail!("链式代理配置无效")
    };
    if active != Some(owner.as_str()) {
        return Ok(());
    }
    ensure!(entry_id != exit_id || entry != exit, "请使用两个不同的节点");
    let a = if entry_id == owner {
        None
    } else {
        Some(profile_nodes(profiles, entry_id).await?)
    };
    let b = if exit_id == owner || exit_id == entry_id {
        None
    } else {
        Some(profile_nodes(profiles, exit_id).await?)
    };
    let entry_node = resolve(a.as_ref().unwrap_or(config), entry)?;
    let exit_node = resolve(
        if exit_id == entry_id {
            a.as_ref().unwrap_or(config)
        } else {
            b.as_ref().unwrap_or(config)
        },
        exit,
    )?;
    inject(config, group, tag, entry_node, exit_node)
}

// Preserve existing 0.3.6 links until the user replaces them.
fn apply_net_chain(config: &mut Mapping, profile: Option<&str>, chain: &[String]) -> Result<()> {
    if chain.is_empty() {
        return Ok(());
    }
    let [owner, _, entry, exit] = chain else {
        anyhow::bail!("链式代理配置无效")
    };
    if profile != Some(owner.as_str()) {
        return Ok(());
    }
    ensure!(
        entry != exit && !entry.is_empty() && !exit.is_empty(),
        "请选择两个不同的节点"
    );
    let nodes = config
        .get_mut("proxies")
        .and_then(Value::as_sequence_mut)
        .context("此订阅没有可用的独立节点")?;
    let locate = |name: &str| -> Result<usize> {
        let mut matches = nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| n.get("name").and_then(Value::as_str) == Some(name));
        let (i, node) = matches.next().context("链式节点已失效，请重新选择")?;
        ensure!(matches.next().is_none(), "链式节点名称重复");
        ensure!(
            node.get("dialer-proxy").is_none(),
            "节点已有前置代理，请换一个节点"
        );
        ensure!(
            node.get("server").and_then(Value::as_str).is_some(),
            "请选择独立代理节点"
        );
        Ok(i)
    };
    locate(entry)?;
    let index = locate(exit)?;
    nodes[index]["dialer-proxy"] = Value::String(entry.to_owned());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn imports_only_the_selected_hops_without_overwriting_same_named_nodes() -> Result<()> {
        let a: Mapping = serde_yaml_ng::from_str(
            "proxies: [{name: JP, type: socks5, server: first, port: 1234}, {name: unused, type: socks5, server: unused}]",
        )?;
        let b: Mapping = serde_yaml_ng::from_str(
            "proxies: [{name: JP, type: socks5, server: last, port: 2345}]",
        )?;
        let mut rules: Mapping = serde_yaml_ng::from_str(
            "proxies: [{name: JP, server: original}]\nproxy-groups: [{name: G, type: select, proxies: [JP]}]\nrules: [MATCH]",
        )?;
        let before = rules.clone();
        assert!(
            inject(
                &mut rules,
                "G",
                "NS-test",
                resolve(&a, "JP")?,
                resolve(&a, "JP")?
            )
            .is_err()
        );
        assert!(resolve(&a, "missing").is_err());
        assert_eq!(before, rules);
        assert_eq!(names(&b), vec!["JP"]);
        inject(
            &mut rules,
            "G",
            "NS-test",
            resolve(&a, "JP")?,
            resolve(&b, "JP")?,
        )?;
        assert_eq!(nodes(&rules).len(), 3);
        assert_eq!(rules["proxies"][0], before["proxies"][0]);
        assert_eq!(rules["proxies"][1]["server"].as_str(), Some("first"));
        assert_eq!(rules["proxies"][2]["server"].as_str(), Some("last"));
        assert_eq!(
            rules["proxies"][2]["dialer-proxy"],
            rules["proxies"][1]["name"]
        );
        assert_eq!(
            rules["proxy-groups"][0]["proxies"][1],
            rules["proxies"][2]["name"]
        );
        assert_eq!(rules["rules"], before["rules"]);
        Ok(())
    }

    #[test]
    fn scoped_chain_preserves_other_links_and_rejects_conflicts() -> Result<()> {
        let mut cfg: Mapping = serde_yaml_ng::from_str(
            "proxies: [{name: A, server: a}, {name: B, server: b}, {name: C, server: c, dialer-proxy: A}]",
        )?;
        let chain = ["p", "G", "A", "B"].map(String::from);
        let original = cfg.clone();
        apply_net_chain(&mut cfg, Some("other"), &chain)?;
        assert_eq!(cfg, original);
        for pair in [["A", "A"], ["A", "C"], ["C", "B"], ["A", "D"]] {
            let bad = ["p", "G", pair[0], pair[1]].map(String::from);
            assert!(apply_net_chain(&mut cfg, Some("p"), &bad).is_err());
            assert_eq!(cfg, original);
        }
        apply_net_chain(&mut cfg, Some("p"), &chain)?;
        assert_eq!(cfg["proxies"][1]["dialer-proxy"].as_str(), Some("A"));
        assert_eq!(cfg["proxies"][2], original["proxies"][2]);
        Ok(())
    }
}
