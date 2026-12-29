//! The mumble-neo binary, as a browser meets it: `/api/v1/info` on TCP
//! announces the QUIC certificate hashes and expiry, and a WebTransport client
//! pinning one of those hashes reaches the UDP listener on the same port.
//! Each test starts the binary on a free port with a temporary data directory
//! and kills it when the test ends, on failure too.

use std::net::{TcpListener, UdpSocket};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use neo_server::server;
use wtransport::endpoint::ConnectOptions;
use wtransport::error::{ConnectingError, ConnectionError};
use wtransport::tls::Sha256Digest;
use wtransport::{ClientConfig, Endpoint};

struct Bin {
    child: Child,
    port: u16,
    _dir: tempfile::TempDir,
}

impl Drop for Bin {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// A port that is free for TCP and UDP both (the server uses one number).
fn free_port() -> u16 {
    for _ in 0..100 {
        let t = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = t.local_addr().unwrap().port();
        if UdpSocket::bind(("127.0.0.1", port)).is_ok() {
            return port;
        }
    }
    panic!("no port free for TCP and UDP");
}

fn start(extra: &[&str]) -> Bin {
    let dir = tempfile::tempdir().unwrap();
    let port = free_port();
    let child = Command::new(env!("CARGO_BIN_EXE_mumble-neo"))
        .args(["-listen", &format!("127.0.0.1:{port}"), "-data-dir"])
        .arg(dir.path())
        .arg("-mumble-classic=false")
        .args(extra)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut bin = Bin {
        child,
        port,
        _dir: dir,
    };
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(st) = bin.child.try_wait().unwrap() {
            panic!("server exited early: {st}");
        }
        if matches!(
            server::get_healthz("127.0.0.1", &port.to_string()),
            Ok((200, _))
        ) {
            return bin;
        }
        assert!(Instant::now() < deadline, "server did not come up");
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn unbase64(s: &str) -> Vec<u8> {
    let val = |c: u8| match c {
        b'A'..=b'Z' => c - b'A',
        b'a'..=b'z' => c - b'a' + 26,
        b'0'..=b'9' => c - b'0' + 52,
        b'+' => 62,
        b'/' => 63,
        _ => panic!("not base64: {s}"),
    };
    let (mut out, mut acc, mut bits) = (Vec::new(), 0u32, 0);
    for c in s.bytes().filter(|&c| c != b'=') {
        acc = (acc << 6) | u32::from(val(c));
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    out
}

struct Info {
    url: String,
    hashes: Vec<[u8; 32]>,
    not_after: String,
}

fn info(bin: &Bin) -> (Info, String) {
    let (code, head, body) =
        server::get("127.0.0.1", &bin.port.to_string(), "/api/v1/info", "").unwrap();
    assert_eq!(code, 200, "{body}");
    let j: serde_json::Value = serde_json::from_str(&body).unwrap();
    let wt = &j["webtransport"];
    let hashes = wt["certHashes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| unbase64(h.as_str().unwrap()).try_into().expect("32 bytes"))
        .collect();
    (
        Info {
            url: wt["url"].as_str().unwrap().to_string(),
            hashes,
            not_after: wt["certNotAfter"].as_str().unwrap_or("").to_string(),
        },
        head,
    )
}

async fn dial(
    info: &Info,
    origin: Option<&str>,
) -> Result<wtransport::Connection, ConnectingError> {
    let cfg = ClientConfig::builder()
        .with_bind_default()
        .with_server_certificate_hashes(info.hashes.iter().copied().map(Sha256Digest::new))
        .build();
    let ep = Endpoint::client(cfg).unwrap();
    let mut b = ConnectOptions::builder(&info.url);
    if let Some(o) = origin {
        b = b.add_header("origin", o);
    }
    ep.connect(b.build()).await
}

/// What the session layer answers to a Hello of protocol 1 on the control
/// stream: the close 101 (reject WRONG_VERSION), which shows a session handler
/// is attached (docs/protocol.md §3, §7).
async fn closed_unimplemented(r: Result<wtransport::Connection, ConnectingError>) -> (u64, String) {
    let e = match r {
        Ok(c) => {
            // Stream kind 0 (control), then one length-prefixed ClientMessage.
            let m = neo_proto::neo::v1::ClientMessage {
                req: 0,
                msg: Some(neo_proto::neo::v1::client_message::Msg::Hello(
                    neo_proto::neo::v1::Hello {
                        proto_major: 1,
                        ..Default::default()
                    },
                )),
            };
            let body = prost::Message::encode_to_vec(&m);
            let mut bytes = vec![0u8, body.len() as u8];
            bytes.extend_from_slice(&body);
            let (mut send, _recv) = c.open_bi().await.unwrap().await.unwrap();
            send.write_all(&bytes).await.unwrap();
            c.closed().await
        }
        Err(ConnectingError::ConnectionError(e)) => e,
        Err(e) => panic!("not a session: {e:?}"),
    };
    match e {
        ConnectionError::ApplicationClosed(c) => (
            c.code().into_inner(),
            String::from_utf8_lossy(c.reason()).into_owned(),
        ),
        other => panic!("not an application close: {other:?}"),
    }
}

fn rt() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap()
}

#[test]
fn info_announces_the_quic_certificates_and_a_client_can_pin_them() {
    let bin = start(&[]);
    let (i, head) = info(&bin);
    assert_eq!(i.url, format!("https://127.0.0.1:{}/neo/v1", bin.port));
    // The current and the next certificate, distinct.
    assert_eq!(i.hashes.len(), 2);
    assert_ne!(i.hashes[0], i.hashes[1]);
    // RFC 3339 UTC, about 13 days ahead.
    let na = &i.not_after;
    assert!(
        na.len() == 20 && na.ends_with('Z') && na.as_bytes()[10] == b'T',
        "{na}"
    );
    assert!(na.starts_with("20"), "{na}");
    // HTTP/3 on the same port is advertised (Go `AltSvc`).
    assert!(
        head.contains(&format!("Alt-Svc: h3=\":{}\"; ma=86400\r\n", bin.port)),
        "{head}"
    );
    // The hashes are stable between calls.
    let (again, _) = info(&bin);
    assert_eq!(again.hashes, i.hashes);

    rt().block_on(async {
        let (code, reason) = closed_unimplemented(dial(&i, None).await).await;
        assert_eq!(
            (code, reason.as_str()),
            (101, "protocol 1 is not supported (server speaks 2)")
        );
        // Pinning only the second (next) certificate is not enough now: the
        // server serves the first.
        let only_next = Info {
            url: i.url.clone(),
            hashes: vec![i.hashes[1]],
            not_after: String::new(),
        };
        assert!(dial(&only_next, None).await.is_err());
    });
}

#[test]
fn the_origin_flags_decide_who_may_open_a_session() {
    let bin = start(&[]);
    let (i, _) = info(&bin);
    rt().block_on(async {
        let same = format!("https://127.0.0.1:{}", bin.port);
        assert_eq!(
            closed_unimplemented(dial(&i, Some(&same)).await).await.0,
            101
        );
        let e = dial(&i, Some("https://evil.example")).await.err();
        assert!(matches!(e, Some(ConnectingError::SessionRejected)), "{e:?}");
    });

    let bin = start(&["-allowed-origins", "https://evil.example"]);
    let (i, _) = info(&bin);
    rt().block_on(async {
        assert_eq!(
            closed_unimplemented(dial(&i, Some("https://evil.example")).await)
                .await
                .0,
            101
        );
        let e = dial(&i, Some("https://other.example")).await.err();
        assert!(matches!(e, Some(ConnectingError::SessionRejected)), "{e:?}");
    });

    let bin = start(&["-allow-any-origin"]);
    let (i, _) = info(&bin);
    rt().block_on(async {
        assert_eq!(
            closed_unimplemented(dial(&i, Some("https://anything.example")).await)
                .await
                .0,
            101
        );
    });
}
