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

// Never pass a public profile through to the core. Rebuild only the fields
// needed for plain Shadowsocks AEAD and discard all routing and DNS policy.
fn public_server(ip: std::net::Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || a == 0
        || a >= 224
        || (a == 100 && (64..128).contains(&b))
        || (a == 198 && matches!(b, 18 | 19))
        || matches!(
            (a, b, c),
            (192, 0, 0) | (192, 0, 2) | (192, 88, 99) | (198, 51, 100) | (203, 0, 113)
        ))
}

pub fn inspect_free_nodes(input: &str) -> Result<serde_json::Value> {
    ensure!(input.len() <= 1024 * 1024, "Free node file too large");
    let doc: Value =
        serde_yaml_ng::from_str(input).map_err(|_| anyhow::anyhow!("Invalid node file"))?;
    let nodes = doc
        .get("proxies")
        .and_then(Value::as_sequence)
        .context("Missing proxies")?;
    ensure!(
        !nodes.is_empty() && nodes.len() <= 2000,
        "Invalid node count"
    );
    let mut accepted = Vec::new();
    let mut issues = Vec::new();
    let mut endpoints = std::collections::HashSet::new();
    for (i, n) in nodes.iter().enumerate() {
        let mut reject = |code| issues.push(serde_json::json!({"row":i+1,"code":code}));
        let cipher = n.get("cipher").and_then(Value::as_str).unwrap_or_default();
        if n.get("type").and_then(Value::as_str) != Some("ss")
            || !matches!(
                cipher,
                "aes-128-gcm" | "aes-192-gcm" | "aes-256-gcm" | "chacha20-ietf-poly1305"
            )
        {
            reject("R03");
            continue;
        }
        let ip = n
            .get("server")
            .and_then(Value::as_str)
            .and_then(|v| v.parse().ok())
            .filter(|v| public_server(*v));
        let port = n
            .get("port")
            .and_then(Value::as_u64)
            .filter(|p| (1..=65535).contains(p));
        let (Some(ip), Some(port)) = (ip, port) else {
            reject("R04");
            continue;
        };
        let Some(password) = n
            .get("password")
            .and_then(Value::as_str)
            .filter(|v| !v.trim().is_empty() && v.len() <= 512 && !v.chars().any(char::is_control))
        else {
            reject("R05");
            continue;
        };
        if n.as_mapping().unwrap().keys().any(|k| {
            !matches!(
                k.as_str(),
                Some(
                    "type"
                        | "server"
                        | "name"
                        | "password"
                        | "cipher"
                        | "port"
                        | "udp"
                        | "tfo"
                        | "ip-version"
                        | "fast-open"
                )
            )
        }) {
            reject("R06");
            continue;
        }
        if !endpoints.insert((ip, port)) {
            reject("R07");
            continue;
        }
        accepted.push(
            serde_json::json!({"name":format!("Free-{:04}",i+1),"type":"ss","cipher":cipher,
            "server":ip.to_string(),"port":port,"password":password,"udp":false}),
        );
    }
    Ok(
        serde_json::json!({"input":serde_json::to_string(&serde_json::json!({"proxies":accepted}))?,
        "count":accepted.len(),"issues":issues,"stripped":doc.as_mapping().unwrap().len()-1}),
    )
}

#[cfg(test)]
mod public_tests {
    use super::*;
    #[test]
    fn public_import_rebuilds_only_plain_nodes() -> Result<()> {
        let node = "type: ss, server: 8.8.8.8, port: 443, password: abc, cipher: aes-256-gcm";
        let raw = format!(
            "dns: {{enable: true}}\nrules: [MATCH,DIRECT]\nproxies:\n - {{name: DIRECT, {node}}}\n - {{{node}, plugin: test}}\n - {{{node}}}\n - {{type: http}}\n - {{{}}}\n - {{{}}}",
            node.replace("8.8.8.8", "127.0.0.1"),
            node.replace("abc", "''")
        );
        let report = inspect_free_nodes(&raw)?;
        assert_eq!(report["count"], 1);
        assert_eq!(report["stripped"], 2);
        let codes: Vec<_> = report["issues"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["code"].as_str().unwrap())
            .collect();
        assert_eq!(codes, ["R06", "R07", "R03", "R04", "R05"]);
        let clean = local_profile(report["input"].as_str().unwrap().into())?;
        assert!(!clean.contains("DIRECT") && !clean.contains("dns") && clean.contains("Free-0001"));
        for ip in [
            "10.0.0.1",
            "100.64.1.1",
            "169.254.169.254",
            "127.0.0.1",
            "198.18.0.1",
            "224.0.0.1",
            "255.255.255.255",
        ] {
            assert!(!public_server(ip.parse()?));
        }
        assert!(inspect_free_nodes("proxies: [null, 3]")?["count"] == 0);
        assert!(inspect_free_nodes("proxies: []").is_err());
        Ok(())
    }
}

// Optional local snapshot, never fetched by Silkite or bundled with releases.
pub fn free_catalog() -> Result<serde_json::Value> {
    use std::io::Read;
    let path = crate::utils::dirs::app_home_dir()?.join("silkite-free-catalog.json");
    let mut data = String::new();
    match std::fs::File::open(path) {
        Ok(file) => file.take(1024 * 1024 + 1).read_to_string(&mut data)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(serde_json::Value::Null),
        Err(e) => return Err(e.into()),
    };
    inspect_free_nodes(&data)
}
