//! A real Rust camera peer driven by core/interop/web/camera.sh: it shows the
//! browser a camera (the real VP9 fixtures of `server/internal/vp9/testdata`,
//! as an encoder's output) and watches the browser's camera, printing what
//! reaches it.
//!
//! Usage: camera_peer ADDRESS NAME quic|relay BROWSER_SESSION
//!
//! Output lines: `connected SESSION TRANSPORT`, `started SHARE WIDTH HEIGHT`,
//! `viewer SESSION SHARE WIDTH HEIGHT`, `frame SENDER SHARE KEY WIDTH HEIGHT
//! TEMPORAL LEN` (the first frame, every keyframe, then every 30th) and
//! `sent KEYS DELTAS` on exit. A line on stdin stops it.
use std::{
    env,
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
use neo_proto::libneo::v1::{
    CameraEvent, CameraStartOptions, CameraWant, CameraWatchSet, ClientConfig, ConnectOptions,
    EventKind, Phase, Status, Transport, camera_event,
};
use prost::Message;

const KEY: &[u8] = include_bytes!("../../../server/internal/vp9/testdata/real/s320-00.bin");
const DELTA: &[u8] = include_bytes!("../../../server/internal/vp9/testdata/real/s320-01.bin");

enum Event {
    Status(Box<Status>),
    Camera(Box<CameraEvent>),
    Frame(CameraFrame),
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
        } else if kind == EventKind::Camera as i32
            && let Ok(event) = CameraEvent::decode(payload.as_slice())
        {
            let _ = self.events.send(Event::Camera(Box::new(event)));
        }
    }

    fn voice(&self, _: VoiceFrame) {}

    fn camera(&self, frame: CameraFrame) {
        let _ = self.events.send(Event::Frame(frame));
    }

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

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args().skip(1).collect();
    let [address, name, transport, browser_session] = args.as_slice() else {
        return Err("usage: camera_peer ADDRESS NAME quic|relay BROWSER_SESSION".into());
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
    let identity = IdentityKey::generate()?;
    let config = ClientConfig {
        client_name: "Rust camera interoperability peer".to_owned(),
        identity_spki: identity.public_spki(),
        camera: true,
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
    if client.camera_set_enabled(true) != 0 {
        return Err("camera_set_enabled failed".into());
    }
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
    options.pinned_cert_sha256.push(pin.sha256);
    // The Failed status is delivered a moment before the session thread
    // clears its running flag, and the setting is refused while it is set.
    let deadline = Instant::now() + Duration::from_secs(5);
    while client.is_running() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
    }
    if client.camera_set_enabled(true) != 0 {
        return Err("camera_set_enabled failed".into());
    }
    if client.connect(&options.encode_to_vec()) != 0 {
        return Err("pinned connection did not start".into());
    }
    let connected = status_until(&rx, Phase::Connected)?;
    if connected.transport != transport as i32 || connected.session == 0 {
        return Err(format!("unexpected connected status: {connected:?}").into());
    }
    println!("connected {} {}", connected.session, connected.transport);

    let watch = CameraWatchSet {
        wants: vec![CameraWant {
            session: browser_session,
            ..Default::default()
        }],
    };
    if client.camera_watch(&watch.encode_to_vec()) != 0 {
        return Err("camera_watch failed".into());
    }
    let start = CameraStartOptions {
        capture_width: 320,
        capture_height: 180,
        ..Default::default()
    };
    if client.camera_start(&start.encode_to_vec()) != 0 {
        return Err("camera_start failed".into());
    }

    let stop = Arc::new(AtomicBool::new(false));
    let stop_on_stdin = stop.clone();
    thread::spawn(move || {
        let _ = io::stdin().lock().read_line(&mut String::new());
        stop_on_stdin.store(true, Ordering::Relaxed);
    });

    let (mut keys, mut deltas, mut seen) = (0u32, 0u32, 0u32);
    let deadline = Instant::now() + Duration::from_secs(90);
    while !stop.load(Ordering::Relaxed) && Instant::now() < deadline {
        // What the encoder would be told to make: the fixtures are 320x180.
        let (order, token) = client.camera_frame(0);
        if token > 0 && order.encode != 0 {
            for (i, layer) in order.layers.iter().enumerate() {
                if !layer.encode || layer.paused || (layer.width, layer.height) != (320, 180) {
                    continue;
                }
                let (flags, data) = if layer.keyframe { (1, KEY) } else { (0, DELTA) };
                if client.camera_submit(token as u32, i as u8, flags, 0, data) == 0 {
                    if layer.keyframe {
                        keys += 1;
                    } else {
                        deltas += 1;
                    }
                }
            }
        }
        let next = Instant::now() + Duration::from_millis(40);
        while let Ok(event) = rx.recv_timeout(next.saturating_duration_since(Instant::now())) {
            match event {
                Event::Camera(event) => match event.event {
                    Some(camera_event::Event::Started(s)) => {
                        println!("started {} {} {}", s.share_id, s.width, s.height);
                    }
                    Some(camera_event::Event::Viewer(v)) if !v.ended => {
                        println!(
                            "viewer {} {} {} {}",
                            v.session, v.share_id, v.width, v.height
                        );
                    }
                    Some(camera_event::Event::Stopped(s)) => {
                        return Err(format!("camera stopped: {s:?}").into());
                    }
                    Some(camera_event::Event::WatchRefused(r)) => {
                        return Err(format!("watch refused: {r:?}").into());
                    }
                    _ => {}
                },
                Event::Frame(f) if f.sender == browser_session && !f.reset => {
                    seen += 1;
                    if seen == 1 || f.keyframe || seen % 30 == 0 {
                        println!(
                            "frame {} {} {} {} {} {} {}",
                            f.sender,
                            f.share_id,
                            u8::from(f.keyframe),
                            f.width,
                            f.height,
                            f.temporal,
                            f.data.len()
                        );
                    }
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
        return Err("camera peer command timed out".into());
    }
    println!("sent {keys} {deltas}");
    if client.disconnect() != 0 {
        return Err("disconnect failed".into());
    }
    Ok(())
}

fn main() {
    if let Err(err) = run() {
        eprintln!("camera_peer: {err}");
        std::process::exit(1);
    }
}
