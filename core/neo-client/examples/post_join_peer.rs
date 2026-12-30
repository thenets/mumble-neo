//! A Rust peer for the post-join interoperability suite
//! (core/interop/web/post-join.mjs, started by core/interop/web/post-join.sh).
//!
//! It joins like web_peer, then reads one command per line on stdin and
//! prints one line per event it receives, so a Node test can drive it next
//! to a real browser:
//!
//!   in:  text CHANNEL MESSAGE | dm SESSION MESSAGE | create|temp PARENT NAME
//!        move CHANNEL | comment TEXT | plugin SESSION ID DATA | perm CHANNEL
//!        quit
//!   out: connected SESSION TRANSPORT | text ACTOR MESSAGE
//!        channel ID PARENT NAME | removed ID | user SESSION CHANNEL NAME COMMENT
//!        left SESSION | plugin SENDER ID DATA | perm CHANNEL BITS
//!        result REQ CODE CHANNEL | sent REQ
use std::{
    env,
    io::{self, BufRead},
    net::SocketAddr,
    sync::{Arc, mpsc},
    thread,
    time::{Duration, Instant},
};

use neo_client::{CameraFrame, Client, Sink, VoiceFrame};
use neo_e2ee::IdentityKey;
use neo_proto::libneo::v1::{ClientConfig, ConnectOptions, EventKind, Phase, Status, Transport};
use neo_proto::neo::v1 as pb;
use prost::Message;

enum Event {
    Status(Box<Status>),
    Server(Box<pb::ServerMessage>),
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
        }
    }

    fn voice(&self, _: VoiceFrame) {}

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

/// One line per event; spaces inside free text stay, newlines cannot occur.
fn describe(message: &pb::ServerMessage) -> Option<String> {
    use pb::server_message::Msg::*;
    Some(match message.msg.as_ref()? {
        Text(t) => format!("text {} {}", t.actor, t.message),
        ChannelState(c) => format!(
            "channel {} {} {}",
            c.channel_id,
            c.parent.map_or(-1, i64::from),
            c.name.clone().unwrap_or_default()
        ),
        ChannelRemoved(c) => format!("removed {}", c.channel_id),
        UserState(u) => format!(
            "user {} {} {} {}",
            u.session,
            u.channel_id.map_or(-1, i64::from),
            u.name.clone().unwrap_or_default(),
            u.comment.clone().unwrap_or_default()
        ),
        UserRemoved(u) => format!("left {} {} {}", u.session, u.reason, u.message),
        PluginData(p) => format!(
            "plugin {} {} {}",
            p.sender,
            p.data_id,
            String::from_utf8_lossy(&p.data)
        ),
        Permission(p) => format!("perm {} {}", p.channel_id, p.permissions),
        Result(r) => format!("result {} {} {}", message.req, r.code, r.channel_id),
        _ => return None,
    })
}

fn command(line: &str, req: u32) -> Option<pb::ClientMessage> {
    use pb::client_message::Msg;
    let (verb, rest) = line.split_once(' ').unwrap_or((line, ""));
    let msg = match verb {
        "text" => {
            let (channel, text) = rest.split_once(' ')?;
            Msg::Text(pb::TextMessageSend {
                channel_ids: vec![channel.parse().ok()?],
                message: text.to_owned(),
                ..Default::default()
            })
        }
        "dm" => {
            let (session, text) = rest.split_once(' ')?;
            Msg::Text(pb::TextMessageSend {
                sessions: vec![session.parse().ok()?],
                message: text.to_owned(),
                ..Default::default()
            })
        }
        "create" | "temp" => {
            let (parent, name) = rest.split_once(' ')?;
            Msg::ChannelCreate(pb::ChannelCreate {
                parent: parent.parse().ok()?,
                name: name.to_owned(),
                temporary: verb == "temp",
                ..Default::default()
            })
        }
        "move" => Msg::UserState(pb::UserStateChange {
            channel_id: Some(rest.parse().ok()?),
            ..Default::default()
        }),
        "comment" => Msg::UserState(pb::UserStateChange {
            comment: Some(rest.to_owned()),
            ..Default::default()
        }),
        "plugin" => {
            let mut parts = rest.splitn(3, ' ');
            let session: u32 = parts.next()?.parse().ok()?;
            Msg::PluginData(pb::PluginDataSend {
                receivers: vec![session],
                data_id: parts.next()?.to_owned(),
                data: parts.next()?.as_bytes().to_vec(),
            })
        }
        "perm" => Msg::PermissionQuery(pb::PermissionQuery {
            channel_id: rest.parse().ok()?,
        }),
        _ => return None,
    };
    Some(pb::ClientMessage {
        req,
        msg: Some(msg),
    })
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args().skip(1).collect();
    let (address, name, transport, seed) = match args.as_slice() {
        [a, n, t] => (a, n, t, None),
        [a, n, t, s] => (a, n, t, Some(s.parse::<u8>()?)),
        _ => return Err("usage: post_join_peer ADDRESS NAME quic|relay [SEED]".into()),
    };
    if !address.parse::<SocketAddr>()?.ip().is_loopback() {
        return Err("this test peer only trusts the disposable loopback server".into());
    }
    let transport = match transport.as_str() {
        "quic" => Transport::Quic,
        "relay" => Transport::Relay,
        _ => return Err("transport must be quic or relay".into()),
    };
    // A SEED makes the identity (and so the fingerprint) the same on every
    // run: a second peer with it replaces the first.
    let identity = match seed {
        Some(seed) => {
            let mut bytes = [seed; 32];
            bytes[0] = 1;
            IdentityKey::from_bytes(&bytes)?
        }
        None => IdentityKey::generate()?,
    };
    let config = ClientConfig {
        client_name: "Rust post-join peer".to_owned(),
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

    let (lines_tx, lines) = mpsc::channel::<String>();
    thread::spawn(move || {
        for line in io::stdin().lock().lines().map_while(Result::ok) {
            if lines_tx.send(line).is_err() {
                break;
            }
        }
    });

    let mut req = 0_u32;
    let deadline = Instant::now() + Duration::from_secs(180);
    while Instant::now() < deadline {
        match lines.try_recv() {
            Ok(line) if line.trim() == "quit" => break,
            Ok(line) => {
                req += 1;
                match command(line.trim_end(), req) {
                    Some(message) => {
                        let code = client.send(&message.encode_to_vec());
                        println!("sent {req} {code}");
                    }
                    None => eprintln!("post_join_peer: bad command: {line}"),
                }
                continue;
            }
            Err(mpsc::TryRecvError::Disconnected) => break,
            Err(mpsc::TryRecvError::Empty) => {}
        }
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(Event::Server(message)) => {
                if let Some(line) = describe(&message) {
                    println!("{line}");
                }
            }
            Ok(Event::Status(status)) if status.phase == Phase::Failed as i32 => {
                return Err(format!("{}: {}", status.error_code, status.error).into());
            }
            _ => {}
        }
    }
    if client.disconnect() != 0 {
        return Err("disconnect failed".into());
    }
    Ok(())
}

fn main() {
    if let Err(err) = run() {
        eprintln!("post_join_peer: {err}");
        std::process::exit(1);
    }
}
