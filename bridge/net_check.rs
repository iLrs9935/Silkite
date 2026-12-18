use crate::{config::Config, core::handle::Handle, utils::dirs};
use anyhow::{Context, Result, ensure};
use hyper_util::client::legacy::connect::HttpInfo;
use reqwest::Client;
use serde_json::{Value, json};
use std::{
    net::IpAddr,
    path::Path,
    sync::OnceLock,
    time::{Duration, Instant},
};
use tauri_plugin_mihomo::Mihomo;

const CODEX: &str = "https://chatgpt.com/backend-api/codex/models";
const GEMINI: &str = "https://gemini.google.com/app";
const CLOUD: &str = "https://daily-cloudcode-pa.googleapis.com/";
const GOOGLE: &str = "https://www.google.com/sorry/index?hl=en";
const TRACE: &str = "https://chatgpt.com/cdn-cgi/trace";

#[derive(Default)]
struct Sample {
    status: u16,
    ms: u128,
    sign_in: bool,
    body: String,
    route: Option<(Vec<String>, Option<Vec<String>>)>,
}

async fn sample(core: &Mihomo, client: &Client, url: &str) -> Sample {
    let start = Instant::now();
    // Only request the headers of the web app. No browser cookies or HTML are needed.
    let request = if url == GEMINI {
        client.head(url)
    } else {
        client.get(url)
    };
    let Ok(mut response) = request.send().await else {
        return Sample::default();
    };
    let mut sample = Sample {
        status: response.status().as_u16(),
        sign_in: url == GEMINI
            && response.status().is_redirection()
            && response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| response.url().join(v).ok())
                .is_some_and(|target| {
                    target.scheme() == "https" && target.host_str() == Some("accounts.google.com")
                }),
        ms: start.elapsed().as_millis(),
        ..Default::default()
    };
    // Bind the observation to our CONNECT socket, never to another app's connection to this domain.
    if let Some(info) = response.extensions().get::<HttpInfo>() {
        let local = info.local_addr();
        let port = local.port().to_string();
        let host = response.url().host_str().unwrap_or_default();
        if let Ok(Ok(list)) =
            tokio::time::timeout(Duration::from_millis(900), core.get_connections()).await
        {
            sample.route = list
                .connections
                .unwrap_or_default()
                .into_iter()
                .find(|c| {
                    c.metadata.source_port == port
                        && c.metadata.source_ip == local.ip().to_string()
                        && c.metadata.host.eq_ignore_ascii_case(host)
                        && !c.chains.is_empty()
                })
                .map(|c| (c.chains, c.provider_chains));
        }
    }
    if matches!(url, TRACE | GOOGLE) {
        let mut data = Vec::new();
        while let Ok(Some(bytes)) = response.chunk().await {
            if data.len() + bytes.len() > 32768 {
                return sample;
            }
            data.extend_from_slice(&bytes);
        }
        sample.body = String::from_utf8(data).unwrap_or_default();
    }
    sample
}
// The control-plane root often answers 404 even while Google's licensed API
// rejects the user location. Only consume recent, explicit client errors.
#[derive(Debug)]
struct Refusal {
    at: i64,
    country: Option<String>,
    license: bool,
}

fn parse_refusal(text: &str, now: chrono::DateTime<chrono::Local>) -> Option<Refusal> {
    use chrono::{Datelike, NaiveDateTime, TimeZone};
    let mut found = None;
    for line in text.lines() {
        let license = line.contains("aicode")
            && (line.contains("LOCATION_NOT_ELIGIBLE")
                || line.contains("Your location is not eligible for this service"));
        let agent = line.contains("errorreport.go:")
            && line.contains("agent executor error:")
            && line.contains("User location is not supported for the API use");
        if license || agent {
            let line = line
                .strip_prefix("ERROR: logging before google.Init: ")
                .unwrap_or(line);
            if !line.starts_with(['E', 'W']) {
                continue;
            }
            let Some(stamp) = line.get(1..21) else {
                continue;
            };
            let Some(at) = [now.year(), now.year() - 1].into_iter().find_map(|y| {
                let d =
                    NaiveDateTime::parse_from_str(&format!("{y}{stamp}"), "%Y%m%d %H:%M:%S%.6f")
                        .ok()?;
                let ts = chrono::Local
                    .from_local_datetime(&d)
                    .single()?
                    .timestamp_millis();
                (0..=125_000)
                    .contains(&(now.timestamp_millis() - ts))
                    .then_some(ts)
            }) else {
                continue;
            };
            found = Some(Refusal {
                at,
                license,
                country: None,
            });
        }
        if let Some(r) = found.as_mut()
            && r.license
        {
            let code = line
                .split_once("Detected location: ")
                .map(|(_, v)| v)
                .or_else(|| line.trim_start().strip_prefix("\"detected_location\": \""));
            if let Some(code) = code.and_then(|s| s.get(..2))
                && code.bytes().all(|b| b.is_ascii_uppercase())
            {
                r.country = Some(code.to_owned());
            }
        }
    }
    found
}

fn recent_refusal() -> Option<Refusal> {
    use std::io::{Read, Seek, SeekFrom};
    #[cfg(target_os = "macos")]
    let path = ::dirs::home_dir()?.join("Library/Logs/Antigravity/language_server.log");
    #[cfg(not(target_os = "macos"))]
    let path = ::dirs::config_dir()?.join("Antigravity/logs/language_server.log");
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.modified().ok()?.elapsed().ok()?.as_secs() > 130 {
        return None;
    }
    let mut file = std::fs::File::open(path).ok()?;
    file.seek(SeekFrom::Start(meta.len().saturating_sub(65536)))
        .ok()?;
    let mut tail = Vec::new();
    file.take(65536).read_to_end(&mut tail).ok()?;
    parse_refusal(&String::from_utf8_lossy(&tail), chrono::Local::now())
}

fn refusal_scope(
    r: &Refusal,
    connections: &[tauri_plugin_mihomo::models::Connection],
    cloud: &Sample,
) -> &'static str {
    let Some(route) = &cloud.route else {
        return "unknown";
    };
    let mut matched = false;
    for c in connections {
        // Mihomo may omit the process name under TUN. Reject known unrelated clients.
        let process = c.metadata.process.to_ascii_lowercase();
        if !process.is_empty()
            && !process.contains("antigravity")
            && !process.starts_with("language_server")
        {
            continue;
        }
        let host = c.metadata.host.to_ascii_lowercase();
        if host != "aicode.googleapis.com"
            && (r.license
                || !matches!(
                    host.as_str(),
                    "daily-cloudcode-pa.googleapis.com" | "cloudcode-pa.googleapis.com"
                ))
        {
            continue;
        }
        if c.chains.is_empty()
            || chrono::DateTime::parse_from_rfc3339(&c.start)
                .map_or(true, |start| start.timestamp_millis() > r.at)
        {
            continue;
        }
        if c.chains != route.0 || c.provider_chains != route.1 {
            return "split";
        }
        matched = true;
    }
    if matched { "matched" } else { "unknown" }
}

async fn agent_refusal(core: &Mihomo, cloud: &Sample) -> Option<Value> {
    let r = tokio::task::spawn_blocking(recent_refusal).await.ok()??;
    let list = tokio::time::timeout(Duration::from_millis(900), core.get_connections())
        .await
        .ok()
        .and_then(Result::ok)
        .and_then(|v| v.connections)
        .unwrap_or_default();
    Some(json!({"at":r.at,"country":r.country,"scope":refusal_scope(&r,&list,cloud)}))
}

fn google_ip(text: &str) -> Option<IpAddr> {
    text.split_once("IP address:")?
        .1
        .trim_start()
        .split(['<', ' ', '\n', '\r'])
        .next()?
        .parse()
        .ok()
}
fn chatgpt(text: &str) -> Option<Value> {
    let ip = text
        .lines()
        .find_map(|s| s.strip_prefix("ip="))?
        .parse::<IpAddr>()
        .ok()?;
    let country = text.lines().find_map(|s| s.strip_prefix("loc="))?;
    if country.len() != 2 || !country.bytes().all(|b| b.is_ascii_uppercase()) || country == "XX" {
        return None;
    }
    Some(json!({"ip":ip,"country":country}))
}
fn country(db: &Path, ip: IpAddr) -> Option<String> {
    static READER: OnceLock<maxminddb::Reader<Vec<u8>>> = OnceLock::new();
    if READER.get().is_none() {
        let _ = READER.set(maxminddb::Reader::open_readfile(db).ok()?);
    }
    let entry: maxminddb::geoip2::Country = READER.get()?.lookup(ip).ok()?;
    Some(entry.country?.iso_code?.to_owned())
}
fn compare(a: &Sample, b: &Sample) -> &'static str {
    match (&a.route, &b.route) {
        (Some(x), Some(y)) if x == y => "matched",
        (Some(_), Some(_)) => "split",
        _ => "unknown",
    }
}
fn result(s: &Sample) -> Value {
    json!({"ms":s.ms,"status":s.status,"signIn":s.sign_in,"route":s.route.as_ref().map(|r|&r.0)})
}
async fn probe(core: &Mihomo, proxy: reqwest::Proxy, db: &Path) -> Result<Value> {
    let builder = || {
        Client::builder()
            .no_proxy()
            .proxy(proxy.clone())
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_millis(6500))
    };
    let client = builder().build()?;
    // Some routes reset HTTP/2 streams for the Gemini web app.
    let web_client = builder().http1_only().build()?;
    let (codex, cloud, web, trace, google) = tokio::join!(
        sample(core, &client, CODEX),
        sample(core, &client, CLOUD),
        sample(core, &web_client, GEMINI),
        sample(core, &client, TRACE),
        sample(core, &client, GOOGLE)
    );
    let refusal = agent_refusal(core, &cloud).await;
    let gpt = chatgpt(&trace.body);
    // Google's own diagnostic page may return 429. Measure service status separately.
    let google_ip = google_ip(&google.body);
    let geo = google_ip.map(|ip| json!({"ip":ip,"country":country(db,ip)}));
    let paths = [
        compare(&codex, &trace),
        compare(&cloud, &google),
        compare(&web, &google),
    ];
    Ok(json!({
        "exit":{
            "gpt":gpt,
            "google":geo,
            "agentRefusal":refusal,
            "paths":paths
        },
        "results":[result(&codex),result(&cloud),result(&web)]
    }))
}
pub async fn net_check() -> Result<Value> {
    let core = Handle::mihomo();
    let base = core.get_base_config().await?;
    ensure!(base.mixed_port != 0, "Mixed proxy is offline");
    let mut proxy = reqwest::Proxy::all(format!("http://127.0.0.1:{}", base.mixed_port))?;
    if let Some(users) = base.authentication.filter(|a| !a.is_empty()) {
        let runtime = Config::runtime().await.latest_arc();
        let auth = runtime
            .config
            .as_ref()
            .and_then(|m| m.get("authentication"))
            .and_then(|v| v.as_sequence())
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str());
        let (name, pass) = users
            .iter()
            .map(String::as_str)
            .chain(auth)
            .find_map(|s| s.split_once(':'))
            .context("Local proxy authentication unavailable")?;
        proxy = proxy.basic_auth(name, pass);
    }
    let mut db = dirs::app_home_dir()?.join("Country.mmdb");
    if !db.is_file() {
        db = dirs::app_resources_dir()?.join("Country.mmdb")
    }
    probe(core, proxy, &db).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_recent_location_errors_are_signals() {
        use chrono::TimeZone;
        let now = chrono::Local
            .with_ymd_and_hms(2026, 12, 18, 14, 59, 0)
            .unwrap();
        let msg = "ERROR: logging before google.Init: W1218 14:58:03.135079 319 aicode_scope.go:426] AICode rejected request with LOCATION_NOT_ELIGIBLE\n  \"detected_location\": \"CN\",";
        let r = parse_refusal(msg, now).unwrap();
        assert_eq!(r.country.as_deref(), Some("CN"));
        assert!(parse_refusal(msg, now + chrono::Duration::seconds(130)).is_none());
        assert!(
            parse_refusal(
                &msg.replace("LOCATION_NOT_ELIGIBLE", "PERMISSION_DENIED"),
                now
            )
            .is_none()
        );
        let msg = "W1218 14:58:55.824495 1566 aicode_fallback.go:117] AICode request for fetch_config failed: Your location is not eligible for this service at this time. Detected location: CN.";
        assert_eq!(
            parse_refusal(msg, now).unwrap().country.as_deref(),
            Some("CN")
        );
        let msg = "E1218 14:58:15.971027 1260 errorreport.go:287] agent executor error: transport error HTTP 400: User location is not supported for the API use.";
        assert!(!parse_refusal(msg, now).unwrap().license);
    }
    #[test]
    fn never_attach_old_or_mixed_connections_to_a_new_route() {
        let r = Refusal {
            at: 1_500,
            country: None,
            license: true,
        };
        let cloud = Sample {
            route: Some((vec!["A".into()], None)),
            ..Default::default()
        };
        let mut c = tauri_plugin_mihomo::models::Connection::default();
        c.chains = vec!["A".into()];
        c.metadata.host = "aicode.googleapis.com".into();
        c.start = "1970-01-01T00:00:01Z".into();
        assert_eq!(
            refusal_scope(&r, std::slice::from_ref(&c), &cloud),
            "matched"
        );
        let mut other = tauri_plugin_mihomo::models::Connection::default();
        other.metadata.host = c.metadata.host.clone();
        other.start = c.start.clone();
        other.chains = vec!["B".into()];
        let mut pair = [c, other];
        assert_eq!(refusal_scope(&r, &pair, &cloud), "split");
        pair[0].start = "1970-01-01T00:00:02Z".into();
        assert_eq!(refusal_scope(&r, &pair[..1], &cloud), "unknown");
    }
    #[test]
    fn independent_reports() {
        assert!(google_ip("IP address: 2001:db8::1<br>").is_some());
        assert!(google_ip("Network 192.0.2.1").is_none());
        assert!(chatgpt("ip=192.0.2.2\nloc=TW").is_some());
        let mut a = Sample::default();
        let mut b = Sample::default();
        assert_eq!(compare(&a, &b), "unknown");
        a.route = Some((vec!["one".into()], None));
        b.route = Some((vec!["two".into()], None));
        assert_eq!(compare(&a, &b), "split");
        assert_eq!(compare(&a, &a), "matched");
    }

    #[tokio::test]
    #[ignore = "requires a running local Verge instance"]
    async fn live_read_only() -> Result<()> {
        use tauri_plugin_mihomo::{MihomoContext, models::Protocol};
        let socket = std::env::var("NETSWITCH_TEST_SOCKET")?;
        let protocol = Protocol::LocalSocket;
        let client = MihomoContext::build_client(&protocol, Some(&socket))?;
        let core = Mihomo::new(MihomoContext::new(
            protocol,
            None,
            None,
            None,
            Some(socket),
            Duration::from_secs(4),
            client,
        ));
        let config = core.get_base_config().await?;
        let port = config.mixed_port;
        assert_eq!(serde_json::to_value(config)?["mixedPort"], port);
        let view = crate::feat::proxy_view::load_proxy_view(
            None,
            core.get_proxies(),
            core.get_proxy_providers(),
        )
        .await?;
        let view = serde_json::to_value(view)?;
        let groups = view["groups"].as_array().context("missing proxy view")?;
        assert!(groups.iter().any(|g| {
            g["type"] == "Selector"
                && g["members"]
                    .as_array()
                    .is_some_and(|m| m.iter().any(|p| p["kind"] == "node"))
        }));
        println!("Verge returned {} groups", groups.len());
        let pair = probe(
            &core,
            reqwest::Proxy::all(format!("http://127.0.0.1:{port}"))?,
            Path::new("resources/Country.mmdb"),
        )
        .await?;
        assert_eq!(pair["results"].as_array().map(Vec::len), Some(3));
        assert_eq!(pair["exit"]["paths"].as_array().map(Vec::len), Some(3));
        for i in 0..3 {
            println!(
                "service {i} HTTP {} path {}",
                pair["results"][i]["status"], pair["exit"]["paths"][i]
            );
        }
        assert!(
            pair["results"][2]["status"]
                .as_u64()
                .is_some_and(|status| status > 0)
        );
        assert!(pair["exit"]["google"]["ip"].is_string());
        assert!(pair["exit"]["google"]["country"].is_string());
        assert!(pair["exit"]["gpt"]["ip"].is_string());
        assert!(
            pair["exit"]["paths"]
                .as_array()
                .is_some_and(|v| v.iter().all(|s| s != "unknown"))
        );
        Ok(())
    }
}
