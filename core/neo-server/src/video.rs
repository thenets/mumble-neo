//! The screen sharing and camera relay (Go: `server/internal/video`;
//! docs/protocol.md sections 9 and 12).
//!
//! The state owner describes every live share (sender, kind, layers, share
//! audio on or off, the viewers and where to reach them) in an [`Input`] and
//! [`Relay::publish`]es it after each change. The session layer hands every
//! 0x04 (screen) and 0x05 (camera) stream to [`Relay::serve_up`] and every
//! share audio body to [`Relay::route_share_audio`]; both read the published
//! [`Snap`] without taking a lock the state owner holds.
//!
//! Video is relayed one GOP of one layer per stream. [`Relay::serve_up`]
//! validates the header and every frame (`vp9::Gop` against the layer's size
//! and the share's temporal layer count, the frame size limit, the share's
//! bandwidth bucket) and pushes it, without blocking, to one forwarder per
//! viewer: a byte-bounded queue drained by a task onto the viewer's 0x14 or
//! 0x15 streams, one per GOP, whose header carries the sender and this
//! viewer's own GOP counter.
//!
//! **Simpler than Go:** a viewer always gets the smallest client layer, every
//! temporal layer of it. There is no bandwidth estimate, no stepping between
//! layers or temporal layers and no transcoded layer. A viewer's cap
//! (`CameraViewCap`) bounds the temporal layers by frame rate and bitrate
//! ([`Cap`]); a viewer whose queue overflows has its stream reset with 0x12
//! and waits for the next keyframe, which the relay asks the sharer for. A
//! viewer that stops watching has its stream reset with 0x13 and its queue
//! dropped at once.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use neo_wire::StreamKind;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, watch};

use crate::voice::{self, Bucket, Sink, SinkError};
use crate::vp9::Gop;

/// Reset codes of a video stream (docs/protocol.md section 9).
pub const RESET_INVALID: u32 = 0x10;
pub const RESET_SUPERSEDED: u32 = 0x11;
pub const RESET_CONGESTION: u32 = 0x12;
pub const RESET_ENDED: u32 = 0x13;
pub const RESET_BANDWIDTH: u32 = 0x14;

/// Most client layers of a share (simulcast), most open 0x04 streams of one
/// layer, most temporal layers in one.
pub const MAX_LAYERS: usize = 2;
pub const MAX_UP_STREAMS: usize = 2;
pub const MAX_TEMPORAL_LAYERS: u32 = 3;
/// Most open 0x04 and 0x05 streams of one session, both kinds together.
pub const MAX_SESSION_UP_STREAMS: usize = 2 * MAX_UP_STREAMS * MAX_LAYERS;

/// Invalid GOPs within the window that end a share.
const STRIKE_LIMIT: usize = 3;
const STRIKE_WINDOW: Duration = Duration::from_secs(10);
const HEADER_TIMEOUT: Duration = Duration::from_secs(10);
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
/// How often the relay forwards keyframe wishes of one share and layer to the
/// state owner (which coalesces them further, to one a second).
const ASK_INTERVAL: Duration = Duration::from_millis(200);
/// Each viewer's queue holds this much video at the share's bitrate.
const QUEUE_WINDOW: Duration = Duration::from_secs(2);
/// Largest frame header: a 5-byte length, flags and a timestamp.
const FRAME_HEADER_MAX: usize = 5 + 1 + 4;

/// What a share carries.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum Kind {
    Screen,
    Camera,
}

impl Kind {
    pub fn up(self) -> StreamKind {
        match self {
            Kind::Screen => StreamKind::VideoUp,
            Kind::Camera => StreamKind::CameraUp,
        }
    }
    pub fn down(self) -> StreamKind {
        match self {
            Kind::Screen => StreamKind::VideoDown,
            Kind::Camera => StreamKind::CameraDown,
        }
    }
    pub fn from_up(k: StreamKind) -> Option<Kind> {
        match k {
            StreamKind::VideoUp => Some(Kind::Screen),
            StreamKind::CameraUp => Some(Kind::Camera),
            _ => None,
        }
    }
}

/// A client's unidirectional stream that the relay can stop with a code.
pub trait UniRead: AsyncRead + Send + Unpin {
    fn stop(&mut self, code: u32);
}
pub type BoxUniRead = Box<dyn UniRead>;

/// A server unidirectional stream that can be reset with a code.
pub trait UniWrite: AsyncWrite + Send + Unpin {
    fn reset(&mut self, code: u32);
}
pub type BoxUniWrite = Box<dyn UniWrite>;

/// Where a viewer's 0x14 and 0x15 streams are opened (kind byte written).
#[async_trait]
pub trait Out: Send + Sync {
    async fn open(&self, kind: Kind) -> Result<BoxUniWrite, String>;
}

/// How the relay reaches the state owner. Neither may block.
pub trait Hooks: Send + Sync {
    /// Asks for a keyframe of a client layer of the share.
    fn keyframe(&self, share: u32, layer: usize);
    /// The share had three invalid GOPs within ten seconds.
    fn struck_out(&self, share: u32);
}

type HookCell = Mutex<Option<Arc<dyn Hooks>>>;

#[derive(Clone, Copy, Debug)]
pub struct LayerIn {
    pub width: u32,
    pub height: u32,
    /// The share's temporal layer count (1..=3).
    pub temporal: u32,
    /// The layer's declared bitrate, all temporal layers (bits/s; 0 when
    /// unknown).
    pub bitrate: u32,
}

/// A viewer's limit on one subscription (`CameraViewCap`); a zero field is no
/// limit. `max_fps` and `max_bitrate` drop the temporal layers of the layer
/// the viewer gets whose frame rate or bitrate is above them (Go
/// `forwarder.applyCap`; one that no temporal layer passes leaves the
/// lowest). A viewer always gets the smallest layer, which no cap on size
/// can lower. A lower cap applies at once, to queued frames too; a higher one
/// from the next keyframe, where every temporal layer may start.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Cap {
    pub max_short_side: u32,
    pub max_fps: u32,
    pub max_bitrate: u32,
}

#[derive(Clone)]
pub struct ViewerIn {
    pub cap: Cap,
    pub session: u32,
    /// Share audio goes here (datagram, or the 0x13 fallback stream).
    pub audio: Option<Arc<dyn Sink>>,
    pub out: Option<Arc<dyn Out>>,
}

#[derive(Clone)]
pub struct ShareIn {
    pub id: u32,
    pub sender: u32,
    pub kind: Kind,
    /// The declared frame rate, all temporal layers (0 when unknown).
    pub framerate: u32,
    pub has_audio: bool,
    /// The client layers, largest first.
    pub layers: Vec<LayerIn>,
    pub viewers: Vec<ViewerIn>,
}

pub struct Input {
    /// `-max-video-bandwidth` and `-max-camera-bandwidth` (bits/s), and the
    /// largest frame of each kind (bytes).
    pub screen_bitrate: u32,
    pub screen_frame_bytes: u32,
    pub camera_bitrate: u32,
    pub camera_frame_bytes: u32,
    /// `-max-share-audio-bandwidth`.
    pub audio_bitrate: u32,
    pub shares: Vec<ShareIn>,
}

/// Counters, for tests and the status window.
#[derive(Default)]
pub struct Stats {
    pub frames: AtomicU64,
    pub forwarded: AtomicU64,
    pub invalid: AtomicU64,
    pub wrong_share: AtomicU64,
    pub over_bandwidth: AtomicU64,
    pub congested: AtomicU64,
    pub audio_forwarded: AtomicU64,
    pub audio_dropped: AtomicU64,
}

/// Why share audio was not relayed. None is fatal.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AudioError {
    Wire,
    NoShare,
    Off,
    BadBody,
    Bandwidth,
}

// --- the live shares ---------------------------------------------------------

#[derive(Clone, Copy, Default)]
struct LayerState {
    last_gop: u32,
    any_gop: bool,
    /// The newest GOP whose keyframe was relayed; only its frames are.
    cur: u32,
    has_cur: bool,
    open: usize,
}

#[derive(Default)]
struct LiveInner {
    lay: [LayerState; MAX_LAYERS],
    strikes: Vec<Instant>,
    out: bool,
    /// Each viewer's last 0x14 gop, kept across forwarders.
    down_gop: HashMap<u32, u32>,
}

/// The relay's mutable state of one share, kept across snapshots.
struct Live {
    id: u32,
    kind: Kind,
    layers: Vec<LayerIn>,
    max_frame: usize,
    /// The declared frame rate of all temporal layers (0: unknown).
    framerate: u32,
    video: Bucket,
    audio: Bucket,
    stop: watch::Sender<bool>,
    inner: Mutex<LiveInner>,
    last_ask: Mutex<[Option<Instant>; MAX_LAYERS]>,
    hooks: Arc<HookCell>,
}

impl Live {
    fn hook(&self) -> Option<Arc<dyn Hooks>> {
        self.hooks.lock().unwrap().clone()
    }

    fn ask(&self, layer: usize) {
        if layer >= MAX_LAYERS {
            return;
        }
        {
            let mut a = self.last_ask.lock().unwrap();
            let now = Instant::now();
            if a[layer].is_some_and(|t| now.duration_since(t) < ASK_INTERVAL) {
                return;
            }
            a[layer] = Some(now);
        }
        if let Some(h) = self.hook() {
            h.keyframe(self.id, layer);
        }
    }

    fn closed(&self) -> bool {
        *self.stop.borrow()
    }

    /// Registers a new 0x04 stream of `layer` for `gop`.
    fn open_gop(&self, layer: usize, gop: u32) -> Open {
        let mut i = self.inner.lock().unwrap();
        if self.closed() {
            return Open::Closed;
        }
        if layer >= self.layers.len() {
            return Open::Invalid;
        }
        let ls = &mut i.lay[layer];
        if ls.open >= MAX_UP_STREAMS {
            return Open::Refused;
        }
        if ls.any_gop && gop <= ls.last_gop {
            return Open::Invalid;
        }
        ls.last_gop = gop;
        ls.any_gop = true;
        ls.open += 1;
        Open::Ok
    }

    /// Records an invalid GOP; reports a strike-out once.
    fn strike(&self) {
        let now = Instant::now();
        let report = {
            let mut i = self.inner.lock().unwrap();
            i.strikes.retain(|t| now.duration_since(*t) < STRIKE_WINDOW);
            i.strikes.push(now);
            let r = i.strikes.len() >= STRIKE_LIMIT && !i.out && !self.closed();
            if r {
                i.out = true;
            }
            r
        };
        if report && let Some(h) = self.hook() {
            h.struck_out(self.id);
        }
    }

    fn next_down_gop(&self, viewer: u32) -> u32 {
        let mut i = self.inner.lock().unwrap();
        let n = i.down_gop.entry(viewer).or_insert(0);
        *n = n.wrapping_add(1);
        *n
    }
}

enum Open {
    Ok,
    Invalid,
    Refused,
    Closed,
}

// --- one viewer's forwarder -----------------------------------------------------

enum Item {
    Frame {
        gop: u32,
        key: bool,
        temporal: u8,
        bytes: Arc<Vec<u8>>,
    },
    End {
        gop: u32,
        code: u32,
    },
    Congested,
}

struct Forwarder {
    viewer: u32,
    layer: usize,
    tx: mpsc::UnboundedSender<Item>,
    queued: Arc<AtomicUsize>,
    limit: usize,
    skipping: AtomicBool,
    /// The highest temporal layer the viewer's cap allows.
    want_t: AtomicUsize,
    /// The highest temporal layer forwarded now: `want_t`, except that a
    /// raise waits for a keyframe. Read again as each queued frame is
    /// written, so a lower cap drops what is already queued above it.
    ceil_t: Arc<AtomicUsize>,
    /// Set when the viewer stopped watching (unwatch, a move, the share
    /// ended): the task resets its stream and drops its queue at once, even
    /// in the middle of a blocked write.
    cancel: watch::Sender<bool>,
    cap: Mutex<Cap>,
}

/// The share of a layer's bitrate its temporal layers 0..=t carry, by the
/// number of temporal layers (Go `temporalShare`).
fn temporal_share(n: usize, t: usize) -> f64 {
    const SHARE: [&[f64]; 4] = [&[1.0], &[1.0], &[0.6, 1.0], &[0.5, 0.7, 1.0]];
    let s = SHARE[n.min(3)];
    s[t.min(s.len() - 1)]
}

/// The highest temporal layer of the layer a viewer gets whose frame rate
/// (the declared one halved for each layer dropped) is within `cap.max_fps`
/// and whose bitrate is within `cap.max_bitrate` (Go `applyCap`).
fn ceil_temporal(live: &Live, cap: Cap) -> usize {
    let layer = live.layers.len().saturating_sub(1);
    let Some(l) = live.layers.get(layer) else {
        return 0;
    };
    let n = l.temporal.clamp(1, MAX_TEMPORAL_LAYERS) as usize;
    let top = n - 1;
    let mut t = top;
    while t > 0
        && cap.max_fps > 0
        && live.framerate > 0
        && f64::from(live.framerate) / f64::from(1u32 << (top - t)) > f64::from(cap.max_fps)
    {
        t -= 1;
    }
    while t > 0
        && cap.max_bitrate > 0
        && f64::from(l.bitrate) * temporal_share(n, t) > f64::from(cap.max_bitrate)
    {
        t -= 1;
    }
    t
}

impl Forwarder {
    fn spawn(
        live: &Arc<Live>,
        viewer: u32,
        out: Arc<dyn Out>,
        sender: u32,
        limit: usize,
        cap: Cap,
    ) -> Option<Arc<Forwarder>> {
        let rt = tokio::runtime::Handle::try_current().ok()?;
        let (tx, rx) = mpsc::unbounded_channel();
        let layer = live.layers.len().saturating_sub(1);
        let t = ceil_temporal(live, cap);
        let (cancel, cancelled) = watch::channel(false);
        let f = Arc::new(Forwarder {
            viewer,
            layer,
            tx,
            queued: Arc::new(AtomicUsize::new(0)),
            limit,
            skipping: AtomicBool::new(false),
            want_t: AtomicUsize::new(t),
            ceil_t: Arc::new(AtomicUsize::new(t)),
            cancel,
            cap: Mutex::new(cap),
        });
        rt.spawn(forward(Task {
            live: live.clone(),
            queued: f.queued.clone(),
            ceil_t: f.ceil_t.clone(),
            cancelled,
            rx,
            out,
            viewer,
            sender,
            layer,
        }));
        Some(f)
    }

    /// Applies a viewer's new cap: a lower temporal ceiling at once (queued
    /// frames above it are dropped as they come up), a higher one at the
    /// next keyframe.
    fn set_cap(&self, live: &Live, cap: Cap) {
        {
            let mut c = self.cap.lock().unwrap();
            if *c == cap {
                return;
            }
            *c = cap;
        }
        let t = ceil_temporal(live, cap);
        self.want_t.store(t, Ordering::SeqCst);
        self.ceil_t.fetch_min(t, Ordering::SeqCst);
    }

    /// Stops the forwarder: its task resets the viewer's stream with 0x13
    /// and drops whatever is queued, without waiting for a blocked write.
    fn stop(&self) {
        let _ = self.cancel.send(true);
    }

    /// Queues a frame; `true` when the queue overflowed (the caller asks the
    /// sharer for a keyframe).
    fn push(&self, layer: usize, gop: u32, key: bool, temporal: u8, bytes: &Arc<Vec<u8>>) -> bool {
        if layer != self.layer {
            return false;
        }
        if key {
            // Every temporal layer may start at a keyframe.
            self.ceil_t
                .store(self.want_t.load(Ordering::SeqCst), Ordering::SeqCst);
        }
        if usize::from(temporal) > self.ceil_t.load(Ordering::SeqCst) {
            return false;
        }
        let n = bytes.len();
        let queued = self.queued.load(Ordering::SeqCst);
        if self.skipping.load(Ordering::SeqCst) {
            if !key || queued > self.limit / 2 {
                return false;
            }
            self.skipping.store(false, Ordering::SeqCst);
        }
        if queued + n > self.limit {
            self.skipping.store(true, Ordering::SeqCst);
            let _ = self.tx.send(Item::Congested);
            return true;
        }
        self.queued.fetch_add(n, Ordering::SeqCst);
        let _ = self.tx.send(Item::Frame {
            gop,
            key,
            temporal,
            bytes: bytes.clone(),
        });
        false
    }

    fn end(&self, layer: usize, gop: u32, code: u32) {
        if layer == self.layer {
            let _ = self.tx.send(Item::End { gop, code });
        }
    }
}

fn put_varint(dst: &mut Vec<u8>, mut v: u64) {
    while v >= 0x80 {
        dst.push(v as u8 | 0x80);
        v >>= 7;
    }
    dst.push(v as u8);
}

/// What one viewer's forwarding task owns.
struct Task {
    live: Arc<Live>,
    queued: Arc<AtomicUsize>,
    ceil_t: Arc<AtomicUsize>,
    cancelled: watch::Receiver<bool>,
    rx: mpsc::UnboundedReceiver<Item>,
    out: Arc<dyn Out>,
    viewer: u32,
    sender: u32,
    layer: usize,
}

/// Resolves once the viewer stopped watching (its forwarder was stopped or
/// dropped) or the share ended.
async fn gone(cancelled: &mut watch::Receiver<bool>, ended: &mut watch::Receiver<bool>) {
    loop {
        if *cancelled.borrow_and_update() || *ended.borrow_and_update() {
            return;
        }
        tokio::select! {
            r = cancelled.changed() => if r.is_err() { return },
            r = ended.changed() => if r.is_err() { return },
        }
    }
}

/// Drains one viewer's queue onto its 0x14/0x15 streams: a new stream at each
/// keyframe of a GOP it has not started, frames of that GOP on it, nothing
/// else (a viewer that joined in the middle of a GOP waits for a keyframe).
///
/// Every wait (for the next item, a stream to open, a write the viewer's
/// connection is not taking) also waits for the viewer to stop watching or
/// the share to end: then the open stream is reset with 0x13 at once and the
/// queue is dropped unwritten (Go `forwarder.stop`).
async fn forward(t: Task) {
    let Task {
        live,
        queued,
        ceil_t,
        mut cancelled,
        mut rx,
        out,
        viewer,
        sender,
        layer,
    } = t;
    struct Down {
        w: BoxUniWrite,
        gop: u32,
    }
    async fn put(w: &mut BoxUniWrite, b: &[u8]) -> bool {
        matches!(
            tokio::time::timeout(WRITE_TIMEOUT, async {
                w.write_all(b).await?;
                w.flush().await
            })
            .await,
            Ok(Ok(()))
        )
    }
    let mut ended = live.stop.subscribe();
    let mut cur: Option<Down> = None;
    // `None` from a step: the viewer is gone.
    macro_rules! or_gone {
        ($f:expr) => {
            tokio::select! {
                biased;
                _ = gone(&mut cancelled, &mut ended) => None,
                v = $f => Some(v),
            }
        };
    }
    'run: loop {
        let Some(Some(item)) = or_gone!(rx.recv()) else {
            break 'run;
        };
        match item {
            Item::Congested => {
                if let Some(mut d) = cur.take() {
                    d.w.reset(RESET_CONGESTION);
                }
            }
            Item::End { gop, code } => {
                if cur.as_ref().is_some_and(|d| d.gop == gop)
                    && let Some(mut d) = cur.take()
                {
                    if code == 0 {
                        if or_gone!(d.w.shutdown()).is_none() {
                            d.w.reset(RESET_ENDED);
                            break 'run;
                        }
                    } else {
                        d.w.reset(code);
                    }
                }
            }
            Item::Frame {
                gop,
                key,
                temporal,
                bytes,
            } => {
                queued.fetch_sub(bytes.len(), Ordering::SeqCst);
                if usize::from(temporal) > ceil_t.load(Ordering::SeqCst) {
                    continue; // queued before the viewer's cap came down
                }
                if key && cur.as_ref().map(|d| d.gop) != Some(gop) {
                    if let Some(mut d) = cur.take()
                        && or_gone!(d.w.shutdown()).is_none()
                    {
                        d.w.reset(RESET_ENDED);
                        break 'run;
                    }
                    let opened = or_gone!(tokio::time::timeout(WRITE_TIMEOUT, out.open(live.kind)));
                    let Some(opened) = opened else { break 'run };
                    let Ok(Ok(mut w)) = opened else { continue };
                    let mut head = Vec::with_capacity(bytes.len() + 16);
                    put_varint(&mut head, u64::from(sender));
                    head.extend_from_slice(&live.id.to_be_bytes());
                    head.push(layer as u8);
                    head.extend_from_slice(&live.next_down_gop(viewer).to_be_bytes());
                    head.extend_from_slice(&bytes);
                    match or_gone!(put(&mut w, &head)) {
                        None => {
                            w.reset(RESET_ENDED);
                            break 'run;
                        }
                        Some(true) => cur = Some(Down { w, gop }),
                        Some(false) => {
                            w.reset(RESET_CONGESTION);
                            live.ask(layer);
                        }
                    }
                } else if let Some(d) = cur.as_mut()
                    && d.gop == gop
                {
                    match or_gone!(put(&mut d.w, &bytes)) {
                        None => break 'run,
                        Some(true) => {}
                        Some(false) => {
                            if let Some(mut d) = cur.take() {
                                d.w.reset(RESET_CONGESTION);
                            }
                            live.ask(layer);
                        }
                    }
                }
            }
        }
    }
    if let Some(mut d) = cur.take() {
        d.w.reset(RESET_ENDED);
    }
    // Nothing queued is written any more.
    rx.close();
    while let Ok(item) = rx.try_recv() {
        if let Item::Frame { bytes, .. } = item {
            queued.fetch_sub(bytes.len(), Ordering::SeqCst);
        }
    }
}

// --- the relay --------------------------------------------------------------------

struct Entry {
    live: Arc<Live>,
    has_audio: bool,
    viewers: Vec<ViewerIn>,
    fwd: Vec<Arc<Forwarder>>,
}

#[derive(Default)]
struct Snap {
    by_id: HashMap<u32, Entry>,
    by_sender: HashMap<(u32, Kind), u32>,
}

#[derive(Default)]
pub struct Relay {
    snap: RwLock<Arc<Snap>>,
    lives: Mutex<HashMap<u32, Arc<Live>>>,
    hooks: Arc<HookCell>,
    pub stats: Stats,
}

struct Frame {
    key: bool,
    temporal: u8,
    ts: [u8; 4],
    data: Vec<u8>,
}

enum ReadErr {
    /// The stream ended between frames.
    Eof,
    /// Not a frame (bad size or flags, or the stream ended inside one).
    Invalid,
    /// Reset by the sharer or the session is gone.
    Gone,
}

async fn read_varint<R: AsyncRead + Unpin>(r: &mut R, first: bool) -> Result<u64, ReadErr> {
    let mut v: u64 = 0;
    for i in 0..10 {
        let mut b = [0u8; 1];
        match r.read_exact(&mut b).await {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
                return Err(if i == 0 && first {
                    ReadErr::Eof
                } else {
                    ReadErr::Invalid
                });
            }
            Err(_) => return Err(ReadErr::Gone),
        }
        v |= u64::from(b[0] & 0x7f) << (7 * i);
        if b[0] & 0x80 == 0 {
            return Ok(v);
        }
    }
    Err(ReadErr::Invalid)
}

async fn read_frame<R: AsyncRead + Unpin>(r: &mut R, max: usize) -> Result<Frame, ReadErr> {
    let n = read_varint(r, true).await?;
    if n == 0 || n > max as u64 {
        return Err(ReadErr::Invalid);
    }
    let mut head = [0u8; 5];
    match r.read_exact(&mut head).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Err(ReadErr::Invalid),
        Err(_) => return Err(ReadErr::Gone),
    }
    if head[0] & 0xf8 != 0 {
        return Err(ReadErr::Invalid);
    }
    let mut data = vec![0u8; n as usize];
    match r.read_exact(&mut data).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Err(ReadErr::Invalid),
        Err(_) => return Err(ReadErr::Gone),
    }
    Ok(Frame {
        key: head[0] & 1 != 0,
        temporal: (head[0] >> 1) & 3,
        ts: [head[1], head[2], head[3], head[4]],
        data,
    })
}

/// The frame as it goes to viewers: the same framing as the upload.
fn encode_frame(f: &Frame) -> Vec<u8> {
    let mut b = Vec::with_capacity(f.data.len() + FRAME_HEADER_MAX);
    put_varint(&mut b, f.data.len() as u64);
    b.push(u8::from(f.key) | (f.temporal << 1));
    b.extend_from_slice(&f.ts);
    b.extend_from_slice(&f.data);
    b
}

impl Relay {
    pub fn new() -> Relay {
        Relay::default()
    }

    pub fn set_hooks(&self, h: Arc<dyn Hooks>) {
        *self.hooks.lock().unwrap() = Some(h);
    }

    fn snap(&self) -> Arc<Snap> {
        self.snap.read().unwrap().clone()
    }

    /// Replaces the set of live shares. Forwarders and counters of a share
    /// that stays are kept; the streams of one that went are stopped.
    pub fn publish(&self, input: Input) {
        let old = self.snap();
        let mut lives = self.lives.lock().unwrap();
        let mut next = Snap::default();
        for s in input.shares {
            let (bits, max_frame) = match s.kind {
                Kind::Screen => (input.screen_bitrate, input.screen_frame_bytes),
                Kind::Camera => (input.camera_bitrate, input.camera_frame_bytes),
            };
            let live = lives
                .entry(s.id)
                .or_insert_with(|| {
                    // The burst is a second, or one largest frame when that is
                    // more: a keyframe the server accepts must fit.
                    let mut window = 1.0f64;
                    if bits > 0 {
                        window = window.max(
                            (f64::from(max_frame) + FRAME_HEADER_MAX as f64) * 8.0
                                / f64::from(bits)
                                + 0.001,
                        );
                    }
                    Arc::new(Live {
                        id: s.id,
                        kind: s.kind,
                        layers: s.layers.iter().take(MAX_LAYERS).copied().collect(),
                        max_frame: max_frame as usize,
                        framerate: s.framerate,
                        video: Bucket::with_window(bits, window),
                        audio: Bucket::new(input.audio_bitrate),
                        stop: watch::channel(false).0,
                        inner: Mutex::new(LiveInner::default()),
                        last_ask: Mutex::new([None; MAX_LAYERS]),
                        hooks: self.hooks.clone(),
                    })
                })
                .clone();
            live.audio.set_rate(input.audio_bitrate);
            let limit = ((u64::from(bits) / 8) * QUEUE_WINDOW.as_secs())
                .max(u64::from(max_frame) + FRAME_HEADER_MAX as u64)
                as usize;
            let before = old.by_id.get(&s.id);
            let mut fwd = Vec::new();
            for v in &s.viewers {
                let Some(out) = v.out.clone() else { continue };
                let kept = before.and_then(|e| e.fwd.iter().find(|f| f.viewer == v.session));
                match kept {
                    Some(f) => {
                        f.set_cap(&live, v.cap);
                        fwd.push(f.clone());
                    }
                    None => {
                        if let Some(f) =
                            Forwarder::spawn(&live, v.session, out, s.sender, limit, v.cap)
                        {
                            fwd.push(f);
                        }
                    }
                }
            }
            next.by_sender.insert((s.sender, s.kind), s.id);
            next.by_id.insert(
                s.id,
                Entry {
                    live,
                    has_audio: s.has_audio,
                    viewers: s.viewers,
                    fwd,
                },
            );
        }
        lives.retain(|id, live| {
            if next.by_id.contains_key(id) {
                true
            } else {
                let _ = live.stop.send(true);
                false
            }
        });
        drop(lives);
        // Viewers that stopped watching (unwatch, a move, a share that
        // ended): their streams end now, not when their queue drains.
        let gone: Vec<Arc<Forwarder>> = old
            .by_id
            .iter()
            .flat_map(|(id, e)| {
                let kept = next.by_id.get(id);
                e.fwd
                    .iter()
                    .filter(move |f| !kept.is_some_and(|k| k.fwd.iter().any(|n| Arc::ptr_eq(n, f))))
                    .cloned()
            })
            .collect();
        *self.snap.write().unwrap() = Arc::new(next);
        for f in gone {
            f.stop();
        }
    }

    /// Reads one video stream of `kind` (the kind byte consumed) from session
    /// `from` until it ends, validating and relaying its GOP. A frame or
    /// header that fails a check resets the stream with 0x10 and is a strike;
    /// a stream for a share that is not `from`'s live share of that kind is
    /// reset with 0x13; going over the bandwidth limit resets it with 0x14.
    pub async fn serve_up(&self, from: u32, kind: Kind, mut r: BoxUniRead) {
        let code = self.serve_up_inner(from, kind, &mut r).await;
        if let Some(c) = code {
            r.stop(c);
        }
    }

    async fn serve_up_inner(&self, from: u32, kind: Kind, r: &mut BoxUniRead) -> Option<u32> {
        let mut br = BufReader::with_capacity(16 << 10, r);
        let header = tokio::time::timeout(HEADER_TIMEOUT, async {
            let mut b = [0u8; 9];
            let mut n = 0;
            while n < 9 {
                match br.read(&mut b[n..]).await {
                    Ok(0) => return Err(n > 0),
                    Ok(k) => n += k,
                    Err(_) => return Err(false),
                }
            }
            Ok(b)
        })
        .await;
        let snap = self.snap();
        let entry = snap
            .by_sender
            .get(&(from, kind))
            .and_then(|id| snap.by_id.get(id));
        let b = match header {
            Ok(Ok(b)) => b,
            Ok(Err(partial)) => {
                if partial && let Some(e) = entry {
                    self.stats.invalid.fetch_add(1, Ordering::Relaxed);
                    e.live.strike();
                }
                return Some(RESET_INVALID);
            }
            Err(_) => return Some(RESET_INVALID),
        };
        let share = u32::from_be_bytes([b[0], b[1], b[2], b[3]]);
        let layer = usize::from(b[4]);
        let gop = u32::from_be_bytes([b[5], b[6], b[7], b[8]]);
        let Some(e) = entry.filter(|e| e.live.id == share) else {
            self.stats.wrong_share.fetch_add(1, Ordering::Relaxed);
            return Some(RESET_ENDED);
        };
        let live = e.live.clone();
        match live.open_gop(layer, gop) {
            Open::Ok => {}
            Open::Closed => {
                self.stats.wrong_share.fetch_add(1, Ordering::Relaxed);
                return Some(RESET_ENDED);
            }
            Open::Refused => return Some(crate::quic::STREAM_CODE_REFUSED),
            Open::Invalid => {
                self.stats.invalid.fetch_add(1, Ordering::Relaxed);
                live.strike();
                return Some(RESET_INVALID);
            }
        }
        let cfg = live.layers[layer];
        let mut stop = live.stop.subscribe();
        let mut g = Gop::new(cfg.width, cfg.height, cfg.temporal);
        let code = loop {
            let f = tokio::select! {
                _ = stop.changed() => break Some(RESET_ENDED),
                f = read_frame(&mut br, live.max_frame) => f,
            };
            let f = match f {
                Ok(f) => f,
                Err(ReadErr::Eof) => {
                    self.end_gop(&live, layer, gop, 0);
                    return None;
                }
                Err(ReadErr::Invalid) => {
                    self.stats.invalid.fetch_add(1, Ordering::Relaxed);
                    self.end_gop(&live, layer, gop, RESET_INVALID);
                    live.strike();
                    return Some(RESET_INVALID);
                }
                Err(ReadErr::Gone) => {
                    self.end_gop(&live, layer, gop, RESET_SUPERSEDED);
                    return None;
                }
            };
            let cur = self.snap();
            let Some(ce) = cur
                .by_id
                .get(&share)
                .filter(|c| Arc::ptr_eq(&c.live, &live))
            else {
                break Some(RESET_ENDED);
            };
            if g.check(&f.data, f.key, f.temporal).is_err() {
                self.stats.invalid.fetch_add(1, Ordering::Relaxed);
                self.end_gop(&live, layer, gop, RESET_INVALID);
                live.strike();
                return Some(RESET_INVALID);
            }
            if !live
                .video
                .allow(f.data.len() + FRAME_HEADER_MAX, Instant::now())
            {
                self.stats.over_bandwidth.fetch_add(1, Ordering::Relaxed);
                self.end_gop(&live, layer, gop, RESET_BANDWIDTH);
                return Some(RESET_BANDWIDTH);
            }
            self.stats.frames.fetch_add(1, Ordering::Relaxed);
            self.relay(&live, &ce.fwd, layer, gop, &f);
        };
        self.end_gop(&live, layer, gop, code.unwrap_or(0));
        code
    }

    /// Fans one validated frame of a layer's GOP out to the viewers.
    fn relay(&self, live: &Live, fwd: &[Arc<Forwarder>], layer: usize, gop: u32, f: &Frame) {
        let bytes = Arc::new(encode_frame(f));
        let mut ask = false;
        {
            let mut i = live.inner.lock().unwrap();
            let ls = &mut i.lay[layer];
            if f.key {
                if ls.has_cur && gop < ls.cur {
                    return; // an older GOP that started after a newer one
                }
                ls.cur = gop;
                ls.has_cur = true;
            } else if !ls.has_cur || gop != ls.cur {
                return; // the rest of a superseded GOP
            }
            // Holding the lock keeps the frames of the share's streams in one
            // order for every viewer.
            for w in fwd {
                ask |= w.push(layer, gop, f.key, f.temporal, &bytes);
            }
        }
        self.stats
            .forwarded
            .fetch_add(fwd.len() as u64, Ordering::Relaxed);
        if ask {
            self.stats.congested.fetch_add(1, Ordering::Relaxed);
            live.ask(layer);
        }
    }

    /// Unregisters a GOP stream; when it is the layer's relayed GOP its
    /// viewers' streams end too: FIN when `code` is 0, else reset with it.
    fn end_gop(&self, live: &Arc<Live>, layer: usize, gop: u32, code: u32) {
        let relayed = {
            let mut i = live.inner.lock().unwrap();
            let ls = &mut i.lay[layer];
            ls.open = ls.open.saturating_sub(1);
            ls.has_cur && ls.cur == gop && !live.closed()
        };
        if !relayed {
            return;
        }
        let snap = self.snap();
        if let Some(e) = snap
            .by_id
            .get(&live.id)
            .filter(|e| Arc::ptr_eq(&e.live, live))
        {
            for w in &e.fwd {
                w.end(layer, gop, code);
            }
        }
    }

    /// Relays one c->s share audio body (datagram type 2, or a type-2 body
    /// off the 0x03 fallback stream) to its share's viewers. Checks, in
    /// order: the wire format, a live screen share, audio on, a body the
    /// size of an end-to-end encrypted frame, the audio bandwidth bucket.
    pub fn route_share_audio(&self, from: u32, body: &[u8]) -> Result<(), AudioError> {
        let r = self.share_audio(from, body);
        if r.is_err() {
            self.stats.audio_dropped.fetch_add(1, Ordering::Relaxed);
        }
        r
    }

    fn share_audio(&self, from: u32, body: &[u8]) -> Result<(), AudioError> {
        if body.len() < 3
            || body.len() > neo_wire::MAX_VOICE_BODY
            || body[0] >> 4 != neo_wire::TYPE_SHARE_AUDIO
            || body[0] & 0x0f & !neo_wire::FLAG_TERMINATOR != 0
        {
            return Err(AudioError::Wire);
        }
        let snap = self.snap();
        let e = snap
            .by_sender
            .get(&(from, Kind::Screen))
            .and_then(|id| snap.by_id.get(id))
            .ok_or(AudioError::NoShare)?;
        if !e.has_audio {
            return Err(AudioError::Off);
        }
        if !voice::body_ok(&body[3..]) {
            return Err(AudioError::BadBody);
        }
        if !e
            .live
            .audio
            .allow(body.len() + voice::PACKET_OVERHEAD, Instant::now())
        {
            return Err(AudioError::Bandwidth);
        }
        let mut out = Vec::with_capacity(body.len() + 5);
        out.push(body[0]);
        put_varint(&mut out, u64::from(from));
        out.extend_from_slice(&body[1..]);
        for v in &e.viewers {
            let Some(sink) = &v.audio else { continue };
            if deliver(sink.as_ref(), &out).is_ok() {
                self.stats.audio_forwarded.fetch_add(1, Ordering::Relaxed);
            }
        }
        Ok(())
    }
}

/// Sends `b` to one sink as a datagram, or on the fallback stream when it
/// does not fit (as the voice router does).
fn deliver(k: &dyn Sink, b: &[u8]) -> Result<(), SinkError> {
    let limit = k.max_datagram_size().min(neo_wire::MAX_VOICE_DATAGRAM);
    if b.len() <= limit {
        match k.send_datagram(b) {
            Err(SinkError::TooLarge) => {}
            r => return r,
        }
    }
    k.send_fallback(b)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::pin::Pin;
    use std::task::{Context, Poll, Waker};

    /// What the viewer's streams saw.
    #[derive(Default)]
    struct Log {
        opened: usize,
        /// The length of each completed write call.
        writes: Vec<usize>,
        resets: Vec<u32>,
        /// Write calls that found the gate closed.
        blocked: usize,
    }

    /// A viewer connection that takes nothing while its gate is closed: a
    /// write blocks as on a stalled network.
    #[derive(Default)]
    struct Gate {
        open: AtomicBool,
        wakers: Mutex<Vec<Waker>>,
    }

    impl Gate {
        fn open(&self) {
            self.open.store(true, Ordering::SeqCst);
            for w in self.wakers.lock().unwrap().drain(..) {
                w.wake();
            }
        }
    }

    struct W {
        log: Arc<Mutex<Log>>,
        gate: Arc<Gate>,
    }

    impl AsyncWrite for W {
        fn poll_write(
            self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            if !self.gate.open.load(Ordering::SeqCst) {
                self.gate.wakers.lock().unwrap().push(cx.waker().clone());
                self.log.lock().unwrap().blocked += 1;
                return Poll::Pending;
            }
            self.log.lock().unwrap().writes.push(buf.len());
            Poll::Ready(Ok(buf.len()))
        }
        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
        fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    impl UniWrite for W {
        fn reset(&mut self, code: u32) {
            self.log.lock().unwrap().resets.push(code);
        }
    }

    struct O {
        log: Arc<Mutex<Log>>,
        gate: Arc<Gate>,
    }

    #[async_trait]
    impl Out for O {
        async fn open(&self, _: Kind) -> Result<BoxUniWrite, String> {
            self.log.lock().unwrap().opened += 1;
            Ok(Box::new(W {
                log: self.log.clone(),
                gate: self.gate.clone(),
            }))
        }
    }

    struct Viewer {
        log: Arc<Mutex<Log>>,
        gate: Arc<Gate>,
        out: Arc<dyn Out>,
    }

    fn viewer() -> Viewer {
        let log = Arc::new(Mutex::new(Log::default()));
        let gate = Arc::new(Gate::default());
        let out: Arc<dyn Out> = Arc::new(O {
            log: log.clone(),
            gate: gate.clone(),
        });
        Viewer { log, gate, out }
    }

    fn input(v: Option<(&Viewer, Cap)>, temporal: u32, bitrate: u32, live: bool) -> Input {
        let viewers = v
            .map(|(v, cap)| ViewerIn {
                cap,
                session: 2,
                audio: None,
                out: Some(v.out.clone()),
            })
            .into_iter()
            .collect();
        Input {
            screen_bitrate: 4_000_000,
            screen_frame_bytes: 1 << 20,
            camera_bitrate: 2_000_000,
            camera_frame_bytes: 256 << 10,
            audio_bitrate: 138_000,
            shares: if live {
                vec![ShareIn {
                    id: 7,
                    sender: 1,
                    kind: Kind::Camera,
                    framerate: 30,
                    has_audio: false,
                    layers: vec![LayerIn {
                        width: 320,
                        height: 180,
                        temporal,
                        bitrate,
                    }],
                    viewers,
                }]
            } else {
                vec![]
            },
        }
    }

    fn frame(key: bool, temporal: u8, size: usize) -> Frame {
        Frame {
            key,
            temporal,
            ts: [0; 4],
            data: vec![9; size],
        }
    }

    /// Relays one frame of GOP `gop` of the share's only layer, while it is
    /// live.
    fn send(r: &Relay, gop: u32, f: &Frame) {
        let s = r.snap();
        if let Some(e) = s.by_id.get(&7) {
            r.relay(&e.live, &e.fwd, 0, gop, f);
        }
    }

    async fn until(what: &str, f: impl Fn() -> bool) {
        let start = Instant::now();
        while !f() {
            assert!(
                start.elapsed() < Duration::from_secs(3),
                "timed out waiting for {what}"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    fn encoded(size: usize) -> usize {
        encode_frame(&frame(false, 0, size)).len()
    }

    /// A viewer stuck in a write that its connection does not take, with
    /// more frames queued behind it; then `stop` happens.
    async fn blocked_then(stop: impl FnOnce(&Relay, &Viewer)) {
        let r = Relay::new();
        let v = viewer();
        r.publish(input(Some((&v, Cap::default())), 1, 0, true));
        let fwd = r.snap().by_id[&7].fwd[0].clone();
        send(&r, 1, &frame(true, 0, 300));
        for _ in 0..3 {
            send(&r, 1, &frame(false, 0, 200));
        }
        until("the blocked write", || v.log.lock().unwrap().blocked > 0).await;
        assert!(fwd.queued.load(Ordering::SeqCst) > 0, "frames are queued");

        let t0 = Instant::now();
        stop(&r, &v);
        until("the reset", || !v.log.lock().unwrap().resets.is_empty()).await;
        assert!(
            t0.elapsed() < Duration::from_secs(1),
            "the stream is reset at once, not after the {WRITE_TIMEOUT:?} write timeout ({:?})",
            t0.elapsed()
        );
        assert_eq!(v.log.lock().unwrap().resets, vec![RESET_ENDED]);
        until("the queue to drop", || {
            fwd.queued.load(Ordering::SeqCst) == 0
        })
        .await;

        // The connection unblocks: nothing that was queued or in flight is
        // written any more, and no new stream opens.
        v.gate.open();
        send(&r, 1, &frame(false, 0, 200));
        tokio::time::sleep(Duration::from_millis(100)).await;
        let log = v.log.lock().unwrap();
        assert!(
            log.writes.is_empty(),
            "written after the stop: {:?}",
            log.writes
        );
        assert_eq!(log.opened, 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_unwatch_resets_a_blocked_write_at_once_and_drops_the_queue() {
        blocked_then(|r, _| r.publish(input(None, 1, 0, true))).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_share_that_ends_resets_a_blocked_write_at_once_and_drops_the_queue() {
        blocked_then(|r, _| r.publish(input(None, 1, 0, false))).await;
    }

    #[test]
    fn caps_bound_the_temporal_layers_by_frame_rate_and_bitrate() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let _g = rt.enter();
        let r = Relay::new();
        // 30 fps over three temporal layers (7.5, 15, 30 fps), 1 Mbit/s
        // (0.5, 0.7, 1 Mbit/s).
        r.publish(input(None, 3, 1_000_000, true));
        let live = r.snap().by_id[&7].live.clone();
        let t = |max_fps, max_bitrate| {
            ceil_temporal(
                &live,
                Cap {
                    max_short_side: 0,
                    max_fps,
                    max_bitrate,
                },
            )
        };
        assert_eq!(t(0, 0), 2);
        assert_eq!(t(30, 0), 2);
        assert_eq!(t(29, 0), 1);
        assert_eq!(t(15, 0), 1);
        assert_eq!(t(10, 0), 0);
        assert_eq!(t(1, 0), 0, "the lowest temporal layer always stays");
        assert_eq!(t(0, 1_000_000), 2);
        assert_eq!(t(0, 999_999), 1);
        assert_eq!(t(0, 700_000), 1);
        assert_eq!(t(0, 600_000), 0);
        assert_eq!(t(0, 1), 0);
        assert_eq!(t(30, 650_000), 0, "both apply");
        // Two temporal layers: 0.6 and 1 of the bitrate.
        r.publish(input(None, 2, 1_000_000, false));
        r.publish(input(None, 2, 1_000_000, true));
        let live = r.snap().by_id[&7].live.clone();
        let cap = |max_bitrate| Cap {
            max_short_side: 0,
            max_fps: 0,
            max_bitrate,
        };
        assert_eq!(ceil_temporal(&live, cap(600_000)), 0);
        assert_eq!(ceil_temporal(&live, cap(1_000_000)), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_lower_cap_applies_to_queued_frames_and_a_higher_one_at_the_next_keyframe() {
        let r = Relay::new();
        let v = viewer();
        let fps = |max_fps| Cap {
            max_short_side: 0,
            max_fps,
            max_bitrate: 0,
        };
        r.publish(input(Some((&v, Cap::default())), 3, 0, true));
        // The keyframe's write blocks; deltas of each temporal layer queue
        // behind it (sizes tell them apart: t1 200 bytes, t2 300).
        send(&r, 1, &frame(true, 0, 100));
        until("the blocked write", || v.log.lock().unwrap().blocked > 0).await;
        send(&r, 1, &frame(false, 2, 300));
        send(&r, 1, &frame(false, 1, 200));
        send(&r, 1, &frame(false, 2, 300));
        // 15 fps: temporal layer 2 (30 fps) goes, queued frames included.
        r.publish(input(Some((&v, fps(15))), 3, 0, true));
        v.gate.open();
        until("the writes", || v.log.lock().unwrap().writes.len() >= 2).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        let head = v.log.lock().unwrap().writes[0];
        assert_eq!(v.log.lock().unwrap().writes, vec![head, encoded(200)]);

        // Raised again: not in the middle of the GOP (temporal layer 2
        // frames may refer to ones the viewer never got) ...
        r.publish(input(Some((&v, Cap::default())), 3, 0, true));
        send(&r, 1, &frame(false, 2, 300));
        send(&r, 1, &frame(false, 1, 200));
        until("the t1 write", || v.log.lock().unwrap().writes.len() >= 3).await;
        // ... but from the next keyframe.
        send(&r, 2, &frame(true, 0, 100));
        send(&r, 2, &frame(false, 2, 300));
        until("the next GOP", || v.log.lock().unwrap().writes.len() >= 5).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        let log = v.log.lock().unwrap();
        assert_eq!(
            log.writes,
            vec![head, encoded(200), encoded(200), head, encoded(300)]
        );
        assert_eq!(log.opened, 2);
        assert!(log.resets.is_empty(), "{:?}", log.resets);
    }
}
