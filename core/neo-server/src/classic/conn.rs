//! One classic Mumble connection and the neo session that serves it (Go:
//! `bridge/conn.go`): the TLS handshake, Version and Authenticate, the neo
//! join through a pipe, the snapshot in murmur's order, then both
//! directions translated until either side ends.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use neo_proto::neo::v1 as npb;
use npb::{client_message::Msg as Cm, server_message::Msg as Sm};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, BufReader, DuplexStream};
use tokio::sync::{mpsc, watch};

use super::crypt::{BLOCK_SIZE, CryptState};
use super::gateway::{Gateway, Log, SERVER_VERSION};
use super::neo::{DialError, NeoOptions, dial_neo, write_client};
use super::pb;
use super::pipe::{PipeClient, PipeOptions, new_pipe};
use super::text::{html_to_markdown, markdown_to_html};
use super::translate::{
    channel_to_mumble, classic_bandwidth, denied_text, opus_bitrate_cap, reject_to_mumble,
    result_to_denied, text_to_mumble, user_removed_to_mumble, user_state_from_mumble,
    user_to_mumble, voice_target_from_mumble,
};
use super::udp::UdpServer;
use super::wire::{self, Audio, Direction, Format, Message, MessageType, Payload};

/// Timing of a classic connection (Go: the same names).
pub const TLS_TIMEOUT: Duration = Duration::from_secs(10);
pub const AUTH_TIMEOUT: Duration = Duration::from_secs(15);
pub const JOIN_TIMEOUT: Duration = Duration::from_secs(15);
/// Drops a classic client that sent nothing over TCP for this long. Mumble
/// clients send a TCP Ping every 5 s whatever the UDP state; 30 s is
/// murmur's default timeout.
pub const CLASSIC_TIMEOUT: Duration = Duration::from_secs(30);
/// Bounds one TCP write to a classic client: one that stops reading is
/// dropped rather than stalling its neo session.
pub const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
/// Keeps the neo session alive (the session layer removes a session that
/// sends no control message for 60 s).
const NEO_PING_EVERY: Duration = Duration::from_secs(15);
/// Runs the e2ee client's timers.
const TICK_EVERY: Duration = Duration::from_millis(50);
/// Ask a client for its encrypt IV once its UDP packets failed to decrypt
/// for this long, at most this often (murmur's 5 s).
const RESYNC_AFTER: Duration = Duration::from_secs(5);
/// The largest control frame accepted from a classic client (a text
/// message with an inline image is the big one).
const MAX_CLASSIC_FRAME: usize = 1 << 20;
/// Forgets requests whose Result never came.
const PENDING_TTL: Duration = Duration::from_secs(60);
/// Classic frames queued for the writer.
const OUT_QUEUE: usize = 1024;
/// How long a closing connection may take to write what was queued (a
/// Reject, a kick's UserRemove) before the socket closes.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

/// CodecVersion.alpha as murmur sends it (CELT 0.7.0's bitstream version,
/// 0x8000000b); modern clients only look at opus.
const CODEC_ALPHA_CELT: i32 = -2147483637;

/// What admin dialogs the gateway does not bridge yet get.
pub const NOT_SUPPORTED: &str =
    "This is not available to classic Mumble clients on this server yet; use the web client.";

/// One of the gateway's own neo requests awaiting its Result, so a refusal
/// becomes a PermissionDenied naming what was refused.
struct PendingReq {
    at: Instant,
    name: String,
}

#[derive(Default)]
pub(crate) struct CryptBox {
    pub(crate) state: Option<CryptState>,
    last_request: Option<Instant>,
}

#[derive(Default)]
pub(crate) struct UdpState {
    /// The client's learnt UDP address.
    pub(crate) addr: Option<SocketAddr>,
    /// Send voice over the TCP tunnel.
    pub(crate) tunnel: bool,
}

/// One neo sender's frame numbering for the classic client.
#[derive(Default)]
pub(crate) struct RxSender {
    init: bool,
    last_seq: u16,
    frame: u64,
    ended: bool,
}

impl RxSender {
    /// Maps a neo seq (10 ms units, 16 bits, restarting anywhere at a new
    /// spurt) to a Mumble frame number (10 ms units too, but never going
    /// backwards for a speaker: Mumble's jitter buffer orders by it).
    pub(crate) fn advance(&mut self, seq: u16) -> u64 {
        if self.init {
            let d = seq.wrapping_sub(self.last_seq) as i16;
            if d > 0 && d <= 1000 {
                self.frame += d as u64;
            } else if d != 0 {
                self.frame += 2;
            }
        }
        self.init = true;
        self.last_seq = seq;
        self.frame
    }

    pub(crate) fn ended_flag(&self) -> bool {
        self.ended
    }

    pub(crate) fn last(&self) -> u16 {
        self.last_seq
    }

    pub(crate) fn set_ended(&mut self, ended: bool) {
        self.ended = ended;
    }
}

/// The neo side of an admitted connection.
pub(crate) struct Neo {
    w: tokio::sync::Mutex<DuplexStream>,
    req: Arc<AtomicU32>,
    pub(crate) e2: Mutex<neo_e2ee::Client>,
    pub(crate) pipe: PipeClient,
}

/// One classic connection.
pub struct Conn {
    pub(crate) id: u64,
    /// The TCP peer (an IPv4-mapped address as IPv4).
    pub(crate) remote: SocketAddr,
    pub(crate) log: Log,
    closed: watch::Sender<bool>,
    close_once: AtomicBool,
    pub(crate) udp: Option<Arc<UdpServer>>,
    // Set by the handshake.
    pub(crate) format: Mutex<Format>,
    /// The user name and client version the client announced (for the log).
    client: OnceLock<(String, String)>,
    has_cert: AtomicBool,
    pub(crate) session: AtomicU32,
    /// The normaliser's bitrate ceiling, from the server's max_bandwidth
    /// (which an admin can change at run time).
    pub(crate) reenc_bps: AtomicI64,
    pub(crate) crypt: Mutex<CryptBox>,
    pub(crate) udp_state: Mutex<UdpState>,
    links: Mutex<HashMap<u32, Vec<u32>>>,
    pending: Mutex<HashMap<u32, PendingReq>>,
    pub(crate) rx: Mutex<HashMap<u32, RxSender>>,
    pub(crate) voice_tx: mpsc::Sender<Audio>,
    pub(crate) voice_rx: Mutex<Option<mpsc::Receiver<Audio>>>,
    out: mpsc::Sender<Vec<u8>>,
    pub(crate) neo: OnceLock<Neo>,
    pub(crate) tcp_in: AtomicU32,
    pub(crate) udp_in: AtomicU32,
    /// The gateway's test hook ([`super::gateway::Options::message_hook`]).
    message_hook: OnceLock<super::gateway::MessageHook>,
}

impl Conn {
    /// A connection from `remote`, and the receiving end of its classic
    /// frame queue (the writer's).
    pub(crate) fn new(
        id: u64,
        remote: SocketAddr,
        udp: Option<Arc<UdpServer>>,
        log: Log,
    ) -> (Arc<Conn>, mpsc::Receiver<Vec<u8>>) {
        let (out, out_rx) = mpsc::channel(OUT_QUEUE);
        let (voice_tx, voice_rx) = mpsc::channel(64);
        let (closed, _) = watch::channel(false);
        let c = Arc::new(Conn {
            id,
            remote: super::udp::canonical(remote),
            log,
            closed,
            close_once: AtomicBool::new(false),
            udp,
            format: Mutex::new(Format::Legacy),
            client: OnceLock::new(),
            has_cert: AtomicBool::new(false),
            session: AtomicU32::new(0),
            reenc_bps: AtomicI64::new(0),
            crypt: Mutex::new(CryptBox::default()),
            udp_state: Mutex::new(UdpState::default()),
            links: Mutex::new(HashMap::new()),
            pending: Mutex::new(HashMap::new()),
            rx: Mutex::new(HashMap::new()),
            voice_tx,
            voice_rx: Mutex::new(Some(voice_rx)),
            out,
            neo: OnceLock::new(),
            tcp_in: AtomicU32::new(0),
            udp_in: AtomicU32::new(0),
            message_hook: OnceLock::new(),
        });
        (c, out_rx)
    }

    /// Ends both sides (idempotent). A non-empty reason is logged.
    pub fn close(&self, reason: &str) {
        if self.close_once.swap(true, Ordering::SeqCst) {
            return;
        }
        if !reason.is_empty() {
            (self.log)(&format!(
                "classic connection closed component=mumble-classic remote={} reason={reason:?}",
                self.remote
            ));
        }
        self.closed.send_replace(true);
        if let Some(n) = self.neo.get() {
            n.pipe.close();
        }
        if let Some(u) = &self.udp {
            u.remove(self);
        }
    }

    pub fn is_closed(&self) -> bool {
        *self.closed.borrow()
    }

    /// Resolves once the connection is closing.
    pub async fn wait_closed(&self) {
        let mut rx = self.closed.subscribe();
        let _ = rx.wait_for(|c| *c).await;
    }

    fn frame(m: &Message) -> Vec<u8> {
        let f = wire::encode_message(m);
        let mut b = Vec::with_capacity(wire::HEADER_SIZE + f.payload.len());
        wire::append_frame(&mut b, f.message_type, &f.payload);
        b
    }

    /// Queues one message for the classic client, waiting while the queue
    /// is full (the writer drops a client that stops reading).
    pub(crate) async fn send(&self, m: impl Into<Message>) {
        self.send_raw(Conn::frame(&m.into())).await
    }

    async fn send_raw(&self, b: Vec<u8>) {
        if self.is_closed() {
            return;
        }
        tokio::select! {
            r = self.out.send(b) => {
                if r.is_err() {
                    self.close("write: connection closed");
                }
            }
            () = self.wait_closed() => {}
        }
    }

    /// [`send`](Self::send) from code that cannot wait: a full queue ends
    /// the connection.
    pub(crate) fn try_send(&self, m: impl Into<Message>) {
        if self.is_closed() {
            return;
        }
        if self.out.try_send(Conn::frame(&m.into())).is_err() {
            self.close("write: the client is not reading");
        }
    }

    /// Queues a raw UDPTunnel frame (voice through the TCP tunnel).
    pub(crate) async fn send_tunnel(&self, pkt: &[u8]) {
        let mut b = Vec::with_capacity(wire::HEADER_SIZE + pkt.len());
        wire::append_frame(&mut b, MessageType::UDP_TUNNEL, pkt);
        self.send_raw(b).await
    }

    // ─── neo ────────────────────────────────────────────────────────────

    fn next_req(n: &Neo) -> u32 {
        loop {
            let id = n.req.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
            if id != 0 {
                return id;
            }
        }
    }

    /// Sends one neo control message; a failure ends the connection.
    async fn neo_send(&self, m: npb::ClientMessage) {
        let Some(n) = self.neo.get() else { return };
        let mut w = n.w.lock().await;
        if let Err(e) = write_client(&mut *w, &m).await {
            drop(w);
            self.close(&format!("neo send: {e}"));
        }
    }

    /// Sends a neo request with a fresh request id.
    async fn neo_request(&self, msg: Cm) {
        let Some(n) = self.neo.get() else { return };
        let req = Conn::next_req(n);
        self.neo_send(npb::ClientMessage {
            req,
            msg: Some(msg),
        })
        .await
    }

    /// Sends a neo request whose refusal the classic client should hear
    /// about; `name` is what a ChannelName or UserName denial shows.
    async fn request(&self, msg: Cm, name: &str) {
        let Some(n) = self.neo.get() else { return };
        let req = Conn::next_req(n);
        self.pending.lock().unwrap().insert(
            req,
            PendingReq {
                at: Instant::now(),
                name: name.to_string(),
            },
        );
        self.neo_send(npb::ClientMessage {
            req,
            msg: Some(msg),
        })
        .await
    }

    /// Sends what the e2ee client queued (sender keys, key requests, voice
    /// targets).
    pub(crate) async fn pump(&self) {
        let Some(n) = self.neo.get() else { return };
        let msgs = n.e2.lock().unwrap().drain_messages();
        for m in msgs {
            self.neo_send(m).await;
        }
    }

    // ─── handshake ──────────────────────────────────────────────────────

    /// Runs the connection to its end.
    pub(crate) async fn serve<S>(
        self: &Arc<Self>,
        g: &Arc<Gateway>,
        tls: S,
        peer_cert: Option<Vec<u8>>,
        out_rx: mpsc::Receiver<Vec<u8>>,
    ) where
        S: AsyncRead + AsyncWrite + Send + Unpin + 'static,
    {
        if let Some(hook) = &g.opts.message_hook {
            let _ = self.message_hook.set(hook.clone());
        }
        let (r, w) = tokio::io::split(tls);
        let writer = tokio::spawn(writer(self.clone(), w, out_rx));
        let mut reader = wire::Reader::new(r);
        reader.set_max_frame_size(MAX_CLASSIC_FRAME);
        let joined = tokio::select! {
            j = self.handshake(g, &mut reader, peer_cert) => j,
            () = self.wait_closed() => Err("closed".into()),
        };
        g.authenticated(self, joined.is_ok());
        match joined {
            Ok(neo_read) => {
                let (name, version) = self.client.get().cloned().unwrap_or_default();
                (self.log)(&format!(
                    "classic Mumble client joined component=mumble-classic remote={} session={} name={name:?} version={version:?} udp_format={} certificate={}",
                    self.remote,
                    self.session.load(Ordering::SeqCst),
                    *self.format.lock().unwrap(),
                    self.has_cert.load(Ordering::SeqCst),
                ));
                self.run(reader, neo_read).await;
            }
            Err(e) => {
                (self.log)(&format!(
                    "{}classic handshake failed component=mumble-classic remote={} err={:?}",
                    crate::slog::DEBUG,
                    self.remote,
                    e.to_string()
                ));
                self.close("");
            }
        }
        self.close("");
        let _ = writer.await;
    }

    async fn handshake<R: AsyncRead + Unpin>(
        self: &Arc<Self>,
        g: &Arc<Gateway>,
        reader: &mut wire::Reader<R>,
        peer_cert: Option<Vec<u8>>,
    ) -> Result<BufReader<DuplexStream>, String> {
        let deadline = tokio::time::Instant::now() + AUTH_TIMEOUT;
        // Murmur speaks first.
        let release = if g.opts.version.is_empty() {
            "mumble-neo".to_string()
        } else {
            format!("mumble-neo {}", g.opts.version)
        };
        self.send(wire::version_message(SERVER_VERSION, &release, "", ""))
            .await;
        let mut vmsg: Option<pb::Version> = None;
        let auth = loop {
            let got = tokio::time::timeout_at(deadline, reader.read_message())
                .await
                .map_err(|_| "before Authenticate: timed out".to_string())?
                .map_err(|e| format!("before Authenticate: {e}"))?;
            match got.1 {
                Some(Message::Version(v)) => vmsg = Some(v),
                Some(Message::Authenticate(a)) => break a,
                _ => {}
            }
        };
        let version = wire::version_of(vmsg.as_ref());
        *self.format.lock().unwrap() = wire::format_for(version);
        let username = auth.username.clone().unwrap_or_default();
        let _ = self.client.set((username.clone(), version.to_string()));

        let key = match self.identity(g, peer_cert).await {
            Ok(k) => k,
            Err(e) => {
                self.send(pb::Reject {
                    r#type: Some(pb::reject::RejectType::None as i32),
                    reason: Some("The server could not load your identity.".into()),
                })
                .await;
                return Err(e);
            }
        };

        let req = Arc::new(AtomicU32::new(0));
        let mut e2 = neo_e2ee::Client::new(neo_e2ee::Options {
            request_ids: Some(req.clone()),
            ..Default::default()
        });
        let (srv, mut cli) = new_pipe(PipeOptions {
            remote: self.remote,
            authority: g.opts.authority.clone(),
            bridged: true,
        });
        let m = g.opts.manager.clone();
        tokio::spawn(async move { m.serve(srv).await });
        let (mut cw, cr) = cli.take_control();
        let mut cr = BufReader::new(cr);
        let closer = cli.closer();

        let (mut client_name, client_version, mut os) =
            ("Mumble".to_string(), version.to_string(), String::new());
        if let Some(v) = &vmsg {
            if let Some(r) = v.release.as_deref().filter(|r| !r.is_empty()) {
                client_name = r.to_string();
            }
            os = format!(
                "{} {}",
                v.os.as_deref().unwrap_or(""),
                v.os_version.as_deref().unwrap_or("")
            )
            .trim()
            .to_string();
        }
        let dialed = tokio::time::timeout(
            JOIN_TIMEOUT,
            dial_neo(
                &mut cw,
                &mut cr,
                NeoOptions {
                    key: &key,
                    authority: &g.opts.authority,
                    name: &username,
                    password: auth.password.as_deref().unwrap_or(""),
                    tokens: auth.tokens.clone(),
                    client_name: &client_name,
                    client_version: &client_version,
                    os: &os,
                },
                |sid| {
                    e2.announce(&key, sid)
                        .map(|a| a.authenticate_key())
                        .map_err(|e| format!("e2ee announce: {e:?}"))
                },
            ),
        )
        .await
        .unwrap_or_else(|_| Err(DialError::Other("neo join: timed out".into())));
        let snap = match dialed {
            Ok((_, snap)) => snap,
            Err(DialError::Reject(rj)) => {
                closer.close();
                self.send(reject_to_mumble(&rj, self.has_cert.load(Ordering::SeqCst)))
                    .await;
                return Err(format!(
                    "neo join refused: {}",
                    npb::RejectReason::try_from(rj.reason)
                        .map(|r| r.as_str_name())
                        .unwrap_or("?")
                ));
            }
            Err(DialError::Other(e)) => {
                closer.close();
                self.send(pb::Reject {
                    r#type: Some(pb::reject::RejectType::None as i32),
                    reason: Some("The server could not complete the join.".into()),
                })
                .await;
                return Err(format!("neo join: {e}"));
            }
        };
        let _ = self.neo.set(Neo {
            w: tokio::sync::Mutex::new(cw),
            req,
            e2: Mutex::new(e2),
            pipe: cli,
        });
        if self.is_closed() {
            // Closed while joining: the pipe was not there to close then.
            closer.close();
            return Err("closed".into());
        }

        let cs = CryptState::generate().map_err(|e| format!("crypt: {e:?}"))?;
        self.crypt.lock().unwrap().state = Some(cs);
        if let Some(u) = &self.udp {
            // Before CryptSetup: the client pings over UDP right after it.
            u.add(self);
        }
        self.send_snapshot(snap).await?;
        Ok(cr)
    }

    /// The neo key for this connection: the stored one for the client's
    /// certificate, or a fresh one for a guest without a certificate.
    async fn identity(
        &self,
        g: &Gateway,
        peer_cert: Option<Vec<u8>>,
    ) -> Result<neo_e2ee::IdentityKey, String> {
        let (fresh, d) = super::identity::generate()?;
        let (Some(cert), Some(ids)) = (peer_cert, g.opts.identities.clone()) else {
            return Ok(fresh);
        };
        self.has_cert.store(true, Ordering::SeqCst);
        let hash = super::identity::cert_hash(&cert);
        let der = super::identity::marshal_pkcs8(&fresh, &d);
        let stored = tokio::time::timeout(
            Duration::from_secs(5),
            tokio::task::spawn_blocking(move || ids.classic_identity(&hash, &der)),
        )
        .await
        .map_err(|_| "classic identity: timed out".to_string())?
        .map_err(|e| format!("classic identity: {e}"))?
        .map_err(|e| format!("classic identity: {e}"))?;
        super::identity::parse_pkcs8(&stored)
    }

    /// Gives the e2ee client the neo snapshot and sends the classic client
    /// its equivalent, in murmur's order: CryptSetup, CodecVersion, the
    /// channels (parents first, then their links once every channel
    /// exists), the users, ServerSync, ServerConfig, SuggestConfig.
    async fn send_snapshot(&self, sync: Vec<npb::ServerMessage>) -> Result<(), String> {
        let n = self.neo.get().expect("joined");
        let mut msgs: Vec<Message> = Vec::new();
        {
            let cb = self.crypt.lock().unwrap();
            let cs = cb.state.as_ref().expect("crypt state");
            msgs.push(
                pb::CryptSetup {
                    key: Some(cs.key().to_vec()),
                    client_nonce: Some(cs.decrypt_iv().to_vec()),
                    server_nonce: Some(cs.encrypt_iv().to_vec()),
                }
                .into(),
            );
        }
        msgs.push(
            pb::CodecVersion {
                alpha: CODEC_ALPHA_CELT,
                beta: 0,
                prefer_alpha: true,
                opus: Some(true),
            }
            .into(),
        );
        let mut cfg: Option<npb::ServerConfig> = None;
        let mut links: Vec<Message> = Vec::new();
        let mut users: Vec<Message> = Vec::new();
        let mut ss: Option<npb::ServerSync> = None;
        let mut opened = Vec::new();
        let now = Instant::now();
        for sm in &sync {
            opened.extend(n.e2.lock().unwrap().apply_message(sm, now));
            match &sm.msg {
                Some(Sm::ServerConfig(c)) => cfg = Some(c.clone()),
                Some(Sm::ChannelState(ch)) => {
                    self.links
                        .lock()
                        .unwrap()
                        .insert(ch.channel_id, ch.links.clone());
                    msgs.push(channel_to_mumble(ch, false).into());
                    if !ch.links.is_empty() {
                        links.push(
                            pb::ChannelState {
                                channel_id: Some(ch.channel_id),
                                links: ch.links.clone(),
                                ..Default::default()
                            }
                            .into(),
                        );
                    }
                }
                Some(Sm::UserState(u)) => users.push(user_to_mumble(u).into()),
                Some(Sm::ServerSync(s)) => ss = Some(s.clone()),
                _ => {}
            }
        }
        let ss = ss.ok_or("neo sync without ServerSync")?;
        self.session.store(ss.session, Ordering::SeqCst);
        let cfg = cfg.unwrap_or_default();
        self.reenc_bps
            .store(opus_bitrate_cap(cfg.max_bandwidth), Ordering::SeqCst);
        msgs.extend(links);
        msgs.extend(users);
        let bw = classic_bandwidth(cfg.max_bandwidth);
        msgs.push(
            pb::ServerSync {
                session: Some(ss.session),
                welcome_text: Some(markdown_to_html(&ss.welcome_text)),
                permissions: Some(ss.root_permissions),
                max_bandwidth: (bw != 0).then_some(bw),
            }
            .into(),
        );
        msgs.push(server_config_to_mumble(&cfg).into());
        if cfg.suggest_positional || cfg.suggest_push_to_talk {
            msgs.push(
                pb::SuggestConfig {
                    positional: Some(cfg.suggest_positional),
                    push_to_talk: Some(cfg.suggest_push_to_talk),
                    ..Default::default()
                }
                .into(),
            );
        }
        for m in msgs {
            self.send(m).await;
        }
        self.pump().await;
        for o in opened {
            self.deliver(o).await;
        }
        if self.is_closed() {
            return Err("closed".into());
        }
        Ok(())
    }

    // ─── running ────────────────────────────────────────────────────────

    /// Serves an admitted connection until either side ends.
    async fn run<R: AsyncRead + Unpin>(
        self: &Arc<Self>,
        mut reader: wire::Reader<R>,
        neo_read: BufReader<DuplexStream>,
    ) {
        let mut tasks = tokio::task::JoinSet::new();
        tasks.spawn(self.clone().neo_loop(neo_read));
        tasks.spawn(self.clone().datagram_loop());
        tasks.spawn(self.clone().uni_loop());
        tasks.spawn(self.clone().voice_loop());
        tasks.spawn(self.clone().timers());
        self.classic_loop(&mut reader).await;
        self.close("");
        while tasks.join_next().await.is_some() {}
        if let Some(n) = self.neo.get() {
            n.e2.lock().unwrap().reset();
        }
    }

    /// Reads the classic client's control messages.
    async fn classic_loop<R: AsyncRead + Unpin>(&self, reader: &mut wire::Reader<R>) {
        loop {
            let got = tokio::select! {
                r = tokio::time::timeout(CLASSIC_TIMEOUT, reader.read_message()) => r,
                () = self.wait_closed() => return,
            };
            match got {
                Err(_) => {
                    self.close("classic client timed out");
                    return;
                }
                Ok(Err(_)) => {
                    self.close("classic client disconnected");
                    return;
                }
                Ok(Ok((_, None))) => continue, // a type this server does not know
                Ok(Ok((t, Some(m)))) => {
                    if let Some(hook) = self.message_hook.get() {
                        hook(&m);
                    }
                    self.handle_classic(t, m).await
                }
            }
            if self.is_closed() {
                return;
            }
        }
    }

    /// Reads the neo session's control messages.
    async fn neo_loop(self: Arc<Self>, mut r: BufReader<DuplexStream>) {
        let n = self.neo.get().expect("joined");
        loop {
            let got = tokio::select! {
                r = crate::session::read_frame::<npb::ServerMessage, _>(&mut r) => r,
                () = self.wait_closed() => return,
            };
            let Ok(sm) = got else {
                self.close("neo session ended");
                return;
            };
            let opened = n.e2.lock().unwrap().apply_message(&sm, Instant::now());
            self.pump().await;
            for o in opened {
                self.deliver(o).await;
            }
            self.handle_neo(sm).await;
        }
    }

    /// Runs the e2ee client's timers and keeps the neo session alive.
    async fn timers(self: Arc<Self>) {
        let n = self.neo.get().expect("joined");
        let mut tick = tokio::time::interval(TICK_EVERY);
        let mut ping =
            tokio::time::interval_at(tokio::time::Instant::now() + NEO_PING_EVERY, NEO_PING_EVERY);
        loop {
            tokio::select! {
                () = self.wait_closed() => return,
                _ = tick.tick() => {
                    n.e2.lock().unwrap().tick(Instant::now());
                    self.pump().await;
                }
                _ = ping.tick() => {
                    let us = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map_or(0, |d| d.as_micros() as u64);
                    self.neo_request(Cm::Ping(npb::Ping { client_time_us: us, ..Default::default() })).await;
                    let now = Instant::now();
                    self.pending
                        .lock()
                        .unwrap()
                        .retain(|_, p| now.duration_since(p.at) <= PENDING_TTL);
                }
            }
        }
    }

    // ─── neo → classic ──────────────────────────────────────────────────

    async fn handle_neo(&self, sm: npb::ServerMessage) {
        match sm.msg {
            Some(Sm::ChannelState(ch)) => {
                {
                    let mut links = self.links.lock().unwrap();
                    let mut l = links.get(&ch.channel_id).cloned().unwrap_or_default();
                    // A full list (the snapshot form) replaces; Go tells an
                    // empty list from none, proto3 cannot: an empty one with
                    // no add or remove is no change.
                    if !ch.links.is_empty() {
                        l = ch.links.clone();
                    }
                    for id in &ch.links_add {
                        if !l.contains(id) {
                            l.push(*id);
                        }
                    }
                    l.retain(|x| !ch.links_remove.contains(x));
                    links.insert(ch.channel_id, l);
                }
                self.send(channel_to_mumble(&ch, true)).await;
            }
            Some(Sm::ChannelRemoved(r)) => {
                self.links.lock().unwrap().remove(&r.channel_id);
                self.send(pb::ChannelRemove {
                    channel_id: r.channel_id,
                })
                .await;
            }
            Some(Sm::UserState(u)) => self.send(user_to_mumble(&u)).await,
            Some(Sm::UserRemoved(r)) => {
                let me = r.session == self.session.load(Ordering::SeqCst);
                // Murmur tells a client it was removed only for a kick or
                // ban (the client shows who did it and why); for anything
                // else the connection just ends, and the client reconnects.
                let kicked = r.reason == npb::RemoveReason::Kicked as i32
                    || r.reason == npb::RemoveReason::Banned as i32;
                if !me || kicked {
                    self.send(user_removed_to_mumble(&r)).await;
                }
                self.rx.lock().unwrap().remove(&r.session);
                if me {
                    let why = npb::RemoveReason::try_from(r.reason)
                        .map(|x| x.as_str_name())
                        .unwrap_or("REMOVE_REASON_UNSPECIFIED");
                    self.close(&format!("removed: {why}"));
                }
            }
            Some(Sm::Text(t)) => self.send(text_to_mumble(&t)).await,
            Some(Sm::Permission(p)) => {
                self.send(pb::PermissionQuery {
                    channel_id: Some(p.channel_id),
                    permissions: Some(p.permissions as u32),
                    flush: Some(p.flush),
                })
                .await
            }
            Some(Sm::ServerConfig(cfg)) => {
                // Re-sent after an admin changed a setting: classic's
                // ServerConfig carries the limits it knows and a new welcome
                // text, which the client shows. The server name has no
                // classic equivalent.
                self.reenc_bps
                    .store(opus_bitrate_cap(cfg.max_bandwidth), Ordering::SeqCst);
                let mut m = server_config_to_mumble(&cfg);
                if let Some(w) = &cfg.welcome_text {
                    m.welcome_text = Some(markdown_to_html(w));
                }
                self.send(m).await;
            }
            Some(Sm::Result(res)) => {
                if sm.req == 0 {
                    return;
                }
                let p = self.pending.lock().unwrap().remove(&sm.req);
                if let Some(p) = p
                    && res.code != npb::Code::Ok as i32
                {
                    self.send(result_to_denied(&res, &p.name)).await;
                }
            }
            _ => {}
        }
    }

    // ─── classic → neo ──────────────────────────────────────────────────

    async fn handle_classic(&self, t: MessageType, m: Message) {
        let _ = t;
        match m {
            Message::UdpTunnel(m) => {
                self.tcp_in.fetch_add(1, Ordering::Relaxed);
                // Murmur: once a client tunnels anything, it gets voice
                // through the tunnel too, until it sends voice over UDP again.
                self.set_tunnel(true);
                self.tunnel_packet(&m.packet);
            }
            Message::Ping(m) => {
                let reply = {
                    let cb = self.crypt.lock().unwrap();
                    let cs = cb.state.as_ref();
                    pb::Ping {
                        timestamp: m.timestamp,
                        good: Some(cs.map_or(0, |c| c.good)),
                        late: Some(cs.map_or(0, |c| c.late)),
                        lost: Some(cs.map_or(0, |c| c.lost)),
                        resync: Some(cs.map_or(0, |c| c.resync)),
                        ..Default::default()
                    }
                };
                self.send(reply).await;
            }
            Message::CryptSetup(m) => {
                let iv = {
                    let mut cb = self.crypt.lock().unwrap();
                    let Some(cs) = cb.state.as_mut() else { return };
                    match m.client_nonce.as_deref() {
                        Some(n) if n.len() == BLOCK_SIZE => {
                            // The answer to our resync request: the client's
                            // encrypt IV.
                            if cs.set_decrypt_iv(n).is_ok() {
                                cs.resync += 1;
                            }
                            return;
                        }
                        // The client lost track of our encrypt IV: tell it.
                        _ => cs.encrypt_iv(),
                    }
                };
                self.send(pb::CryptSetup {
                    server_nonce: Some(iv.to_vec()),
                    ..Default::default()
                })
                .await;
            }
            Message::Authenticate(m) => {
                // A client re-sends Authenticate when its access tokens change.
                self.request(Cm::Tokens(npb::TokensSet { tokens: m.tokens }), "")
                    .await
            }
            Message::UserState(m) => self.user_state_from_classic(&m).await,
            Message::UserRemove(m) => {
                self.request(
                    Cm::Kick(npb::Kick {
                        session: m.session,
                        reason: m.reason.unwrap_or_default(),
                        ban: m.ban.unwrap_or(false),
                        ..Default::default()
                    }),
                    "",
                )
                .await
            }
            Message::ChannelState(m) => self.channel_state_from_classic(&m).await,
            Message::ChannelRemove(m) => {
                self.request(
                    Cm::ChannelRemove(npb::ChannelRemove {
                        channel_id: m.channel_id,
                    }),
                    "",
                )
                .await
            }
            Message::TextMessage(m) => {
                let text = html_to_markdown(&m.message);
                if text.is_empty() {
                    return;
                }
                self.request(
                    Cm::Text(npb::TextMessageSend {
                        sessions: m.session,
                        channel_ids: m.channel_id,
                        tree_ids: m.tree_id,
                        message: text,
                        ..Default::default()
                    }),
                    "",
                )
                .await
            }
            Message::VoiceTarget(m) => {
                let id = m.id.unwrap_or(0);
                if (1..=30).contains(&id) {
                    let targets = voice_target_from_mumble(&m)
                        .iter()
                        .map(neo_e2ee::Target::from)
                        .collect();
                    if let Some(n) = self.neo.get() {
                        let _ = n.e2.lock().unwrap().set_voice_target(
                            id as u8,
                            targets,
                            Instant::now(),
                        );
                    }
                    self.pump().await;
                }
            }
            Message::PermissionQuery(m) => {
                // The reply, PermissionInfo, is translated in handle_neo.
                self.neo_request(Cm::PermissionQuery(npb::PermissionQuery {
                    channel_id: m.channel_id.unwrap_or(0),
                }))
                .await
            }
            Message::Acl(m) => {
                if m.query.unwrap_or(false) {
                    self.send(denied_text(NOT_SUPPORTED)).await;
                }
            }
            Message::BanList(m) => {
                if m.query.unwrap_or(false) {
                    self.send(denied_text(NOT_SUPPORTED)).await;
                }
            }
            Message::UserList(_) => self.send(denied_text(NOT_SUPPORTED)).await,
            // UserStats, QueryUsers, RequestBlob, ContextAction, plugin data
            // and the rest are not bridged; Mumble clients cope with no
            // answer.
            other => (self.log)(&format!(
                "{}classic message not bridged component=mumble-classic remote={} type={}",
                crate::slog::DEBUG,
                self.remote,
                other.message_type()
            )),
        }
    }

    async fn user_state_from_classic(&self, m: &pb::UserState) {
        let me = self.session.load(Ordering::SeqCst);
        let r = user_state_from_mumble(m, me);
        if let Some(change) = r.change {
            self.request(Cm::UserState(change), m.name.as_deref().unwrap_or(""))
                .await;
        }
        if r.register {
            let mut target = m.session.unwrap_or(0);
            if (target == 0 || target == me) && !self.has_cert.load(Ordering::SeqCst) {
                // A guest's key is thrown away when it leaves: registering
                // it would make an account nobody can log into again.
                self.send(pb::PermissionDenied {
                    r#type: Some(pb::permission_denied::DenyType::MissingCertificate as i32),
                    session: Some(me),
                    ..Default::default()
                })
                .await;
            } else {
                if target == me {
                    target = 0;
                }
                self.request(Cm::Register(npb::RegisterUser { session: target }), "")
                    .await;
            }
        }
        if let Some(tokens) = r.tokens {
            self.request(Cm::Tokens(npb::TokensSet { tokens }), "")
                .await;
        }
    }

    async fn channel_state_from_classic(&self, m: &pb::ChannelState) {
        let Some(id) = m.channel_id else {
            let name = m.name.clone().unwrap_or_default();
            let Some(parent) = m.parent else { return };
            if name.is_empty() {
                return;
            }
            let cr = npb::ChannelCreate {
                parent,
                name: name.clone(),
                description: m
                    .description
                    .as_deref()
                    .map(html_to_markdown)
                    .unwrap_or_default(),
                position: m.position.unwrap_or(0),
                temporary: m.temporary.unwrap_or(false),
                max_users: m.max_users.unwrap_or(0),
            };
            self.request(Cm::ChannelCreate(cr), &name).await;
            return;
        };
        let mut up = npb::ChannelUpdate {
            channel_id: id,
            parent: m.parent,
            name: m.name.clone(),
            description: m.description.as_deref().map(html_to_markdown),
            position: m.position,
            max_users: m.max_users,
            links_add: m.links_add.clone(),
            links_remove: m.links_remove.clone(),
        };
        if !m.links.is_empty() {
            // A full links list: turn it into the difference.
            let cur = self
                .links
                .lock()
                .unwrap()
                .get(&id)
                .cloned()
                .unwrap_or_default();
            for l in &m.links {
                if !cur.contains(l) && !up.links_add.contains(l) {
                    up.links_add.push(*l);
                }
            }
            for l in &cur {
                if !m.links.contains(l) && !up.links_remove.contains(l) {
                    up.links_remove.push(*l);
                }
            }
        }
        if up
            == (npb::ChannelUpdate {
                channel_id: id,
                ..Default::default()
            })
        {
            return;
        }
        self.request(Cm::ChannelUpdate(up), m.name.as_deref().unwrap_or(""))
            .await;
    }

    // ─── UDP ────────────────────────────────────────────────────────────

    /// Records the client's UDP address and returns the previous one.
    pub(crate) fn set_udp_addr(&self, a: Option<SocketAddr>) -> Option<SocketAddr> {
        std::mem::replace(&mut self.udp_state.lock().unwrap().addr, a)
    }

    pub(crate) fn set_tunnel(&self, on: bool) {
        self.udp_state.lock().unwrap().tunnel = on;
    }

    /// Decrypts a UDP packet from `from` with this connection's key and
    /// handles it, reporting whether it authenticated. `known` says `from`
    /// is this connection's learnt address; otherwise success learns it.
    pub(crate) fn udp_packet(
        self: &Arc<Self>,
        u: &UdpServer,
        pkt: &[u8],
        from: SocketAddr,
        known: bool,
    ) -> bool {
        let mut plain = Vec::with_capacity(pkt.len());
        let (ok, resync) = {
            let mut cb = self.crypt.lock().unwrap();
            let last_request = cb.last_request;
            let Some(cs) = cb.state.as_mut() else {
                return false;
            };
            let ok = cs.decrypt(&mut plain, pkt).is_ok();
            let mut resync = false;
            if !ok && known {
                let now = Instant::now();
                let stale =
                    |t: Option<Instant>| t.is_none_or(|t| now.duration_since(t) > RESYNC_AFTER);
                if stale(cs.last_good) && stale(last_request) {
                    cb.last_request = Some(now);
                    resync = true;
                }
            }
            (ok, resync)
        };
        if !ok {
            if resync {
                // Our decrypt IV drifted from the client's encrypt IV: ask
                // for it (the reply is a CryptSetup with client_nonce).
                self.try_send(pb::CryptSetup::default());
            }
            return false;
        }
        if !known {
            u.learn(self, from);
        }
        self.udp_in.fetch_add(1, Ordering::Relaxed);
        let format = *self.format.lock().unwrap();
        let Ok(p) = wire::decode_packet(&plain, format, Direction::ToServer) else {
            return true; // authenticated, but nothing to do (CELT, Speex, junk)
        };
        match p.payload {
            Payload::Ping(_) => {
                // Echo it unchanged, encrypted: the client times its UDP
                // with it.
                let mut out = Vec::with_capacity(plain.len() + super::crypt::OVERHEAD);
                if let Some(cs) = self.crypt.lock().unwrap().state.as_mut() {
                    cs.encrypt(&mut out, &plain);
                }
                u.send(&out, from);
            }
            Payload::Audio(a) => {
                self.set_tunnel(false);
                self.queue_voice(a);
            }
        }
        true
    }
}

/// Classic's ServerConfig for a neo one.
pub(crate) fn server_config_to_mumble(cfg: &npb::ServerConfig) -> pb::ServerConfig {
    let bw = classic_bandwidth(cfg.max_bandwidth);
    pb::ServerConfig {
        allow_html: Some(true),
        message_length: Some(cfg.text_message_length),
        // Inline images are not bridged (neo carries no HTML), so a message
        // with one is no longer than any other.
        image_message_length: Some(cfg.text_message_length),
        max_users: Some(cfg.max_users),
        recording_allowed: Some(cfg.allow_recording),
        max_bandwidth: (bw != 0).then_some(bw),
        welcome_text: None,
    }
}

/// Writes the queued classic frames, each within [`WRITE_TIMEOUT`]; once
/// the connection closes, what is still queued gets [`DRAIN_TIMEOUT`].
async fn writer<W: AsyncWrite + Unpin>(c: Arc<Conn>, mut w: W, mut rx: mpsc::Receiver<Vec<u8>>) {
    let mut broken = false;
    loop {
        let f = tokio::select! {
            biased;
            f = rx.recv() => f,
            () = c.wait_closed() => None,
        };
        let Some(b) = f else { break };
        let wrote = tokio::time::timeout(WRITE_TIMEOUT, async {
            w.write_all(&b).await?;
            w.flush().await
        })
        .await;
        match wrote {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                c.close(&format!("write: {e}"));
                broken = true;
                break;
            }
            Err(_) => {
                c.close("write: timed out");
                broken = true;
                break;
            }
        }
    }
    if !broken {
        let _ = tokio::time::timeout(DRAIN_TIMEOUT, async {
            while let Ok(b) = rx.try_recv() {
                w.write_all(&b).await?;
            }
            w.flush().await?;
            w.shutdown().await
        })
        .await;
    }
}
