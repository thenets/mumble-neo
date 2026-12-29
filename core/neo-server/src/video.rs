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
//! Each viewer walks the client layers like Go's forwarder (`forward.go`,
//! `cap.go`): it starts on the smallest layer, tries the next larger one
//! after a calm period (`UP_STABLE`, doubled after a try that failed soon),
//! goes one layer down when its queue overflows (the queue is dropped and
//! the stream reset with 0x12 at once), moves off a layer the sharer paused,
//! and never above its cap (`CameraViewCap`: the largest layer by short side
//! and bitrate, and on each layer the temporal layers by frame rate and
//! bitrate, [`Cap`]). A switch happens at the new layer's keyframe, which
//! the relay asks the sharer for; frames of the old layer still queued then
//! are dropped and its stream reset with 0x11. A viewer that stops watching
//! has its stream reset with 0x13 and its queue dropped at once.
//!
//! Each viewer's task keeps Go's bandwidth estimate (`adapt.go`
//! `estimator`, [`Estimator`]): the bytes of the writes inside a run of
//! back-to-back writes, once the run has gone `SAMPLE_SKIP` (two round
//! trips when longer), over the time those writes took. The status window
//! reports it, and an up step waits while a fresh estimate (measured within
//! `ESTIMATE_MAX_AGE`) is short of `UP_HEADROOM` times the next layer's base
//! bitrate (Go `up`); without a fresh one the step is a probe.
//!
//! **Simpler than Go:** no queue-delay down step, no stepping between
//! temporal layers (only the cap bounds them), the switch up is
//! break-before-make, and there is no transcoded layer.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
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
    /// The viewer's round trip time (zero: unknown): the estimator waits
    /// two of them into a run of writes before it measures (Go `sink.RTT`).
    fn rtt(&self) -> Duration {
        Duration::ZERO
    }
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

/// What [`Relay::viewer_state`] reports about one viewer (Go `ViewerState`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ViewerState {
    /// The layer of the stream the viewer is fed (-1 before its first
    /// keyframe), the layer it is switching to (`layer` when not
    /// switching), and the highest temporal layer forwarded.
    pub layer: i32,
    pub target: i32,
    pub max_temporal: i32,
    /// The viewer's bandwidth estimate in bits/s (0: none yet).
    pub estimate: f64,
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

/// One kind's counters, for tests and the status window (Go `Relay.stats`).
#[derive(Default)]
pub struct Stats {
    /// Frames accepted from sharers; frames queued to viewers.
    pub frames: AtomicU64,
    pub forwarded: AtomicU64,
    /// Reset GOPs (bad header, frame or GOP rule); streams for a share that
    /// is not the sender's live one; GOPs reset for the bandwidth limit.
    pub invalid: AtomicU64,
    pub wrong_share: AtomicU64,
    pub over_bandwidth: AtomicU64,
    /// Viewer streams reset with 0x11 (a keyframe found the viewer behind)
    /// and 0x12 (its queue overflowed, or a write failed).
    pub superseded: AtomicU64,
    pub congested: AtomicU64,
    /// Per-viewer layer steps, and the viewer streams that changed layer.
    pub steps_down: AtomicU64,
    pub steps_up: AtomicU64,
    pub switches: AtomicU64,
    /// Share audio bodies received, deliveries, bodies refused, deliveries
    /// a sink refused (screen shares only).
    pub audio: AtomicU64,
    pub audio_forwarded: AtomicU64,
    pub audio_dropped: AtomicU64,
    pub audio_send_errors: AtomicU64,
}

impl Stats {
    fn bump(c: &AtomicU64) {
        c.fetch_add(1, Ordering::Relaxed);
    }

    /// A copy of the counters.
    pub fn snapshot(&self) -> StatsSnapshot {
        let l = |c: &AtomicU64| c.load(Ordering::Relaxed);
        StatsSnapshot {
            frames: l(&self.frames),
            forwarded: l(&self.forwarded),
            invalid: l(&self.invalid),
            over_bandwidth: l(&self.over_bandwidth),
            wrong_share: l(&self.wrong_share),
            superseded: l(&self.superseded),
            congested: l(&self.congested),
            steps_down: l(&self.steps_down),
            steps_up: l(&self.steps_up),
            switches: l(&self.switches),
            audio: l(&self.audio),
            audio_forwarded: l(&self.audio_forwarded),
            audio_dropped: l(&self.audio_dropped),
            audio_send_errors: l(&self.audio_send_errors),
            ..StatsSnapshot::default()
        }
    }
}

/// The cumulative counters of one kind of share (Go `video.Stats`). The
/// transcoder ones stay 0: there is no transcoded layer.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct StatsSnapshot {
    pub frames: u64,
    pub forwarded: u64,
    pub invalid: u64,
    pub over_bandwidth: u64,
    pub wrong_share: u64,
    pub superseded: u64,
    pub congested: u64,
    pub steps_down: u64,
    pub steps_up: u64,
    pub switches: u64,
    pub transcode_starts: u64,
    pub transcode_frames: u64,
    pub transcode_invalid: u64,
    /// Transcoders running now.
    pub transcoders: u32,
    pub audio: u64,
    pub audio_forwarded: u64,
    pub audio_dropped: u64,
    pub audio_send_errors: u64,
}

// --- the bandwidth estimate (Go adapt.go) --------------------------------------

/// The least bytes in one bandwidth sample (Go `Tuning.SampleBytes`).
const SAMPLE_BYTES: usize = 16 << 10;
/// How long a run of back-to-back writes goes before its writes count
/// (Go `Tuning.SampleSkip`; two round trips when longer).
const SAMPLE_SKIP: Duration = Duration::from_millis(100);
/// An estimate older than this no longer holds an up step back (Go
/// `Tuning.EstimateMaxAge`).
const ESTIMATE_MAX_AGE: Duration = Duration::from_secs(10);
/// The estimate must be this many times the next layer's need (Go
/// `Tuning.UpHeadroom`).
const UP_HEADROOM: f64 = 1.3;
/// A sample's duration from below: a write that took no measurable time
/// measures a very fast path, not an infinite one (Go `minSampleTime`).
const MIN_SAMPLE_TIME: Duration = Duration::from_micros(100);
/// A write of at least this much (two packets) that takes under
/// `MIN_SAMPLE_TIME` found the congestion window with room (Go
/// `instantBytes`).
const INSTANT_BYTES: usize = 2400;
/// A sample more than this many times the estimate is rising and does not
/// make the estimate fresh (Go `risingSample`).
const RISING_SAMPLE: f64 = 1.3;
/// Caps the estimate (bits/s).
const MAX_ESTIMATE: f64 = 1e10;

/// Turns timed writes into a bandwidth estimate in bits/s (Go
/// `estimator`).
///
/// A write to a QUIC stream returns once its data is in packets, and the
/// connection sends at once while its congestion window has room: a write
/// that fits the window takes no time whatever the link's rate, and so does
/// the start of a backlog. Only once the window is full do writes go at the
/// pace the viewer's acknowledgements come back, which is the link's rate.
/// So a write counts only inside a run of back-to-back writes (each frame
/// waiting when the write before it ended), and only once that run has been
/// going for `skip`. A viewer whose link has room never fills its window,
/// so its estimate is not refreshed and gets old; nor does a sample well
/// above the estimate refresh it (the link carries more than was known).
#[derive(Clone, Copy, Debug, Default)]
pub struct Estimator {
    est: f64,
    /// Of the last sample that was not rising.
    at: Option<Instant>,
    acc_bytes: usize,
    acc_time: Duration,
    samples: u32,
    /// The run of back-to-back writes under way: since when, and whether
    /// its writes count yet.
    run_start: Option<Instant>,
    counting: bool,
}

impl Estimator {
    /// The estimate in bits/s (0: none yet).
    pub fn estimate(&self) -> f64 {
        self.est
    }

    /// Ends the run of back-to-back writes: the link may have drained
    /// meanwhile (the queue went empty), or a write failed.
    pub fn break_run(&mut self) {
        self.run_start = None;
        self.counting = false;
    }

    /// Records a write of `n` bytes from `start` to `end`, the next of the
    /// run under way (a new one when there is none).
    pub fn write(
        &mut self,
        n: usize,
        start: Instant,
        end: Instant,
        skip: Duration,
        sample_bytes: usize,
    ) {
        let run_start = *self.run_start.get_or_insert(start);
        if !self.counting {
            // From the end of the first write that ends `skip` into the
            // run on, the window is full: what is written is what the link
            // carried.
            self.counting = end.saturating_duration_since(run_start) >= skip;
            return;
        }
        let took = end.saturating_duration_since(start);
        if n >= INSTANT_BYTES && took < MIN_SAMPLE_TIME {
            // Several packets taken at once: the window has room after all.
            // The run starts over.
            (self.run_start, self.counting) = (Some(end), false);
            return;
        }
        self.acc_bytes += n;
        self.acc_time += took;
        if self.acc_bytes < sample_bytes {
            return;
        }
        let rate = (self.acc_bytes as f64 * 8.0 / self.acc_time.max(MIN_SAMPLE_TIME).as_secs_f64())
            .min(MAX_ESTIMATE);
        let rising = self.samples > 0 && rate > RISING_SAMPLE * self.est;
        self.est = if self.samples == 0 {
            rate
        } else {
            (self.est + rate) / 2.0
        };
        self.samples += 1;
        if !rising {
            self.at = Some(end);
        }
        (self.acc_bytes, self.acc_time) = (0, Duration::ZERO);
    }

    /// Whether the estimate was measured (by a sample that was not rising)
    /// within `max_age` of `now`.
    pub fn fresh(&self, now: Instant, max_age: Duration) -> bool {
        self.samples > 0
            && self
                .at
                .is_some_and(|at| now.saturating_duration_since(at) < max_age)
    }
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
    /// When the layer last sent a frame (Go `active`, for paused layers).
    last_frame: Option<Instant>,
    /// When the sharer last ended (FIN) the layer's last open stream.
    fin_at: Option<Instant>,
}

/// A layer whose last stream the sharer finished and that opened no next
/// one for this long is paused (before `PAUSED_AFTER`; Go `FinPaused`).
const FIN_PAUSED: Duration = Duration::from_millis(300);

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
    /// The relay's counters of this kind.
    stats: Arc<Stats>,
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
        ls.fin_at = None;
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
        layer: usize,
        gop: u32,
        key: bool,
        temporal: u8,
        bytes: Arc<Vec<u8>>,
        /// The queue's epoch when it was queued; a later flush drops it.
        epoch: u64,
    },
    End {
        layer: usize,
        gop: u32,
        code: u32,
        epoch: u64,
    },
}

/// What one viewer has queued, shared by the relay and the viewer's task.
#[derive(Default)]
struct Queue {
    /// Bumped by each flush: items of an older epoch are dropped unwritten.
    epoch: u64,
    /// Bytes of queued frames the task has not taken yet.
    bytes: usize,
    /// The layer of the frame the task is writing, if any.
    writing: Option<usize>,
}

struct Forwarder {
    viewer: u32,
    tx: mpsc::UnboundedSender<Item>,
    queue: Arc<Mutex<Queue>>,
    /// The epoch of the last flush and the code its task resets the stream
    /// it had open with; a write in progress is abandoned at once.
    flushed: Arc<watch::Sender<(u64, u32)>>,
    limit: usize,
    /// The highest temporal layer forwarded now: the cap's ceiling on the
    /// current layer, except that a raise waits for a keyframe. Read again
    /// as each queued frame is written, so a lower cap drops what is already
    /// queued above it.
    ceil_t: Arc<AtomicUsize>,
    /// Set when the viewer stopped watching (unwatch, a move, the share
    /// ended): the task resets its stream and drops its queue at once, even
    /// in the middle of a blocked write.
    cancel: watch::Sender<bool>,
    ladder: Arc<Mutex<Ladder>>,
}

/// Which client layer a viewer gets (Go `forwarder`'s layer ladder, without
/// the estimate, the queue-delay steps and the temporal steps).
struct Ladder {
    cap: Cap,
    layers: usize,
    /// The largest layer (lowest index) the cap allows.
    cap_layer: usize,
    /// The cap's temporal ceiling on each layer.
    want_t: [usize; MAX_LAYERS],
    /// The layer wanted, and the one forwarded (`None` before its first
    /// keyframe). They differ while a switch waits for the target's
    /// keyframe.
    target: usize,
    cur: Option<usize>,
    /// The GOP of `cur` forwarded now; `None` once it ended.
    in_gop: Option<u32>,
    /// After an overflow (and before the first keyframe): nothing is
    /// forwarded until a keyframe of the target.
    dropping: bool,
    /// The start, the last step either way or the last switch: an up step
    /// waits `up_wait` after it (Go `calm`).
    calm: Instant,
    last_up: Option<Instant>,
    last_down: Option<Instant>,
    up_wait: Duration,
    /// Keyframes to ask for with the next frame relayed (a bit per layer).
    ask: u8,
    /// Each layer's base temporal layer bitrate (Go `need(l, 0)`): an up
    /// step needs a fresh estimate of `UP_HEADROOM` times it.
    base_need: [f64; MAX_LAYERS],
    /// The viewer's bandwidth estimate, fed by its task's writes.
    est: Estimator,
}

/// The calm period before an up step (Go `Tuning.UpStable`).
const UP_STABLE: Duration = Duration::from_secs(5);
/// A down step this soon after an up step doubles the wait before the next
/// up step, up to `UP_MAX_WAIT` (Go `UpRetryWindow`, `UpMaxWait`).
const UP_RETRY_WINDOW: Duration = Duration::from_secs(10);
const UP_MAX_WAIT: Duration = Duration::from_secs(60);
/// A layer without frames for this long while another sends is paused (Go
/// `PausedAfter`).
const PAUSED_AFTER: Duration = Duration::from_secs(3);

fn bit(layer: usize) -> u8 {
    1 << layer
}

/// The largest layer (lowest index) whose short side and base bitrate the
/// cap allows; the smallest when none does (Go `applyCap`).
fn cap_layer(live: &Live, cap: Cap) -> usize {
    let last = live.layers.len().saturating_sub(1);
    live.layers
        .iter()
        .position(|l| {
            let n = l.temporal.clamp(1, MAX_TEMPORAL_LAYERS) as usize;
            (cap.max_short_side == 0 || l.width.min(l.height) <= cap.max_short_side)
                && (cap.max_bitrate == 0
                    || f64::from(l.bitrate) * temporal_share(n, 0) <= f64::from(cap.max_bitrate))
        })
        .unwrap_or(last)
}

impl Ladder {
    /// The first stream is of the smallest layer (Go `newForwarder`: no
    /// estimate yet; the cap's layer is never smaller).
    fn new(live: &Live, cap: Cap, now: Instant) -> Ladder {
        let layers = live.layers.len().clamp(1, MAX_LAYERS);
        let mut l = Ladder {
            cap,
            layers,
            cap_layer: 0,
            want_t: [0; MAX_LAYERS],
            target: layers - 1,
            cur: None,
            in_gop: None,
            dropping: true,
            calm: now,
            last_up: None,
            last_down: None,
            up_wait: UP_STABLE,
            ask: 0,
            base_need: [0.0; MAX_LAYERS],
            est: Estimator::default(),
        };
        l.apply(live, cap);
        l.target = l.target.max(l.cap_layer);
        for (i, n) in l.base_need.iter_mut().enumerate() {
            if let Some(layer) = live.layers.get(i) {
                let t = layer.temporal.clamp(1, MAX_TEMPORAL_LAYERS) as usize;
                *n = f64::from(layer.bitrate) * temporal_share(t, 0);
            }
        }
        l
    }

    fn apply(&mut self, live: &Live, cap: Cap) {
        self.cap = cap;
        self.cap_layer = cap_layer(live, cap).min(self.layers - 1);
        for (i, w) in self.want_t.iter_mut().enumerate() {
            *w = ceil_temporal(live, cap, i);
        }
    }

    /// Moves a target the sharer paused (no frame for `PAUSED_AFTER` while
    /// another layer sends) to the largest layer that sends within the cap,
    /// else the largest that sends; the layer to ask a keyframe of (Go
    /// `checkPaused`).
    fn check_paused(&mut self, active: u8) -> Option<usize> {
        if active == 0 || active & bit(self.target) != 0 {
            return None;
        }
        for from in [self.cap_layer, 0] {
            if let Some(l) = (from..self.layers).find(|&l| active & bit(l) != 0) {
                self.target = l;
                return Some(l);
            }
        }
        None
    }

    /// One step down after an overflow (Go `down(now, true)`): cancel a
    /// switch up still waiting for its keyframe, else target the next
    /// smaller layer. A first step down soon after a step up is that probe
    /// failing: the next one waits longer. Whether it stepped.
    fn down(&mut self, now: Instant) -> bool {
        let unmade = match self.cur {
            Some(c) if self.target < c => {
                self.target = c;
                true
            }
            _ if self.target + 1 < self.layers => {
                self.target += 1;
                false
            }
            _ => return false,
        };
        if let Some(up) = self.last_up
            && now.duration_since(up) < UP_RETRY_WINDOW
            && self.last_down.is_none_or(|d| d < up)
        {
            self.up_wait = if unmade {
                self.up_wait.max((2 * self.up_wait).min(2 * UP_STABLE))
            } else {
                (2 * self.up_wait).min(UP_MAX_WAIT)
            };
        }
        self.last_down = Some(now);
        self.calm = now;
        true
    }

    /// One step up after a calm period (Go `up`): target the next larger
    /// layer, within the cap and not paused, unless a fresh estimate is
    /// short of `UP_HEADROOM` times its base bitrate (without one the step
    /// is a probe); the layer to ask a keyframe of.
    fn up(&mut self, now: Instant, active: u8) -> Option<usize> {
        if self.dropping || self.cur != Some(self.target) {
            return None;
        }
        if self
            .last_down
            .is_some_and(|d| now.duration_since(d) >= UP_MAX_WAIT)
        {
            self.up_wait = UP_STABLE;
        }
        // An up step that held for the retry window succeeded.
        if let Some(up) = self.last_up
            && self.last_down.is_none_or(|d| d < up)
            && now.duration_since(up) >= UP_RETRY_WINDOW
        {
            self.up_wait = UP_STABLE;
        }
        if now.duration_since(self.calm) < self.up_wait || self.target == 0 {
            return None;
        }
        let next = self.target - 1;
        if next < self.cap_layer || active & bit(next) == 0 {
            return None;
        }
        if self.est.fresh(now, ESTIMATE_MAX_AGE)
            && self.base_need[next] * UP_HEADROOM > self.est.estimate()
        {
            return None;
        }
        self.target = next;
        self.last_up = Some(now);
        self.calm = now;
        Some(next)
    }
}

/// What a frame pushed to a forwarder asks of the relay.
#[derive(Default)]
struct Pushed {
    /// The viewer's queue overflowed.
    congested: bool,
    /// Ask the sharer for keyframes of these layers (a bit each).
    asks: u8,
    /// For the counters: a keyframe found the viewer behind (its stream is
    /// reset with 0x11), the viewer stepped down or up, its stream changed
    /// layer.
    superseded: bool,
    stepped_down: bool,
    stepped_up: bool,
    switched: bool,
}

/// The share of a layer's bitrate its temporal layers 0..=t carry, by the
/// number of temporal layers (Go `temporalShare`).
fn temporal_share(n: usize, t: usize) -> f64 {
    const SHARE: [&[f64]; 4] = [&[1.0], &[1.0], &[0.6, 1.0], &[0.5, 0.7, 1.0]];
    let s = SHARE[n.min(3)];
    s[t.min(s.len() - 1)]
}

/// The highest temporal layer of `layer` whose frame rate (the declared one
/// halved for each layer dropped) is within `cap.max_fps` and whose bitrate
/// is within `cap.max_bitrate` (Go `applyCap`).
fn ceil_temporal(live: &Live, cap: Cap, layer: usize) -> usize {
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
        let ladder = Ladder::new(live, cap, Instant::now());
        let (cancel, cancelled) = watch::channel(false);
        let target = ladder.target;
        let (flushed, flushes) = watch::channel((0, 0));
        let f = Arc::new(Forwarder {
            viewer,
            tx,
            queue: Arc::new(Mutex::new(Queue::default())),
            flushed: Arc::new(flushed),
            limit,
            ceil_t: Arc::new(AtomicUsize::new(ladder.want_t[target])),
            cancel,
            ladder: Arc::new(Mutex::new(ladder)),
        });
        rt.spawn(forward(Task {
            live: live.clone(),
            queue: f.queue.clone(),
            flushed: f.flushed.clone(),
            flushes,
            ladder: f.ladder.clone(),
            ceil_t: f.ceil_t.clone(),
            cancelled,
            rx,
            out,
            viewer,
            sender,
        }));
        // The keyframe of the layer it starts on (the smallest) is asked for
        // by the state owner when the viewer subscribes: `publish` runs
        // under its lock, so the hooks are not called from here.
        Some(f)
    }

    /// Applies a viewer's new cap (Go `setCap`): a lower temporal ceiling at
    /// once (queued frames above it are dropped as they come up), a higher
    /// one at the next keyframe; a target larger than the cap allows comes
    /// down to the layer the viewer is on when that one is allowed, else to
    /// the largest allowed layer, at its next keyframe (asked for with the
    /// next frame relayed: `publish` runs under the state owner's lock, so
    /// the hooks are not called from here). A higher cap is reached by up
    /// steps.
    fn set_cap(&self, live: &Live, cap: Cap) {
        let mut l = self.ladder.lock().unwrap();
        if l.cap == cap {
            return;
        }
        l.apply(live, cap);
        if l.target < l.cap_layer {
            match l.cur {
                Some(c) if c >= l.cap_layer => l.target = c,
                _ => {
                    l.target = l.cap_layer;
                    l.ask |= bit(l.target);
                }
            }
        }
        if let Some(cur) = l.cur {
            self.ceil_t.fetch_min(l.want_t[cur], Ordering::SeqCst);
        }
    }

    fn flush(&self, q: &mut Queue, code: u32) {
        flush(&self.flushed, q, code);
    }

    /// Bytes queued and not taken by the task yet.
    #[cfg(test)]
    fn queued(&self) -> usize {
        self.queue.lock().unwrap().bytes
    }

    /// Stops the forwarder: its task resets the viewer's stream with 0x13
    /// and drops whatever is queued, without waiting for a blocked write.
    fn stop(&self) {
        let _ = self.cancel.send(true);
    }

    /// Queues a frame without blocking and runs the ladder (Go
    /// `forwarder.push`); `active` has a bit per layer that sent a frame
    /// within `PAUSED_AFTER`. A keyframe of the target starts the viewer's
    /// next stream (switching layer when it is another one), as does one of
    /// the current layer while a switch up waits; other frames go when they
    /// belong to the GOP forwarded now and the temporal ceiling allows them.
    /// A keyframe that finds the viewer behind (frames still queued, or a
    /// frame of a larger layer still being written) drops them first. A
    /// frame that does not fit in the queue drops all of it and steps down.
    fn push(
        &self,
        layer: usize,
        gop: u32,
        key: bool,
        temporal: u8,
        bytes: &Arc<Vec<u8>>,
        active: u8,
    ) -> Pushed {
        let mut out = Pushed::default();
        let now = Instant::now();
        let mut l = self.ladder.lock().unwrap();
        out.asks |= std::mem::take(&mut l.ask);
        if let Some(t) = l.check_paused(active) {
            out.asks |= bit(t);
        }
        let queue_it = if key {
            let accept =
                layer == l.target || (!l.dropping && l.cur == Some(layer) && l.target < layer);
            if accept {
                if l.cur != Some(layer) {
                    if l.cur.is_some() {
                        l.calm = now; // a switch
                        out.switched = true;
                    }
                    l.cur = Some(layer);
                }
                l.in_gop = Some(gop);
                l.dropping = false;
                // Every temporal layer may start at a keyframe.
                self.ceil_t.store(l.want_t[layer], Ordering::SeqCst);
            }
            accept
        } else {
            !l.dropping
                && l.cur == Some(layer)
                && l.in_gop == Some(gop)
                && usize::from(temporal) <= self.ceil_t.load(Ordering::SeqCst)
        };
        if queue_it {
            let n = bytes.len();
            let mut q = self.queue.lock().unwrap();
            if key && (q.bytes > 0 || q.writing.is_some_and(|w| w < layer)) {
                self.flush(&mut q, RESET_SUPERSEDED);
                out.superseded = true;
            }
            if q.bytes > 0 && q.bytes + n > self.limit {
                self.flush(&mut q, RESET_CONGESTION);
                drop(q);
                l.dropping = true;
                l.in_gop = None;
                out.stepped_down = l.down(now);
                out.congested = true;
                out.asks |= bit(l.target);
                return out;
            }
            q.bytes += n;
            let _ = self.tx.send(Item::Frame {
                layer,
                gop,
                key,
                temporal,
                bytes: bytes.clone(),
                epoch: q.epoch,
            });
        }
        if let Some(t) = l.up(now, active) {
            out.asks |= bit(t);
            out.stepped_up = true;
        }
        out
    }

    /// The sharer's GOP stream of `layer` ended (FIN when `code` is 0): so
    /// does the viewer's, if it is the GOP forwarded now.
    fn end(&self, layer: usize, gop: u32, code: u32) {
        let mut l = self.ladder.lock().unwrap();
        if l.cur != Some(layer) || l.in_gop != Some(gop) {
            return;
        }
        l.in_gop = None;
        let q = self.queue.lock().unwrap();
        let _ = self.tx.send(Item::End {
            layer,
            gop,
            code,
            epoch: q.epoch,
        });
    }

    /// The layer wanted.
    #[cfg(test)]
    fn target(&self) -> usize {
        self.ladder.lock().unwrap().target
    }

    /// The layer the viewer gets now (`None` before its first keyframe).
    #[cfg(test)]
    fn layer(&self) -> Option<usize> {
        self.ladder.lock().unwrap().cur
    }
}

/// Drops everything queued for a viewer: its task abandons the frame it is
/// writing and resets its stream with `code`. Callers hold the queue lock.
fn flush(flushed: &watch::Sender<(u64, u32)>, q: &mut Queue, code: u32) {
    q.epoch += 1;
    q.bytes = 0;
    flushed.send_replace((q.epoch, code));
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
    queue: Arc<Mutex<Queue>>,
    flushed: Arc<watch::Sender<(u64, u32)>>,
    flushes: watch::Receiver<(u64, u32)>,
    ladder: Arc<Mutex<Ladder>>,
    ceil_t: Arc<AtomicUsize>,
    cancelled: watch::Receiver<bool>,
    rx: mpsc::UnboundedReceiver<Item>,
    out: Arc<dyn Out>,
    viewer: u32,
    sender: u32,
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

/// Resolves once a flush newer than `epoch` happened.
async fn flushed_after(flushes: &mut watch::Receiver<(u64, u32)>, epoch: u64) {
    loop {
        if flushes.borrow_and_update().0 > epoch {
            return;
        }
        if flushes.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

/// A write to the viewer failed (its deadline, the viewer reset the
/// stream): the GOP is lost, the queue dropped, the viewer steps down and a
/// keyframe of its target is asked for (Go `lost`).
fn lost(
    live: &Live,
    ladder: &Mutex<Ladder>,
    queue: &Mutex<Queue>,
    flushed: &watch::Sender<(u64, u32)>,
) {
    let target = {
        let mut l = ladder.lock().unwrap();
        l.dropping = true;
        l.in_gop = None;
        l.est.break_run();
        flush(flushed, &mut queue.lock().unwrap(), RESET_CONGESTION);
        if l.down(Instant::now()) {
            Stats::bump(&live.stats.steps_down);
        }
        l.target
    };
    Stats::bump(&live.stats.congested);
    live.ask(target);
}

/// Drains one viewer's queue onto its 0x14/0x15 streams: a new stream at each
/// keyframe of a GOP it has not started, frames of that GOP on it, nothing
/// else (a viewer that joined in the middle of a GOP waits for a keyframe).
///
/// Every wait (for the next item, a stream to open, a write the viewer's
/// connection is not taking) also waits for the viewer to stop watching or
/// the share to end: then the open stream is reset with 0x13 at once and the
/// queue is dropped unwritten (Go `forwarder.stop`). A flush (an overflow,
/// a keyframe that found the viewer behind) drops what was queued before it
/// and abandons the write in progress the same way, resetting the stream
/// with the flush's code (0x12, 0x11).
async fn forward(t: Task) {
    let Task {
        live,
        queue,
        flushed,
        mut flushes,
        ladder,
        ceil_t,
        mut cancelled,
        mut rx,
        out,
        viewer,
        sender,
    } = t;
    struct Down {
        w: BoxUniWrite,
        layer: usize,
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
    enum Step<T> {
        Gone,
        Flushed,
        Done(T),
    }
    // A step of an item of `epoch` that a later flush abandons too.
    macro_rules! step {
        ($epoch:expr, $f:expr) => {
            tokio::select! {
                biased;
                _ = gone(&mut cancelled, &mut ended) => Step::Gone,
                _ = flushed_after(&mut flushes, $epoch) => Step::Flushed,
                v = $f => Step::Done(v),
            }
        };
    }
    enum Outcome {
        Ok,
        Gone,
        Flushed,
        Lost,
    }
    // The last flush whose reset was applied.
    let mut seen = 0;
    'run: loop {
        if rx.is_empty() {
            // Waiting for the next frame: the link may drain meanwhile.
            ladder.lock().unwrap().est.break_run();
        }
        let Some(Some(item)) = or_gone!(rx.recv()) else {
            break 'run;
        };
        let (newest, code) = *flushes.borrow();
        if newest > seen {
            seen = newest;
            if let Some(mut d) = cur.take() {
                d.w.reset(code);
            }
        }
        let epoch = match &item {
            Item::Frame { epoch, .. } | Item::End { epoch, .. } => *epoch,
        };
        if epoch < newest {
            continue; // dropped by the flush
        }
        match item {
            Item::End {
                layer, gop, code, ..
            } => {
                if cur
                    .as_ref()
                    .is_some_and(|d| d.layer == layer && d.gop == gop)
                    && let Some(mut d) = cur.take()
                {
                    if code == 0 {
                        match step!(epoch, d.w.shutdown()) {
                            Step::Done(_) => {}
                            Step::Gone => {
                                d.w.reset(RESET_ENDED);
                                break 'run;
                            }
                            Step::Flushed => d.w.reset(flushes.borrow().1),
                        }
                    } else {
                        d.w.reset(code);
                    }
                }
            }
            Item::Frame {
                layer,
                gop,
                key,
                temporal,
                bytes,
                ..
            } => {
                {
                    let mut q = queue.lock().unwrap();
                    if q.epoch != epoch {
                        continue; // flushed meanwhile
                    }
                    q.bytes = q.bytes.saturating_sub(bytes.len());
                    q.writing = Some(layer);
                }
                // The bytes written and when the write started, for the
                // estimate (Go `doneWriting`).
                let mut wrote: Option<(usize, Instant)> = None;
                let outcome = 'frame: {
                    if usize::from(temporal) > ceil_t.load(Ordering::SeqCst) {
                        break 'frame Outcome::Ok; // queued before the cap came down
                    }
                    let same = |d: &Down| d.layer == layer && d.gop == gop;
                    if key && !cur.as_ref().is_some_and(same) {
                        if let Some(mut d) = cur.take() {
                            match step!(epoch, d.w.shutdown()) {
                                Step::Done(_) => {}
                                Step::Gone => {
                                    d.w.reset(RESET_ENDED);
                                    break 'frame Outcome::Gone;
                                }
                                Step::Flushed => {
                                    d.w.reset(flushes.borrow().1);
                                    break 'frame Outcome::Flushed;
                                }
                            }
                        }
                        let mut w = match step!(
                            epoch,
                            tokio::time::timeout(WRITE_TIMEOUT, out.open(live.kind))
                        ) {
                            Step::Gone => break 'frame Outcome::Gone,
                            Step::Flushed => break 'frame Outcome::Flushed,
                            Step::Done(Ok(Ok(w))) => w,
                            Step::Done(_) => break 'frame Outcome::Lost,
                        };
                        let mut head = Vec::with_capacity(bytes.len() + 16);
                        put_varint(&mut head, u64::from(sender));
                        head.extend_from_slice(&live.id.to_be_bytes());
                        head.push(layer as u8);
                        head.extend_from_slice(&live.next_down_gop(viewer).to_be_bytes());
                        head.extend_from_slice(&bytes);
                        let start = Instant::now();
                        match step!(epoch, put(&mut w, &head)) {
                            Step::Gone => {
                                w.reset(RESET_ENDED);
                                Outcome::Gone
                            }
                            Step::Flushed => {
                                w.reset(flushes.borrow().1);
                                Outcome::Flushed
                            }
                            Step::Done(true) => {
                                cur = Some(Down { w, layer, gop });
                                wrote = Some((head.len(), start));
                                Outcome::Ok
                            }
                            Step::Done(false) => {
                                w.reset(RESET_CONGESTION);
                                Outcome::Lost
                            }
                        }
                    } else if let Some(d) = cur.as_mut()
                        && same(d)
                    {
                        let start = Instant::now();
                        match step!(epoch, put(&mut d.w, &bytes)) {
                            Step::Gone => Outcome::Gone,
                            Step::Done(true) => {
                                wrote = Some((bytes.len(), start));
                                Outcome::Ok
                            }
                            Step::Flushed => {
                                if let Some(mut d) = cur.take() {
                                    d.w.reset(flushes.borrow().1);
                                }
                                Outcome::Flushed
                            }
                            Step::Done(false) => {
                                if let Some(mut d) = cur.take() {
                                    d.w.reset(RESET_CONGESTION);
                                }
                                Outcome::Lost
                            }
                        }
                    } else {
                        Outcome::Ok
                    }
                };
                queue.lock().unwrap().writing = None;
                {
                    // A frame not written ends the run of back-to-back
                    // writes.
                    let end = Instant::now();
                    let skip = SAMPLE_SKIP.max(2 * out.rtt());
                    let mut l = ladder.lock().unwrap();
                    match wrote {
                        Some((n, start)) => l.est.write(n, start, end, skip, SAMPLE_BYTES),
                        None => l.est.break_run(),
                    }
                }
                match outcome {
                    Outcome::Ok => {}
                    Outcome::Gone => break 'run,
                    Outcome::Flushed => seen = flushes.borrow().0,
                    Outcome::Lost => lost(&live, &ladder, &queue, &flushed),
                }
            }
        }
    }
    if let Some(mut d) = cur.take() {
        d.w.reset(RESET_ENDED);
    }
    // Nothing queued is written any more.
    rx.close();
    while rx.try_recv().is_ok() {}
    let mut q = queue.lock().unwrap();
    q.bytes = 0;
    q.writing = None;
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
    /// The counters, screen shares then cameras.
    stats: [Arc<Stats>; 2],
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

    fn st(&self, kind: Kind) -> &Arc<Stats> {
        &self.stats[kind as usize]
    }

    /// The counters of one kind of share (Go `KindStats`; the audio ones
    /// are only ever set for screen shares).
    pub fn stats(&self, kind: Kind) -> &Stats {
        self.st(kind)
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
                        inner: Mutex::new(LiveInner {
                            // A layer that has not sent yet is not paused
                            // before PAUSED_AFTER.
                            lay: [LayerState {
                                last_frame: Some(Instant::now()),
                                ..LayerState::default()
                            }; MAX_LAYERS],
                            ..LiveInner::default()
                        }),
                        last_ask: Mutex::new([None; MAX_LAYERS]),
                        hooks: self.hooks.clone(),
                        stats: self.st(s.kind).clone(),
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
                    Stats::bump(&self.st(kind).invalid);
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
            Stats::bump(&self.st(kind).wrong_share);
            return Some(RESET_ENDED);
        };
        let live = e.live.clone();
        match live.open_gop(layer, gop) {
            Open::Ok => {}
            Open::Closed => {
                Stats::bump(&self.st(kind).wrong_share);
                return Some(RESET_ENDED);
            }
            Open::Refused => return Some(crate::quic::STREAM_CODE_REFUSED),
            Open::Invalid => {
                Stats::bump(&self.st(kind).invalid);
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
                    Stats::bump(&self.st(kind).invalid);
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
                Stats::bump(&self.st(kind).invalid);
                self.end_gop(&live, layer, gop, RESET_INVALID);
                live.strike();
                return Some(RESET_INVALID);
            }
            if !live
                .video
                .allow(f.data.len() + FRAME_HEADER_MAX, Instant::now())
            {
                Stats::bump(&self.st(kind).over_bandwidth);
                self.end_gop(&live, layer, gop, RESET_BANDWIDTH);
                return Some(RESET_BANDWIDTH);
            }
            Stats::bump(&self.st(kind).frames);
            self.relay(&live, &ce.fwd, layer, gop, &f);
        };
        self.end_gop(&live, layer, gop, code.unwrap_or(0));
        code
    }

    /// Fans one validated frame of a layer's GOP out to the viewers.
    fn relay(&self, live: &Live, fwd: &[Arc<Forwarder>], layer: usize, gop: u32, f: &Frame) {
        let bytes = Arc::new(encode_frame(f));
        let mut asks = 0u8;
        {
            let mut i = live.inner.lock().unwrap();
            let now = Instant::now();
            i.lay[layer].last_frame = Some(now);
            let active = (0..live.layers.len().min(MAX_LAYERS))
                .filter(|&l| {
                    let ls = &i.lay[l];
                    let finished = ls.open == 0
                        && ls
                            .fin_at
                            .is_some_and(|t| now.duration_since(t) >= FIN_PAUSED);
                    !finished
                        && ls
                            .last_frame
                            .is_some_and(|t| now.duration_since(t) < PAUSED_AFTER)
                })
                .fold(0u8, |a, l| a | bit(l));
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
            let st = &live.stats;
            for w in fwd {
                let p = w.push(layer, gop, f.key, f.temporal, &bytes, active);
                asks |= p.asks;
                for (c, n) in [
                    (&st.congested, p.congested),
                    (&st.superseded, p.superseded),
                    (&st.steps_down, p.stepped_down),
                    (&st.steps_up, p.stepped_up),
                    (&st.switches, p.switched),
                ] {
                    if n {
                        Stats::bump(c);
                    }
                }
            }
        }
        live.stats
            .forwarded
            .fetch_add(fwd.len() as u64, Ordering::Relaxed);
        for l in (0..MAX_LAYERS).filter(|&l| asks & bit(l) != 0) {
            live.ask(l);
        }
    }

    /// Unregisters a GOP stream; when it is the layer's relayed GOP its
    /// viewers' streams end too: FIN when `code` is 0, else reset with it.
    fn end_gop(&self, live: &Arc<Live>, layer: usize, gop: u32, code: u32) {
        let relayed = {
            let mut i = live.inner.lock().unwrap();
            let ls = &mut i.lay[layer];
            ls.open = ls.open.saturating_sub(1);
            if ls.open == 0 && code == 0 {
                ls.fin_at = Some(Instant::now());
            }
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

    /// The adaptation state of `viewer` on `share`, `None` when it is not
    /// a viewer the relay feeds (Go `ViewerState`, for the status window).
    pub fn viewer_state(&self, share: u32, viewer: u32) -> Option<ViewerState> {
        let snap = self.snap();
        let f = snap
            .by_id
            .get(&share)?
            .fwd
            .iter()
            .find(|f| f.viewer == viewer)?
            .clone();
        let l = f.ladder.lock().unwrap();
        Some(ViewerState {
            layer: l.cur.map_or(-1, |c| c as i32),
            target: l.target as i32,
            max_temporal: f.ceil_t.load(Ordering::SeqCst) as i32,
            estimate: l.est.estimate(),
        })
    }

    /// Relays one c->s share audio body (datagram type 2, or a type-2 body
    /// off the 0x03 fallback stream) to its share's viewers. Checks, in
    /// order: the wire format, a live screen share, audio on, a body the
    /// size of an end-to-end encrypted frame, the audio bandwidth bucket.
    pub fn route_share_audio(&self, from: u32, body: &[u8]) -> Result<(), AudioError> {
        let st = self.st(Kind::Screen);
        Stats::bump(&st.audio);
        let r = self.share_audio(from, body);
        if r.is_err() {
            Stats::bump(&st.audio_dropped);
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
            let st = self.st(Kind::Screen);
            if deliver(sink.as_ref(), &out).is_ok() {
                Stats::bump(&st.audio_forwarded);
            } else {
                Stats::bump(&st.audio_send_errors);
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
    use std::sync::atomic::AtomicBool;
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
        /// The layer byte of each stream's header, in order.
        layers: Vec<u8>,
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
        first: bool,
    }

    impl AsyncWrite for W {
        fn poll_write(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            if !self.gate.open.load(Ordering::SeqCst) {
                self.gate.wakers.lock().unwrap().push(cx.waker().clone());
                self.log.lock().unwrap().blocked += 1;
                return Poll::Pending;
            }
            let mut log = self.log.lock().unwrap();
            log.writes.push(buf.len());
            if self.first {
                // Sender 1 (one varint byte), the share id, then the layer.
                log.layers.push(buf[5]);
            }
            drop(log);
            self.first = false;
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
                first: true,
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
        assert!(fwd.queued() > 0, "frames are queued");

        let t0 = Instant::now();
        stop(&r, &v);
        until("the reset", || !v.log.lock().unwrap().resets.is_empty()).await;
        assert!(
            t0.elapsed() < Duration::from_secs(1),
            "the stream is reset at once, not after the {WRITE_TIMEOUT:?} write timeout ({:?})",
            t0.elapsed()
        );
        assert_eq!(v.log.lock().unwrap().resets, vec![RESET_ENDED]);
        until("the queue to drop", || fwd.queued() == 0).await;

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
                0,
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
        assert_eq!(ceil_temporal(&live, cap(600_000), 0), 0);
        assert_eq!(ceil_temporal(&live, cap(1_000_000), 0), 1);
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

    // --- layers ---------------------------------------------------------------

    /// The keyframe wishes the relay sent the state owner.
    #[derive(Default)]
    struct Asks(Mutex<Vec<usize>>);

    impl Hooks for Asks {
        fn keyframe(&self, _: u32, layer: usize) {
            self.0.lock().unwrap().push(layer);
        }
        fn struck_out(&self, _: u32) {}
    }

    impl Asks {
        fn has(&self, layer: usize) -> bool {
            self.0.lock().unwrap().contains(&layer)
        }
    }

    /// A camera with two layers, 640x360 at 1.2 Mbit/s and 320x180 at 300
    /// kbit/s, one temporal layer each.
    fn input2(v: Option<(&Viewer, Cap)>) -> Input {
        let mut i = input(v, 1, 0, true);
        i.shares[0].layers = vec![
            LayerIn {
                width: 640,
                height: 360,
                temporal: 1,
                bitrate: 1_200_000,
            },
            LayerIn {
                width: 320,
                height: 180,
                temporal: 1,
                bitrate: 300_000,
            },
        ];
        i
    }

    fn send_l(r: &Relay, layer: usize, gop: u32, f: &Frame) {
        let s = r.snap();
        if let Some(e) = s.by_id.get(&7) {
            r.relay(&e.live, &e.fwd, layer, gop, f);
        }
    }

    fn relay2(v: &Viewer, cap: Cap) -> (Relay, Arc<Asks>, Arc<Forwarder>) {
        let r = Relay::new();
        let asks = Arc::new(Asks::default());
        r.set_hooks(asks.clone());
        r.publish(input2(Some((v, cap))));
        // The state owner calls publish under its lock, which its hooks
        // take: publish must not call them (the state asks for the first
        // keyframe itself).
        assert!(asks.0.lock().unwrap().is_empty());
        let fwd = r.snap().by_id[&7].fwd[0].clone();
        (r, asks, fwd)
    }

    fn short_side(max_short_side: u32) -> Cap {
        Cap {
            max_short_side,
            max_fps: 0,
            max_bitrate: 0,
        }
    }

    #[test]
    fn the_ladder_probes_up_after_a_calm_period_and_backs_off_when_a_probe_fails() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let _g = rt.enter();
        let r = Relay::new();
        r.publish(input2(None));
        let live = r.snap().by_id[&7].live.clone();
        let t0 = Instant::now();
        let s = Duration::from_secs;
        let both = bit(0) | bit(1);

        // It starts on the smallest layer.
        let mut l = Ladder::new(&live, Cap::default(), t0);
        assert_eq!((l.target, l.cur), (1, None));
        assert_eq!(
            l.up(t0 + s(60), both),
            None,
            "not before the first keyframe"
        );
        l.cur = Some(1);
        l.dropping = false;
        // Up after UP_STABLE without a step or switch.
        assert_eq!(l.up(t0 + s(4), both), None);
        assert_eq!(l.up(t0 + s(5), both), Some(0));
        assert_eq!(l.up(t0 + s(30), both), None, "one step at a time");
        // The probe fails before its keyframe came: the switch is cancelled
        // and the next probe waits twice as long (at most 2 * UP_STABLE).
        l.down(t0 + s(6));
        assert_eq!(l.target, 1);
        assert_eq!(l.up_wait, s(10));
        assert_eq!(l.up(t0 + s(15), both), None);
        assert_eq!(l.up(t0 + s(16), both), Some(0));
        // The switch is made, then fails soon after: down a layer, and the
        // wait doubles again.
        l.cur = Some(0);
        l.down(t0 + s(18));
        assert_eq!(l.target, 1);
        assert_eq!(l.up_wait, s(20));
        l.cur = Some(1);
        assert_eq!(l.up(t0 + s(37), both), None);
        assert_eq!(l.up(t0 + s(38), both), Some(0));
        // That one held for UP_RETRY_WINDOW: the wait is back to normal.
        l.cur = Some(0);
        assert_eq!(l.up(t0 + s(48), both), None, "already on the largest");
        assert_eq!(l.up_wait, UP_STABLE);

        // Not to a layer the sharer paused; not above the cap.
        let mut l = Ladder::new(&live, Cap::default(), t0);
        l.cur = Some(1);
        l.dropping = false;
        assert_eq!(l.up(t0 + s(10), bit(1)), None);
        let mut l = Ladder::new(&live, short_side(180), t0);
        l.cur = Some(1);
        l.dropping = false;
        assert_eq!(l.cap_layer, 1);
        assert_eq!(l.up(t0 + s(10), both), None);

        // A paused target moves to the largest layer that sends within the
        // cap, else the largest that sends.
        let mut l = Ladder::new(&live, Cap::default(), t0);
        assert_eq!(l.check_paused(bit(0)), Some(0));
        assert_eq!(l.check_paused(bit(0)), None);
        assert_eq!(l.check_paused(0), None, "nothing sends: nothing to go to");
        let mut l = Ladder::new(&live, short_side(180), t0);
        l.target = 0;
        assert_eq!(l.check_paused(bit(1)), Some(1));
        let mut l = Ladder::new(&live, short_side(180), t0);
        assert_eq!(
            l.check_paused(bit(0)),
            Some(0),
            "above the cap rather than nothing"
        );

        // The smallest layer is the floor.
        let mut l = Ladder::new(&live, Cap::default(), t0);
        l.cur = Some(1);
        l.down(t0 + s(1));
        assert_eq!((l.target, l.last_down), (1, None));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_viewer_starts_on_the_smallest_layer_and_steps_up_at_the_larger_ones_keyframe() {
        let v = viewer();
        v.gate.open();
        let (r, asks, fwd) = relay2(&v, Cap::default());
        assert_eq!(fwd.target(), 1);

        send_l(&r, 0, 1, &frame(true, 0, 500)); // not the target
        send_l(&r, 1, 1, &frame(true, 0, 100));
        send_l(&r, 1, 1, &frame(false, 0, 50));
        until("the smaller layer", || {
            v.log.lock().unwrap().writes.len() >= 2
        })
        .await;
        assert_eq!(fwd.layer(), Some(1));

        // Calm for UP_STABLE: the next frame probes the larger layer.
        {
            let mut l = fwd.ladder.lock().unwrap();
            l.calm -= UP_STABLE;
        }
        send_l(&r, 1, 1, &frame(false, 0, 50));
        assert_eq!(fwd.target(), 0);
        until("the larger layer's keyframe asked for", || asks.has(0)).await;
        // Until its keyframe the smaller layer goes on, its next GOP too.
        // (Each written before the next keyframe, which would otherwise
        // supersede it.)
        send_l(&r, 0, 1, &frame(false, 0, 500));
        send_l(&r, 1, 1, &frame(false, 0, 50));
        until("the frames so far", || {
            v.log.lock().unwrap().writes.len() >= 4
        })
        .await;
        send_l(&r, 1, 2, &frame(true, 0, 100));
        until("the next GOP", || v.log.lock().unwrap().writes.len() >= 5).await;
        send_l(&r, 0, 2, &frame(true, 0, 400));
        send_l(&r, 0, 2, &frame(false, 0, 300));
        send_l(&r, 1, 2, &frame(false, 0, 50)); // not any more
        until("the switch", || v.log.lock().unwrap().writes.len() >= 7).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        let log = v.log.lock().unwrap();
        assert_eq!(log.layers, vec![1, 1, 0]);
        assert_eq!(log.opened, 3);
        assert_eq!(log.writes.len(), 7, "{:?}", log.writes);
        assert_eq!(log.writes[6], encoded(300));
        assert!(log.resets.is_empty(), "{:?}", log.resets);
        assert_eq!(fwd.layer(), Some(0));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_overflow_drops_the_queue_and_the_blocked_write_at_once_and_steps_down() {
        let v = viewer();
        let (r, asks, fwd) = relay2(&v, Cap::default());
        fwd.ladder.lock().unwrap().target = 0;
        send_l(&r, 0, 1, &frame(true, 0, 1000));
        until("the blocked write", || v.log.lock().unwrap().blocked > 0).await;
        asks.0.lock().unwrap().clear();
        tokio::time::sleep(ASK_INTERVAL).await;

        let t0 = Instant::now();
        for _ in 0..5 {
            send_l(&r, 0, 1, &frame(false, 0, fwd.limit / 4));
        }
        until("the reset", || !v.log.lock().unwrap().resets.is_empty()).await;
        assert!(t0.elapsed() < Duration::from_secs(1), "{:?}", t0.elapsed());
        assert_eq!(v.log.lock().unwrap().resets, vec![RESET_CONGESTION]);
        assert_eq!(fwd.queued(), 0, "the queue is dropped at once");
        assert_eq!(fwd.target(), 1, "one layer down");
        assert!(asks.has(1), "the smaller layer's keyframe is asked for");

        // Nothing of the larger layer is written any more, not even its next
        // keyframe; the smaller one's keyframe starts the next stream.
        v.gate.open();
        send_l(&r, 0, 1, &frame(false, 0, 300));
        send_l(&r, 0, 2, &frame(true, 0, 300));
        send_l(&r, 1, 1, &frame(true, 0, 100));
        until("the smaller layer", || {
            !v.log.lock().unwrap().writes.is_empty()
        })
        .await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        let log = v.log.lock().unwrap();
        assert_eq!(log.layers, vec![1]);
        assert_eq!(log.writes.len(), 1, "{:?}", log.writes);
        assert_eq!(log.opened, 2);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_keyframe_that_finds_the_viewer_behind_supersedes_what_is_queued() {
        let r = Relay::new();
        let v = viewer();
        r.publish(input(Some((&v, Cap::default())), 1, 0, true));
        let fwd = r.snap().by_id[&7].fwd[0].clone();
        send(&r, 1, &frame(true, 0, 300));
        until("the blocked write", || v.log.lock().unwrap().blocked > 0).await;
        send(&r, 1, &frame(false, 0, 200));
        send(&r, 1, &frame(false, 0, 200));
        send(&r, 2, &frame(true, 0, 100));
        until("the reset", || !v.log.lock().unwrap().resets.is_empty()).await;
        assert_eq!(v.log.lock().unwrap().resets, vec![RESET_SUPERSEDED]);
        v.gate.open();
        send(&r, 2, &frame(false, 0, 150));
        until("the next GOP", || v.log.lock().unwrap().writes.len() >= 2).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        let log = v.log.lock().unwrap();
        assert_eq!(log.writes.len(), 2, "{:?}", log.writes);
        assert_eq!(log.writes[1], encoded(150));
        assert_eq!(log.opened, 2);
        assert_eq!(fwd.queued(), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_lower_cap_takes_the_viewer_down_at_the_allowed_layers_keyframe() {
        let v = viewer();
        v.gate.open();
        let (r, asks, fwd) = relay2(&v, Cap::default());
        fwd.ladder.lock().unwrap().target = 0;
        send_l(&r, 0, 1, &frame(true, 0, 400));
        until("the larger layer", || {
            !v.log.lock().unwrap().writes.is_empty()
        })
        .await;
        tokio::time::sleep(ASK_INTERVAL).await;

        r.publish(input2(Some((&v, short_side(180)))));
        assert_eq!(fwd.target(), 1);
        assert!(!asks.has(1), "not from publish");
        // The GOP under way goes on; the larger layer's next one does not.
        // The smaller layer's keyframe is asked for with the next frame.
        send_l(&r, 0, 1, &frame(false, 0, 300));
        assert!(asks.has(1));
        send_l(&r, 0, 2, &frame(true, 0, 400));
        // (Written before the switch, which would otherwise supersede it.)
        until("the rest of the GOP", || {
            v.log.lock().unwrap().writes.len() >= 2 && fwd.queue.lock().unwrap().writing.is_none()
        })
        .await;
        send_l(&r, 1, 1, &frame(true, 0, 100));
        until("the switch", || v.log.lock().unwrap().writes.len() >= 3).await;
        // A higher cap again is reached by up steps, not at once.
        r.publish(input2(Some((&v, Cap::default()))));
        assert_eq!(fwd.target(), 1);
        tokio::time::sleep(Duration::from_millis(50)).await;
        let log = v.log.lock().unwrap();
        assert_eq!(log.layers, vec![0, 1]);
        assert_eq!(log.writes.len(), 3, "{:?}", log.writes);
        assert_eq!(log.writes[1], encoded(300));
        assert!(log.resets.is_empty(), "{:?}", log.resets);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_viewer_leaves_a_layer_the_sharer_paused() {
        let v = viewer();
        v.gate.open();
        let (r, asks, fwd) = relay2(&v, Cap::default());
        // The sharer finished layer 1's last stream and opened no other.
        {
            let live = r.snap().by_id[&7].live.clone();
            let mut i = live.inner.lock().unwrap();
            i.lay[1].fin_at = Some(Instant::now() - FIN_PAUSED);
        }
        tokio::time::sleep(ASK_INTERVAL).await;
        send_l(&r, 0, 1, &frame(true, 0, 400));
        assert_eq!(fwd.target(), 0);
        until("the larger layer", || {
            !v.log.lock().unwrap().writes.is_empty()
        })
        .await;
        assert_eq!(v.log.lock().unwrap().layers, vec![0]);
        assert!(asks.has(0));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn simultaneous_viewers_each_get_their_own_streams() {
        // Two viewers of one share, one of them stalled: the other is not
        // held back, and an overflow of one does not touch the other.
        let r = Relay::new();
        let (a, b) = (viewer(), viewer());
        a.gate.open();
        let mut i = input(Some((&a, Cap::default())), 1, 0, true);
        i.shares[0].viewers.push(ViewerIn {
            cap: Cap::default(),
            session: 3,
            audio: None,
            out: Some(b.out.clone()),
        });
        r.publish(i);
        let limit = r.snap().by_id[&7].fwd[0].limit;
        send(&r, 1, &frame(true, 0, 100));
        for _ in 0..6 {
            send(&r, 1, &frame(false, 0, limit / 4));
            // a's task keeps up.
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        until("a's frames", || a.log.lock().unwrap().writes.len() >= 7).await;
        until("b's reset", || !b.log.lock().unwrap().resets.is_empty()).await;
        assert_eq!(b.log.lock().unwrap().resets, vec![RESET_CONGESTION]);
        assert!(a.log.lock().unwrap().resets.is_empty());
        b.gate.open();
        send(&r, 2, &frame(true, 0, 100));
        until("both on the next GOP", || {
            a.log.lock().unwrap().opened == 2 && b.log.lock().unwrap().writes.len() == 1
        })
        .await;
        // Counted per viewer and kind (the share is a camera).
        let st = r.stats(Kind::Camera).snapshot();
        assert_eq!(st.congested, 1);
        assert!(st.frames == 0 && st.forwarded > 0, "{st:?}");
        assert_eq!(r.stats(Kind::Screen).snapshot(), StatsSnapshot::default());
    }

    /// Go: adapt.go's estimator. Only writes inside a run of back-to-back
    /// writes, once the run has gone `skip`, count; samples of at least
    /// `SAMPLE_BYTES` are averaged half old, half new.
    #[test]
    fn the_estimate_counts_only_writes_behind_a_full_window() {
        let t0 = Instant::now();
        let ms = |n: u64| t0 + Duration::from_millis(n);
        let mut e = Estimator::default();
        // 4000 bytes every 16 ms: 2 Mbit/s.
        let clock = std::cell::Cell::new(0);
        let now = || ms(clock.get());
        let write = |e: &mut Estimator, n: usize, took: u64| {
            let at = clock.get();
            e.write(n, ms(at), ms(at + took), SAMPLE_SKIP, SAMPLE_BYTES);
            clock.set(at + took);
        };
        for _ in 0..7 {
            // The run's first 100 ms (the write that ends past them
            // included): not counted.
            write(&mut e, 4000, 16);
        }
        assert_eq!(e.estimate(), 0.0);
        for _ in 0..4 {
            write(&mut e, 4000, 16);
        }
        assert_eq!(e.estimate(), 0.0, "16000 bytes: under a sample");
        write(&mut e, 4000, 16);
        assert_eq!(e.estimate().round(), 2_000_000.0);
        assert!(e.fresh(now(), ESTIMATE_MAX_AGE));
        assert!(!e.fresh(now() + ESTIMATE_MAX_AGE, ESTIMATE_MAX_AGE));

        // Several packets taken at once: the window has room, the run
        // starts over; so it does after a break.
        write(&mut e, 4000, 0);
        for _ in 0..5 {
            write(&mut e, 4000, 1);
        }
        assert_eq!(
            e.estimate().round(),
            2_000_000.0,
            "not counted: the run restarted"
        );
        e.break_run();
        for _ in 0..6 {
            write(&mut e, 4000, 32); // 1 Mbit/s; the last two count
        }
        assert_eq!(e.estimate().round(), 2_000_000.0);
        for _ in 0..3 {
            write(&mut e, 4000, 32);
        }
        assert_eq!(e.estimate().round(), 1_500_000.0, "half old, half new");

        // A rising sample moves the estimate but does not make it fresh.
        let fresh_at = now();
        for _ in 0..5 {
            write(&mut e, 4000, 4); // 8 Mbit/s
        }
        assert_eq!(e.estimate().round(), 4_750_000.0);
        assert!(!e.fresh(fresh_at + ESTIMATE_MAX_AGE, ESTIMATE_MAX_AGE));
    }

    /// Go `up`: with a fresh estimate an up step needs `UP_HEADROOM` times
    /// the next layer's base bitrate; an old one is a probe.
    #[test]
    fn a_fresh_estimate_holds_an_up_step_back() {
        let r = Relay::new();
        r.publish(input2(None));
        let live = r.snap().by_id[&7].live.clone();
        let t0 = Instant::now();
        let both = bit(0) | bit(1);
        let calm = t0 + UP_STABLE;
        let mut l = Ladder::new(&live, Cap::default(), t0);
        (l.cur, l.dropping) = (Some(1), false);
        // 1.2 Mbit/s * 1.3 = 1.56 Mbit/s needed; 1 Mbit/s measured now.
        l.est = Estimator {
            est: 1_000_000.0,
            at: Some(calm),
            samples: 1,
            ..Estimator::default()
        };
        assert_eq!(l.up(calm, both), None);
        l.est.est = 1_600_000.0;
        assert_eq!(l.up(calm, both), Some(0));
        // An old estimate: a probe.
        let mut l = Ladder::new(&live, Cap::default(), t0);
        (l.cur, l.dropping) = (Some(1), false);
        l.est = Estimator {
            est: 1_000_000.0,
            at: Some(t0),
            samples: 1,
            ..Estimator::default()
        };
        assert_eq!(l.up(t0 + ESTIMATE_MAX_AGE, both), Some(0));
    }

    /// A viewer connection that takes `bps` bits a second.
    struct Paced {
        bps: f64,
        sleep: Option<Pin<Box<tokio::time::Sleep>>>,
    }

    impl AsyncWrite for Paced {
        fn poll_write(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            let bps = self.bps;
            let s = self.sleep.get_or_insert_with(|| {
                Box::pin(tokio::time::sleep(Duration::from_secs_f64(
                    buf.len() as f64 * 8.0 / bps,
                )))
            });
            match s.as_mut().poll(cx) {
                Poll::Ready(()) => {
                    self.sleep = None;
                    Poll::Ready(Ok(buf.len()))
                }
                Poll::Pending => Poll::Pending,
            }
        }
        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
        fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    impl UniWrite for Paced {
        fn reset(&mut self, _: u32) {}
    }

    struct PacedOut(f64);

    #[async_trait]
    impl Out for PacedOut {
        async fn open(&self, _: Kind) -> Result<BoxUniWrite, String> {
            Ok(Box::new(Paced {
                bps: self.0,
                sleep: None,
            }))
        }
    }

    /// Go: TestAdaptEstimateBehindACongestionWindow, in small: a viewer
    /// whose connection takes 2 Mbit/s, fed a backlog, is estimated at
    /// about that rate, and the status reads it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_backlogged_viewer_is_estimated_at_its_links_rate() {
        let r = Relay::new();
        let mut i = input(None, 1, 0, true);
        i.shares[0].viewers.push(ViewerIn {
            cap: Cap::default(),
            session: 2,
            audio: None,
            out: Some(Arc::new(PacedOut(2_000_000.0))),
        });
        r.publish(i);
        assert_eq!(r.viewer_state(7, 2).unwrap().estimate, 0.0);
        send(&r, 1, &frame(true, 0, 5000));
        for _ in 0..30 {
            send(&r, 1, &frame(false, 0, 5000));
        }
        until("an estimate", || {
            r.viewer_state(7, 2).unwrap().estimate > 0.0
        })
        .await;
        let est = r.viewer_state(7, 2).unwrap().estimate;
        assert!(
            (1_500_000.0..=2_500_000.0).contains(&est),
            "estimate {est} bit/s for a 2 Mbit/s link"
        );
    }
}
