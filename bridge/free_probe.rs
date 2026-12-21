// Manual only. The probe core has no access to the active profile or browser.
// Each opaque local credential selects exactly one sanitized Shadowsocks node.
use crate::config::Config;
use anyhow::{Context, Result, ensure};
use futures::{StreamExt, stream};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    net::Ipv4Addr,
    path::PathBuf,
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    sync::{Mutex, watch},
    time::timeout,
};

const HOST: &str = "cp.cloudflare.com";
const LIMIT: usize = 8;
const DEADLINE: Duration = Duration::from_secs(3);
static RUNNING: Mutex<()> = Mutex::const_new(());
static STOP: std::sync::LazyLock<watch::Sender<()>> =
    std::sync::LazyLock::new(|| watch::channel(()).0);

pub fn stop() {
    STOP.send_replace(());
}

struct Workdir(PathBuf);
impl Workdir {
    fn create() -> Result<Self> {
        let path = std::env::temp_dir().join(format!("silkite-{}", nanoid::nanoid!()));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&path)?;
        Ok(Self(path))
    }
}
impl Drop for Workdir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn nodes(profile: &serde_yaml_ng::Mapping, skip: &[String]) -> Result<Vec<Value>> {
    let raw = profile
        .get("proxies")
        .and_then(|v| v.as_sequence())
        .context("Missing nodes")?;
    let report = super::inspect_free_nodes(&serde_json::to_string(&json!({"proxies":raw}))?)?;
    ensure!(report["count"] == raw.len(), "Invalid node set");
    let mut safe: Value = serde_json::from_str(report["input"].as_str().context("Missing data")?)?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (node, original) in safe["proxies"]
        .as_array_mut()
        .context("Missing nodes")?
        .drain(..)
        .zip(raw)
    {
        let name = original
            .get("name")
            .and_then(|n| n.as_str())
            .context("Missing name")?;
        ensure!(
            name.strip_prefix("Free-")
                .is_some_and(|s| s.len() == 4 && s.bytes().all(|b| b.is_ascii_digit()))
                && seen.insert(name)
        );
        if !skip.iter().any(|v| v == name) {
            let mut node = node;
            node["name"] = json!(name);
            out.push(node);
        }
    }
    Ok(out)
}

fn config(nodes: &[Value], port: u16, key: &str) -> Value {
    let mut auth = Vec::new();
    let mut rules = Vec::new();
    for (i, node) in nodes.iter().enumerate() {
        auth.push(format!("p{i}:{key}"));
        rules.push(format!(
            "AND,((IN-USER,p{i}),(DOMAIN,{HOST}),(DST-PORT,443)),{}",
            node["name"].as_str().unwrap_or("REJECT")
        ));
    }
    rules.push("MATCH,REJECT".into());
    json!({"port":port,"allow-lan":false,"bind-address":"127.0.0.1","mode":"rule",
        "authentication":auth,"proxies":nodes,"rules":rules,"log-level":"info",
        "dns":{"enable":false},"tun":{"enable":false}})
}

async fn check(port: u16, key: &str, i: usize, tls: rustls::ClientConfig) -> Result<Value> {
    let proxy =
        reqwest::Proxy::all(format!("http://127.0.0.1:{port}"))?.basic_auth(&format!("p{i}"), key);
    let client = reqwest::Client::builder()
        .no_proxy()
        .proxy(proxy)
        .tls_backend_preconfigured(tls)
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(DEADLINE)
        .build()?;
    let start = Instant::now();
    Ok(
        match client
            .get(format!("https://{HOST}/generate_204"))
            .send()
            .await
        {
            Ok(res) if res.status() == reqwest::StatusCode::NO_CONTENT => {
                json!({"status":204,"ms":start.elapsed().as_millis().max(1)})
            }
            Ok(res) => json!({"status":res.status().as_u16()}),
            Err(err) => json!({"timeout":err.is_timeout()}),
        },
    )
}

async fn probe(
    nodes: Vec<Value>,
    mut stop: watch::Receiver<()>,
    progress: impl Fn(usize, usize) -> Result<()>,
) -> Result<Value> {
    if nodes.is_empty() {
        return Ok(json!([]));
    }
    let tls = crate::utils::network::build_webpki_rooted_tls_config()?;
    let dir = Workdir::create()?;
    let key = nanoid::nanoid!(32);
    let reserved = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let port = reserved.local_addr()?.port();
    let path = dir.0.join("config.yaml");
    std::fs::write(&path, serde_json::to_vec(&config(&nodes, port, &key))?)?;
    let exe = tauri::utils::platform::current_exe()?
        .with_file_name(format!("verge-mihomo{}", std::env::consts::EXE_SUFFIX));
    let mut cmd = Command::new(exe);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    drop(reserved);
    let mut child = cmd
        .arg("-d")
        .arg(&dir.0)
        .arg("-f")
        .arg(&path)
        .current_dir(&dir.0)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let work = async {
        let mut output = BufReader::new(child.stdout.take().context("No output")?);
        // Never send a request to an unrelated process occupying the selected port.
        timeout(Duration::from_secs(4), async {
            let ready = format!("HTTP proxy listening at: 127.0.0.1:{port}");
            let mut line = String::new();
            loop {
                line.clear();
                ensure!(output.read_line(&mut line).await? > 0, "Core exited");
                if line.contains(&ready) {
                    break;
                }
            }
            Ok::<_, anyhow::Error>(())
        })
        .await??;
        // The listener announces its bind before the core finishes installing
        // its rules. Do not send the first batch during that startup window.
        tokio::time::sleep(Duration::from_millis(200)).await;
        std::fs::remove_file(&path)?;
        tokio::spawn(async move {
            let _ = tokio::io::copy(&mut output, &mut tokio::io::sink()).await;
        });
        let mut pending = stream::iter(0..nodes.len())
            .map(|i| {
                let request = check(port, &key, i, tls.clone());
                async move { (i, request.await) }
            })
            .buffer_unordered(LIMIT);
        let mut rows = Vec::new();
        progress(0, nodes.len())?;
        while let Some((i, res)) = pending.next().await {
            let mut row = res?;
            row["name"] = nodes[i]["name"].clone();
            rows.push(row);
            progress(rows.len(), nodes.len())?;
        }
        Ok::<_, anyhow::Error>(Value::Array(rows))
    };
    let result = tokio::select! {
        biased;
        _=stop.changed()=>Ok(Value::Null),
        res=work=>res,
    };
    let _ = child.kill().await;
    result
}

pub async fn run(
    profile: &str,
    skip: Vec<String>,
    on_event: tauri::ipc::Channel<Value>,
) -> Result<Value> {
    let _lock = RUNNING.try_lock()?;
    let stop = STOP.subscribe();
    let profiles = Config::profiles().await.data_arc();
    let item = profiles.get_item(profile)?;
    ensure!(
        item.itype.as_deref() == Some("local")
            && item
                .name
                .as_deref()
                .is_some_and(|n| n.starts_with("[Free] "))
    );
    let mapping = super::net_chain::profile_nodes(&profiles, profile).await?;
    probe(nodes(&mapping, &skip)?, stop, |done, total| {
        on_event.send(json!({"done":done,"total":total}))?;
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn isolates_nodes_and_never_falls_back() -> Result<()> {
        let raw: serde_yaml_ng::Mapping = serde_yaml_ng::from_str(
            "proxies:\n - {name: Free-0002, type: ss, server: 8.8.8.8, port: 443, cipher: aes-128-gcm, password: a}\n - {name: Free-0007, type: ss, server: 8.8.4.4, port: 443, cipher: aes-128-gcm, password: a}\nrules: ['MATCH,DIRECT']",
        )?;
        let set = nodes(&raw, &["Free-0002".to_owned()])?;
        assert_eq!(set.len(), 1);
        let cfg = config(&set, 10000, "secret");
        assert_eq!(
            cfg["rules"][0],
            "AND,((IN-USER,p0),(DOMAIN,cp.cloudflare.com),(DST-PORT,443)),Free-0007"
        );
        assert_eq!(cfg["rules"][1], "MATCH,REJECT");
        assert_eq!(cfg["allow-lan"], false);
        assert_eq!(cfg["tun"]["enable"], false);
        assert!(!cfg.to_string().contains("DIRECT"));
        let mut bad = raw.clone();
        bad["proxies"][0]["name"] = "Free-0001,DIRECT".into();
        assert!(nodes(&bad, &[]).is_err());
        bad = raw;
        bad["proxies"][0]["server"] = "127.0.0.1".into();
        assert!(nodes(&bad, &[]).is_err());
        Ok(())
    }
}
