use super::{Inner, abi, failure::Failure, mono_ns, net, pb};
use neo_e2ee as crypto;
use neo_wire as wire;
use pb::{client_message::Msg as C, server_message::Msg as S};
use prost::Message;
use rand::Rng;
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::{
    sync::mpsc,
    task::JoinSet,
    time::{interval, timeout},
};

const STEP: Duration = Duration::from_secs(15);
type Outcome<T> = Result<T, Failure>;

pub(crate) struct Live {
    pub session: net::Session,
    pub crypto: Mutex<Option<crypto::Client>>,
    pub stats: Mutex<abi::Stats>,
    pub limit: AtomicU32,
    pub targets: AtomicU32,
    pub voice: mpsc::Sender<Vec<u8>>,
    control: mpsc::Sender<Vec<u8>>,
    sequence: Arc<AtomicU32>,
    own: Mutex<HashMap<u32, Instant>>,
    missed: AtomicU32,
    pub datagrams: AtomicU32,
}
struct Close(net::Session);
impl Drop for Close {
    fn drop(&mut self) {
        self.0.close(0, "disconnected")
    }
}

fn backoff(failures: u32) -> Duration {
    let base = (500u64 << failures.min(5)).min(15_000);
    Duration::from_millis(rand::thread_rng().gen_range(base * 8 / 10..=base * 12 / 10))
}
fn capabilities(config: &abi::ClientConfig, camera: bool, screen: bool) -> Vec<String> {
    let mut caps = Vec::new();
    for cap in &config.capabilities {
        if !matches!(cap.as_str(), "camera-v1" | "screen-share-v2") && !caps.contains(cap) {
            caps.push(cap.clone())
        }
    }
    if !caps.iter().any(|c| c == "e2ee-audio-v1") {
        caps.push("e2ee-audio-v1".into())
    }
    if camera {
        caps.push("camera-v1".into())
    }
    if screen {
        caps.push("screen-share-v2".into())
    }
    caps
}
impl Inner {
    pub fn status(&self, st: &abi::Status) {
        self.sink.event(1, st.encode_to_vec(), false);
        // Avoid logging credentials, peer-supplied reasons, or full server URLs.
        if st.phase != abi::Phase::Idle as i32 {
            let log = abi::Log {
                subsystem: "dial".into(),
                level: if st.error_code.is_empty() {
                    abi::LogLevel::Info
                } else {
                    abi::LogLevel::Warn
                } as i32,
                message: format!("attempt {} {:?} {}", st.attempt, st.phase(), st.error_code)
                    .trim_end()
                    .to_owned(),
                time_unix_us: std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_micros() as i64,
            };
            self.sink
                .event(abi::EventKind::Log as i32, log.encode_to_vec(), true);
        }
    }
    pub fn detach(&self, reconnecting: bool) {
        if self.state.lock().unwrap().live.take().is_some() {
            self.blobs.shutdown();
        }
        if reconnecting {
            self.camera.suspend(&self.sink);
            self.screen.suspend();
        } else {
            self.camera.shutdown(&self.sink);
            self.screen.shutdown(&self.sink);
        }
    }
    pub async fn run(self: &Arc<Self>, mut opts: abi::ConnectOptions) {
        let (mut attempt, mut failures, mut synced) = (0u32, 0u32, false);
        loop {
            attempt = attempt.saturating_add(1);
            let mut status = abi::Status {
                phase: 1,
                attempt,
                ..Default::default()
            };
            self.status(&status);
            let failure = self.attempt(&opts, &mut status).await.unwrap_err();
            if status.phase == 4 {
                failures = 0;
                synced = true;
                opts.link_code.clear();
                opts.admin_token.clear();
            }
            failure.apply(&mut status);
            let reconnecting = synced && !status.fatal && opts.auto_reconnect;
            self.detach(reconnecting);
            if !reconnecting {
                status.phase = 6;
                self.status(&status);
                return;
            }
            let delay = backoff(failures);
            failures = failures.saturating_add(1);
            let (tx, mut rx) = mpsc::channel(1);
            self.state.lock().unwrap().retry = Some(tx);
            status.phase = 5;
            status.attempt = attempt.saturating_add(1);
            status.retry_in_ms = delay.as_millis() as u32;
            self.status(&status);
            tokio::select! {
                _ = tokio::time::sleep(delay) => {},
                _ = rx.recv() => {},
            }
            self.state.lock().unwrap().retry = None;
        }
    }
    async fn attempt(
        self: &Arc<Self>,
        opts: &abi::ConnectOptions,
        st: &mut abi::Status,
    ) -> Outcome<()> {
        let options = net::DialOptions {
            mode: match opts.transport {
                1 => net::DialMode::WebTransport,
                2 => net::DialMode::Relay,
                _ => net::DialMode::Auto,
            },
            pinned_cert_sha256: opts
                .pinned_cert_sha256
                .iter()
                .map(|pin| pin.as_slice().try_into().unwrap())
                .collect(),
            timeout: STEP,
            ..Default::default()
        };
        let net::Dialed {
            session,
            info,
            fallback_reason,
        } = (self.connector)(opts.address.clone(), options).await?;
        let _closing = Close(session.clone());
        st.server = Some(abi::ServerInfo {
            name: info.name,
            version: info.version,
            info_protocol: info.protocol,
            password_required: info.password_required,
            max_users: info.max_users,
            webtransport_url: info.webtransport_url.to_string(),
            has_relay: info.relay_url.is_some(),
            cert_hashes: info.cert_hashes.iter().map(|v| v.to_vec()).collect(),
            ..Default::default()
        });
        st.phase = 2;
        st.transport = match session.transport() {
            net::Transport::WebTransport => 1,
            net::Transport::Relay => 2,
        };
        st.fallback_reason = fallback_reason.unwrap_or_default();
        self.status(st);
        let (control, mut control_rx) = mpsc::channel(1024);
        let (voice, voice_rx) = mpsc::channel(16);
        let live = Arc::new(Live {
            session: session.clone(),
            sequence: self.req.clone(),
            control,
            voice,
            own: Mutex::default(),
            crypto: Mutex::new(Some(crypto::Client::new(crypto::Options {
                request_ids: Some(self.req.clone()),
                ..Default::default()
            }))),
            stats: Mutex::new(abi::Stats {
                transport: st.transport,
                ..Default::default()
            }),
            limit: AtomicU32::new(wire::MAX_VOICE_DATAGRAM as u32),
            targets: AtomicU32::new(1 | (1 << 31)),
            missed: 0.into(),
            datagrams: 0.into(),
        });
        let (mut writer, mut reader) =
            timeout(STEP, session.open_bi(wire::StreamKind::Control as u8))
                .await
                .map_err(|_| net::Error::Timeout)??;
        self.handshake(&live, opts, st, &mut writer, &mut reader)
            .await?;
        self.state.lock().unwrap().live = Some(live.clone());
        st.phase = 4;
        self.status(st);
        self.camera.attach(&live, &self.sink);
        self.screen.attach(&live, &self.sink);
        // Each reader owns its partial frame for the lifetime of the session.
        // Cancelling a read at every tick would corrupt length-prefixed streams.
        let read = async {
            loop {
                let raw = net::read_message(&mut reader).await?;
                let msg = pb::ServerMessage::decode(raw.as_ref())
                    .map_err(|_| Failure::protocol("invalid server message"))?;
                self.apply(&live, st.session, &msg, &raw)?;
            }
        };
        let write = async {
            while let Some(raw) = control_rx.recv().await {
                net::write_message(&mut writer, &raw).await?;
                live.stats.lock().unwrap().bytes_sent += raw.len() as u64;
            }
            Err(Failure::protocol("control queue closed"))
        };
        let datagrams = async {
            loop {
                let bytes = session.receive_datagram().await?;
                live.receive_voice(&self.sink, &bytes, false)
            }
        };
        let streams = async {
            let mut tasks = JoinSet::new();
            loop {
                // Accept includes a stream-kind read. Reaping a completed reader
                // must never cancel a partially accepted stream.
                let (kind, mut recv) = session.accept_uni().await?;
                while tasks.try_join_next().is_some() {}
                if tasks.len() >= 64 {
                    continue;
                }
                let inner = self.clone();
                let live = live.clone();
                tasks.spawn(async move {
                    match wire::StreamKind::from_byte(kind) {
                        Some(wire::StreamKind::VoiceDown) => {
                            while let Ok(bytes) = net::read_message(&mut recv).await {
                                if bytes.len() > wire::MAX_VOICE_BODY {
                                    break;
                                }
                                live.receive_voice(&inner.sink, &bytes, true);
                            }
                        }
                        Some(wire::StreamKind::CameraDown) => {
                            inner.camera.receive(kind, recv, &inner.sink).await;
                        }
                        Some(wire::StreamKind::VideoDown) => {
                            inner.screen.receive(recv, &inner.sink).await;
                        }
                        _ => {}
                    }
                });
            }
        };
        tokio::select! {
            biased;
            result = read => result,
            result = write => result,
            result = datagrams => result,
            result = streams => result,
            _ = live.write_voice(voice_rx) => Err(Failure::protocol("voice queue closed")),
            result = live.tick(self) => result,
            reason = session.closed() => Err(reason.into()),
        }
    }
    async fn handshake(
        &self,
        live: &Live,
        opts: &abi::ConnectOptions,
        st: &mut abi::Status,
        writer: &mut net::SendStream,
        reader: &mut net::ReceiveStream,
    ) -> Outcome<()> {
        let cfg = &self.config;
        let hello = pb::Hello {
            proto_major: 2,
            client_name: if cfg.client_name.is_empty() {
                "Mumble Neo for Mac".into()
            } else {
                cfg.client_name.clone()
            },
            client_version: cfg.client_version.clone(),
            os: cfg.os.clone(),
            max_datagram_size: wire::MAX_VOICE_DATAGRAM as u32,
            capabilities: capabilities(
                cfg,
                cfg.camera && self.camera.enabled(),
                self.screen.enabled(),
            ),
            ..Default::default()
        };
        send_step(writer, C::Hello(hello)).await?;
        let (raw, msg) = read_step(reader).await?;
        let Some(S::ServerHello(sh)) = &msg.msg else {
            return Err(Failure::protocol("expected ServerHello"));
        };
        if sh.proto_major != 2 {
            return Err(Failure::new(
                "protocol-mismatch",
                "Unsupported session protocol",
                true,
            ));
        }
        let server_id: &[u8; 16] = sh
            .server_id
            .as_slice()
            .try_into()
            .map_err(|_| Failure::protocol("invalid server id"))?;
        if sh.challenge.len() != 32 {
            return Err(Failure::protocol("invalid server challenge"));
        }
        self.apply(live, 0, &msg, &raw)?;
        let signed = crypto::auth_transcript(live.session.authority(), &sh.challenge, server_id);
        let sign_fail = || Failure::new("sign-failed", "Identity signature failed", true);
        let signature = self.sink.sign(&signed).map_err(|_| sign_fail())?;
        let announcement = {
            let mut crypto = live.crypto.lock().unwrap();
            let key = crypto
                .as_mut()
                .unwrap()
                .announce_signed(&cfg.identity_spki, server_id, |msg| {
                    self.sink
                        .sign(msg)
                        .map(|s| s.to_vec())
                        .map_err(|_| crypto::Error::SigningFailed)
                })
                .map_err(|_| sign_fail())?;
            if !opts.e2ee {
                *crypto = None
            }
            key
        };
        let auth = pb::Authenticate {
            key_type: 1,
            public_key_spki: cfg.identity_spki.clone(),
            signature: signature.to_vec(),
            username: opts.username.clone(),
            server_password: opts.password.clone(),
            tokens: opts.tokens.clone(),
            key_link_code: opts.link_code.clone(),
            admin_bootstrap_token: opts.admin_token.clone(),
            e2ee_key: Some(pb::E2eeKey {
                dh_public: announcement.dh_public,
                signature: announcement.signature,
                ..Default::default()
            }),
        };
        send_step(writer, C::Authenticate(auth)).await?;
        st.phase = 3;
        self.status(st);
        let info = st.server.as_mut().unwrap();
        info.session_protocol = sh.proto_major;
        loop {
            let (raw, msg) = read_step(reader).await?;
            match &msg.msg {
                Some(S::ServerConfig(config)) => info.config = Some(config.clone()),
                Some(S::ServerSync(sync)) => {
                    if info.config.is_none() || sync.session == 0 {
                        return Err(Failure::protocol("invalid ServerSync"));
                    }
                    st.session = sync.session;
                }
                _ => {}
            }
            self.apply(live, st.session, &msg, &raw)?;
            if st.session != 0 {
                return Ok(());
            }
        }
    }
    fn apply(&self, live: &Live, id: u32, msg: &pb::ServerMessage, raw: &[u8]) -> Outcome<()> {
        live.stats.lock().unwrap().bytes_received += raw.len() as u64;
        live.apply_crypto(&self.sink, msg);
        if self.camera.apply(live, &self.sink, msg) {
            return Ok(());
        }
        self.screen.apply(live, &self.sink, msg);
        if msg.req != 0 && live.own.lock().unwrap().remove(&msg.req).is_some() {
            if let Some(S::Pong(p)) = &msg.msg {
                live.missed.store(0, Ordering::Relaxed);
                let mut stats = live.stats.lock().unwrap();
                stats.control_rtt_ms =
                    ((mono_ns() / 1000).saturating_sub(p.client_time_us) / 1000) as u32;
                stats.server_dgram_recv = p.dgram_recv;
                stats.server_dgram_lost = p.dgram_lost;
            }
            return Ok(());
        }
        match &msg.msg {
            Some(S::SenderKey(_) | S::KeyRequest(_)) => return Ok(()),
            Some(S::ServerConfig(cfg)) => live.limit.store(
                match cfg.max_voice_datagram {
                    0 => 1000,
                    n => n.min(1000),
                },
                Ordering::Relaxed,
            ),
            _ => {}
        }
        self.sink.event(2, raw.to_vec(), false);
        if let Some(S::UserRemoved(user)) = &msg.msg
            && id != 0
            && user.session == id
        {
            return Err(Failure::closed(
                200 + user.reason as u32,
                user.message.clone(),
                0,
            ));
        }
        Ok(())
    }
}

async fn send_step(writer: &mut net::SendStream, msg: C) -> Outcome<()> {
    let raw = pb::ClientMessage {
        req: 0,
        msg: Some(msg),
    }
    .encode_to_vec();
    timeout(STEP, net::write_message(writer, &raw))
        .await
        .map_err(|_| net::Error::Timeout)??;
    Ok(())
}
async fn read_step(reader: &mut net::ReceiveStream) -> Outcome<(bytes::Bytes, pb::ServerMessage)> {
    let raw = timeout(STEP, net::read_message(reader))
        .await
        .map_err(|_| net::Error::Timeout)??;
    let msg = pb::ServerMessage::decode(raw.as_ref())
        .map_err(|_| Failure::protocol("invalid handshake response"))?;
    if let Some(S::Reject(r)) = &msg.msg {
        return Err(Failure::closed(
            100 + r.reason as u32,
            r.message.clone(),
            r.ban_expires_unix,
        ));
    }
    Ok((raw, msg))
}

impl Live {
    fn next(&self) -> u32 {
        loop {
            let req = self
                .sequence
                .fetch_add(1, Ordering::Relaxed)
                .wrapping_add(1);
            if req != 0 {
                return req;
            }
        }
    }
    pub fn send(&self, mut msg: pb::ClientMessage) -> i64 {
        let Ok(slot) = self.control.try_reserve() else {
            return -4;
        };
        msg.req = self.next();
        if let Some(C::VoiceTarget(set)) = &msg.msg
            && (1..=30).contains(&set.id)
        {
            let mut crypto = self.crypto.lock().unwrap();
            if let Some(client) = crypto.as_mut()
                && client
                    .propose_voice_target(set, msg.req, Instant::now())
                    .is_err()
            {
                // Do not change the server audience unless we can track its key rotation.
                return -6;
            }
            slot.send(msg.encode_to_vec());
            self.targets.fetch_or(1 << set.id, Ordering::Release);
        } else {
            slot.send(msg.encode_to_vec());
        }
        msg.req.into()
    }
    pub fn internal(&self, mut msg: pb::ClientMessage) -> bool {
        let Ok(slot) = self.control.try_reserve() else {
            return false;
        };
        if msg.req == 0 {
            msg.req = self.next();
        }
        self.own.lock().unwrap().insert(msg.req, Instant::now());
        slot.send(msg.encode_to_vec());
        true
    }
    async fn tick(&self, inner: &Inner) -> Outcome<()> {
        let started = Instant::now();
        let mut clock = interval(Duration::from_millis(50));
        let mut count = 0u64;
        loop {
            clock.tick().await;
            self.tick_crypto();
            if count.is_multiple_of(100) {
                if self.missed.fetch_add(1, Ordering::Relaxed) >= 3 {
                    return Err(Failure::new(
                        "closed",
                        "The server stopped responding",
                        false,
                    ));
                }
                let now = mono_ns() / 1000;
                self.own
                    .lock()
                    .unwrap()
                    .retain(|_, t| t.elapsed() < Duration::from_secs(60));
                let stats = self.stats.lock().unwrap();
                self.internal(pb::ClientMessage {
                    req: 0,
                    msg: Some(C::Ping(pb::Ping {
                        client_time_us: now,
                        dgram_recv: self.datagrams.load(Ordering::Relaxed),
                        rtt_ms: stats.rtt_ms as f32,
                        rtt_var_ms: stats.rtt_var_ms as f32,
                        ..Default::default()
                    })),
                });
                let _ = self.session.send_datagram(wire::encode_ping(now).into());
            }
            if count != 0 && count.is_multiple_of(20) {
                let mut stats = self.stats.lock().unwrap().clone();
                stats.connected_us = started.elapsed().as_micros() as u64;
                inner.camera.add_stats(self, &mut stats);
                inner.sink.event(3, stats.encode_to_vec(), true);
            }
            count += 1;
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn filters_capabilities() {
        let cfg = abi::ClientConfig {
            capabilities: ["camera-v1", "x", "x", "screen-share-v2"]
                .map(String::from)
                .to_vec(),
            ..Default::default()
        };
        assert_eq!(capabilities(&cfg, false, false), ["x", "e2ee-audio-v1"]);
        assert_eq!(
            capabilities(&cfg, true, false),
            ["x", "e2ee-audio-v1", "camera-v1"]
        );
        assert_eq!(
            capabilities(&cfg, false, true),
            ["x", "e2ee-audio-v1", "screen-share-v2"]
        );
    }
    #[test]
    fn reconnect_jitter_is_bounded() {
        for n in 0..50 {
            let ms = backoff(n).as_millis();
            let base = (500u128 << n.min(5)).min(15000);
            assert!((base * 8 / 10..=base * 12 / 10).contains(&ms))
        }
    }
}
