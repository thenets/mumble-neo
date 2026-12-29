//! The state owner (Go: `server/internal/state`, the parts a join needs): the
//! channels, links, ACLs and bans loaded from the store, the connected
//! sessions, and the admission of a new one.
//!
//! One `State` holds everything and is used under one lock by the session
//! layer, as the Go actor owns it on one goroutine. It talks to a session only
//! through [`Conn`] (a non-blocking frame enqueue), and every state change a
//! client must see is a delta stamped with a new `state_version`.
//!
//! Ported here: `actor.go` (`load`, the bootstrap token, `remove`),
//! `handle_auth.go` (`handleJoin`: the admission order), `snapshot.go` (the
//! join snapshot), `handle_registration.go` (`registrationCredentials`, the
//! admin bootstrap token, key link codes: `KeyLinkCreate` and their redeeming
//! in `Authenticate`), `model.go` and the lookups of `helpers.go`.
//!
//! Requests of an admitted session are in `state/requests.rs`: user state
//! changes, channel create / update / remove, text, permission queries,
//! tokens, plugin data, voice targets, end-to-end keys, screen shares and
//! cameras, blobs, account administration (`RegisterUser`, `UserListGet`,
//! `UserListUpdate`, `KeyList`, `KeyRemove`), ACLs (`AclGet`, `AclSet`,
//! `QueryUsers`), moderation (`Kick`, `BanListGet`, `BanListSet`),
//! statistics (`Ping`, `UserStatsGet`), runtime settings (`ServerConfigSet`)
//! and the admin status window (`ServerStatusGet`).

use std::collections::{BTreeMap, BTreeSet};
use std::net::IpAddr;
use std::sync::Arc;

use neo_proto::neo::v1 as pb;
use neo_wire::{CloseCode, RemoveReason};
use prost::Message;
use regex::bytes::Regex;
use sha2::{Digest, Sha256};

mod requests;

use crate::acl::{self, Perm};
use crate::config::{self, Config};
use crate::store::{
    self, ADMIN_GROUP, Ban, ChannelAcl, ChannelId, Group, Hash, RegisteredUser, Store, StoreError,
    UserId, UserKey, UserSeen,
};

/// How long a KeyLinkCode stays redeemable (10 minutes), in nanoseconds.
pub const LINK_CODE_TTL_NS: i64 = 600 * 1_000_000_000;

/// The code characters: no look-alikes (0/O, 1/I/L, U).
const LINK_CODE_ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTVWXYZ23456789";

/// The number of code characters (~49 bits), shown in two halves.
const LINK_CODE_LEN: usize = 10;

/// Makes a typed code forgiving: case (ASCII), spaces, tabs and dashes do not
/// matter (Go: `normLinkCode`).
pub fn norm_link_code(code: &str) -> String {
    code.chars()
        .filter(|c| !matches!(c, '-' | ' ' | '\t'))
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

/// Bounds display names (runes) after sanitising.
pub const MAX_NAME_LENGTH: usize = 64;

/// The largest protobuf message on a control stream (docs/protocol.md).
pub const MAX_FRAME_SIZE: usize = 256 << 10;

/// Whether this server relays screen shares and cameras (`video::Relay`).
/// The transcoded layer is there when the relay has a transcoder
/// (`video::Relay::transcoding`).
pub const VIDEO_RELAYED: bool = true;

/// The least time between two `KeyframeRequest`s of one share and layer (ns).
const KEYFRAME_INTERVAL: i64 = 1_000_000_000;

/// One live screen share or camera of a client (Go: `liveVideo`).
#[derive(Clone)]
pub struct Live {
    pub id: u32,
    pub kind: crate::video::Kind,
    pub codec: String,
    pub width: u32,
    pub height: u32,
    pub framerate: u32,
    pub has_audio: bool,
    pub audio_channels: u32,
    /// `ScreenShareInfo.layers`: the client's layers, then the transcoded
    /// one when the server transcodes; `client_layers` counts the former.
    pub layers: Vec<pb::ScreenShareLayer>,
    pub client_layers: usize,
    /// `ScreenShareInfo.temporal_layers` (1..=3).
    pub temporal: u32,
    /// Who watches, with the cap each put on its subscription (always the
    /// zero cap for a screen share).
    pub viewers: BTreeMap<u32, crate::video::Cap>,
    /// When the last `KeyframeRequest` of each layer went out (ns), and
    /// whether one is owed once `KEYFRAME_INTERVAL` has passed.
    pub last_keyframe: [Option<i64>; 2],
    pub pending: [bool; 2],
    /// When it started (ns), and the keyframes the relay and new viewers
    /// asked for before coalescing (for the status window; Go: `shareStat`).
    pub started: i64,
    pub keyframe_asks: u64,
}

impl Live {
    pub fn share_info(&self) -> pb::ScreenShareInfo {
        pb::ScreenShareInfo {
            share_id: self.id,
            codec: self.codec.clone(),
            width: self.width,
            height: self.height,
            framerate: self.framerate,
            has_audio: self.has_audio,
            audio_channels: self.audio_channels,
            layers: self.layers.clone(),
            temporal_layers: self.temporal,
        }
    }

    pub fn camera_info(&self) -> pb::CameraInfo {
        pb::CameraInfo {
            share_id: self.id,
            codec: self.codec.clone(),
            width: self.width,
            height: self.height,
            framerate: self.framerate,
            layers: self.layers.clone(),
            temporal_layers: self.temporal,
        }
    }
}

/// The state owner's handle on one connected session.
pub trait Conn: Send + Sync {
    /// Enqueues one encoded `ServerMessage` frame. Never blocks: `false`
    /// means the outbound queue is full and the session is removed as a slow
    /// consumer.
    fn send(&self, frame: Vec<u8>) -> bool;
    /// Flushes what is queued (best effort, bounded) and closes the session
    /// with `code`. Safe to call more than once.
    fn close(&self, code: CloseCode, msg: &str);
    /// Where this session's voice is delivered; `None` for a session that
    /// cannot receive voice (tests).
    fn voice(&self) -> Option<Arc<dyn crate::voice::Sink>> {
        None
    }
    /// Where this session's 0x14/0x15 video streams are opened.
    fn video(&self) -> Option<Arc<dyn crate::video::Out>> {
        None
    }
    /// The transport's counters for `Pong` and `UserStats` (zero when the
    /// connection keeps none).
    fn stats(&self) -> ConnStats {
        ConnStats::default()
    }
}

/// A session's transport counters (Go: `state.ConnStats`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ConnStats {
    /// Voice datagrams received from the client.
    pub datagrams_recv: u32,
    /// Voice frames missing from the client's datagram sequence.
    pub datagrams_lost: u32,
    /// The transport's smoothed round trip time (zero when unknown).
    pub rtt: std::time::Duration,
    /// The client's current inbound voice rate.
    pub bytes_per_sec: u32,
}

/// What the session layer hands over once it has verified the signature.
pub struct Join {
    pub conn: Arc<dyn Conn>,
    pub hello: pb::Hello,
    pub auth: pb::Authenticate,
    /// Lower-case hex SHA-256 of the SPKI.
    pub fingerprint: String,
    pub public_key: Vec<u8>,
    /// The verified agreement key, `identity_spki` filled in.
    pub e2ee_key: pb::E2eeKey,
    pub addr: IpAddr,
    pub bridged: bool,
    pub transport: pb::SessionTransport,
}

#[derive(Debug)]
pub enum JoinResult {
    Joined(u32),
    Reject(pb::Reject),
    Err(String),
}

/// A channel as the owner holds it.
#[derive(Clone, Debug)]
pub struct Chan {
    pub ch: store::Channel,
    /// The channel's own entries and groups (`inherit_acl` mirrors
    /// `ch.inherit_acl`).
    pub acl: ChannelAcl,
    pub children: Vec<ChannelId>,
    pub links: BTreeSet<ChannelId>,
}

/// The channel tree; it is the permission engine's [`acl::Tree`].
#[derive(Default)]
pub struct Chans(pub BTreeMap<ChannelId, Chan>);

impl acl::Tree for Chans {
    fn has_channel(&self, id: ChannelId) -> bool {
        self.0.contains_key(&id)
    }
    fn inherit_acl(&self, id: ChannelId) -> bool {
        self.0.get(&id).is_some_and(|c| c.ch.inherit_acl)
    }
    fn parent(&self, id: ChannelId) -> Option<ChannelId> {
        if id == store::ROOT_CHANNEL {
            return None;
        }
        self.0.get(&id).map(|c| c.ch.parent)
    }
    fn acl(&self, id: ChannelId) -> Option<&ChannelAcl> {
        self.0.get(&id).map(|c| &c.acl)
    }
}

/// An admitted session.
pub struct Client {
    pub session: u32,
    pub conn: Arc<dyn Conn>,
    pub name: String,
    pub fingerprint: String,
    pub public_key: Vec<u8>,
    pub e2ee_key: pb::E2eeKey,
    pub user_id: UserId,
    pub channel: ChannelId,
    pub tokens: Vec<String>,
    pub super_user: bool,
    pub joined: i64,
    pub last_active: i64,
    pub slow: bool,
    pub addr: IpAddr,
    pub hello: pb::Hello,
    pub bridged: bool,
    pub transport: pb::SessionTransport,
    pub mute: bool,
    pub deaf: bool,
    pub suppress: bool,
    pub self_mute: bool,
    pub self_deaf: bool,
    pub priority_speaker: bool,
    pub recording: bool,
    pub comment: String,
    pub comment_hash: Hash,
    pub avatar_hash: Hash,
    pub plugin_identity: String,
    /// Positional audio context; positions are only kept between users with
    /// the same context (voice routing is not ported yet).
    pub plugin_context: Vec<u8>,
    /// Channel -> volume (1 = unchanged).
    pub listening: BTreeMap<ChannelId, f32>,
    /// What this client was last told about `can_enter`.
    pub can_enter: BTreeMap<ChannelId, bool>,
    pub screen_share_v2: bool,
    pub camera_v1: bool,
    /// The session's voice targets 1..30 (`VoiceTargetSet`).
    pub targets: BTreeMap<u8, Vec<crate::voice::TargetEntry>>,
    /// The live screen share and the live camera, if any.
    pub share: Option<Live>,
    pub camera: Option<Live>,
    /// The client's most recent `Ping` (shown as `UserStats.from_client`).
    pub last_ping: Option<pb::Ping>,
    /// The datagram counter at the last look and when the client last
    /// spoke (ns), sampled by `Ping` and `UserStatsGet` (Go: `speechSample`).
    pub speech: Option<(u32, i64)>,
}

impl acl::Subject for Client {
    fn session(&self) -> u32 {
        self.session
    }
    fn user_id(&self) -> UserId {
        self.user_id
    }
    fn channel(&self) -> ChannelId {
        self.channel
    }
    fn tokens(&self) -> &[String] {
        &self.tokens
    }
    fn fingerprint(&self) -> &str {
        &self.fingerprint
    }
    fn super_user(&self) -> bool {
        self.super_user
    }
}

/// Everything the owner needs from outside.
pub struct Options {
    /// The flag configuration (the runtime settings an admin stored over it
    /// are applied by [`State::new`]).
    pub config: Config,
    pub store: Arc<Store>,
    /// The 16-byte installation id.
    pub server_id: Vec<u8>,
    /// Nanoseconds since the Unix epoch.
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
    /// Gets a new routing table after every change that affects voice.
    pub router: Arc<crate::voice::Router>,
    /// Gets the live shares after every change that affects video.
    pub video: Arc<crate::video::Relay>,
    /// If set, feeds `ServerStatusGet` (load, traffic, problems, the log).
    pub monitor: Option<Arc<crate::monitor::Monitor>>,
    /// Asks to be called again (`keyframe_tick`) after the duration, so a
    /// coalesced `KeyframeRequest` goes out without other traffic.
    pub wake: Arc<dyn Fn(std::time::Duration) + Send + Sync>,
}

pub fn system_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as i64)
        .unwrap_or(0)
}

pub struct State {
    opts: Options,
    base: Config,
    cfg: Config,
    clients: BTreeMap<u32, Client>,
    next_session: u32,
    version: u64,
    perms: acl::Cache,
    chans: Chans,
    next_channel: ChannelId,
    enter_restricted: BTreeMap<ChannelId, bool>,
    bans: Vec<Ban>,
    super_fps: BTreeSet<String>,
    name_re: Regex,
    channel_re: Regex,
    welcome: String,
    /// The admin bootstrap token armed at this start ("" when none).
    bootstrap_token: String,
    /// The pending account link codes, by normalised code: the account and
    /// when the code stops working (ns). In memory only, as in Go.
    link_codes: BTreeMap<String, (UserId, i64)>,
    /// Sessions whose queue overflowed during the current operation.
    slow: Vec<u32>,
    /// Voice routing: rebuilt after a change, with the buckets it keeps.
    voice_dirty: bool,
    /// Live screen shares and cameras: share id -> the session that owns it
    /// (one id space for both).
    shares: BTreeMap<u32, u32>,
    cameras: BTreeMap<u32, u32>,
    next_share: u32,
    video_dirty: bool,
    /// A `wake` is outstanding.
    kf_armed: bool,
    voice_gen: u64,
    builder: crate::voice::Builder,
}

/// What `State::new` found while loading.
pub type NewResult = Result<State, String>;

impl State {
    /// Validates the configuration, lays the stored runtime settings over it,
    /// loads channels, links, ACLs and bans from the store and arms the admin
    /// bootstrap token (Go: `state.New`).
    pub fn new(opts: Options) -> NewResult {
        opts.config.validate()?;
        let super_fps = opts
            .config
            .admin_fingerprints
            .iter()
            .map(|f| store::norm_fp(f))
            .collect();
        let name_re = config::compile_full(&opts.config.username_regex)
            .map_err(|e| format!("state: username regex: {e}"))?;
        let channel_re = config::compile_full(&opts.config.channel_name_regex)
            .map_err(|e| format!("state: channel name regex: {e}"))?;
        let base = opts.config.clone();
        let mut st = State {
            cfg: base.clone(),
            base,
            clients: BTreeMap::new(),
            next_session: 1,
            version: 0,
            perms: acl::Cache::new(),
            chans: Chans::default(),
            next_channel: 0,
            enter_restricted: BTreeMap::new(),
            bans: Vec::new(),
            super_fps,
            name_re,
            channel_re,
            welcome: String::new(),
            bootstrap_token: String::new(),
            link_codes: BTreeMap::new(),
            slow: Vec::new(),
            voice_dirty: true,
            shares: BTreeMap::new(),
            cameras: BTreeMap::new(),
            next_share: 1,
            video_dirty: false,
            kf_armed: false,
            voice_gen: 0,
            builder: crate::voice::Builder::new(),
            opts,
        };
        st.load_settings()?;
        // A stored welcome text replaces -welcome-text-file, which is then
        // not read.
        st.welcome = st.cfg.welcome()?;
        st.load()?;
        Ok(st)
    }

    /// Logs a line (`slog`'s line form). Go logs every `state: ...` failure
    /// at WARN or ERROR; one written here without a level tag is a WARN.
    fn log(&self, line: &str) {
        if line.starts_with("state: ") {
            (self.opts.log)(&format!("{}{line}", crate::slog::WARN));
        } else {
            (self.opts.log)(line);
        }
    }

    fn now(&self) -> i64 {
        (self.opts.now)()
    }

    /// The runtime settings an admin stored win over their flags; one that no
    /// longer fits is skipped with a line and stays stored.
    fn load_settings(&mut self) -> Result<(), String> {
        let stored = self
            .opts
            .store
            .config_values()
            .map_err(|e| format!("state: load settings: {e}"))?;
        if stored.is_empty() {
            return Ok(());
        }
        let (cfg, skipped) = self.base.with_stored(&stored);
        for e in &skipped {
            self.log(&format!("state: stored setting ignored: {e}"));
        }
        self.log(&format!(
            "runtime settings from the database win over their flags: stored={} ignored={}",
            stored.len(),
            skipped.len()
        ));
        self.cfg = cfg;
        Ok(())
    }

    /// Reads channels, links, ACLs and bans, and arms the bootstrap token.
    fn load(&mut self) -> Result<(), String> {
        let st = self.opts.store.clone();
        let chs = st
            .channels()
            .map_err(|e| format!("state: load channels: {e}"))?;
        for ch in chs {
            let id = ch.id;
            self.chans.0.insert(
                id,
                Chan {
                    ch,
                    acl: ChannelAcl::default(),
                    children: Vec::new(),
                    links: BTreeSet::new(),
                },
            );
            if id >= self.next_channel {
                self.next_channel = id + 1;
            }
        }
        if !self.chans.0.contains_key(&store::ROOT_CHANNEL) {
            self.chans.0.insert(
                store::ROOT_CHANNEL,
                Chan {
                    ch: store::default_root(),
                    acl: ChannelAcl::default(),
                    children: Vec::new(),
                    links: BTreeSet::new(),
                },
            );
        }
        if self.next_channel == 0 {
            self.next_channel = 1;
        }
        // Re-parent orphans (a corrupt database must not hang the tree walks).
        let ids: Vec<ChannelId> = self.chans.0.keys().copied().collect();
        for id in &ids {
            if *id == store::ROOT_CHANNEL {
                continue;
            }
            let parent = self.chans.0[id].ch.parent;
            if !self.chans.0.contains_key(&parent) || parent == *id {
                self.log(&format!(
                    "state: channel {id} with missing parent {parent} moved to root"
                ));
                self.chans.0.get_mut(id).unwrap().ch.parent = store::ROOT_CHANNEL;
            }
        }
        for id in &ids {
            if *id != store::ROOT_CHANNEL {
                let parent = self.chans.0[id].ch.parent;
                self.chans.0.get_mut(&parent).unwrap().children.push(*id);
            }
        }
        for id in &ids {
            self.sort_children(*id);
        }
        let links = st.links().map_err(|e| format!("state: load links: {e}"))?;
        for l in links {
            if l.a == l.b || !self.chans.0.contains_key(&l.a) || !self.chans.0.contains_key(&l.b) {
                continue;
            }
            self.chans.0.get_mut(&l.a).unwrap().links.insert(l.b);
            self.chans.0.get_mut(&l.b).unwrap().links.insert(l.a);
        }
        let mut acls = st.acls().map_err(|e| format!("state: load acls: {e}"))?;
        for id in &ids {
            let c = self.chans.0.get_mut(id).unwrap();
            let mut cacl = acls.remove(id).unwrap_or_default();
            cacl.inherit_acl = c.ch.inherit_acl;
            c.acl = cacl;
        }
        self.bans = st.bans().map_err(|e| format!("state: load bans: {e}"))?;
        for id in &ids {
            let r = self.compute_enter_restricted(*id);
            self.enter_restricted.insert(*id, r);
        }
        self.arm_bootstrap_token()
    }

    /// The one-time admin bootstrap: with no registered user yet (or a token
    /// still pending), `-admin-token` (or a fresh random token when that is
    /// unset and none is pending) is stored as a SHA-256 and logged once.
    fn arm_bootstrap_token(&mut self) -> Result<(), String> {
        let st = self.opts.store.clone();
        let pending = match st.get_meta(store::META_ADMIN_TOKEN_HASH) {
            Ok(_) => true,
            Err(StoreError::NotFound) => false,
            Err(e) => return Err(format!("state: read bootstrap token: {e}")),
        };
        let users = st
            .user_count()
            .map_err(|e| format!("state: load users: {e}"))?;
        if users > 0 && !pending {
            return Ok(()); // already bootstrapped
        }
        let mut tok = self.cfg.admin_token.clone();
        if tok.is_empty() {
            if pending {
                self.log("admin bootstrap token pending (it was logged on the first start; pass -admin-token to set a new one)");
                return Ok(());
            }
            let mut b = [0u8; 18];
            getrandom::fill(&mut b).map_err(|e| format!("state: random token: {e}"))?;
            tok = hex(&b);
        }
        st.set_meta(store::META_ADMIN_TOKEN_HASH, &token_hash(&tok))
            .map_err(|e| format!("state: store bootstrap token: {e}"))?;
        if self.cfg.admin_token.is_empty() {
            self.log(&format!(
                "{}admin bootstrap token generated: present it once from the web client to become admin admin_bootstrap_token={tok}",
                crate::slog::WARN
            ));
        } else {
            self.log("admin bootstrap token armed from -admin-token");
        }
        self.bootstrap_token = tok;
        Ok(())
    }

    // --- reads -----------------------------------------------------------

    /// The configuration in effect: the flags with the runtime settings an
    /// admin stored over them.
    pub fn config(&self) -> &Config {
        &self.cfg
    }

    /// The admin bootstrap token armed at this start ("" if none).
    pub fn bootstrap_token(&self) -> &str {
        &self.bootstrap_token
    }

    pub fn sessions(&self) -> usize {
        self.clients.len()
    }

    pub fn version(&self) -> u64 {
        self.version
    }

    pub fn channel_count(&self) -> usize {
        self.chans.0.len()
    }

    pub fn client(&self, session: u32) -> Option<&Client> {
        self.clients.get(&session)
    }

    pub fn chans(&self) -> &Chans {
        &self.chans
    }

    /// Effective permissions of a session in a channel (through the cache).
    pub fn perm_in(&mut self, session: u32, ch: ChannelId) -> Perm {
        let State {
            chans,
            clients,
            perms,
            ..
        } = self;
        match clients.get(&session) {
            Some(c) => perms.get(chans, c, ch),
            None => acl::PERM_NONE,
        }
    }

    /// Whether a session holds every bit of `perm` in `ch` (root-only bits are
    /// checked in the root channel).
    pub fn has(&mut self, session: u32, ch: ChannelId, perm: Perm) -> bool {
        let State {
            chans,
            clients,
            perms,
            ..
        } = self;
        clients
            .get(&session)
            .is_some_and(|c| perms.has(chans, c, ch, perm))
    }

    /// The default channel: `-default-channel` when it exists, else the root.
    fn default_channel(&self) -> ChannelId {
        let id = ChannelId::from(self.cfg.default_channel);
        if self.chans.0.contains_key(&id) {
            id
        } else {
            store::ROOT_CHANNEL
        }
    }

    /// The channel and its descendants, parents first (breadth first,
    /// siblings by position, name, id).
    fn subtree(&self, id: ChannelId) -> Vec<ChannelId> {
        let mut out = vec![id];
        let mut i = 0;
        while i < out.len() {
            if let Some(c) = self.chans.0.get(&out[i]) {
                out.extend(c.children.iter().copied());
            }
            i += 1;
        }
        out
    }

    fn sort_children(&mut self, id: ChannelId) {
        let Some(mut kids) = self.chans.0.get(&id).map(|c| c.children.clone()) else {
            return;
        };
        kids.sort_by(|x, y| match (self.chans.0.get(x), self.chans.0.get(y)) {
            (Some(cx), Some(cy)) => cx
                .ch
                .position
                .cmp(&cy.ch.position)
                .then_with(|| cx.ch.name.cmp(&cy.ch.name))
                .then_with(|| x.cmp(y)),
            _ => x.cmp(y),
        });
        self.chans.0.get_mut(&id).unwrap().children = kids;
    }

    /// Whether some ACL entry that applies to channel `id` denies Enter (shown
    /// as a lock in clients).
    fn compute_enter_restricted(&self, id: ChannelId) -> bool {
        use acl::Tree as _;
        let mut chain = Vec::new();
        let mut cur = id;
        for _ in 0..4096 {
            chain.push(cur);
            match self.chans.parent(cur) {
                Some(p) => cur = p,
                None => break,
            }
        }
        for c in chain.iter().rev() {
            let Some(ch) = self.chans.0.get(c) else {
                continue;
            };
            for e in &ch.acl.entries {
                let applies = (*c == id && e.apply_here) || (*c != id && e.apply_subs);
                if applies && e.deny & acl::PERM_ENTER != 0 {
                    return true;
                }
            }
        }
        false
    }

    /// The first unexpired ban matching the fingerprint or the address.
    fn ban_for(&self, fp: &str, ip: IpAddr) -> Option<&Ban> {
        let now = self.now();
        let ip = unmap(ip);
        self.bans.iter().find(|b| {
            if b.duration > 0 && now >= b.start.saturating_add(b.duration) {
                return false;
            }
            if !b.fingerprint.is_empty() && store::norm_fp(&b.fingerprint) == fp {
                return true;
            }
            !b.address.is_empty() && prefix_contains(&b.address, ip)
        })
    }

    fn alloc_session(&mut self) -> u32 {
        loop {
            let id = self.next_session;
            self.next_session = self.next_session.wrapping_add(1);
            if self.next_session == 0 {
                self.next_session = 1;
            }
            if id != 0 && !self.clients.contains_key(&id) {
                return id;
            }
        }
    }

    // --- sending ---------------------------------------------------------

    fn send_frame(&mut self, session: u32, frame: &[u8]) {
        let Some(c) = self.clients.get_mut(&session) else {
            return;
        };
        if c.slow {
            return;
        }
        if !c.conn.send(frame.to_vec()) {
            c.slow = true;
            self.slow.push(session);
        }
    }

    /// Advances `state_version` for a delta about to be sent.
    fn bump(&mut self) -> u64 {
        self.version += 1;
        self.voice_dirty = true;
        self.version
    }

    /// Stamps `msg` with a new `state_version` and encodes it.
    fn encode_delta(&mut self, mut msg: pb::ServerMessage) -> Option<Vec<u8>> {
        msg.state_version = self.bump();
        match encode_frame(&msg) {
            Ok(f) => Some(f),
            Err(e) => {
                self.log(&format!("state: encode: {e}"));
                None
            }
        }
    }

    fn broadcast_except(&mut self, skip: Option<u32>, msg: pb::ServerMessage) {
        let Some(frame) = self.encode_delta(msg) else {
            return;
        };
        let sessions: Vec<u32> = self.clients.keys().copied().collect();
        for s in sessions {
            if Some(s) != skip {
                self.send_frame(s, &frame);
            }
        }
    }

    /// Removes the sessions whose queue overflowed (Go: `afterDrain`).
    fn after_drain(&mut self) {
        while !self.slow.is_empty() {
            let s = self.slow.remove(0);
            if let Some(c) = self.clients.get(&s) {
                let _ = c;
                self.remove(s, RemoveReason::SlowConsumer, "outbound queue full", None);
            }
        }
        if self.voice_dirty || self.perms.generation() != self.voice_gen {
            self.voice_dirty = false;
            self.voice_gen = self.perms.generation();
            self.publish_voice();
        }
        if self.video_dirty {
            self.video_dirty = false;
            self.publish_video();
        }
        self.flush_keyframes();
    }

    /// Resolves who hears whom into a new routing table (Go:
    /// `publishVoice`).
    fn publish_voice(&mut self) {
        use crate::voice::{ChannelIn, Input, UserIn};
        let channels = self
            .chans
            .0
            .values()
            .map(|c| ChannelIn {
                id: c.ch.id as u32,
                parent: c.ch.parent as u32,
                links: c.links.iter().map(|l| *l as u32).collect(),
            })
            .collect();
        let users = self
            .clients
            .values()
            .map(|c| UserIn {
                session: c.session,
                channel: c.channel as u32,
                sink: c.conn.voice(),
                mute: c.mute,
                deaf: c.deaf,
                suppress: c.suppress,
                self_mute: c.self_mute,
                self_deaf: c.self_deaf,
                plugin_context: c.plugin_context.clone(),
                listening: c.listening.keys().map(|l| *l as u32).collect(),
                targets: c.targets.clone(),
            })
            .collect();
        let max_bandwidth = self.cfg.max_bandwidth;
        let mut builder = std::mem::take(&mut self.builder);
        let me = std::cell::RefCell::new(&mut *self);
        let snapshot = builder.build(Input {
            max_bandwidth,
            channels,
            users,
            can_speak: &mut |s, ch| me.borrow_mut().has(s, ChannelId::from(ch), acl::PERM_SPEAK),
            can_whisper: &mut |s, ch| {
                me.borrow_mut()
                    .has(s, ChannelId::from(ch), acl::PERM_WHISPER)
            },
            in_group: &mut |s, ch, group| {
                let st = me.borrow();
                let ch = ChannelId::from(ch);
                st.clients
                    .get(&s)
                    .is_some_and(|c| acl::is_member(&st.chans, ch, ch, group, c))
            },
        });
        drop(me);
        self.builder = builder;
        self.opts.router.publish(snapshot);
    }

    // --- join ------------------------------------------------------------

    /// Admits or rejects an authenticated connection. Checks, in order: bans
    /// -> link code / bootstrap token -> registered (skips the password) ->
    /// server password -> registered-only -> username -> max users. The same
    /// fingerprint (or registered account) already online is removed with
    /// `Replaced`. On success it allocates a session id, tells everyone else,
    /// and sends the joiner the snapshot (ServerConfig, ChannelStates
    /// parents-first, UserStates, ServerSync with the state version) as one
    /// atomic send.
    pub fn join(&mut self, j: Join) -> JoinResult {
        let r = self.admit(j);
        self.after_drain();
        r
    }

    fn admit(&mut self, j: Join) -> JoinResult {
        let fp = store::norm_fp(&j.fingerprint);
        let store = self.opts.store.clone();

        // 2. Bans (-admin-fingerprints superusers cannot be banned).
        if let Some(b) = self.ban_for(&fp, j.addr)
            && !self.super_fps.contains(&fp)
        {
            let mut r = reject(
                pb::RejectReason::Banned,
                format!("you are banned: {}", b.reason),
            );
            if b.duration > 0 {
                r.ban_expires_unix = b.start.saturating_add(b.duration).div_euclid(1_000_000_000);
            }
            return JoinResult::Reject(r);
        }

        // Registered key lookup.
        let mut user: Option<RegisteredUser> = None;
        match store.key_by_fingerprint(&fp) {
            Ok(key) => match store.user(key.user_id) {
                Ok(u) => user = Some(u),
                Err(e) => {
                    return JoinResult::Err(format!("state: load user {}: {e}", key.user_id));
                }
            },
            Err(StoreError::NotFound) => {}
            Err(e) => return JoinResult::Err(format!("state: key lookup: {e}")),
        }

        // 3. Link code / bootstrap token.
        if !j.auth.key_link_code.is_empty() || !j.auth.admin_bootstrap_token.is_empty() {
            if let Some(rj) = self.credentials(&j, &fp, &mut user) {
                return JoinResult::Reject(rj);
            }
        }

        let registered = user.is_some();
        let sup = self.super_fps.contains(&fp);
        let name;
        if let Some(u) = &user {
            // 4. Registered users skip the password and keep their name.
            name = u.name.clone();
        } else {
            // 5. Server password (superusers skip it, and 6).
            if !sup
                && !self.cfg.server_password.is_empty()
                && !constant_time_eq(&j.auth.server_password, &self.cfg.server_password)
            {
                return JoinResult::Reject(reject(
                    pb::RejectReason::WrongServerPassword,
                    "wrong server password".into(),
                ));
            }
            // 6. Registered only.
            if !sup && self.cfg.registered_only {
                return JoinResult::Reject(reject(
                    pb::RejectReason::RegisteredOnly,
                    "this server only admits registered users".into(),
                ));
            }
            // 7. Username.
            name = sanitise_name(&j.auth.username);
            if name.is_empty() || !self.name_re.is_match(name.as_bytes()) {
                return JoinResult::Reject(reject(
                    pb::RejectReason::InvalidUsername,
                    "invalid username".into(),
                ));
            }
            match store.user_by_name(&name) {
                Ok(u) if u.id != 0 => {
                    return JoinResult::Reject(reject(
                        pb::RejectReason::UsernameInUse,
                        "that name belongs to a registered user".into(),
                    ));
                }
                Ok(_) | Err(StoreError::NotFound) => {}
                Err(e) => return JoinResult::Err(format!("state: name lookup: {e}")),
            }
        }

        // Sessions this one replaces: same key, or same registered account.
        let uid = user.as_ref().map_or(0, |u| u.id);
        let replaced: Vec<u32> = self
            .clients
            .values()
            .filter(|c| c.fingerprint == fp || (registered && c.user_id == uid))
            .map(|c| c.session)
            .collect();
        for c in self.clients.values() {
            if !replaced.contains(&c.session)
                && same_name(&c.name, &name)
                && (!registered || c.user_id != uid)
            {
                return JoinResult::Reject(reject(
                    pb::RejectReason::UsernameInUse,
                    "that name is in use".into(),
                ));
            }
        }

        // 8. Max users.
        if (self.clients.len() - replaced.len()) as u64 >= u64::from(self.cfg.max_users) {
            return JoinResult::Reject(reject(
                pb::RejectReason::ServerFull,
                "the server is full".into(),
            ));
        }

        for s in &replaced {
            self.remove(
                *s,
                RemoveReason::Replaced,
                "connected again from elsewhere",
                None,
            );
        }

        let now = self.now();
        let caps = &j.hello.capabilities;
        let mut c = Client {
            session: self.alloc_session(),
            conn: j.conn.clone(),
            name,
            fingerprint: fp.clone(),
            public_key: j.public_key.clone(),
            e2ee_key: j.e2ee_key.clone(),
            user_id: 0,
            channel: self.default_channel(),
            tokens: j.auth.tokens.clone(),
            super_user: sup,
            joined: now,
            last_active: now,
            slow: false,
            addr: j.addr,
            screen_share_v2: caps.iter().any(|x| x == neo_wire_cap::SCREEN_SHARE),
            camera_v1: caps.iter().any(|x| x == neo_wire_cap::CAMERA),
            hello: j.hello,
            bridged: j.bridged,
            transport: j.transport,
            mute: false,
            deaf: false,
            suppress: false,
            self_mute: false,
            self_deaf: false,
            priority_speaker: false,
            recording: false,
            comment: String::new(),
            comment_hash: [0; 32],
            avatar_hash: [0; 32],
            plugin_identity: String::new(),
            plugin_context: Vec::new(),
            targets: BTreeMap::new(),
            share: None,
            camera: None,
            listening: BTreeMap::new(),
            can_enter: BTreeMap::new(),
            last_ping: None,
            speech: None,
        };
        if !registered {
            match store.guest_avatar(&fp) {
                Ok(h) => {
                    c.avatar_hash = h;
                    if h != [0; 32]
                        && let Err(e) = store.touch_guest_avatar(&fp, now)
                    {
                        self.log(&format!("state: touch guest avatar: {e}"));
                    }
                }
                Err(StoreError::NotFound) => {}
                Err(e) => self.log(&format!("state: load guest avatar: {e}")),
            }
        }
        if let Some(u) = &user {
            c.user_id = u.id;
            // Connecting is use (-account-retention), recorded now and not
            // only at the leave, which a crash would lose.
            if let Err(e) = store.touch_users(&[UserSeen {
                user_id: u.id,
                last_seen: now,
                last_channel: u.last_channel,
            }]) {
                self.log(&format!("state: last-seen write failed: {e}"));
            }
            c.comment = u.comment.clone();
            c.comment_hash = u.comment_hash;
            c.avatar_hash = u.avatar_hash;
            if !c.comment.is_empty()
                && c.comment_hash == [0; 32]
                && c.comment.len() as u64 > u64::from(self.cfg.inline_text_threshold)
            {
                c.comment_hash = self.text_as_blob(&c.comment).unwrap_or([0; 32]);
            }
            if self.cfg.remember_channel
                && self.chans.0.contains_key(&u.last_channel)
                && self
                    .perms
                    .has(&self.chans, &c, u.last_channel, acl::PERM_ENTER)
            {
                c.channel = u.last_channel;
            }
        }
        c.suppress = !self.perms.has(&self.chans, &c, c.channel, acl::PERM_SPEAK);
        let session = c.session;
        self.clients.insert(session, c);

        // Everyone else learns about the newcomer...
        let us = self.user_state_full(session, None);
        self.broadcast_except(Some(session), user_msg(us));
        // ...and the newcomer gets the snapshot, ending at the same version.
        if !self.send_snapshot(session) {
            self.clients.remove(&session);
            self.perms.forget(session);
            return JoinResult::Err("state: snapshot did not fit the outbound queue".into());
        }
        let (name, uid) = {
            let c = &self.clients[&session];
            (c.name.clone(), c.user_id)
        };
        // Go's slog text form (handle_auth.go), which tools read: relay-e2e
        // finds the address a proxied client was recorded with here.
        self.log(&format!(
            "msg=\"user joined\" session={session} name={} fingerprint={} user_id={uid} addr={}",
            slog_value(&name),
            slog_value(&fp),
            j.addr
        ));
        JoinResult::Joined(session)
    }

    /// The admission hook of `Authenticate.key_link_code` and
    /// `admin_bootstrap_token` (Go: `registrationCredentials`). May register
    /// the key and put the account in root's admin group, and then sets
    /// `user`, so the rest of admission treats the session as registered.
    fn credentials(
        &mut self,
        j: &Join,
        fp: &str,
        user: &mut Option<RegisteredUser>,
    ) -> Option<pb::Reject> {
        let invalid = |m: &str| Some(reject(pb::RejectReason::InvalidLinkCode, m.to_string()));
        let store = self.opts.store.clone();
        let now = self.now();

        if !j.auth.key_link_code.is_empty() {
            let Some(uid) = self.peek_link_code(&j.auth.key_link_code) else {
                return invalid("the link code is invalid or expired");
            };
            match user.as_ref() {
                Some(u) if u.id != uid => {
                    return invalid("this key already belongs to another account");
                }
                Some(_) => {}
                None => {
                    let added = store.add_key(&UserKey {
                        fingerprint: fp.to_string(),
                        user_id: uid,
                        spki: j.public_key.clone(),
                        added: now,
                        last_used: now,
                        ..Default::default()
                    });
                    if let Err(e) = added {
                        self.log(&format!("state: link key: user={uid}: {e}"));
                        return invalid("the key could not be linked");
                    }
                    match store.user(uid) {
                        Ok(u) => *user = Some(u),
                        Err(_) => return invalid("the account no longer exists"),
                    }
                    self.log(&format!("key linked user_id={uid} fingerprint={fp}"));
                }
            }
            self.link_codes
                .remove(&norm_link_code(&j.auth.key_link_code));
        }

        let tok = j.auth.admin_bootstrap_token.as_str();
        if !tok.is_empty() {
            if !self.bootstrap_token_ok(tok) {
                return invalid("the admin bootstrap token is invalid or already used");
            }
            if user.is_none() {
                let name = sanitise_name(&j.auth.username);
                if name.is_empty() || !self.name_re.is_match(name.as_bytes()) {
                    return Some(reject(
                        pb::RejectReason::InvalidUsername,
                        "invalid username".into(),
                    ));
                }
                for c in self.clients.values() {
                    if same_name(&c.name, &name) && c.fingerprint != fp {
                        return Some(reject(
                            pb::RejectReason::UsernameInUse,
                            "that name is in use".into(),
                        ));
                    }
                }
                let created = store.create_user(
                    &RegisteredUser {
                        name,
                        created: now,
                        ..Default::default()
                    },
                    &UserKey {
                        fingerprint: fp.to_string(),
                        spki: j.public_key.clone(),
                        added: now,
                        last_used: now,
                        ..Default::default()
                    },
                );
                let uid = match created {
                    Ok(uid) => uid,
                    Err(StoreError::Conflict) => {
                        return Some(reject(
                            pb::RejectReason::UsernameInUse,
                            "that name belongs to a registered user".into(),
                        ));
                    }
                    Err(e) => {
                        self.log(&format!("state: bootstrap register: {e}"));
                        return invalid("registration failed");
                    }
                };
                match store.user(uid) {
                    Ok(u) => *user = Some(u),
                    Err(_) => return invalid("registration failed"),
                }
            }
            // Spent first: a token that cannot be spent grants nothing.
            if let Err(e) = self.spend_bootstrap_token() {
                self.log(&format!("state: spend bootstrap token: {e}"));
                return invalid("could not redeem the admin bootstrap token");
            }
            let uid = user.as_ref().map_or(0, |u| u.id);
            if let Err(e) = self.grant_admin(uid) {
                self.log(&format!("state: bootstrap admin group: user={uid}: {e}"));
                self.rearm_bootstrap_token(tok);
                return invalid("could not grant admin");
            }
            self.acl_changed();
            self.log(&format!(
                "{}admin bootstrap token redeemed user_id={uid} name={:?} fingerprint={fp}",
                crate::slog::WARN,
                user.as_ref().map(|u| u.name.as_str()).unwrap_or("")
            ));
        }
        None
    }

    /// KeyLinkCreate (Go: `handleKeyLinkCreate`): a one-time code, valid for
    /// [`LINK_CODE_TTL`], that another key redeems in `Authenticate` to join
    /// this session's account. Registered sessions only. Returns the code and
    /// when it expires (Unix seconds), or the status code and message.
    pub fn key_link_create(&mut self, session: u32) -> Result<(String, i64), (pb::Code, String)> {
        let uid = match self.clients.get(&session) {
            Some(c) if c.user_id != 0 => c.user_id,
            _ => {
                return Err((
                    pb::Code::NotRegistered,
                    "only registered users can link another key".into(),
                ));
            }
        };
        let now = self.now();
        let mut raw = [0u8; LINK_CODE_LEN];
        getrandom::fill(&mut raw).map_err(|e| (pb::Code::Internal, format!("random: {e}")))?;
        let mut code = String::new();
        for (i, x) in raw.iter().enumerate() {
            if i == LINK_CODE_LEN / 2 {
                code.push('-');
            }
            code.push(LINK_CODE_ALPHABET[usize::from(*x) % LINK_CODE_ALPHABET.len()] as char);
        }
        let exp = now.saturating_add(LINK_CODE_TTL_NS);
        // One pending code per account; expired ones are dropped.
        self.link_codes.retain(|_, (u, e)| *u != uid && now < *e);
        self.link_codes.insert(norm_link_code(&code), (uid, exp));
        Ok((code, exp.div_euclid(1_000_000_000)))
    }

    /// The account a pending, unexpired code belongs to.
    fn peek_link_code(&self, code: &str) -> Option<UserId> {
        let (uid, exp) = self.link_codes.get(&norm_link_code(code))?;
        (self.now() < *exp).then_some(*uid)
    }

    /// Deletes every pending code of an account (it was deleted; Go:
    /// `dropLinkCodes`).
    fn drop_link_codes(&mut self, uid: UserId) {
        self.link_codes.retain(|_, (u, _)| *u != uid);
    }

    fn bootstrap_token_ok(&self, tok: &str) -> bool {
        if tok.is_empty() {
            return false;
        }
        match self.opts.store.get_meta(store::META_ADMIN_TOKEN_HASH) {
            Ok(h) => constant_time_eq(&h, &token_hash(tok)),
            Err(_) => false,
        }
    }

    fn spend_bootstrap_token(&mut self) -> Result<(), StoreError> {
        self.bootstrap_token.clear();
        self.opts.store.delete_meta(store::META_ADMIN_TOKEN_HASH)
    }

    /// Makes `tok` redeemable again after a redemption that spent it but
    /// failed to grant admin (best effort).
    fn rearm_bootstrap_token(&mut self, tok: &str) {
        match self
            .opts
            .store
            .set_meta(store::META_ADMIN_TOKEN_HASH, &token_hash(tok))
        {
            Ok(()) => self.bootstrap_token = tok.to_string(),
            Err(e) => self.log(&format!("state: re-arm bootstrap token: {e}")),
        }
    }

    /// Adds `uid` to root's admin group, in the store and in memory.
    fn grant_admin(&mut self, uid: UserId) -> Result<(), StoreError> {
        let root = &self.chans.0[&store::ROOT_CHANNEL];
        let (mut next, changed) = add_admin_member(&root.acl, uid);
        if !changed {
            return Ok(());
        }
        next.inherit_acl = root.ch.inherit_acl;
        self.opts.store.set_acl(store::ROOT_CHANNEL, &next)?;
        self.chans.0.get_mut(&store::ROOT_CHANNEL).unwrap().acl = next;
        Ok(())
    }

    /// A comment or description longer than `inline_text_threshold` is kept
    /// as a blob and sent by hash.
    fn text_as_blob(&self, text: &str) -> Result<Hash, StoreError> {
        if text.len() as u64 <= u64::from(self.cfg.inline_text_threshold) || text.is_empty() {
            return Ok([0; 32]);
        }
        let data = text.as_bytes().to_vec();
        let hash: Hash = Sha256::digest(&data).into();
        self.opts.store.put_blob(&store::Blob {
            hash,
            mime: "text/markdown".into(),
            data,
            created: self.now(),
        })?;
        Ok(hash)
    }

    // --- leave -----------------------------------------------------------

    /// A session's connection ended (or the session layer found a protocol
    /// error). Does nothing when the session is already gone.
    pub fn leave(&mut self, session: u32, reason: RemoveReason, msg: &str) {
        self.remove(session, reason, msg, None);
        self.after_drain();
    }

    /// Drops a client: tells everyone (the client included, so a kicked user
    /// sees why) with `UserRemoved`, closes the connection with 200+reason (or
    /// `code`), and records last-seen data for a registered user.
    fn remove(&mut self, session: u32, reason: RemoveReason, msg: &str, code: Option<CloseCode>) {
        self.remove_by(session, reason, msg, 0, code);
    }

    /// [`State::remove`] with the session responsible (kick, ban; 0 = the
    /// server), named as the `UserRemoved` actor (Go: `removeBy`).
    fn remove_by(
        &mut self,
        session: u32,
        reason: RemoveReason,
        msg: &str,
        actor: u32,
        code: Option<CloseCode>,
    ) {
        let Some(c) = self.clients.remove(&session) else {
            return;
        };
        self.perms.forget(session);
        // UserRemoved says the share and the camera ended.
        if let Some(s) = &c.share {
            self.shares.remove(&s.id);
        }
        if let Some(s) = &c.camera {
            self.cameras.remove(&s.id);
        }
        self.video_dirty = true;
        self.unwatch_all(session);
        let code = code.unwrap_or_else(|| CloseCode::remove(reason));
        let removed = pb::ServerMessage {
            msg: Some(pb::server_message::Msg::UserRemoved(pb::UserRemoved {
                session,
                reason: remove_reason(reason) as i32,
                actor,
                message: msg.to_string(),
            })),
            ..Default::default()
        };
        if let Some(frame) = self.encode_delta(removed) {
            let others: Vec<u32> = self.clients.keys().copied().collect();
            for o in others {
                self.send_frame(o, &frame);
            }
            if !c.slow {
                c.conn.send(frame);
            }
        }
        c.conn.close(code, msg);
        let now = self.now();
        if c.user_id != 0
            && let Err(e) = self.opts.store.touch_users(&[UserSeen {
                user_id: c.user_id,
                last_seen: now,
                last_channel: c.channel,
            }])
        {
            self.log(&format!("state: last-seen write failed: {e}"));
        }
        if c.user_id == 0 && c.avatar_hash != [0; 32] {
            if let Err(e) = self.opts.store.touch_guest_avatar(&c.fingerprint, now) {
                self.log(&format!("state: touch guest avatar: {e}"));
            }
        }
        // The channel the user left may be an empty temporary one.
        self.cleanup_temp(c.channel);
        self.log(&format!(
            "user left session={session} name={:?} reason={reason:?}",
            c.name
        ));
    }

    /// Closes every session's connection with `Shutdown` at once, removing
    /// nobody yet: from here on nothing more is sent to them, so no client
    /// hears the others leave before its own session ends (the binary at a
    /// stop signal; Go closes its transports before the actor).
    pub fn close_connections(&mut self) {
        for c in self.clients.values() {
            c.conn.close(
                CloseCode::remove(RemoveReason::Shutdown),
                "server shutting down",
            );
        }
    }

    /// Ends every session with `Shutdown` (the server is stopping).
    pub fn shutdown(&mut self) {
        let all: Vec<u32> = self.clients.keys().copied().collect();
        for s in all {
            self.remove(s, RemoveReason::Shutdown, "server shutting down", None);
        }
        self.slow.clear();
    }

    // --- snapshot --------------------------------------------------------

    /// `ServerConfig`: the limits and suggestions of the configuration in
    /// effect.
    pub fn server_config(&self) -> pb::ServerConfig {
        let c = &self.cfg;
        pb::ServerConfig {
            server_name: c.server_name.clone(),
            max_bandwidth: c.max_bandwidth,
            max_users: c.max_users,
            text_message_length: c.text_message_length,
            max_attachment_bytes: c.max_attachment_bytes,
            max_avatar_bytes: c.max_avatar_bytes,
            max_comment_length: c.max_comment_length,
            inline_text_threshold: c.inline_text_threshold,
            allow_recording: c.allow_recording,
            suggest_positional: c.suggest_positional,
            suggest_push_to_talk: c.suggest_push_to_talk,
            message_limit: c.message_limit,
            message_burst: c.message_burst,
            plugin_message_limit: c.plugin_message_limit,
            plugin_message_burst: c.plugin_message_burst,
            max_voice_datagram: neo_wire::MAX_VOICE_DATAGRAM as u32,
            channel_nesting_limit: c.channel_nesting_limit,
            max_listeners_per_user: c.max_listeners_per_user,
            registered_only: c.registered_only,
            max_registered_users: Some(c.max_registered_users),
            screen_share: Some(pb::ScreenShareConfig {
                enabled: c.screen_share && VIDEO_RELAYED,
                max_width: c.max_video_width,
                max_height: c.max_video_height,
                max_fps: c.max_video_fps,
                max_bitrate: c.max_video_bandwidth,
                max_frame_bytes: c.max_video_frame_bytes,
                max_audio_bitrate: c.max_share_audio_bandwidth,
                max_shares_per_channel: c.max_screen_shares_per_channel,
                transcode: c.screen_share && self.opts.video.transcoding(),
            }),
            camera: Some(pb::CameraConfig {
                enabled: c.camera && VIDEO_RELAYED,
                max_width: c.max_camera_width,
                max_height: c.max_camera_height,
                max_fps: c.max_camera_fps,
                max_bitrate: c.max_camera_bandwidth,
                max_frame_bytes: c.max_camera_frame_bytes,
                max_cameras_per_channel: c.max_cameras_per_channel,
                transcode: self.camera_transcode(),
            }),
            ..Default::default()
        }
    }

    /// Describes a channel completely; `can_enter` as seen by `viewer` (which
    /// is recorded in the viewer's `can_enter`).
    pub fn channel_state_full(&mut self, id: ChannelId, viewer: Option<u32>) -> pb::ChannelState {
        let ch = &self.chans.0[&id];
        let mut cs = pb::ChannelState {
            channel_id: id as u32,
            name: Some(ch.ch.name.clone()),
            position: Some(ch.ch.position as i32),
            temporary: Some(ch.ch.temporary),
            max_users: Some(ch.ch.max_users as u32),
            links: ch.links.iter().map(|l| *l as u32).collect(),
            enter_restricted: Some(self.enter_restricted.get(&id).copied().unwrap_or(false)),
            ..Default::default()
        };
        if id != store::ROOT_CHANNEL {
            cs.parent = Some(ch.ch.parent as u32);
        }
        if ch.ch.description_hash != [0; 32] {
            cs.description_hash = Some(ch.ch.description_hash.to_vec());
        } else {
            cs.description = Some(ch.ch.description.clone());
            cs.description_hash = Some(Vec::new());
        }
        if let Some(v) = viewer {
            let ce = self.has(v, id, acl::PERM_ENTER);
            if let Some(c) = self.clients.get_mut(&v) {
                c.can_enter.insert(id, ce);
            }
            cs.can_enter = Some(ce);
        }
        cs
    }

    /// Describes a session completely as `viewer` sees it (listening volumes
    /// only for the session itself).
    pub fn user_state_full(&self, session: u32, viewer: Option<u32>) -> pb::UserState {
        let c = &self.clients[&session];
        let mut us = pb::UserState {
            session: c.session,
            name: Some(c.name.clone()),
            channel_id: Some(c.channel as u32),
            mute: Some(c.mute),
            deaf: Some(c.deaf),
            suppress: Some(c.suppress),
            self_mute: Some(c.self_mute),
            self_deaf: Some(c.self_deaf),
            priority_speaker: Some(c.priority_speaker),
            recording: Some(c.recording),
            avatar_hash: Some(hash_bytes(&c.avatar_hash)),
            fingerprint: Some(c.fingerprint.clone()),
            listening: c.listening.keys().map(|l| *l as u32).collect(),
            plugin_identity: Some(c.plugin_identity.clone()),
            user_id: Some(c.user_id as u32),
            e2ee_key: Some(c.e2ee_key.clone()),
            bridged: Some(c.bridged),
            screen_share: c.share.as_ref().map(Live::share_info),
            camera: c.camera.as_ref().map(Live::camera_info),
            ..Default::default()
        };
        if c.comment_hash != [0; 32] {
            us.comment_hash = Some(c.comment_hash.to_vec());
        } else {
            us.comment = Some(c.comment.clone());
            us.comment_hash = Some(Vec::new());
        }
        if viewer == Some(session) && !c.listening.is_empty() {
            for (ch, v) in &c.listening {
                if *v != 1.0 {
                    us.listening_volume.insert(*ch as u32, *v);
                }
            }
        }
        us
    }

    /// Enqueues the joiner's snapshot as one send (so it is atomic with
    /// respect to every other frame): ServerConfig, ChannelStates parents
    /// first, UserStates (the joiner included), ServerSync carrying the current
    /// state version. Everything before ServerSync carries version 0.
    fn send_snapshot(&mut self, session: u32) -> bool {
        let mut msgs = vec![pb::ServerMessage {
            msg: Some(pb::server_message::Msg::ServerConfig(self.server_config())),
            ..Default::default()
        }];
        for id in self.subtree(store::ROOT_CHANNEL) {
            let cs = self.channel_state_full(id, Some(session));
            msgs.push(pb::ServerMessage {
                msg: Some(pb::server_message::Msg::ChannelState(cs)),
                ..Default::default()
            });
        }
        let sessions: Vec<u32> = self.clients.keys().copied().collect();
        for s in sessions {
            msgs.push(user_msg(self.user_state_full(s, Some(session))));
        }
        let root_perms = self.perm_in(session, store::ROOT_CHANNEL);
        msgs.push(pb::ServerMessage {
            state_version: self.version,
            msg: Some(pb::server_message::Msg::ServerSync(pb::ServerSync {
                session,
                welcome_text: self.welcome.clone(),
                root_permissions: root_perms as u64,
            })),
            ..Default::default()
        });
        let mut buf = Vec::new();
        for m in msgs {
            match encode_frame(&m) {
                Ok(f) => buf.extend_from_slice(&f),
                Err(e) => self.log(&format!("state: encode snapshot: {e}")),
            }
        }
        match self.clients.get(&session) {
            Some(c) => c.conn.send(buf),
            None => false,
        }
    }
}

/// The capability strings of `Hello.capabilities`.
mod neo_wire_cap {
    pub const SCREEN_SHARE: &str = "screen-share-v2";
    pub const CAMERA: &str = "camera-v1";
}

fn remove_reason(r: RemoveReason) -> pb::RemoveReason {
    match r {
        RemoveReason::Left => pb::RemoveReason::Left,
        RemoveReason::Kicked => pb::RemoveReason::Kicked,
        RemoveReason::Banned => pb::RemoveReason::Banned,
        RemoveReason::Timeout => pb::RemoveReason::Timeout,
        RemoveReason::Replaced => pb::RemoveReason::Replaced,
        RemoveReason::Shutdown => pb::RemoveReason::Shutdown,
        RemoveReason::SlowConsumer => pb::RemoveReason::SlowConsumer,
        RemoveReason::ProtocolError => pb::RemoveReason::ProtocolError,
    }
}

fn reject(reason: pb::RejectReason, message: String) -> pb::Reject {
    pb::Reject {
        reason: reason as i32,
        message,
        ban_expires_unix: 0,
    }
}

fn user_msg(us: pb::UserState) -> pb::ServerMessage {
    pb::ServerMessage {
        msg: Some(pb::server_message::Msg::UserState(us)),
        ..Default::default()
    }
}

fn hash_bytes(h: &Hash) -> Vec<u8> {
    if *h == [0; 32] {
        Vec::new()
    } else {
        h.to_vec()
    }
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// A string attribute as Go's `slog.TextHandler` writes it: as is, or quoted
/// (`%q`) when it is empty or holds a space, `=`, `"`, a control character or
/// a character that is not printable.
pub fn slog_value(s: &str) -> String {
    let plain = !s.is_empty()
        && s.chars().all(|c| {
            if c.is_ascii() {
                c == '\\' || (c.is_ascii_graphic() && c != '"' && c != '=')
            } else {
                !c.is_whitespace() && !c.is_control() && c != '\u{fffd}'
            }
        });
    if plain {
        s.to_string()
    } else {
        crate::relay::go_quote(s)
    }
}

/// The stored form of a bootstrap token.
pub fn token_hash(tok: &str) -> String {
    hex(&Sha256::digest(tok.as_bytes()))
}

/// Go's `subtle.ConstantTimeCompare(...) == 1`: unequal lengths are unequal,
/// equal ones are compared without stopping at the first difference.
pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Compares display names the way uniqueness is enforced (case-insensitive,
/// like the store's fold).
pub fn same_name(a: &str, b: &str) -> bool {
    let (a, b) = (a.trim(), b.trim());
    a.chars().count() == b.chars().count()
        && a.chars()
            .zip(b.chars())
            .all(|(x, y)| fold_key(x) == fold_key(y))
}

/// One character of Go's `strings.EqualFold` (Unicode simple folding): two
/// characters are equal under it when they have the same key. The Turkish
/// dotted and dotless i fold with nothing.
pub fn fold_key(c: char) -> char {
    fn single(mut it: impl Iterator<Item = char>) -> Option<char> {
        match (it.next(), it.next()) {
            (Some(c), None) => Some(c),
            _ => None,
        }
    }
    match c {
        '\u{130}' | '\u{131}' => return c,
        // Pairs Unicode folds to each other with no case mapping between them.
        '\u{1FD3}' => return '\u{390}',
        '\u{1FE3}' => return '\u{3B0}',
        '\u{FB06}' => return '\u{FB05}',
        _ => {}
    }
    let up = single(c.to_uppercase()).unwrap_or(c);
    single(up.to_lowercase()).unwrap_or(up)
}

/// Trims a display name, strips control characters and bounds it to
/// [`MAX_NAME_LENGTH`] runes ("" when nothing is left).
pub fn sanitise_name(raw: &str) -> String {
    let name: String = raw
        .trim()
        .chars()
        .filter(|&r| {
            let u = r as u32;
            !(u < 0x20
                || u == 0x7f
                || (0x80..0xa0).contains(&u)
                || r == '\u{2028}'
                || r == '\u{2029}')
        })
        .collect();
    let name = name.trim();
    if name.chars().count() > MAX_NAME_LENGTH {
        name.chars()
            .take(MAX_NAME_LENGTH)
            .collect::<String>()
            .trim()
            .to_string()
    } else {
        name.to_string()
    }
}

/// The root's ACL with `uid` in the admin group (created, inherited and
/// inheritable, when missing; `uid` is taken out of its remove list).
/// `changed` is false when `uid` was already a member. Entries and other
/// groups are preserved.
pub fn add_admin_member(root: &ChannelAcl, uid: UserId) -> (ChannelAcl, bool) {
    let mut out = ChannelAcl {
        inherit_acl: root.inherit_acl,
        entries: root.entries.clone(),
        groups: Vec::with_capacity(root.groups.len() + 1),
    };
    let (mut found, mut changed) = (false, false);
    for g in &root.groups {
        let mut g = g.clone();
        if g.name == ADMIN_GROUP {
            found = true;
            if !g.add.contains(&uid) {
                g.add.push(uid);
                changed = true;
            }
            if let Some(i) = g.remove.iter().position(|x| *x == uid) {
                g.remove.remove(i);
                changed = true;
            }
        }
        out.groups.push(g);
    }
    if !found {
        out.groups.push(Group {
            name: ADMIN_GROUP.into(),
            inherit: true,
            inheritable: true,
            add: vec![uid],
            remove: Vec::new(),
        });
        changed = true;
    }
    (out, changed)
}

/// Registers the key `fp` (as `name`, when it is not registered yet) and
/// adds its account to the root channel's admin group, directly in `st`
/// (Go: `GrantAdmin`). It is the offline `mumble-neo admin grant` and does
/// not touch a running server. Returns the account and whether it is new.
pub fn grant_admin_in_store(
    st: &Store,
    fp: &str,
    name: &str,
    now: i64,
) -> Result<(UserId, bool), String> {
    let fp = store::norm_fp(fp);
    if fp.len() != 64 || !fp.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(format!(
            "{} is not a fingerprint (64 hex characters)",
            crate::relay::go_quote(&fp)
        ));
    }
    let (uid, created) = match st.key_by_fingerprint(&fp) {
        Ok(k) => (k.user_id, false),
        Err(StoreError::NotFound) => {
            let name = sanitise_name(name);
            if name.is_empty() {
                return Err("the key is not registered: give a -name for the new account".into());
            }
            let u = RegisteredUser {
                name: name.clone(),
                created: now,
                ..Default::default()
            };
            let k = UserKey {
                fingerprint: fp.clone(),
                added: now,
                ..Default::default()
            };
            match st.create_user(&u, &k) {
                Ok(uid) => (uid, true),
                Err(StoreError::Conflict) => {
                    return Err(format!(
                        "the name {} is already registered",
                        crate::relay::go_quote(&name)
                    ));
                }
                Err(e) => return Err(e.to_string()),
            }
        }
        Err(e) => return Err(e.to_string()),
    };
    let mut acls = st.acls().map_err(|e| e.to_string())?;
    let chs = st.channels().map_err(|e| e.to_string())?;
    let mut root = acls.remove(&store::ROOT_CHANNEL).unwrap_or_default();
    root.inherit_acl = chs
        .iter()
        .find(|c| c.id == store::ROOT_CHANNEL)
        .is_none_or(|c| c.inherit_acl);
    let (next, changed) = add_admin_member(&root, uid);
    if changed {
        st.set_acl(store::ROOT_CHANNEL, &next)
            .map_err(|e| e.to_string())?;
    }
    Ok((uid, created))
}

/// `uvarint(len) || message`: one frame of the control stream.
pub fn encode_frame(m: &pb::ServerMessage) -> Result<Vec<u8>, String> {
    let size = m.encoded_len();
    if size > MAX_FRAME_SIZE {
        return Err("wire: frame exceeds 256 KiB".into());
    }
    Ok(m.encode_length_delimited_to_vec())
}

/// An IPv4-mapped IPv6 address as the IPv4 one (Go's `Addr.Unmap`).
pub fn unmap(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(ip, IpAddr::V4),
        v4 => v4,
    }
}

/// Whether `prefix` ("203.0.113.0/24", "2001:db8::/32", in the store's
/// canonical text) contains `ip`.
pub fn prefix_contains(prefix: &str, ip: IpAddr) -> bool {
    let Some((net, bits)) = prefix.split_once('/') else {
        return false;
    };
    let (Ok(net), Ok(bits)) = (net.parse::<IpAddr>(), bits.parse::<u32>()) else {
        return false;
    };
    let (n, a, width) = match (net, ip) {
        (IpAddr::V4(n), IpAddr::V4(a)) => (u128::from(u32::from(n)), u128::from(u32::from(a)), 32),
        (IpAddr::V6(n), IpAddr::V6(a)) => (u128::from(n), u128::from(a), 128),
        _ => return false,
    };
    if bits > width {
        return false;
    }
    if bits == 0 {
        return true;
    }
    let shift = width - bits;
    (n >> shift) == (a >> shift)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_sanitised_like_go() {
        assert_eq!(sanitise_name("  alice  "), "alice");
        assert_eq!(sanitise_name("a\tl\u{7f}i\u{85}c\u{2028}e"), "alice");
        assert_eq!(sanitise_name("\u{0}\u{1}"), "");
        assert_eq!(sanitise_name("   "), "");
        let long: String = "x".repeat(70);
        assert_eq!(sanitise_name(&long).chars().count(), 64);
        let spaced = format!("{} {}", "y".repeat(63), "z".repeat(10));
        assert_eq!(sanitise_name(&spaced), "y".repeat(63), "cut then trimmed");
        // Counted in runes, not bytes.
        assert_eq!(sanitise_name(&"é".repeat(64)).chars().count(), 64);
        assert_eq!(sanitise_name(&"é".repeat(65)).chars().count(), 64);
    }

    #[test]
    fn log_values_are_quoted_like_slog_text() {
        assert_eq!(slog_value("alice41"), "alice41");
        assert_eq!(slog_value("élan"), "élan");
        assert_eq!(slog_value(r"a\b"), r"a\b");
        assert_eq!(slog_value(""), "\"\"");
        assert_eq!(slog_value("bob smith"), "\"bob smith\"");
        assert_eq!(slog_value("a=b"), "\"a=b\"");
        assert_eq!(slog_value("say \"hi\""), "\"say \\\"hi\\\"\"");
        assert_eq!(slog_value("tab\there"), "\"tab\\there\"");
    }

    #[test]
    fn same_name_ignores_case_and_outer_space() {
        assert!(same_name(" Alice ", "alice"));
        assert!(!same_name("alice", "alicia"));
    }

    #[test]
    fn prefixes_contain_addresses() {
        let v4 = |s: &str| s.parse::<IpAddr>().unwrap();
        assert!(prefix_contains("203.0.113.0/24", v4("203.0.113.9")));
        assert!(!prefix_contains("203.0.113.0/24", v4("203.0.114.9")));
        assert!(prefix_contains("203.0.113.7/32", v4("203.0.113.7")));
        assert!(prefix_contains("0.0.0.0/0", v4("8.8.8.8")));
        assert!(prefix_contains("2001:db8::/32", v4("2001:db8:1::5")));
        assert!(!prefix_contains("2001:db8::/32", v4("2001:db9::1")));
        assert!(!prefix_contains("203.0.113.0/24", v4("2001:db8::1")));
        assert!(!prefix_contains("garbage", v4("1.2.3.4")));
        // A mapped v6 address is the v4 one once unmapped.
        assert_eq!(unmap(v4("::ffff:203.0.113.9")), v4("203.0.113.9"));
    }

    #[test]
    fn constant_time_eq_needs_equal_text() {
        assert!(constant_time_eq("secret", "secret"));
        assert!(!constant_time_eq("secret", "secreT"));
        assert!(!constant_time_eq("secret", "secre"));
        assert!(constant_time_eq("", ""));
    }

    #[test]
    fn add_admin_member_keeps_everything_else() {
        let root = store::default_root_acl();
        let (next, changed) = add_admin_member(&root, 4);
        assert!(changed);
        assert_eq!(next.entries, root.entries);
        assert_eq!(next.groups[0].add, vec![4]);
        // Already a member: nothing to do.
        let (again, changed) = add_admin_member(&next, 4);
        assert!(!changed);
        assert_eq!(again, next);
        // On the remove list: taken off it, and added.
        let mut r = next.clone();
        r.groups[0].add.clear();
        r.groups[0].remove = vec![4];
        let (fixed, changed) = add_admin_member(&r, 4);
        assert!(changed);
        assert_eq!(fixed.groups[0].add, vec![4]);
        assert!(fixed.groups[0].remove.is_empty());
        // No admin group at all: created, inherited and inheritable.
        let none = ChannelAcl::default();
        let (made, changed) = add_admin_member(&none, 9);
        assert!(changed);
        assert_eq!(made.groups.len(), 1);
        assert!(made.groups[0].inherit && made.groups[0].inheritable);
    }

    #[test]
    fn frames_are_length_delimited() {
        let m = pb::ServerMessage {
            msg: Some(pb::server_message::Msg::Pong(pb::Pong::default())),
            ..Default::default()
        };
        let f = encode_frame(&m).unwrap();
        assert_eq!(f[0] as usize, f.len() - 1);
    }

    #[test]
    fn token_hash_is_sha256_hex() {
        assert_eq!(
            token_hash("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
