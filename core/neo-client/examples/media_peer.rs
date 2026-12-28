//! A Rust peer for the media interoperability suite
//! (core/interop/web/media.mjs, started by core/interop/web/media.sh): voice,
//! mute and permissions, and screen sharing with audio, next to a real
//! browser.
//!
//! Usage: media_peer ADDRESS NAME quic|relay PACKET_FILE
//!
//! PACKET_FILE holds one hex Opus packet (20 ms) per line; they are cycled
//! as the peer's voice and as its share audio. The shared picture is the
//! real VP9 fixtures of `server/internal/vp9/testdata` (320x180).
//!
//! The peer reconnects by itself (a server restart) and starts a share again
//! by itself; the application only re-watches.
//!
//!   in:  voice on|off | selfmute on|off | mute SESSION on|off
//!        share start AUDIO | share audio on|off | share stop
//!        watch SESSION | unwatch SESSION | quit
//!   out: connected SESSION TRANSPORT | status PHASE
//!        voice SENDER CONTEXT COUNT | shareaudio SENDER COUNT
//!        frame SENDER SHARE KEY LAYER TEMPORAL LEN COUNT
//!        screen started SHARE RESTART | screen refused CODE | screen ended INVALID
//!        screen keyframe SHARE LAYER | screen watch SESSION WATCH CODE
//!        screen audio ON CODE | result REQ CODE | left SESSION REASON | sent WHAT CODE
//!        stats SENT DROPPED UNDECRYPTABLE RECEIVED (voice and share audio, every second)
//!        boundary voice SEQ (self-mute applied: the last voice packet sent
//!        before its Result came; the peer keeps sending, the server must
//!        drop what follows) | boundary shareaudio SEQ (share audio off: the
//!        last share audio packet sent; none follows); -1: none sent yet
use std::{
    collections::HashMap,
    env, fs,
    io::{self, BufRead},
    net::SocketAddr,
    sync::{Arc, mpsc},
    thread,
    time::{Duration, Instant},
};

use neo_client::{CameraFrame, Client, ScreenEvent, Sink, VoiceFrame};
use neo_e2ee::IdentityKey;
use neo_proto::libneo::v1::{
    ClientConfig, ConnectOptions, EventKind, Phase, Stats, Status, Transport,
};
use neo_proto::neo::v1 as pb;
use prost::Message;

const KEY: &[u8] = include_bytes!("../../../server/internal/vp9/testdata/real/s320-00.bin");
const DELTA: &[u8] = include_bytes!("../../../server/internal/vp9/testdata/real/s320-01.bin");

enum Event {
    Status(Box<Status>),
    Server(Box<pb::ServerMessage>),
    Voice(VoiceFrame),
    ShareAudio(VoiceFrame),
    Frame(CameraFrame),
    Screen(ScreenEvent),
    Stats(Box<Stats>),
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
        } else if kind == EventKind::ServerMessage as i32
            && let Ok(message) = pb::ServerMessage::decode(payload.as_slice())
        {
            let _ = self.events.send(Event::Server(Box::new(message)));
        } else if kind == EventKind::Stats as i32
            && let Ok(stats) = Stats::decode(payload.as_slice())
        {
            let _ = self.events.send(Event::Stats(Box::new(stats)));
        }
    }

    fn voice(&self, frame: VoiceFrame) {
        let _ = self.events.send(Event::Voice(frame));
    }

    fn camera(&self, _: CameraFrame) {}

    fn screen_frame(&self, frame: CameraFrame) {
        let _ = self.events.send(Event::Frame(frame));
    }

    fn share_audio(&self, frame: VoiceFrame) {
        let _ = self.events.send(Event::ShareAudio(frame));
    }

    fn screen_event(&self, event: ScreenEvent) {
        let _ = self.events.send(Event::Screen(event));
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

fn on_off(word: &str) -> Option<bool> {
    match word {
        "on" => Some(true),
        "off" => Some(false),
        _ => None,
    }
}

#[derive(Default)]
struct Counts {
    voice: HashMap<u32, u32>,
    share_audio: HashMap<u32, u32>,
    frames: HashMap<u32, u32>,
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args().skip(1).collect();
    let [address, name, transport, packet_file] = args.as_slice() else {
        return Err("usage: media_peer ADDRESS NAME quic|relay PACKET_FILE".into());
    };
    if !address.parse::<SocketAddr>()?.ip().is_loopback() {
        return Err("this test peer only trusts the disposable loopback server".into());
    }
    let transport = match transport.as_str() {
        "quic" => Transport::Quic,
        "relay" => Transport::Relay,
        _ => return Err("transport must be quic or relay".into()),
    };
    let packets = read_packets(packet_file)?;
    let identity = IdentityKey::generate()?;
    let config = ClientConfig {
        client_name: "Rust media interoperability peer".to_owned(),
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
    if client.screen_set_enabled(true) != 0 {
        return Err("screen_set_enabled failed".into());
    }
    let mut options = ConnectOptions {
        address: address.clone(),
        username: name.clone(),
        transport: transport as i32,
        e2ee: true,
        auto_reconnect: true,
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
    if client.connect(&options.encode_to_vec()) != 0 {
        return Err("pinned connection did not start".into());
    }
    let connected = status_until(&rx, Phase::Connected)?;
    println!("connected {} {}", connected.session, connected.transport);
    let mut my_session = connected.session;

    let (lines_tx, lines) = mpsc::channel::<String>();
    thread::spawn(move || {
        for line in io::stdin().lock().lines().map_while(Result::ok) {
            if lines_tx.send(line).is_err() {
                break;
            }
        }
    });

    let mut counts = Counts::default();
    let (mut voice_on, mut share_audio_on, mut need_key) = (false, false, true);
    let (mut voice_seq, mut audio_seq) = (0u16, 0u16);
    // The sequence number of the last voice / share audio packet handed to
    // the client (-1: none yet), for the `boundary` lines.
    let (mut last_voice, mut last_audio) = (-1i32, -1i32);
    // The request that turned self-mute on, until its Result arrives.
    let mut selfmute_req: Option<u32> = None;
    let mut voice_packets = packets.iter().cycle();
    let mut audio_packets = packets.iter().cycle();
    let (mut next_voice, mut next_audio, mut next_video) =
        (Instant::now(), Instant::now(), Instant::now());
    let (mut req, mut keys, mut deltas) = (0u32, 0u32, 0u32);
    let started = Instant::now();
    let deadline = started + Duration::from_secs(300);
    let mut quit = false;
    while !quit && Instant::now() < deadline {
        // Commands.
        while let Ok(line) = lines.try_recv() {
            let words: Vec<&str> = line.split_whitespace().collect();
            let code = match words.as_slice() {
                ["quit"] => {
                    quit = true;
                    continue;
                }
                ["voice", state] if on_off(state).is_some() => {
                    voice_on = on_off(state).unwrap();
                    println!("sent voice 0");
                    continue;
                }
                ["selfmute", state] if on_off(state).is_some() => {
                    req += 1;
                    if on_off(state) == Some(true) {
                        selfmute_req = Some(req);
                    }
                    client.send(
                        &pb::ClientMessage {
                            req,
                            msg: Some(pb::client_message::Msg::UserState(pb::UserStateChange {
                                self_mute: on_off(state),
                                ..Default::default()
                            })),
                        }
                        .encode_to_vec(),
                    ) as i32
                }
                ["mute", session, state] if on_off(state).is_some() => {
                    req += 1;
                    client.send(
                        &pb::ClientMessage {
                            req,
                            msg: Some(pb::client_message::Msg::UserState(pb::UserStateChange {
                                session: session.parse().unwrap_or(0),
                                mute: on_off(state),
                                ..Default::default()
                            })),
                        }
                        .encode_to_vec(),
                    ) as i32
                }
                ["share", "start", audio] => {
                    let audio = *audio == "1";
                    need_key = true;
                    client.screen_start(pb::ScreenShareStart {
                        codec: "vp09.00.10.08".into(),
                        coded_width: 320,
                        coded_height: 180,
                        framerate: 15,
                        has_audio: audio,
                        audio_channels: u32::from(audio),
                        temporal_layers: 1,
                        ..Default::default()
                    })
                }
                ["share", "audio", state] if on_off(state).is_some() => {
                    share_audio_on = on_off(state).unwrap();
                    if !share_audio_on {
                        // Nothing after this one is sent until it is on again.
                        println!("boundary shareaudio {last_audio}");
                    }
                    client.screen_set_audio(share_audio_on)
                }
                ["share", "stop"] => {
                    share_audio_on = false;
                    client.screen_stop()
                }
                ["watch", session] => client.screen_watch(session.parse().unwrap_or(0), true),
                ["unwatch", session] => client.screen_watch(session.parse().unwrap_or(0), false),
                _ => {
                    eprintln!("media_peer: bad command: {line}");
                    continue;
                }
            };
            println!("sent {} {code}", words.first().copied().unwrap_or(""));
        }
        // Voice, every 20 ms, while on (0: sent; -4: queue full; -5: not synced).
        let now = Instant::now();
        if now >= next_voice {
            next_voice += Duration::from_millis(20);
            if next_voice < now {
                next_voice = now;
            }
            if voice_on {
                let packet = voice_packets.next().expect("cycled fixture");
                let code = client.send_voice(0, voice_seq, 0, None, packet);
                if !matches!(code, 0 | -4 | -5) {
                    return Err(format!("send voice: {code}").into());
                }
                if code == 0 {
                    last_voice = i32::from(voice_seq);
                }
                voice_seq = voice_seq.wrapping_add(2);
            }
        }
        // Share audio, every 20 ms, while the share is live and audio is on.
        if now >= next_audio {
            next_audio += Duration::from_millis(20);
            if next_audio < now {
                next_audio = now;
            }
            if share_audio_on && client.screen_share_id() != 0 {
                let packet = audio_packets.next().expect("cycled fixture");
                let code = client.screen_audio(audio_seq, false, packet);
                if !matches!(code, 0 | -4 | -5) {
                    return Err(format!("send share audio: {code}").into());
                }
                if code == 0 {
                    last_audio = i32::from(audio_seq);
                }
                audio_seq = audio_seq.wrapping_add(2);
            }
        }
        // Video, 15 fps, a keyframe first and whenever the server asks.
        if now >= next_video {
            next_video += Duration::from_millis(66);
            if next_video < now {
                next_video = now;
            }
            if client.screen_share_id() != 0 {
                let key = need_key;
                let data = if key { KEY } else { DELTA };
                let stamp = i64::try_from(started.elapsed().as_micros()).unwrap_or(0);
                match client.screen_frame(0, key, 0, stamp, data) {
                    0 => {
                        need_key = false;
                        if key {
                            keys += 1;
                        } else {
                            deltas += 1;
                        }
                    }
                    _ => need_key = true,
                }
            }
        }
        // Events, until the next tick.
        let wait = [next_voice, next_audio, next_video]
            .into_iter()
            .min()
            .unwrap_or(now)
            .saturating_duration_since(Instant::now())
            .min(Duration::from_millis(10));
        match rx.recv_timeout(wait) {
            Ok(Event::Voice(frame)) if !frame.opus.is_empty() => {
                let count = counts.voice.entry(frame.sender).or_default();
                *count += 1;
                if *count == 1 || *count % 25 == 0 {
                    println!("voice {} {} {}", frame.sender, frame.context, count);
                }
                // The first 100 packets of each sender, for the browser to decode.
                if *count <= 100 {
                    let hex: String = frame.opus.iter().map(|b| format!("{b:02x}")).collect();
                    println!("opus {} {hex}", frame.sender);
                }
            }
            Ok(Event::ShareAudio(frame)) if !frame.opus.is_empty() => {
                let count = counts.share_audio.entry(frame.sender).or_default();
                *count += 1;
                if *count == 1 || *count % 25 == 0 {
                    println!("shareaudio {} {}", frame.sender, count);
                }
            }
            Ok(Event::Frame(f)) => {
                let count = counts.frames.entry(f.sender).or_default();
                *count += 1;
                if *count == 1 || f.keyframe || *count % 30 == 0 {
                    println!(
                        "frame {} {} {} {} {} {} {}",
                        f.sender,
                        f.share_id,
                        u8::from(f.keyframe),
                        f.layer,
                        f.temporal,
                        f.data.len(),
                        count
                    );
                }
            }
            Ok(Event::Screen(event)) => match event {
                ScreenEvent::Started { share_id, restart } => {
                    need_key = true;
                    println!("screen started {share_id} {}", u8::from(restart));
                }
                ScreenEvent::Refused { code, .. } => println!("screen refused {code}"),
                ScreenEvent::Ended { invalid_gops, .. } => {
                    println!("screen ended {}", u8::from(invalid_gops));
                }
                ScreenEvent::KeyframeRequested { share_id, layer } => {
                    need_key = true;
                    println!("screen keyframe {share_id} {layer}");
                }
                ScreenEvent::Watch {
                    session,
                    watch,
                    code,
                    ..
                } => println!("screen watch {session} {} {code}", u8::from(watch)),
                ScreenEvent::Audio { on, code } => {
                    println!("screen audio {} {code}", u8::from(on));
                }
            },
            Ok(Event::Stats(s)) => println!(
                "stats {} {} {} {}",
                s.voice_sent, s.voice_dropped_send, s.voice_undecryptable, s.voice_received
            ),
            Ok(Event::Server(message)) => match &message.msg {
                Some(pb::server_message::Msg::Result(r)) => {
                    // The server has applied self-mute: voice this peer sends
                    // from now on (it keeps sending) must not be relayed.
                    if selfmute_req == Some(message.req) {
                        selfmute_req = None;
                        println!("boundary voice {last_voice}");
                    }
                    println!("result {} {}", message.req, r.code);
                }
                Some(pb::server_message::Msg::UserRemoved(u)) => {
                    println!("left {} {}", u.session, u.reason);
                }
                // Or the server's echo of our own self-mute (the client
                // library may number requests itself, so the Result above
                // need not carry our req).
                Some(pb::server_message::Msg::UserState(u))
                    if selfmute_req.is_some()
                        && u.session == my_session
                        && u.self_mute == Some(true) =>
                {
                    selfmute_req = None;
                    println!("boundary voice {last_voice}");
                }
                _ => {}
            },
            Ok(Event::Status(status)) => {
                if status.phase == Phase::Failed as i32 {
                    return Err(format!("{}: {}", status.error_code, status.error).into());
                }
                if status.phase == Phase::Connected as i32 {
                    // A reconnect: the new session id.
                    println!("connected {} {}", status.session, status.transport);
                    my_session = status.session;
                    // The share audio switch is the server's; ours is what the app wants.
                } else {
                    println!("status {}", status.phase);
                }
            }
            _ => {}
        }
    }
    println!("sent-video {keys} {deltas}");
    if client.disconnect() != 0 {
        return Err("disconnect failed".into());
    }
    Ok(())
}

fn main() {
    if let Err(err) = run() {
        eprintln!("media_peer: {err}");
        std::process::exit(1);
    }
}
