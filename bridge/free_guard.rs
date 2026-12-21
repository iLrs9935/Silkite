// The core routes free-profile connections here before it dials any node.
// Only the loopback return listener may enter the actual Shadowsocks group.
use crate::config::{Config, IProfiles};
use anyhow::{Context, Result, bail, ensure};
use serde_json::json;
use serde_yaml_ng::{Mapping, Value};
use std::{
    net::Ipv4Addr,
    sync::{Arc, LazyLock},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt, copy_bidirectional},
    net::{TcpListener, TcpStream},
    sync::{OnceCell, Semaphore, watch},
    time::timeout,
};

pub fn active(profiles: &IProfiles) -> bool {
    profiles
        .current
        .as_ref()
        .and_then(|uid| profiles.get_item(uid).ok())
        .and_then(|item| item.name.as_deref())
        .is_some_and(|name| name.starts_with("[Free] "))
}

struct Gate {
    front: u16,
    back: u16,
    key: String,
    return_key: String,
}

static GATE: OnceCell<Arc<Gate>> = OnceCell::const_new();
static REVOKE: LazyLock<watch::Sender<()>> = LazyLock::new(|| watch::channel(()).0);

pub fn revoke_unfiltered() {
    REVOKE.send_replace(());
}

pub async fn render(config: &mut Mapping) -> Result<()> {
    let gate = GATE
        .get_or_try_init(|| async {
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let back = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let gate = Arc::new(Gate {
                front: listener.local_addr()?.port(),
                back: back.local_addr()?.port(),
                key: nanoid::nanoid!(32),
                return_key: nanoid::nanoid!(32),
            });
            let worker = gate.clone();
            crate::process::AsyncHandler::spawn(move || async move {
                let capacity = Arc::new(Semaphore::new(256));
                loop {
                    let Ok((stream, _)) = listener.accept().await else {
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        continue;
                    };
                    let Ok(slot) = capacity.clone().try_acquire_owned() else {
                        continue;
                    };
                    let worker = worker.clone();
                    tokio::spawn(async move {
                        let _slot = slot;
                        let mut changes = REVOKE.subscribe();
                        let protected = Config::verge()
                            .await
                            .data_arc()
                            .silkite_http_guard
                            .unwrap_or(true);
                        tokio::select! {
                            biased;
                            _ = changes.changed(), if !protected => (),
                            _ = serve(stream, &worker, protected) => (),
                        }
                    });
                }
            });
            Ok::<_, anyhow::Error>(gate)
        })
        .await?;
    configure(config, gate)
}

fn configure(config: &mut Mapping, gate: &Gate) -> Result<()> {
    let nodes = config
        .get_mut("proxies")
        .and_then(Value::as_sequence_mut)
        .context("Missing free nodes")?;
    nodes.push(serde_yaml_ng::to_value(json!({
        "name":"Silkite-Guard","type":"socks5","server":"127.0.0.1","port":gate.front,
        "username":"guard","password":gate.key,"udp":false
    }))?);
    for key in [
        "tunnels",
        "sub-rules",
        "rule-providers",
        "skip-auth-prefixes",
    ] {
        config.remove(key);
    }
    for (key, value) in [
        ("mode", json!("rule")),
        ("sniffer", json!({"enable":false})),
        (
            "listeners",
            json!([{"name":"Silkite-Return","type":"socks","listen":"127.0.0.1",
          "port":gate.back,"users":[{"username":"guard","password":gate.return_key}],"udp":false}]),
        ),
        (
            "rules",
            json!([
                "NETWORK,UDP,REJECT",
                "IN-NAME,Silkite-Return,Silkite",
                "MATCH,Silkite-Guard"
            ]),
        ),
    ] {
        config.insert(key.into(), serde_yaml_ng::to_value(value)?);
    }
    Ok(())
}

async fn expect(stream: &mut TcpStream, bytes: &[u8]) -> Result<()> {
    let mut buf = vec![0; bytes.len()];
    stream.read_exact(&mut buf).await?;
    ensure!(buf == bytes, "Invalid SOCKS handshake");
    Ok(())
}

fn credentials(key: &str) -> Vec<u8> {
    let mut data = b"\x01\x05guard".to_vec();
    data.push(key.len() as u8);
    data.extend(key.as_bytes());
    data
}

async fn address(stream: &mut TcpStream) -> Result<Vec<u8>> {
    let mut buf = vec![stream.read_u8().await?];
    let len = match buf[0] {
        1 => 4,
        4 => 16,
        3 => {
            let size = stream.read_u8().await?;
            ensure!(size > 0);
            buf.push(size);
            size as usize
        }
        _ => bail!("Invalid address"),
    };
    let start = buf.len();
    buf.resize(start + len + 2, 0);
    stream.read_exact(&mut buf[start..]).await?;
    Ok(buf)
}

// Parse the complete ClientHello, including fragmented records. Never terminate
// TLS, issue a certificate, log payloads or try to infer encryption from a port.
async fn client_hello(input: &mut (impl AsyncRead + Unpin)) -> Result<Vec<u8>> {
    let mut acceptor = rustls::server::Acceptor::default();
    ensure!(input.read_u8().await? == 0x16, "Non-TLS request");
    let mut hello = vec![0x16];
    let mut consumed = 0;
    loop {
        ensure!(hello.len() < 65536);
        hello.reserve(4096);
        ensure!(
            input
                .take(65536 - hello.len() as u64)
                .read_buf(&mut hello)
                .await?
                > 0
        );
        while consumed < hello.len() {
            let n = acceptor.read_tls(&mut &hello[consumed..])?;
            ensure!(n > 0);
            consumed += n;
            if acceptor
                .accept()
                .map_err(|_| anyhow::anyhow!("Invalid TLS handshake"))?
                .is_some()
            {
                return Ok(hello);
            }
        }
    }
}

async fn serve(mut client: TcpStream, gate: &Gate, protected: bool) -> Result<()> {
    let mut upstream = timeout(Duration::from_secs(12), async {
        expect(&mut client, &[5]).await?;
        let mut methods = vec![0; client.read_u8().await? as usize];
        client.read_exact(&mut methods).await?;
        ensure!(methods.contains(&2));
        client.write_all(&[5, 2]).await?;
        expect(&mut client, &credentials(&gate.key)).await?;
        client.write_all(&[1, 0]).await?;
        expect(&mut client, &[5, 1, 0]).await?;
        let dst = address(&mut client).await?;
        // Allow CONNECT clients to send their first bytes before any outbound dial.
        client.write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 0]).await?;
        let prefix = if protected {
            client_hello(&mut client).await?
        } else {
            vec![]
        };
        let mut back = TcpStream::connect((Ipv4Addr::LOCALHOST, gate.back)).await?;
        back.write_all(&[5, 1, 2]).await?;
        expect(&mut back, &[5, 2]).await?;
        back.write_all(&credentials(&gate.return_key)).await?;
        expect(&mut back, &[1, 0]).await?;
        let mut request = vec![5, 1, 0];
        request.extend(dst);
        back.write_all(&request).await?;
        expect(&mut back, &[5, 0, 0]).await?;
        address(&mut back).await?;
        back.write_all(&prefix).await?;
        Ok::<_, anyhow::Error>(back)
    })
    .await??;
    copy_bidirectional(&mut client, &mut upstream).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn routes_only_free_profiles_through_authenticated_gate() -> Result<()> {
        let mut profiles: IProfiles = serde_yaml_ng::from_str(
            "current: regular\nitems: [{uid: regular, name: normal}, {uid: f, name: '[Free] demo'}]",
        )?;
        assert!(!active(&profiles));
        profiles.current = Some("f".into());
        assert!(active(&profiles));
        let mut config: Mapping = serde_yaml_ng::from_str(
            "mode: global\nproxies: []\ntunnels: []\nlisteners: []\nrules: [MATCH,DIRECT]",
        )?;
        let gate = Gate {
            front: 1111,
            back: 2222,
            key: "a".into(),
            return_key: "b".into(),
        };
        configure(&mut config, &gate)?;
        let doc = Value::Mapping(config);
        assert_eq!(doc["mode"], "rule");
        assert_eq!(doc["proxies"][0]["password"], "a");
        assert_eq!(doc["listeners"][0]["listen"], "127.0.0.1");
        assert_eq!(doc["listeners"][0]["users"][0]["password"], "b");
        assert_eq!(doc["rules"][0], "NETWORK,UDP,REJECT");
        assert_eq!(doc["rules"][1], "IN-NAME,Silkite-Return,Silkite");
        assert_eq!(doc["rules"][2], "MATCH,Silkite-Guard");
        assert!(doc.get("tunnels").is_none());
        Ok(())
    }

    #[tokio::test]
    async fn rejects_plaintext_and_broken_handshakes() {
        for mut data in [
            &b"GET / HTTP/1.1\r\n\r\n"[..],
            b"POST / HTTP/1.0",
            b"PRI * HTTP/2.0",
            b"CONNECT host:443 HTTP/1.1",
            b"\x16\x03\x01\x00\x05hello",
            b"\x16",
            b"",
        ] {
            assert!(client_hello(&mut data).await.is_err());
        }
    }

    #[tokio::test]
    async fn forwards_fragmented_client_hello_unchanged() -> Result<()> {
        let cfg = rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()?
        .with_root_certificates(rustls::RootCertStore::empty())
        .with_no_client_auth();
        let mut client = rustls::ClientConnection::new(Arc::new(cfg), "test.invalid".try_into()?)?;
        let mut raw = vec![];
        client.write_tls(&mut raw)?;
        let (mut writer, mut reader) = tokio::io::duplex(3);
        let (sent, observed) = tokio::join!(writer.write_all(&raw), client_hello(&mut reader));
        sent?;
        assert_eq!(observed?, raw);
        Ok(())
    }
}
