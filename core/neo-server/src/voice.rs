//! The voice hot path (Go: `server/internal/voice`). The state owner resolves
//! every routing decision (channels, links, listeners, voice targets, ACL
//! Speak / Whisper, group filters, deafness, mute and suppress, plugin
//! contexts) into an immutable [`Snapshot`] after each change and publishes it
//! to the [`Router`]; datagram readers call [`Router::route`], which only reads
//! the snapshot: no ACL evaluation, no state lock.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Instant;

use neo_wire as wire;

/// The most one Opus packet carries (RFC 6716), with the TOC byte.
pub const MAX_PACKET_BYTES: usize = 1275;
const BODY_HEADER_SIZE: usize = 8;
const TAG_SIZE: usize = 16;
/// The smallest end-to-end encrypted frame body (an empty payload).
pub const MIN_BODY: usize = BODY_HEADER_SIZE + TAG_SIZE;
/// The largest one (one 20 ms packet of at most `MAX_PACKET_BYTES`).
pub const MAX_BODY: usize = BODY_HEADER_SIZE + MAX_PACKET_BYTES + TAG_SIZE;

/// The environment variable naming a file the server appends every relayed
/// voice and share audio body to (a test hook for the browser suites, which
/// use it to prove that what the server relays is not readable audio). Each
/// line is `<sender session> <body hex>`; the file holds at most
/// [`TAP_MAX`] lines. Not a flag, and not under the `MUMBLE_NEO_` prefix, so
/// no deployment sets it by copying configuration around.
pub const TAP_ENV: &str = "NEO_E2E_VOICE_TAP";
pub const TAP_MAX: usize = 20_000;

/// Receives a relayed body and its sender's session ID.
pub type VoiceTap = Arc<dyn Fn(u32, &[u8]) + Send + Sync>;

/// The tap [`TAP_ENV`] asks for when the test knobs are explicitly enabled.
pub fn tap_from_env() -> Result<Option<VoiceTap>, String> {
    use std::io::Write;
    if std::env::var(crate::testknobs::ENABLE).as_deref() != Ok("1") {
        return Ok(None);
    }
    let path = std::env::var(TAP_ENV).unwrap_or_default();
    if path.is_empty() {
        return Ok(None);
    }
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("{TAP_ENV}: {e}"))?;
    eprintln!("mumble-neo: test hook: recording every relayed voice body to {path}");
    let state = Mutex::new((file, 0usize));
    Ok(Some(Arc::new(move |from, body| {
        let mut g = state.lock().unwrap();
        if g.1 >= TAP_MAX {
            return;
        }
        g.1 += 1;
        let hex: String = body.iter().map(|b| format!("{b:02x}")).collect();
        let _ = writeln!(g.0, "{from} {hex}");
    })))
}

/// Per-frame allowance added to the body when charging the bandwidth bucket
/// (IPv4/UDP, QUIC, DATAGRAM frame, AEAD tag).
pub const PACKET_OVERHEAD: usize = 40;
/// How much traffic at the full rate a bucket holds.
const BUCKET_WINDOW_NS: f64 = 500e6;

/// Limits on one session's voice targets, summed over targets 1..30.
pub const MAX_TARGET_ENTRIES: usize = 32;
pub const MAX_TARGET_SESSIONS: usize = 64;
pub const MAX_TARGET_GROUPS: usize = 4;

/// Whether `body` has the size of an encrypted frame: all the server can
/// check, the audio inside is not readable to it.
pub fn body_ok(body: &[u8]) -> bool {
    (MIN_BODY..=MAX_BODY).contains(&body.len())
}

/// Why `route` dropped a frame. None is fatal; the caller counts or ignores.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RouteError {
    Wire(wire::Error),
    UnknownSender,
    CannotTransmit,
    NoSuchTarget,
    Bandwidth,
    BadBody,
}

/// Why a sink refused a frame.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SinkError {
    /// The datagram is above the connection's current limit: send it on the
    /// fallback stream instead.
    TooLarge,
    /// Backpressure or a closed session: the frame is dropped.
    Failed,
}

/// Delivers server-to-client voice bodies to one session. Safe for concurrent
/// use; never blocks (drops under backpressure).
pub trait Sink: Send + Sync {
    fn send_datagram(&self, b: &[u8]) -> Result<(), SinkError>;
    /// Queues `b` for the session's 0x13 voice fallback stream.
    fn send_fallback(&self, b: &[u8]) -> Result<(), SinkError>;
    /// The largest datagram that can be sent now; 0 when the client has no
    /// datagram support.
    fn max_datagram_size(&self) -> usize;
}

/// A per-sender bandwidth token bucket (bytes), sized from `max_bandwidth`
/// (bits per second). Starts full.
pub struct Bucket {
    inner: Mutex<BucketState>,
}

struct BucketState {
    rate: f64,   // bytes per second; 0 = unlimited
    window: f64, // seconds of burst
    tokens: f64,
    last: Option<Instant>,
}

impl Bucket {
    pub fn new(bits_per_second: u32) -> Bucket {
        Bucket::with_window(bits_per_second, BUCKET_WINDOW_NS / 1e9)
    }

    /// A bucket whose burst is `window` seconds of the rate (video: one
    /// second, or one largest frame when that is more).
    pub fn with_window(bits_per_second: u32, window: f64) -> Bucket {
        let rate = f64::from(bits_per_second) / 8.0;
        Bucket {
            inner: Mutex::new(BucketState {
                rate,
                window,
                tokens: rate * window,
                last: None,
            }),
        }
    }

    pub fn set_rate(&self, bits_per_second: u32) {
        let mut b = self.inner.lock().unwrap();
        b.rate = f64::from(bits_per_second) / 8.0;
        let cap = b.rate * b.window;
        b.tokens = b.tokens.min(cap);
    }

    /// Whether a packet of `n` bytes fits now (consuming tokens if so).
    pub fn allow(&self, n: usize, now: Instant) -> bool {
        let mut b = self.inner.lock().unwrap();
        if b.rate == 0.0 {
            return true;
        }
        let cap = b.rate * b.window;
        if let Some(last) = b.last {
            let dt = now.saturating_duration_since(last).as_secs_f64();
            b.tokens = (b.tokens + b.rate * dt.min(b.window)).min(cap);
        }
        b.last = Some(now);
        if (n as f64) > b.tokens {
            return false;
        }
        b.tokens -= n as f64;
        true
    }
}

#[derive(Clone, Copy, Debug)]
struct Recipient {
    idx: usize,
    ctx: u8,
}

#[derive(Default)]
struct Target {
    defined: bool,
    rcpts: Vec<Recipient>,
}

struct Entry {
    session: u32,
    sink: Option<Arc<dyn Sink>>,
    can_transmit: bool,
    pctx: u32,
    bucket: Option<Arc<Bucket>>,
    audience: Arc<Vec<Recipient>>,
    targets: Option<Box<[Target; 30]>>,
}

/// An immutable routing table.
#[derive(Default)]
pub struct Snapshot {
    entries: Vec<Entry>,
    index: HashMap<u32, usize>,
}

/// One delivery `route` would make (tests and diagnostics).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Delivery {
    pub session: u32,
    pub context: u8,
    pub keep_position: bool,
}

impl Snapshot {
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Who a frame from `sender` with `target` would reach, in delivery order.
    pub fn recipients(&self, sender: u32, target: u8) -> Result<Vec<Delivery>, RouteError> {
        let si = *self.index.get(&sender).ok_or(RouteError::UnknownSender)?;
        let e = &self.entries[si];
        if !e.can_transmit {
            return Err(RouteError::CannotTransmit);
        }
        if target == wire::TARGET_LOOPBACK {
            return Ok(vec![Delivery {
                session: sender,
                context: wire::CONTEXT_LOOPBACK,
                keep_position: true,
            }]);
        }
        let list = e.list(target)?;
        Ok(list
            .iter()
            .filter(|r| r.idx != si)
            .map(|r| {
                let d = &self.entries[r.idx];
                Delivery {
                    session: d.session,
                    context: r.ctx,
                    keep_position: e.pctx != 0 && d.pctx == e.pctx,
                }
            })
            .collect())
    }
}

impl Entry {
    fn list(&self, target: u8) -> Result<&[Recipient], RouteError> {
        if target == wire::TARGET_NORMAL {
            return Ok(&self.audience);
        }
        if target <= wire::TARGET_LAST_VOICE {
            return match &self.targets {
                Some(t) if t[usize::from(target) - 1].defined => {
                    Ok(&t[usize::from(target) - 1].rcpts)
                }
                _ => Err(RouteError::NoSuchTarget),
            };
        }
        Err(RouteError::Wire(wire::Error::BadTarget))
    }
}

/// Cumulative router counters.
#[derive(Clone, Copy, Debug, Default)]
pub struct Stats {
    pub received: u64,
    pub forwarded: u64,
    pub fallback: u64,
    pub send_errors: u64,
    pub malformed: u64,
    pub unknown_sender: u64,
    pub cannot_transmit: u64,
    pub bad_body: u64,
    pub no_such_target: u64,
    pub bandwidth: u64,
}

#[derive(Default)]
struct Counters {
    received: AtomicU64,
    forwarded: AtomicU64,
    fallback: AtomicU64,
    send_errors: AtomicU64,
    malformed: AtomicU64,
    unknown: AtomicU64,
    muted: AtomicU64,
    bad_body: AtomicU64,
    no_target: AtomicU64,
    bandwidth: AtomicU64,
}

/// Routes client-to-server voice bodies with the latest published snapshot.
pub struct Router {
    snap: RwLock<Arc<Snapshot>>,
    n: Counters,
    /// Seen by tests: every body the router accepted, with its sender.
    tap: Mutex<Option<VoiceTap>>,
}

impl Default for Router {
    fn default() -> Self {
        Router::new()
    }
}

impl Router {
    pub fn new() -> Router {
        Router {
            snap: RwLock::new(Arc::new(Snapshot::default())),
            n: Counters::default(),
            tap: Mutex::new(None),
        }
    }

    pub fn publish(&self, s: Snapshot) {
        *self.snap.write().unwrap() = Arc::new(s);
    }

    pub fn snapshot(&self) -> Arc<Snapshot> {
        self.snap.read().unwrap().clone()
    }

    /// Sets the hook that sees every body the router (or the share audio
    /// relay) accepted: a test hook for what the server relays.
    pub fn set_tap(&self, tap: Option<VoiceTap>) {
        *self.tap.lock().unwrap() = tap;
    }

    pub fn tap(&self, from: u32, body: &[u8]) {
        let t = self.tap.lock().unwrap().clone();
        if let Some(t) = t {
            t(from, body);
        }
    }

    pub fn stats(&self) -> Stats {
        let l = |a: &AtomicU64| a.load(Ordering::Relaxed);
        Stats {
            received: l(&self.n.received),
            forwarded: l(&self.n.forwarded),
            fallback: l(&self.n.fallback),
            send_errors: l(&self.n.send_errors),
            malformed: l(&self.n.malformed),
            unknown_sender: l(&self.n.unknown),
            cannot_transmit: l(&self.n.muted),
            bad_body: l(&self.n.bad_body),
            no_such_target: l(&self.n.no_target),
            bandwidth: l(&self.n.bandwidth),
        }
    }

    /// Parses one c->s voice body from `from` (a datagram, or a body read off
    /// the 0x03 fallback stream), checks it, charges the sender's bandwidth
    /// bucket, rewrites it for each recipient and hands it to the recipient's
    /// sink: as a datagram when it fits, otherwise on the fallback stream.
    ///
    /// Checks, in order: wire format, sender known, sender may transmit (not
    /// muted, self-muted, suppressed or admin-deafened; self-deafen does not
    /// stop a sender), a body the size of an encrypted frame, the target
    /// defined, bandwidth.
    pub fn route(&self, from: u32, body: &[u8]) -> Result<(), RouteError> {
        use std::sync::atomic::Ordering::Relaxed;
        self.n.received.fetch_add(1, Relaxed);
        let v = wire::parse_client_voice(body).map_err(|e| {
            self.n.malformed.fetch_add(1, Relaxed);
            RouteError::Wire(e)
        })?;
        let snap = self.snapshot();
        let Some(&si) = snap.index.get(&from) else {
            self.n.unknown.fetch_add(1, Relaxed);
            return Err(RouteError::UnknownSender);
        };
        let e = &snap.entries[si];
        if !e.can_transmit {
            self.n.muted.fetch_add(1, Relaxed);
            return Err(RouteError::CannotTransmit);
        }
        if !body_ok(v.body) {
            self.n.bad_body.fetch_add(1, Relaxed);
            return Err(RouteError::BadBody);
        }
        let list: &[Recipient] = if v.target == wire::TARGET_LOOPBACK {
            &[]
        } else {
            e.list(v.target).inspect_err(|_| {
                self.n.no_target.fetch_add(1, Relaxed);
            })?
        };
        if let Some(b) = &e.bucket
            && !b.allow(body.len() + PACKET_OVERHEAD, Instant::now())
        {
            self.n.bandwidth.fetch_add(1, Relaxed);
            return Err(RouteError::Bandwidth);
        }
        let (mut sent, mut fell, mut failed) = (0u64, 0u64, 0u64);
        let mut tally = |r: Result<bool, SinkError>| match r {
            Ok(false) => sent += 1,
            Ok(true) => {
                sent += 1;
                fell += 1;
            }
            Err(_) => failed += 1,
        };
        if v.target == wire::TARGET_LOOPBACK {
            if let Some(s) = &e.sink {
                let out = wire::append_relay(&v, wire::CONTEXT_LOOPBACK, from, true);
                tally(deliver(s.as_ref(), &out));
            }
        } else {
            // One buffer per (context, keep-position) variant.
            let mut built: [Option<Vec<u8>>; 10] = Default::default();
            for rc in list {
                if rc.idx == si {
                    continue;
                }
                let d = &snap.entries[rc.idx];
                let Some(sink) = &d.sink else { continue };
                let keep = e.pctx != 0 && d.pctx == e.pctx && v.position.is_some();
                let slot = variant(rc.ctx, keep);
                let out =
                    built[slot].get_or_insert_with(|| wire::append_relay(&v, rc.ctx, from, keep));
                tally(deliver(sink.as_ref(), out));
            }
        }
        if sent != 0 {
            self.n.forwarded.fetch_add(sent, Relaxed);
        }
        if fell != 0 {
            self.n.fallback.fetch_add(fell, Relaxed);
        }
        if failed != 0 {
            self.n.send_errors.fetch_add(failed, Relaxed);
        }
        Ok(())
    }
}

fn variant(ctx: u8, keep: bool) -> usize {
    let v = match ctx {
        wire::CONTEXT_NORMAL => 0,
        wire::CONTEXT_SHOUT => 1,
        wire::CONTEXT_WHISPER => 2,
        wire::CONTEXT_LISTEN => 3,
        _ => 4,
    };
    if keep { v + 5 } else { v }
}

/// Sends one body to a sink: a datagram when it fits, else the fallback
/// stream. `Ok(true)` when it went on the fallback stream.
fn deliver(k: &dyn Sink, b: &[u8]) -> Result<bool, SinkError> {
    let limit = k.max_datagram_size().min(wire::MAX_VOICE_DATAGRAM);
    if b.len() <= limit {
        match k.send_datagram(b) {
            Ok(()) => return Ok(false),
            Err(SinkError::TooLarge) => {}
            Err(e) => return Err(e),
        }
    }
    k.send_fallback(b).map(|()| true)
}

// --- building a snapshot ---------------------------------------------------

/// One channel as the router sees it.
pub struct ChannelIn {
    pub id: u32,
    pub parent: u32,
    pub links: Vec<u32>,
}

/// One entry of a voice target.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct TargetEntry {
    pub sessions: Vec<u32>,
    pub channel: Option<u32>,
    pub group: String,
    pub links: bool,
    pub children: bool,
}

/// One session as the router sees it.
pub struct UserIn {
    pub session: u32,
    pub channel: u32,
    pub sink: Option<Arc<dyn Sink>>,
    pub mute: bool,
    pub deaf: bool,
    pub suppress: bool,
    pub self_mute: bool,
    pub self_deaf: bool,
    pub plugin_context: Vec<u8>,
    pub listening: Vec<u32>,
    /// Voice targets 1..30 and their entries.
    pub targets: BTreeMap<u8, Vec<TargetEntry>>,
}

/// What the state owner hands to [`Builder::build`].
pub struct Input<'a> {
    /// `max_bandwidth` in bits per second (0 = unlimited).
    pub max_bandwidth: u32,
    pub channels: Vec<ChannelIn>,
    pub users: Vec<UserIn>,
    /// Whether the sender has Speak in a (linked) channel.
    pub can_speak: &'a mut dyn FnMut(u32, u32) -> bool,
    /// Whether the sender has Whisper in a channel.
    pub can_whisper: &'a mut dyn FnMut(u32, u32) -> bool,
    /// Whether the member belongs to a group as evaluated in a channel.
    pub in_group: &'a mut dyn FnMut(u32, u32, &str) -> bool,
}

/// Turns [`Input`]s into [`Snapshot`]s; keeps each session's bandwidth bucket
/// across builds.
#[derive(Default)]
pub struct Builder {
    buckets: HashMap<u32, Arc<Bucket>>,
    rate: u32,
}

fn rank(ctx: u8) -> u8 {
    match ctx {
        wire::CONTEXT_NORMAL | wire::CONTEXT_SHOUT => 3,
        wire::CONTEXT_WHISPER => 2,
        _ => 1,
    }
}

/// Collects recipients with per-index dedup: the strongest context wins
/// (being in the spoken-to channel beats being whispered to beats listening).
#[derive(Default)]
struct Collector {
    best: HashMap<usize, (u8, u8)>,
    order: Vec<usize>,
}

impl Collector {
    fn add(&mut self, idx: usize, ctx: u8) {
        let r = rank(ctx);
        match self.best.get_mut(&idx) {
            None => {
                self.order.push(idx);
                self.best.insert(idx, (r, ctx));
            }
            Some(cur) if cur.0 >= r => {}
            Some(cur) => *cur = (r, ctx),
        }
    }

    fn collect(&mut self) -> Vec<Recipient> {
        let out = self
            .order
            .iter()
            .map(|&idx| Recipient {
                idx,
                ctx: self.best[&idx].1,
            })
            .collect();
        self.order.clear();
        self.best.clear();
        out
    }
}

#[derive(Default)]
struct ChanInfo {
    members: Vec<usize>,
    listeners: Vec<usize>,
    links: BTreeSet<u32>,
    children: Vec<u32>,
}

impl Builder {
    pub fn new() -> Builder {
        Builder::default()
    }

    pub fn bucket(&self, session: u32) -> Option<Arc<Bucket>> {
        self.buckets.get(&session).cloned()
    }

    pub fn build(&mut self, mut input: Input<'_>) -> Snapshot {
        let users = std::mem::take(&mut input.users);
        let mut snap = Snapshot::default();
        for u in &users {
            if snap.index.contains_key(&u.session) {
                continue;
            }
            snap.index.insert(u.session, snap.entries.len());
            snap.entries.push(Entry {
                session: u.session,
                sink: u.sink.clone(),
                // Self-deafen only stops what you hear; an admin deafen also
                // silences you.
                can_transmit: !(u.mute || u.deaf || u.suppress || u.self_mute),
                pctx: 0,
                bucket: None,
                audience: Arc::new(Vec::new()),
                targets: None,
            });
        }
        let users: Vec<&UserIn> = {
            let mut seen = BTreeSet::new();
            users.iter().filter(|u| seen.insert(u.session)).collect()
        };
        let deaf = |u: &UserIn| u.deaf || u.self_deaf;

        // Buckets: keep the live ones, drop the departed.
        if input.max_bandwidth != self.rate {
            self.rate = input.max_bandwidth;
            for b in self.buckets.values() {
                b.set_rate(self.rate);
            }
            if self.rate == 0 {
                self.buckets.clear();
            }
        }
        self.buckets.retain(|id, _| snap.index.contains_key(id));
        let mut pctx: HashMap<&[u8], u32> = HashMap::new();
        for (i, u) in users.iter().enumerate() {
            if !u.plugin_context.is_empty() {
                let n = pctx.len() as u32 + 1;
                snap.entries[i].pctx = *pctx.entry(u.plugin_context.as_slice()).or_insert(n);
            }
            if self.rate != 0 {
                let b = self
                    .buckets
                    .entry(u.session)
                    .or_insert_with(|| Arc::new(Bucket::new(self.rate)))
                    .clone();
                snap.entries[i].bucket = Some(b);
            }
        }

        // Channels: membership, listeners, links (made symmetric), children.
        let mut chans: BTreeMap<u32, ChanInfo> = BTreeMap::new();
        for c in &input.channels {
            chans.entry(c.id).or_default();
            if c.id != 0 && c.parent != c.id {
                chans.entry(c.parent).or_default().children.push(c.id);
            }
            for &l in &c.links {
                if l == c.id {
                    continue;
                }
                chans.entry(c.id).or_default().links.insert(l);
                chans.entry(l).or_default().links.insert(c.id);
            }
        }
        for (i, u) in users.iter().enumerate() {
            if deaf(u) {
                chans.entry(u.channel).or_default();
                continue;
            }
            chans.entry(u.channel).or_default().members.push(i);
        }
        for (i, u) in users.iter().enumerate() {
            if deaf(u) {
                continue;
            }
            let mut seen = BTreeSet::new();
            for &l in &u.listening {
                if seen.insert(l) {
                    chans.entry(l).or_default().listeners.push(i);
                }
            }
        }
        let closure = |start: u32| -> Vec<u32> {
            let mut comp = vec![start];
            let mut q = 0;
            while q < comp.len() {
                let links: Vec<u32> = chans
                    .get(&comp[q])
                    .map(|c| c.links.iter().copied().collect())
                    .unwrap_or_default();
                for l in links {
                    if !comp.contains(&l) {
                        comp.push(l);
                    }
                }
                q += 1;
            }
            comp
        };

        // Target 0: one shared audience per distinct speak set.
        let mut col = Collector::default();
        let mut audiences: HashMap<Vec<u32>, Arc<Vec<Recipient>>> = HashMap::new();
        for (i, u) in users.iter().enumerate() {
            if !snap.entries[i].can_transmit {
                continue;
            }
            let own = u.channel;
            let mut speak = vec![own];
            let mut rest: Vec<u32> = closure(own)
                .into_iter()
                .filter(|&l| l != own && (input.can_speak)(u.session, l))
                .collect();
            rest.sort_unstable();
            speak.extend(rest);
            let aud = audiences
                .entry(speak.clone())
                .or_insert_with(|| {
                    for c in &speak {
                        if let Some(ci) = chans.get(c) {
                            for &m in &ci.members {
                                col.add(m, wire::CONTEXT_NORMAL);
                            }
                        }
                    }
                    for c in &speak {
                        if let Some(ci) = chans.get(c) {
                            for &m in &ci.listeners {
                                col.add(m, wire::CONTEXT_LISTEN);
                            }
                        }
                    }
                    Arc::new(col.collect())
                })
                .clone();
            snap.entries[i].audience = aud;
        }

        // Targets 1..30, resolved per sender.
        let index: HashMap<u32, usize> = users
            .iter()
            .enumerate()
            .map(|(i, u)| (u.session, i))
            .collect();
        let mut whisper_memo: HashMap<(u32, u32), bool> = HashMap::new();
        for (i, u) in users.iter().enumerate() {
            if u.targets.is_empty() || !snap.entries[i].can_transmit {
                continue;
            }
            let mut table: Box<[Target; 30]> = Box::default();
            for (&id, entries) in &u.targets {
                if !(wire::TARGET_FIRST_VOICE..=wire::TARGET_LAST_VOICE).contains(&id) {
                    continue;
                }
                for te in entries {
                    for s in &te.sessions {
                        let Some(&ri) = index.get(s) else { continue };
                        if ri == i || deaf(users[ri]) {
                            continue;
                        }
                        let ch = users[ri].channel;
                        let ok = *whisper_memo
                            .entry((u.session, ch))
                            .or_insert_with(|| (input.can_whisper)(u.session, ch));
                        if ok {
                            col.add(ri, wire::CONTEXT_WHISPER);
                        }
                    }
                    let Some(root) = te.channel else { continue };
                    if !chans.contains_key(&root) {
                        continue;
                    }
                    let mut set = if te.links { closure(root) } else { vec![root] };
                    if te.children {
                        // Only the target channel's own descendants (murmur
                        // allChildren of the root), not those of its links.
                        let start = set.len();
                        if let Some(ci) = chans.get(&root) {
                            set.extend(ci.children.iter().copied());
                        }
                        let mut q = start;
                        while q < set.len() {
                            if let Some(ci) = chans.get(&set[q]) {
                                set.extend(ci.children.iter().copied());
                            }
                            q += 1;
                        }
                    }
                    set.sort_unstable();
                    set.dedup();
                    for c in set {
                        let ok = *whisper_memo
                            .entry((u.session, c))
                            .or_insert_with(|| (input.can_whisper)(u.session, c));
                        if !ok {
                            continue;
                        }
                        let Some(tc) = chans.get(&c) else { continue };
                        let keep = |m: usize, inp: &mut dyn FnMut(u32, u32, &str) -> bool| {
                            te.group.is_empty() || inp(users[m].session, c, &te.group)
                        };
                        for &m in &tc.members {
                            if m != i && keep(m, &mut *input.in_group) {
                                col.add(m, wire::CONTEXT_SHOUT);
                            }
                        }
                        for &m in &tc.listeners {
                            if m != i && keep(m, &mut *input.in_group) {
                                col.add(m, wire::CONTEXT_LISTEN);
                            }
                        }
                    }
                }
                table[usize::from(id) - 1] = Target {
                    defined: true,
                    rcpts: col.collect(),
                };
            }
            snap.entries[i].targets = Some(table);
        }
        snap
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Probe {
        got: Mutex<Vec<Vec<u8>>>,
        max: usize,
    }

    impl Sink for Probe {
        fn send_datagram(&self, b: &[u8]) -> Result<(), SinkError> {
            if b.len() > self.max {
                return Err(SinkError::TooLarge);
            }
            self.got.lock().unwrap().push(b.to_vec());
            Ok(())
        }
        fn send_fallback(&self, b: &[u8]) -> Result<(), SinkError> {
            self.got.lock().unwrap().push(b.to_vec());
            Ok(())
        }
        fn max_datagram_size(&self) -> usize {
            self.max
        }
    }

    fn user(session: u32, channel: u32, sink: &Arc<Probe>) -> UserIn {
        UserIn {
            session,
            channel,
            sink: Some(sink.clone()),
            mute: false,
            deaf: false,
            suppress: false,
            self_mute: false,
            self_deaf: false,
            plugin_context: Vec::new(),
            listening: Vec::new(),
            targets: BTreeMap::new(),
        }
    }

    fn build(users: Vec<UserIn>, channels: Vec<ChannelIn>, bw: u32) -> (Snapshot, Builder) {
        let mut b = Builder::new();
        let s = b.build(Input {
            max_bandwidth: bw,
            channels,
            users,
            can_speak: &mut |_, _| true,
            can_whisper: &mut |_, _| true,
            in_group: &mut |_, _, _| false,
        });
        (s, b)
    }

    fn frame(target: u8) -> Vec<u8> {
        wire::encode_client_voice(&wire::ClientVoice {
            target,
            seq: 2,
            terminator: false,
            position: None,
            body: &[7; 40],
        })
    }

    fn chans() -> Vec<ChannelIn> {
        vec![
            ChannelIn {
                id: 0,
                parent: 0,
                links: vec![],
            },
            ChannelIn {
                id: 1,
                parent: 0,
                links: vec![],
            },
        ]
    }

    #[test]
    fn a_frame_reaches_the_channel_and_not_the_sender() {
        let (a, b, c) = (
            Arc::new(Probe::default()),
            Arc::new(Probe::default()),
            Arc::new(Probe::default()),
        );
        let (snap, _) = build(
            vec![user(1, 0, &a), user(2, 0, &b), user(3, 1, &c)],
            chans(),
            0,
        );
        let r = Router::new();
        r.publish(snap);
        r.route(1, &frame(0)).unwrap();
        assert!(a.got.lock().unwrap().is_empty());
        assert_eq!(b.got.lock().unwrap().len(), 1);
        assert!(c.got.lock().unwrap().is_empty());
        let out = wire::parse_server_voice(&b.got.lock().unwrap()[0])
            .unwrap()
            .sender;
        assert_eq!(out, 1);
    }

    #[test]
    fn muted_and_unknown_senders_and_bad_bodies_are_dropped() {
        let a = Arc::new(Probe::default());
        let mut muted = user(1, 0, &a);
        muted.self_mute = true;
        let (snap, _) = build(vec![muted, user(2, 0, &a)], chans(), 0);
        let r = Router::new();
        r.publish(snap);
        assert_eq!(r.route(1, &frame(0)), Err(RouteError::CannotTransmit));
        assert_eq!(r.route(9, &frame(0)), Err(RouteError::UnknownSender));
        let short = wire::encode_client_voice(&wire::ClientVoice {
            target: 0,
            seq: 0,
            terminator: false,
            position: None,
            body: &[1; 5],
        });
        assert_eq!(r.route(2, &short), Err(RouteError::BadBody));
        assert_eq!(r.route(2, &frame(5)), Err(RouteError::NoSuchTarget));
    }

    #[test]
    fn deaf_sessions_never_receive_and_self_deaf_may_still_send() {
        let (a, b) = (Arc::new(Probe::default()), Arc::new(Probe::default()));
        let mut deaf = user(2, 0, &b);
        deaf.self_deaf = true;
        let (snap, _) = build(vec![user(1, 0, &a), deaf], chans(), 0);
        let r = Router::new();
        r.publish(snap);
        r.route(1, &frame(0)).unwrap();
        assert!(b.got.lock().unwrap().is_empty());
        r.route(2, &frame(0)).unwrap();
        assert_eq!(a.got.lock().unwrap().len(), 1);
    }

    #[test]
    fn listeners_hear_with_the_listen_context_and_whispers_follow_targets() {
        let p: Vec<_> = (0..3).map(|_| Arc::new(Probe::default())).collect();
        let mut listener = user(2, 1, &p[1]);
        listener.listening = vec![0];
        let mut sender = user(1, 0, &p[0]);
        sender.targets.insert(
            1,
            vec![TargetEntry {
                sessions: vec![3],
                ..Default::default()
            }],
        );
        let (snap, _) = build(vec![sender, listener, user(3, 1, &p[2])], chans(), 0);
        let who = snap.recipients(1, 0).unwrap();
        assert_eq!(
            who,
            vec![Delivery {
                session: 2,
                context: wire::CONTEXT_LISTEN,
                keep_position: false
            }]
        );
        let who = snap.recipients(1, 1).unwrap();
        assert_eq!(who[0].session, 3);
        assert_eq!(who[0].context, wire::CONTEXT_WHISPER);
    }

    #[test]
    fn a_shout_to_links_and_children_skips_the_children_of_linked_peers() {
        // 0 root; 1 (linked to 2) has child 3; 2 has child 4.
        let tree = vec![
            ChannelIn {
                id: 0,
                parent: 0,
                links: vec![],
            },
            ChannelIn {
                id: 1,
                parent: 0,
                links: vec![2],
            },
            ChannelIn {
                id: 2,
                parent: 0,
                links: vec![],
            },
            ChannelIn {
                id: 3,
                parent: 1,
                links: vec![],
            },
            ChannelIn {
                id: 4,
                parent: 2,
                links: vec![],
            },
        ];
        let p: Vec<_> = (0..5).map(|_| Arc::new(Probe::default())).collect();
        let mut sender = user(1, 0, &p[0]);
        sender.targets.insert(
            1,
            vec![TargetEntry {
                channel: Some(1),
                links: true,
                children: true,
                ..Default::default()
            }],
        );
        let users = vec![
            sender,
            user(11, 1, &p[1]),
            user(12, 2, &p[2]),
            user(13, 3, &p[3]),
            user(14, 4, &p[4]),
        ];
        let (snap, _) = build(users, tree, 0);
        let mut who: Vec<u32> = snap
            .recipients(1, 1)
            .unwrap()
            .iter()
            .map(|d| d.session)
            .collect();
        who.sort_unstable();
        // Go (voice.Builder.descendants) and murmur: the root, its links,
        // and the root's own descendants; 14 is below the link peer 2.
        assert_eq!(who, vec![11, 12, 13]);
    }

    #[test]
    fn a_big_frame_goes_on_the_fallback_and_the_bucket_limits_a_sender() {
        let (a, b) = (Arc::new(Probe::default()), Arc::new(Probe::default()));
        let (snap, _) = build(vec![user(1, 0, &a), user(2, 0, &b)], chans(), 8_000);
        // max = 0: the receiver has no datagram support, so everything is
        // delivered on the fallback stream.
        let r = Router::new();
        r.publish(snap);
        r.route(1, &frame(0)).unwrap();
        assert_eq!(r.stats().fallback, 1);
        // 8 kbit/s is 1000 B/s: the 500 ms window holds 500 B, a frame costs
        // about 84 B, so a burst runs out.
        let mut dropped = 0;
        for _ in 0..20 {
            if r.route(1, &frame(0)) == Err(RouteError::Bandwidth) {
                dropped += 1;
            }
        }
        assert!(dropped > 0);
    }
}
