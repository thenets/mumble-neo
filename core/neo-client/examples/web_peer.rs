//! A real Rust peer driven by core/interop/web/run.sh.
use std::{
    env, fs,
    io::{self, BufRead},
    net::SocketAddr,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

use neo_client::{CameraFrame, Client, Sink, VoiceFrame};
use neo_e2ee::IdentityKey;
use neo_proto::libneo::v1::{ClientConfig, ConnectOptions, EventKind, Phase, Status, Transport};
use prost::Message;

enum Event {
    Status(Box<Status>),
    Voice(VoiceFrame),
}

struct Host {
    identity: IdentityKey,
    events: mpsc::Sender<Event>,
}

impl Sink for Host {
    fn event(&self, kind: i32, payload: Vec<u8>, _: bool) {
        if kind == EventKind::Status as i32
            && let Ok(status) = Status::decode(payload.as_slice())
        {
            let _ = self.events.send(Event::Status(Box::new(status)));
        }
    }

    fn voice(&self, frame: VoiceFrame) {
        let _ = self.events.send(Event::Voice(frame));
    }

    fn camera(&self, _: CameraFrame) {}

    fn sign(&self, message: &[u8]) -> Result<[u8; 64], ()> {
        self.identity.sign(message).map_err(|_| ())
    }
}

fn status_until(
    events: &mpsc::Receiver<Event>,
    wanted: Phase,
) -> Result<Status, Box<dyn std::error::Error>> {
    let deadline = Instant::now() + Duration::from_secs(25);
    loop {
        if let Event::Status(status) =
            events.recv_timeout(deadline.saturating_duration_since(Instant::now()))?
        {
            if status.phase == wanted as i32 {
                return Ok(*status);
            }
            if status.phase == Phase::Failed as i32 {
                return Err(format!("{}: {}", status.error_code, status.error).into());
            }
        }
    }
}

fn read_packets(path: &str) -> Result<Vec<Vec<u8>>, Box<dyn std::error::Error>> {
    let mut packets = Vec::new();
    for line in fs::read_to_string(path)?.lines() {
        let packet = line
            .as_bytes()
            .as_chunks::<2>()
            .0
            .iter()
            .map(|chunk| {
                let digits = std::str::from_utf8(chunk)?;
                Ok(u8::from_str_radix(digits, 16)?)
            })
            .collect::<Result<Vec<_>, Box<dyn std::error::Error>>>()?;
        if packet.is_empty() || packet.len() * 2 != line.len() {
            return Err("expected one nonempty hex Opus packet per line".into());
        }
        packets.push(packet);
    }
    if packets.is_empty() {
        return Err("empty Opus fixture".into());
    }
    Ok(packets)
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args().skip(1).collect();
    let [address, name, transport, browser_session, packet_file] = args.as_slice() else {
        return Err("usage: web_peer ADDRESS NAME quic|relay BROWSER_SESSION PACKET_FILE".into());
    };
    if !address.parse::<SocketAddr>()?.ip().is_loopback() {
        return Err("this test peer only trusts the disposable loopback server".into());
    }
    let transport = match transport.as_str() {
        "quic" => Transport::Quic,
        "relay" => Transport::Relay,
        _ => return Err("transport must be quic or relay".into()),
    };
    let browser_session = browser_session.parse::<u32>()?;
    let packets = read_packets(packet_file)?;
    let identity = IdentityKey::generate()?;
    let config = ClientConfig {
        client_name: "Rust web interoperability peer".to_owned(),
        identity_spki: identity.public_spki(),
        ..Default::default()
    };
    let (tx, rx) = mpsc::channel();
    let client = Client::new(
        &config.encode_to_vec(),
        Arc::new(Host {
            identity,
            events: tx,
        }),
    )
    .map_err(|code| format!("create client: {code}"))?;
    let mut options = ConnectOptions {
        address: address.clone(),
        username: name.clone(),
        transport: transport as i32,
        e2ee: true,
        ..Default::default()
    };

    // The harness starts a fresh, self-signed loopback server each time.
    if client.connect(&options.encode_to_vec()) != 0 {
        return Err("first connection did not start".into());
    }
    let failed = status_until(&rx, Phase::Failed)?;
    let pin = failed
        .untrusted_cert
        .filter(|cert| cert.sha256.len() == 32 && !cert.pin_mismatch)
        .ok_or_else(|| format!("expected a TOFU prompt: {}", failed.error))?;
    if failed.error_code != "untrusted-cert" {
        return Err(format!("expected untrusted-cert, got {}", failed.error_code).into());
    }
    options.pinned_cert_sha256.push(pin.sha256);
    if client.connect(&options.encode_to_vec()) != 0 {
        return Err("pinned connection did not start".into());
    }
    let connected = status_until(&rx, Phase::Connected)?;
    if connected.transport != transport as i32 || connected.session == 0 {
        return Err(format!("unexpected connected status: {connected:?}").into());
    }
    println!("connected {} {}", connected.session, connected.transport);

    let stop = Arc::new(AtomicBool::new(false));
    let stop_on_stdin = stop.clone();
    thread::spawn(move || {
        let _ = io::stdin().lock().read_line(&mut String::new());
        stop_on_stdin.store(true, Ordering::Relaxed);
    });

    let mut seq = 0_u16;
    let mut fixture = packets.iter().cycle();
    let deadline = Instant::now() + Duration::from_secs(75);
    while !stop.load(Ordering::Relaxed) && Instant::now() < deadline {
        let packet = fixture.next().expect("validated nonempty fixture");
        let code = client.send_voice(0, seq, 0, None, packet);
        if !matches!(code, 0 | -4 | -5) {
            return Err(format!("send voice: {code}").into());
        }
        seq = seq.wrapping_add(2);
        let next = Instant::now() + Duration::from_millis(20);
        while let Ok(event) = rx.recv_timeout(next.saturating_duration_since(Instant::now())) {
            match event {
                Event::Voice(frame)
                    if frame.sender == browser_session
                        && frame.context == 0
                        && frame.flags == 0
                        && frame.recv_mono_ns != 0
                        && !frame.opus.is_empty() =>
                {
                    let hex: String = frame
                        .opus
                        .iter()
                        .map(|byte| format!("{byte:02x}"))
                        .collect();
                    println!("opus {} {hex}", frame.sender);
                }
                Event::Status(status) if status.phase == Phase::Failed as i32 => {
                    return Err(format!("{}: {}", status.error_code, status.error).into());
                }
                _ => {}
            }
            if Instant::now() >= next {
                break;
            }
        }
    }
    if !stop.load(Ordering::Relaxed) {
        return Err("web peer command timed out".into());
    }
    if client.disconnect() != 0 {
        return Err("disconnect failed".into());
    }
    Ok(())
}

fn main() {
    if let Err(err) = run() {
        eprintln!("web_peer: {err}");
        std::process::exit(1);
    }
}
