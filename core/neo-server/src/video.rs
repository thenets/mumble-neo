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
//! Each viewer starts on the smallest client layer and adapts both spatial
//! and temporal layers. Queue age triggers early down steps. Overflows
//! and failed writes also reset the stream with 0x12. Up steps wait for
//! a calm period and use a bandwidth estimate when one is available.
//! A switch to a larger layer keeps the current stream flowing while the
//! larger keyframe is written on a separate stream. The viewer's cap and
//! the sharer's active layers constrain which rungs are available.
//!
//! Each viewer's task keeps Go's bandwidth estimate (`adapt.go`
//! `estimator`, [`Estimator`]): the bytes of the writes inside a run of
//! back-to-back writes, once the run has gone `SAMPLE_SKIP` (two round
//! trips when longer), over the time those writes took. The status window
//! reports it, and an up step waits while a fresh estimate (measured within
//! `ESTIMATE_MAX_AGE`) is short of `UP_HEADROOM` times the next rung's
//! bitrate (Go `up`); without a fresh one the step is a probe.
//!
//! With a [`Transcoding`] (`-video-transcode`) a share whose state owner
//! lists a transcoded layer gets Go's server-made rung under its client
//! layers (Go `video/transcode.go`; "the transcoded layer" below): a viewer
//! steps down to it from the smallest client layer, or starts on it when
//! its cap allows nothing larger, and a [`Transcoder`] (an ffmpeg child,
//! `crate::transcode`) fed that client layer makes its frames while it has
//! viewers.
//!
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use neo_wire::StreamKind;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{Notify, watch};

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
/// Most layers of a share the relay forwards: the client's, then the
/// transcoded one.
const ALL_LAYERS: usize = MAX_LAYERS + 1;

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
    /// The share's temporal layer count (1..=3; 1 for the transcoded
    /// layer).
    pub temporal: u32,
    /// The layer's declared bitrate, all temporal layers (bits/s; 0 when
    /// unknown); the transcoded layer's nominal one.
    pub bitrate: u32,
    /// The relay makes this layer itself (the last one listed, after the
    /// client layers). Without a [`Transcoding`] it is left out.
    pub transcoded: bool,
}

// --- the transcoded layer's interface (Go video/transcode.go) ---------------

/// The transcoded layer's frame rate (Go `TranscodeFPS`).
pub const TRANSCODE_FPS: u32 = 10;
/// The transcoder's bitrate is clamped to this range (Go
/// `TranscodeMinBitrate`, `TranscodeMaxBitrate`).
pub const TRANSCODE_MIN_BITRATE: u32 = 100_000;
pub const TRANSCODE_MAX_BITRATE: u32 = 400_000;
/// The part of the slowest viewer's estimate the transcoder may use: the
/// rest is room for its keyframes (Go `transcodeShare`).
const TRANSCODE_SHARE: f64 = 0.7;
/// A running transcoder more than this above what its slowest viewer can
/// take restarts lower (Go `transcodeOver`).
const TRANSCODE_OVER: f64 = 1.25;
/// A transcoder without viewers stops after this (Go `TranscodeLinger`).
pub const TRANSCODE_LINGER: Duration = Duration::from_secs(30);
/// The least time between two transcoder starts of a share, and how long a
/// viewer refused a transcoder waits before asking again (Go
/// `TranscodeRestartEvery`).
pub const TRANSCODE_RESTART_EVERY: Duration = Duration::from_secs(10);
/// `-video-transcode-max` and `-camera-transcode-max` default (Go
/// `DefaultMaxTranscoders`).
pub const DEFAULT_MAX_TRANSCODERS: usize = 4;

/// A layer's size for a transcoder (Go `vp9.Config`).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct VideoSize {
    pub width: u32,
    pub height: u32,
    pub temporal: u32,
}

/// One frame a transcoder made (Go `wire.VideoFrame`): `ts` in µs since its
/// keyframe.
#[derive(Clone, Debug, Default)]
pub struct TcFrame {
    pub key: bool,
    pub ts: u32,
    pub data: Vec<u8>,
}

/// Turns one client layer into the transcoded layer (Go `Transcoder`).
pub trait Transcoder: Send + Sync {
    /// One relayed source frame (`ts` µs since its GOP's keyframe). Never
    /// blocks: it drops when behind.
    fn push(&self, key: bool, ts: u32, data: &[u8]);
    /// Stops it; may block (ffmpeg's grace period). An error only if it had
    /// ended on its own before.
    fn close(&self) -> Result<(), String>;
}

/// Receives a transcoder's output frames, in order.
pub type Emit = Box<dyn Fn(TcFrame) + Send + Sync>;

/// Starts a transcoder from `src` (the source layer's size) to `out` at
/// `fps` and `bitrate` bits/s (Go `TranscoderFactory`). Called off the
/// relay's paths, on a thread that may block.
pub type TranscoderFactory = Arc<
    dyn Fn(VideoSize, VideoSize, u32, u32, Emit) -> Result<Arc<dyn Transcoder>, String>
        + Send
        + Sync,
>;

/// The relay's transcoded layer (Go `Options.Transcode`,
/// `MaxTranscoders`, `MaxCameraTranscoders` and the tuning it uses).
#[derive(Clone)]
pub struct Transcoding {
    pub factory: TranscoderFactory,
    /// Transcoders running at once in the relay, screen shares and cameras
    /// (`-video-transcode-max`, `-camera-transcode-max`).
    pub max_screen: usize,
    pub max_camera: usize,
    pub linger: Duration,
    pub restart_every: Duration,
    /// The relay's transcoder lines (Go logs them on the server's logger).
    pub log: crate::slog::Log,
}

impl Transcoding {
    /// Go's defaults for the rest; a cap of 0 is `DEFAULT_MAX_TRANSCODERS`.
    pub fn new(
        factory: TranscoderFactory,
        max_screen: usize,
        max_camera: usize,
        log: crate::slog::Log,
    ) -> Transcoding {
        let cap = |n: usize| if n == 0 { DEFAULT_MAX_TRANSCODERS } else { n };
        Transcoding {
            factory,
            max_screen: cap(max_screen),
            max_camera: cap(max_camera),
            linger: TRANSCODE_LINGER,
            restart_every: TRANSCODE_RESTART_EVERY,
            log,
        }
    }

    fn max(&self, kind: Kind) -> usize {
        match kind {
            Kind::Screen => self.max_screen,
            Kind::Camera => self.max_camera,
        }
    }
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

#[derive(Default)]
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
    /// Transcoder (re)starts, the frames they made that passed validation,
    /// those that did not; and the transcoders running now (each holds one
    /// of the kind's `Transcoding` slots, from its start to its close).
    pub transcode_starts: AtomicU64,
    pub transcode_frames: AtomicU64,
    pub transcode_invalid: AtomicU64,
    pub transcoders: AtomicUsize,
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
            transcode_starts: l(&self.transcode_starts),
            transcode_frames: l(&self.transcode_frames),
            transcode_invalid: l(&self.transcode_invalid),
            transcoders: self.transcoders.load(Ordering::SeqCst) as u32,
            audio: l(&self.audio),
            audio_forwarded: l(&self.audio_forwarded),
            audio_dropped: l(&self.audio_dropped),
            audio_send_errors: l(&self.audio_send_errors),
        }
    }
}

/// The cumulative counters of one kind of share (Go `video.Stats`).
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
    lay: [LayerState; ALL_LAYERS],
    strikes: Vec<Instant>,
    out: bool,
    /// Each viewer's last 0x14 gop, kept across forwarders.
    down_gop: HashMap<u32, u32>,
}

/// The relay's mutable state of one share, kept across snapshots.
struct Live {
    id: u32,
    kind: Kind,
    /// The client layers (`client_layers` of them), then the transcoded
    /// one at `tc_index` when the relay transcodes.
    layers: Vec<LayerIn>,
    client_layers: usize,
    tc_index: Option<usize>,
    /// The relay's transcoding (set when `tc_index` is), the share's
    /// transcoder, the relay's table (where its output goes) and the
    /// runtime its timers and blocking starts and stops run on.
    tc_conf: Option<Arc<Transcoding>>,
    tc: Mutex<TcState>,
    table: std::sync::Weak<RwLock<Arc<Snap>>>,
    rt: Option<tokio::runtime::Handle>,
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

    /// Asks the sharer for a keyframe of a client layer (none of the
    /// transcoded layer: its transcoder makes one every 2 s on its own).
    fn ask(&self, layer: usize) {
        if layer >= self.client_layers.min(MAX_LAYERS) {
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
        // The transcoded layer is the server's.
        if layer >= self.client_layers {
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
        at: Instant,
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

struct Down {
    w: BoxUniWrite,
    layer: usize,
    gop: u32,
}

struct Probe {
    layer: usize,
    gop: u32,
    at: Instant,
    cancel: watch::Sender<u32>,
    tail: VecDeque<Item>,
    bytes: usize,
}

/// All forwarders of one viewer share its connection.
#[derive(Default)]
struct Link {
    steps: Mutex<(Option<Instant>, Option<Instant>)>,
    bytes: AtomicUsize,
    limit: AtomicUsize,
}

impl Link {
    fn down(&self, now: Instant) {
        let mut steps = self.steps.lock().unwrap();
        steps.0 = steps.0.max(Some(now));
    }

    fn try_up(&self, now: Instant, calm: Instant, wait: Duration) -> bool {
        let mut steps = self.steps.lock().unwrap();
        if steps
            .0
            .is_some_and(|down| down > calm && now.duration_since(down) < wait)
            || steps
                .1
                .is_some_and(|up| now.duration_since(up) < Duration::from_secs(1))
        {
            return false;
        }
        steps.1 = Some(now);
        true
    }

    fn over(&self, extra: usize) -> bool {
        let limit = self.limit.load(Ordering::Relaxed);
        limit > 0 && self.bytes.load(Ordering::Relaxed) + extra > limit
    }
}

/// What one viewer has queued, shared by the relay and the viewer's task.
#[derive(Default)]
struct Queue {
    link: Arc<Link>,
    /// Bumped by each flush: items of an older epoch are dropped unwritten.
    epoch: u64,
    /// Bytes of queued frames the task has not taken yet.
    bytes: usize,
    writing: Option<(usize, Instant)>,
    key_writing: bool,
    items: VecDeque<Item>,
    probe: Option<Probe>,
    prepared: Option<Down>,
}

impl Queue {
    fn set_bytes(&mut self, bytes: usize) {
        if bytes >= self.bytes {
            self.link
                .bytes
                .fetch_add(bytes - self.bytes, Ordering::Relaxed);
        } else {
            self.link
                .bytes
                .fetch_sub(self.bytes - bytes, Ordering::Relaxed);
        }
        self.bytes = bytes;
    }

    fn delay(&self, now: Instant) -> Duration {
        let waiting = self.items.iter().find_map(|i| match i {
            Item::Frame { at, .. } => Some(*at),
            _ => None,
        });
        waiting
            .into_iter()
            .chain(self.writing.map(|(_, at)| at))
            .chain(self.probe.as_ref().map(|p| p.at))
            .min()
            .map_or(Duration::ZERO, |at| now.duration_since(at))
    }

    fn abort_probe(&mut self, code: u32) {
        if let Some(p) = self.probe.take() {
            self.set_bytes(self.bytes - p.bytes);
            p.cancel.send_replace(code);
        }
    }

    fn trim(&mut self, max: usize) {
        let mut dropped = 0;
        self.items.retain(|item| {
            if let Item::Frame {
                key: false,
                temporal,
                bytes,
                ..
            } = item
                && usize::from(*temporal) > max
            {
                dropped += bytes.len();
                return false;
            }
            true
        });
        self.set_bytes(self.bytes - dropped);
    }
}

impl Drop for Queue {
    fn drop(&mut self) {
        self.set_bytes(0);
    }
}

struct Forwarder {
    viewer: u32,
    sender: u32,
    out: Arc<dyn Out>,
    ready: Arc<Notify>,
    queue: Arc<Mutex<Queue>>,
    /// The epoch of the last flush and the code its task resets the stream
    /// it had open with; a write in progress is abandoned at once.
    flushed: Arc<watch::Sender<(u64, u32)>>,
    limit: usize,
    /// The highest temporal layer forwarded now. Read again
    /// as each queued frame is written, so a lower cap drops what is already
    /// queued above it.
    ceil_t: Arc<AtomicUsize>,
    /// Set when the viewer stopped watching (unwatch, a move, the share
    /// ended): the task resets its stream and drops its queue at once, even
    /// in the middle of a blocked write.
    cancel: watch::Sender<bool>,
    ladder: Arc<Mutex<Ladder>>,
}

/// Which spatial and temporal rungs the viewer targets and receives.
struct Ladder {
    link: Arc<Link>,
    cap: Cap,
    /// The layers, the client ones and the transcoded one (`tc`).
    layers: usize,
    client_layers: usize,
    tc: Option<usize>,
    /// The largest layer (lowest index) the cap allows.
    cap_layer: usize,
    /// The cap's temporal ceiling on each layer.
    want_t: [usize; ALL_LAYERS],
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
    /// Estimated bitrate by spatial and temporal rung (Go `need`).
    rates: [[f64; 3]; ALL_LAYERS],
    top_t: [usize; ALL_LAYERS],
    fps: u32,
    camera: bool,
    /// The viewer's bandwidth estimate, fed by its task's writes.
    est: Estimator,
    /// Counted among the transcoded layer's viewers (its target or layer
    /// is it); refused a transcoder, not to step down to it before
    /// `tc_retry` (Go `tcHeld`, `tcRetry`), after which it waits
    /// `restart_every`.
    tc_held: bool,
    tc_retry: Option<Instant>,
    restart_every: Duration,
    target_t: usize,
    max_t: usize,
    /// The viewer stopped watching.
    stopped: bool,
}

/// The calm period before an up step (Go `Tuning.UpStable`).
const UP_STABLE: Duration = Duration::from_secs(5);
const UP_QUEUE_DELAY: Duration = Duration::from_millis(150);
const DOWN_DELAY: Duration = Duration::from_millis(400);
const DOWN_HOLD: Duration = Duration::from_secs(1);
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
        let layers = live.layers.len().clamp(1, ALL_LAYERS);
        let client_layers = live.client_layers.clamp(1, layers);
        let mut l = Ladder {
            link: Arc::default(),
            cap,
            layers,
            client_layers,
            tc: live.tc_index.filter(|&t| t < layers),
            cap_layer: 0,
            want_t: [0; ALL_LAYERS],
            target: client_layers - 1,
            cur: None,
            in_gop: None,
            dropping: true,
            calm: now,
            last_up: None,
            last_down: None,
            up_wait: UP_STABLE,
            ask: 0,
            rates: [[0.0; 3]; ALL_LAYERS],
            top_t: [0; ALL_LAYERS],
            fps: live.framerate,
            camera: live.kind == Kind::Camera,
            est: Estimator::default(),
            tc_held: false,
            tc_retry: None,
            restart_every: live
                .tc_conf
                .as_ref()
                .map_or(TRANSCODE_RESTART_EVERY, |c| c.restart_every),
            target_t: 0,
            max_t: 0,
            stopped: false,
        };
        l.apply(live, cap);
        l.target = l.target.max(l.cap_layer);
        l.target_t = l.want_t[l.target];
        for (i, layer) in live.layers.iter().enumerate() {
            let n = layer.temporal.clamp(1, MAX_TEMPORAL_LAYERS) as usize;
            l.top_t[i] = n - 1;
            for (t, rate) in l.rates[i].iter_mut().enumerate().take(n) {
                *rate = f64::from(layer.bitrate) * temporal_share(n, t);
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

    /// The keyframe wish for `layer`: none for the transcoded layer (Go
    /// `keyBit`).
    fn key_bit(&self, layer: usize) -> u8 {
        if layer < self.client_layers {
            bit(layer)
        } else {
            0
        }
    }

    /// Whether there is a layer under `l` to step down to now: the
    /// transcoded one only when it was not refused lately (Go `below`).
    fn below(&self, l: usize, now: Instant) -> bool {
        l + 1 < self.layers && (Some(l + 1) != self.tc || self.tc_retry.is_none_or(|r| now >= r))
    }

    fn floor(&self, layer: usize, now: Instant) -> usize {
        if !self.camera || !self.below(layer, now) {
            return 0;
        }
        let ceil = self.want_t[layer];
        (0..ceil)
            .find(|&t| f64::from(self.fps) / f64::from(1u32 << (self.top_t[layer] - t)) >= 15.0)
            .unwrap_or(ceil)
    }

    fn fit(&self, layer: usize, estimate: f64, headroom: f64, cautious: bool) -> Option<usize> {
        if estimate <= 0.0 {
            return Some(if cautious { 0 } else { self.want_t[layer] });
        }
        (0..=self.want_t[layer])
            .rev()
            .find(|&t| self.rates[layer][t] * headroom <= estimate)
    }

    /// Records whether the viewer needs the transcoded layer now (its
    /// target or its layer is it); whether that changed (Go `holdTC`).
    fn hold_tc(&mut self) -> bool {
        let held = self
            .tc
            .is_some_and(|tc| !self.stopped && (self.target == tc || self.cur == Some(tc)));
        let changed = held != self.tc_held;
        self.tc_held = held;
        changed
    }

    /// The transcoder bitrate this viewer can take: `TRANSCODE_SHARE` of
    /// its estimate, at most its cap's `max_bitrate` (0: no opinion; Go
    /// `tcWant`).
    fn tc_want(&self) -> f64 {
        let mut w = self.est.estimate() * TRANSCODE_SHARE;
        let c = f64::from(self.cap.max_bitrate);
        if c > 0.0 && (w <= 0.0 || c < w) {
            w = c;
        }
        w
    }

    /// Moves a target the sharer paused (no frame for `PAUSED_AFTER` while
    /// another layer sends) to the largest layer that sends within the cap,
    /// else the largest that sends; the layer to ask a keyframe of (Go
    /// `checkPaused`; the transcoded layer is never paused).
    fn check_paused(&mut self, active: u8) -> Option<usize> {
        if active == 0 || self.target >= self.client_layers || active & bit(self.target) != 0 {
            return None;
        }
        for from in [self.cap_layer, 0] {
            if let Some(l) = (from..self.client_layers).find(|&l| active & bit(l) != 0) {
                self.target = l;
                self.target_t = self.fit(l, self.est.estimate(), 1.0, true).unwrap_or(0);
                return Some(l);
            }
        }
        None
    }

    /// Back out of an unmade up switch or step down the ladder. Queue-age
    /// steps wait for the previous step and any pending down switch.
    fn down(&mut self, now: Instant, forced: bool) -> bool {
        if !forced
            && (self
                .last_down
                .is_some_and(|t| now.duration_since(t) < DOWN_HOLD)
                || self.cur.is_some_and(|layer| self.target > layer))
        {
            return false;
        }
        let unmade = match self.cur {
            Some(c) if self.target < c => {
                self.target = c;
                self.target_t = self.max_t;
                true
            }
            Some(c) if self.target == c && self.max_t > self.floor(c, now) => {
                self.max_t -= 1;
                self.target_t = self.max_t;
                false
            }
            _ if self.cur != Some(self.target) && self.target_t > self.floor(self.target, now) => {
                self.target_t -= 1;
                false
            }
            _ if self.below(self.target, now) => {
                self.target += 1;
                self.target_t = self
                    .fit(self.target, self.est.estimate(), 1.0, true)
                    .unwrap_or(0);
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
        self.link.down(now);
        self.calm = now;
        true
    }

    /// Step up a temporal rung or target the next larger active layer
    /// after the link has been calm. Returns the target after a step.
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
        if now.duration_since(self.calm) < self.up_wait {
            return None;
        }
        let estimate = if self.est.fresh(now, ESTIMATE_MAX_AGE) {
            self.est.estimate()
        } else {
            0.0
        };
        if self.max_t < self.want_t[self.target] {
            let t = self.max_t + 1;
            if estimate > 0.0 && self.rates[self.target][t] * UP_HEADROOM > estimate {
                return None;
            }
            if !self.link.try_up(now, self.calm, self.up_wait) {
                return None;
            }
            self.max_t = t;
            self.target_t = t;
        } else {
            let next = self.target.checked_sub(1)?;
            if next < self.cap_layer || (next < self.client_layers && active & bit(next) == 0) {
                return None;
            }
            let t = self.fit(next, estimate, UP_HEADROOM, false)?;
            if t < self.floor(next, now) {
                return None;
            }
            if !self.link.try_up(now, self.calm, self.up_wait) {
                return None;
            }
            self.target = next;
            self.target_t = t;
        }
        self.last_up = Some(now);
        self.calm = now;
        Some(self.target)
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
    /// The viewer started or stopped needing the transcoded layer.
    tc_changed: bool,
}

/// What the transcoded layer's bookkeeping holds of one viewer: its ladder
/// (who it is, whether it needs the layer, what it can take) and its
/// temporal ceiling.
#[derive(Clone)]
struct Fw {
    ladder: Arc<Mutex<Ladder>>,
    ceil_t: Arc<AtomicUsize>,
}

impl Fw {
    fn same(&self, o: &Fw) -> bool {
        Arc::ptr_eq(&self.ladder, &o.ladder)
    }

    fn held(&self) -> bool {
        self.ladder.lock().unwrap().tc_held
    }

    fn want(&self) -> f64 {
        self.ladder.lock().unwrap().tc_want()
    }

    /// Takes the viewer off the transcoded layer it could not get (the
    /// relay's cap, or the transcoder did not start): it targets the
    /// smallest client layer at its lowest temporal layer and does not
    /// step down to the transcoded one for `restart_every`. Whether it
    /// still holds the layer (it is on it; Go `tcDenied`).
    fn denied(&self, now: Instant) -> bool {
        let mut l = self.ladder.lock().unwrap();
        let Some(tc) = l.tc else {
            return false;
        };
        l.tc_retry = Some(now + l.restart_every);
        if l.target == tc {
            l.target = tc - 1;
            l.target_t = 0;
            if l.cur == Some(l.target) {
                l.max_t = 0;
                self.ceil_t.store(0, Ordering::SeqCst);
            }
        }
        l.tc_held = l.cur == Some(tc) && !l.stopped;
        l.tc_held
    }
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
        link: Arc<Link>,
    ) -> Option<Arc<Forwarder>> {
        let rt = tokio::runtime::Handle::try_current().ok()?;
        let mut ladder = Ladder::new(live, cap, Instant::now());
        ladder.link = link.clone();
        let (cancel, cancelled) = watch::channel(false);
        let target = ladder.target;
        let (flushed, flushes) = watch::channel((0, 0));
        let mut queue = Queue::default();
        queue.link = link;
        let f = Arc::new(Forwarder {
            viewer,
            sender,
            out: out.clone(),
            ready: Arc::new(Notify::new()),
            queue: Arc::new(Mutex::new(queue)),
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
            ready: f.ready.clone(),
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
    /// once (queued frames above it are discarded); a target larger than the cap allows comes
    /// down to the layer the viewer is on when that one is allowed, else to
    /// the largest allowed layer, at its next keyframe (asked for with the
    /// next frame relayed: `publish` runs under the state owner's lock, so
    /// the hooks are not called from here). A higher cap is reached by up
    /// steps.
    ///
    /// Whether the viewer started or stopped needing the transcoded layer.
    fn set_cap(&self, live: &Live, cap: Cap) -> bool {
        let mut l = self.ladder.lock().unwrap();
        if l.cap == cap || l.stopped {
            return false;
        }
        let previous = l.want_t;
        l.apply(live, cap);
        if l.target < l.cap_layer {
            l.target = l.cur.filter(|&c| c >= l.cap_layer).unwrap_or(l.cap_layer);
            l.target_t = l.fit(l.target, l.est.estimate(), 1.0, false).unwrap_or(0);
            l.ask |= l.key_bit(l.target);
        }
        l.target_t = l.target_t.min(l.want_t[l.target]);
        let mut q = self.queue.lock().unwrap();
        if let Some(cur) = l.cur {
            l.max_t = l.max_t.min(l.want_t[cur]);
            self.ceil_t.store(l.max_t, Ordering::SeqCst);
            q.trim(l.max_t);
        }
        if q.probe
            .as_ref()
            .is_some_and(|p| p.layer != l.target || l.want_t[p.layer] < previous[p.layer])
        {
            q.abort_probe(RESET_SUPERSEDED);
            l.ask |= l.key_bit(l.target);
        }
        l.hold_tc()
    }

    fn fw(&self) -> Fw {
        Fw {
            ladder: self.ladder.clone(),
            ceil_t: self.ceil_t.clone(),
        }
    }

    fn flush(&self, q: &mut Queue, code: u32) {
        flush(&self.flushed, q, code);
        self.ready.notify_one();
    }

    /// Bytes queued and not taken by the task yet.
    #[cfg(test)]
    fn queued(&self) -> usize {
        self.queue.lock().unwrap().bytes
    }

    /// Stops the forwarder: its task resets the viewer's stream with 0x13
    /// and drops whatever is queued, without waiting for a blocked write;
    /// it stops counting as a viewer of the transcoded layer (whether it
    /// was one).
    fn stop(&self) -> bool {
        let _ = self.cancel.send(true);
        let mut l = self.ladder.lock().unwrap();
        l.stopped = true;
        self.queue.lock().unwrap().abort_probe(RESET_ENDED);
        l.hold_tc()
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
    #[allow(clippy::too_many_arguments)] // one frame's fields, as Go's forwarder.push takes them
    fn push(
        self: &Arc<Self>,
        live: &Arc<Live>,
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
        if l.stopped {
            return out;
        }
        let mut q = self.queue.lock().unwrap();
        out.asks |= std::mem::take(&mut l.ask);
        if let Some(t) = l.check_paused(active) {
            out.asks |= bit(t);
        }
        let probing = key
            && layer == l.target
            && l.cur.is_some_and(|c| layer < c)
            && l.in_gop.is_some()
            && !l.dropping;
        let queue_it = if probing {
            if !q.key_writing
                && q.prepared.is_none()
                && !q
                    .items
                    .iter()
                    .any(|i| matches!(i, Item::Frame { key: true, .. }))
                && q.bytes + bytes.len() <= self.limit
            {
                self.start_probe(live, &mut q, layer, gop, bytes.clone(), now);
                l.est.break_run();
            } else {
                out.asks |= l.key_bit(layer);
            }
            false
        } else if key {
            let accept =
                layer == l.target || (!l.dropping && l.cur == Some(layer) && l.target < layer);
            if accept {
                q.abort_probe(RESET_SUPERSEDED);
                if l.cur != Some(layer) {
                    if l.cur.is_some() {
                        l.calm = now; // a switch
                        out.switched = true;
                    }
                    l.cur = Some(layer);
                    l.max_t = l.target_t.min(l.want_t[layer]);
                }
                if l.target == layer {
                    l.target_t = l.max_t;
                }
                l.in_gop = Some(gop);
                l.dropping = false;
                // Every temporal layer may start at a keyframe.
                self.ceil_t.store(l.max_t, Ordering::SeqCst);
            }
            accept
        } else {
            !l.dropping
                && l.cur == Some(layer)
                && l.in_gop == Some(gop)
                && usize::from(temporal) <= self.ceil_t.load(Ordering::SeqCst)
        };
        let probe_tail = !key
            && usize::from(temporal) <= l.target_t
            && q.probe
                .as_ref()
                .is_some_and(|p| p.layer == layer && p.gop == gop);
        if queue_it || probe_tail {
            let n = bytes.len();
            if key && (q.bytes > 0 || q.writing.is_some_and(|(w, _)| w < layer)) {
                self.flush(&mut q, RESET_SUPERSEDED);
                out.superseded = true;
            }
            if q.bytes > 0 && (q.bytes + n > self.limit || q.link.over(n)) {
                self.flush(&mut q, RESET_CONGESTION);
                l.dropping = true;
                l.in_gop = None;
                out.stepped_down = l.down(now, true);
                self.ceil_t.store(l.max_t, Ordering::SeqCst);
                out.congested = true;
                out.asks |= l.key_bit(l.target);
                out.tc_changed = l.hold_tc();
                return out;
            }
            let bytes_queued = q.bytes + n;
            q.set_bytes(bytes_queued);
            let item = Item::Frame {
                layer,
                gop,
                key,
                temporal,
                bytes: bytes.clone(),
                at: now,
                epoch: q.epoch,
            };
            if probe_tail {
                let p = q.probe.as_mut().unwrap();
                p.tail.push_back(item);
                p.bytes += n;
            } else {
                q.items.push_back(item);
                self.ready.notify_one();
            }
        }
        let delay = q.delay(now);
        if delay > UP_QUEUE_DELAY {
            l.calm = now;
        }
        if delay > DOWN_DELAY && l.down(now, false) {
            out.stepped_down = true;
            if l.cur != Some(l.target) {
                out.asks |= l.key_bit(l.target);
            }
            q.trim(l.max_t);
        } else if delay <= DOWN_DELAY
            && let Some(t) = l.up(now, active)
        {
            if l.cur != Some(t) {
                out.asks |= l.key_bit(t);
            }
            out.stepped_up = true;
        }
        if q.probe.as_ref().is_some_and(|p| p.layer != l.target) {
            q.abort_probe(RESET_SUPERSEDED);
        }
        self.ceil_t.store(l.max_t, Ordering::SeqCst);
        out.tc_changed = l.hold_tc();
        out
    }

    /// The sharer's GOP stream of `layer` ended (FIN when `code` is 0): so
    /// does the viewer's, if it is the GOP forwarded now.
    fn end(&self, layer: usize, gop: u32, code: u32) {
        let mut l = self.ladder.lock().unwrap();
        let mut q = self.queue.lock().unwrap();
        let item = Item::End {
            layer,
            gop,
            code,
            epoch: q.epoch,
        };
        if let Some(p) = &mut q.probe
            && p.layer == layer
            && p.gop == gop
        {
            p.tail.push_back(item);
            return;
        }
        if l.cur != Some(layer) || l.in_gop != Some(gop) {
            return;
        }
        l.in_gop = None;
        q.items.push_back(item);
        self.ready.notify_one();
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
    q.abort_probe(code);
    if let Some(mut down) = q.prepared.take() {
        down.w.reset(code);
    }
    q.items.clear();
    q.epoch += 1;
    q.set_bytes(0);
    flushed.send_replace((q.epoch, code));
}

async fn put_video(w: &mut BoxUniWrite, bytes: &[u8]) -> bool {
    matches!(
        tokio::time::timeout(WRITE_TIMEOUT, async {
            w.write_all(bytes).await?;
            w.flush().await
        })
        .await,
        Ok(Ok(()))
    )
}

fn video_head(live: &Live, viewer: u32, sender: u32, layer: usize, bytes: &[u8]) -> Vec<u8> {
    let mut head = Vec::with_capacity(bytes.len() + 16);
    put_varint(&mut head, u64::from(sender));
    head.extend_from_slice(&live.id.to_be_bytes());
    head.push(layer as u8);
    head.extend_from_slice(&live.next_down_gop(viewer).to_be_bytes());
    head.extend_from_slice(bytes);
    head
}

async fn abort_code(cancel: &mut watch::Receiver<u32>) -> u32 {
    cancel
        .wait_for(|code| *code != 0)
        .await
        .map_or(RESET_ENDED, |code| *code)
}

impl Forwarder {
    fn probe_failed(&self, live: &Arc<Live>, layer: usize, gop: u32) {
        let mut l = self.ladder.lock().unwrap();
        let mut q = self.queue.lock().unwrap();
        if !q
            .probe
            .as_ref()
            .is_some_and(|p| p.layer == layer && p.gop == gop)
        {
            return;
        }
        q.abort_probe(RESET_CONGESTION);
        l.est.break_run();
        if l.down(Instant::now(), true) {
            Stats::bump(&live.stats.steps_down);
        }
        let changed = l.hold_tc();
        drop(q);
        drop(l);
        if changed {
            live.tc_update(&[self.fw()]);
        }
    }

    fn commit_probe(&self, mut down: Down, key_bytes: usize, live: &Arc<Live>) {
        let mut l = self.ladder.lock().unwrap();
        let mut q = self.queue.lock().unwrap();
        let wanted = q
            .probe
            .as_ref()
            .is_some_and(|p| p.layer == down.layer && p.gop == down.gop);
        if !wanted || l.stopped || live.closed() {
            down.w.reset(if l.stopped || live.closed() {
                RESET_ENDED
            } else {
                RESET_SUPERSEDED
            });
            return;
        }
        let mut p = q.probe.take().unwrap();
        // Retire the old stream only after the larger keyframe is written.
        self.flush(&mut q, 0);
        for item in &mut p.tail {
            match item {
                Item::Frame { epoch, .. } | Item::End { epoch, .. } => *epoch = q.epoch,
            }
        }
        l.calm = Instant::now();
        l.cur = Some(p.layer);
        l.in_gop = (!matches!(p.tail.back(), Some(Item::End { .. }))).then_some(p.gop);
        l.max_t = l.target_t;
        l.est.break_run();
        self.ceil_t.store(l.max_t, Ordering::SeqCst);
        q.set_bytes(p.bytes - key_bytes);
        q.items = p.tail;
        q.prepared = Some(down);
        Stats::bump(&live.stats.switches);
        let changed = l.hold_tc();
        drop(q);
        drop(l);
        if changed {
            live.tc_update(&[self.fw()]);
        }
    }

    fn start_probe(
        self: &Arc<Self>,
        live: &Arc<Live>,
        q: &mut Queue,
        layer: usize,
        gop: u32,
        bytes: Arc<Vec<u8>>,
        at: Instant,
    ) {
        q.abort_probe(RESET_SUPERSEDED);
        let (cancel, mut cancelled) = watch::channel(0);
        q.set_bytes(q.bytes + bytes.len());
        q.probe = Some(Probe {
            layer,
            gop,
            at,
            cancel,
            tail: VecDeque::new(),
            bytes: bytes.len(),
        });
        let (f, live, out) = (Arc::downgrade(self), live.clone(), self.out.clone());
        let (viewer, sender) = (self.viewer, self.sender);
        tokio::spawn(async move {
            let open = tokio::select! {
                biased;
                _ = abort_code(&mut cancelled) => return,
                open = tokio::time::timeout(WRITE_TIMEOUT, out.open(live.kind)) => open,
            };
            let mut down = match open {
                Ok(Ok(w)) => Down { w, layer, gop },
                _ => {
                    if let Some(f) = f.upgrade() {
                        f.probe_failed(&live, layer, gop);
                    }
                    return;
                }
            };
            let head = video_head(&live, viewer, sender, layer, &bytes);
            let success = tokio::select! {
                biased;
                code = abort_code(&mut cancelled) => {
                    down.w.reset(code);
                    return;
                }
                ok = put_video(&mut down.w, &head) => ok,
            };
            if let Some(f) = f.upgrade() {
                if success {
                    f.commit_probe(down, bytes.len(), &live);
                } else {
                    down.w.reset(RESET_CONGESTION);
                    f.probe_failed(&live, layer, gop);
                }
            } else {
                down.w.reset(RESET_ENDED);
            }
        });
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
    queue: Arc<Mutex<Queue>>,
    flushed: Arc<watch::Sender<(u64, u32)>>,
    flushes: watch::Receiver<(u64, u32)>,
    ladder: Arc<Mutex<Ladder>>,
    ceil_t: Arc<AtomicUsize>,
    cancelled: watch::Receiver<bool>,
    ready: Arc<Notify>,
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
    live: &Arc<Live>,
    fw: &Fw,
    queue: &Mutex<Queue>,
    flushed: &watch::Sender<(u64, u32)>,
    epoch: u64,
) {
    let (target, tc_changed) = {
        let mut l = fw.ladder.lock().unwrap();
        let mut q = queue.lock().unwrap();
        if q.epoch != epoch || l.stopped {
            return;
        }
        l.dropping = true;
        l.in_gop = None;
        l.est.break_run();
        flush(flushed, &mut q, RESET_CONGESTION);
        if l.down(Instant::now(), true) {
            Stats::bump(&live.stats.steps_down);
        }
        fw.ceil_t.store(l.max_t, Ordering::SeqCst);
        (l.target, l.hold_tc())
    };
    Stats::bump(&live.stats.congested);
    if tc_changed {
        live.tc_update(std::slice::from_ref(fw));
    }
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
        ready,
        out,
        viewer,
        sender,
    } = t;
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
        if *cancelled.borrow() || *ended.borrow() {
            break 'run;
        }
        let (prepared, item, newest, code) = {
            let mut q = queue.lock().unwrap();
            let prepared = q.prepared.take();
            let item = q.items.pop_front();
            if let Some(Item::Frame {
                layer,
                key,
                bytes,
                at,
                ..
            }) = &item
            {
                let remaining = q.bytes - bytes.len();
                q.set_bytes(remaining);
                q.writing = Some((*layer, *at));
                q.key_writing = *key;
            }
            let (epoch, code) = *flushes.borrow();
            (prepared, item, epoch, code)
        };
        if newest > seen {
            seen = newest;
            if let Some(mut d) = cur.take() {
                if code == 0 {
                    match step!(newest, d.w.shutdown()) {
                        Step::Done(_) => {}
                        Step::Gone => d.w.reset(RESET_ENDED),
                        Step::Flushed => d.w.reset(flushes.borrow().1.max(RESET_SUPERSEDED)),
                    }
                } else {
                    d.w.reset(code);
                }
            }
        }
        if let Some(down) = prepared {
            cur = Some(down);
        }
        let Some(item) = item else {
            // Waiting for the next frame: the link may drain meanwhile.
            ladder.lock().unwrap().est.break_run();
            if or_gone!(ready.notified()).is_none() {
                break 'run;
            }
            continue;
        };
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
                            Step::Flushed => d.w.reset(flushes.borrow().1.max(RESET_SUPERSEDED)),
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
                                    d.w.reset(flushes.borrow().1.max(RESET_SUPERSEDED));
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
                        let head = video_head(&live, viewer, sender, layer, &bytes);
                        let start = Instant::now();
                        match step!(epoch, put_video(&mut w, &head)) {
                            Step::Gone => {
                                w.reset(RESET_ENDED);
                                Outcome::Gone
                            }
                            Step::Flushed => {
                                w.reset(flushes.borrow().1.max(RESET_SUPERSEDED));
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
                        match step!(epoch, put_video(&mut d.w, &bytes)) {
                            Step::Gone => Outcome::Gone,
                            Step::Done(true) => {
                                wrote = Some((bytes.len(), start));
                                Outcome::Ok
                            }
                            Step::Flushed => {
                                if let Some(mut d) = cur.take() {
                                    d.w.reset(flushes.borrow().1.max(RESET_SUPERSEDED));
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
                let probing = {
                    let mut q = queue.lock().unwrap();
                    q.writing = None;
                    q.key_writing = false;
                    q.probe.is_some()
                };
                {
                    // A frame not written ends the run of back-to-back
                    // writes.
                    let end = Instant::now();
                    let skip = SAMPLE_SKIP.max(2 * out.rtt());
                    let mut l = ladder.lock().unwrap();
                    match wrote {
                        Some((n, start)) if !probing && newest == flushes.borrow().0 => {
                            l.est.write(n, start, end, skip, SAMPLE_BYTES)
                        }
                        _ => l.est.break_run(),
                    }
                }
                match outcome {
                    Outcome::Ok => {}
                    Outcome::Gone => break 'run,
                    Outcome::Flushed => {}
                    Outcome::Lost => {
                        let fw = Fw {
                            ladder: ladder.clone(),
                            ceil_t: ceil_t.clone(),
                        };
                        lost(&live, &fw, &queue, &flushed, epoch)
                    }
                }
            }
        }
    }
    if let Some(mut d) = cur.take() {
        d.w.reset(RESET_ENDED);
    }
    // Nothing queued is written any more.
    let mut q = queue.lock().unwrap();
    flush(&flushed, &mut q, RESET_ENDED);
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
    links: HashMap<u32, Arc<Link>>,
}

#[derive(Default)]
pub struct Relay {
    /// The table (shared with each share's transcoder output).
    snap: Arc<RwLock<Arc<Snap>>>,
    lives: Mutex<HashMap<u32, Arc<Live>>>,
    hooks: Arc<HookCell>,
    /// The counters, screen shares then cameras.
    stats: [Arc<Stats>; 2],
    /// The transcoded layer, when the server has one.
    tc: Option<Arc<Transcoding>>,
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

/// Fans one frame of a layer's GOP (validated, or the transcoder's) out to
/// the viewers and, when the layer is the transcoder's source, to the
/// transcoder (Go `share.relay`).
fn relay_frame(live: &Arc<Live>, fwd: &[Arc<Forwarder>], layer: usize, gop: u32, f: &Frame) {
    let bytes = Arc::new(encode_frame(f));
    let mut asks = 0u8;
    let mut changed = Vec::new();
    let now = Instant::now();
    let (feed, restart) = {
        let mut i = live.inner.lock().unwrap();
        i.lay[layer].last_frame = Some(now);
        let active = (0..live.client_layers.min(MAX_LAYERS))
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
            let p = w.push(live, layer, gop, f.key, f.temporal, &bytes, active);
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
            if p.tc_changed {
                changed.push(w.fw());
            }
        }
        live.tc_feed(layer, f.key, now)
    };
    live.stats
        .forwarded
        .fetch_add(fwd.len() as u64, Ordering::Relaxed);
    // Outside the lock (Go too): a transcoder may emit from its push.
    if let Some(t) = feed {
        t.push(f.key, u32::from_be_bytes(f.ts), &f.data);
    }
    if restart {
        live.tc_restart();
    }
    if !changed.is_empty() {
        live.tc_update(&changed);
    }
    for l in (0..MAX_LAYERS).filter(|&l| asks & bit(l) != 0) {
        live.ask(l);
    }
}

// --- the transcoded layer (Go video/transcode.go) ---------------------------
//
// Its source is the smallest client layer. A share's transcoder starts when
// a viewer targets the layer (and a keyframe of the source layer is asked
// for, the transcoder being fed from the next source keyframe on); it is fed
// every relayed source frame; it stops `linger` after its last viewer left;
// it is restarted at a new bitrate (`TRANSCODE_SHARE` of the slowest
// viewer's estimate, at most its cap, clamped to `TRANSCODE_MIN_BITRATE`..
// `TRANSCODE_MAX_BITRATE`) when that changed by more than half, or the
// running one is `TRANSCODE_OVER` above it, at most every `restart_every`.
// Its output is validated (`vp9::Gop` against the layer's size, one
// temporal layer) before it is relayed as the layer's GOPs, a new GOP per
// keyframe; an invalid frame drops the output until the next keyframe. At
// most `Transcoding::max_*` run at once in the relay; a viewer refused one
// stays on the smallest client layer at the lowest temporal layer.
//
// Starts and stops (ffmpeg's start, its grace period and reaping) run on a
// blocking thread of the runtime, never under the state owner's lock or on
// the relay's paths; the linger is a timer task.

/// A share's transcoder (Go `tcState`), under `Live::tc`.
#[derive(Default)]
struct TcState {
    t: Option<Arc<dyn Transcoder>>,
    /// Identifies the running (or starting) transcoder: emits of an older
    /// one are ignored.
    seq: u64,
    starting: bool,
    /// Holds one of the relay's transcoder slots of the kind.
    slot: bool,
    bitrate: u32,
    started: Option<Instant>,
    viewers: Vec<Fw>,
    /// The armed stop of a transcoder without viewers, and its number (a
    /// stop that fired after another was armed does nothing).
    linger: Option<tokio::task::AbortHandle>,
    linger_gen: u64,
    /// A source keyframe was fed since the start.
    src_live: bool,
    /// Output validation and the layer's GOP numbering.
    gop: Option<Gop>,
    out_gop: u32,
    out_ok: bool,
}

/// A transcoder taken off a share, to close outside its lock (Go
/// `tcHandle`).
#[derive(Default)]
struct TcHandle {
    t: Option<Arc<dyn Transcoder>>,
    slot: bool,
}

impl Live {
    fn conf(&self) -> &Transcoding {
        self.tc_conf
            .as_deref()
            .expect("the transcoded layer has a transcoding")
    }

    /// The transcoder's source layer: the smallest client layer.
    fn tc_source(&self) -> usize {
        self.client_layers - 1
    }

    fn out_size(&self, layer: usize, temporal: u32) -> VideoSize {
        let l = self.layers[layer];
        VideoSize {
            width: l.width,
            height: l.height,
            temporal,
        }
    }

    /// The bitrate for the transcoder now: what its slowest viewer takes,
    /// else the layer's nominal one, clamped. Callers hold `tc`.
    fn tc_bitrate(&self, tc: &TcState) -> u32 {
        let mut slowest = 0.0f64;
        for f in &tc.viewers {
            let w = f.want();
            if w > 0.0 && (slowest == 0.0 || w < slowest) {
                slowest = w;
            }
        }
        let mut b = self
            .tc_index
            .map_or(0.0, |i| f64::from(self.layers[i].bitrate));
        if slowest > 0.0 {
            b = slowest;
        }
        b.clamp(
            f64::from(TRANSCODE_MIN_BITRATE),
            f64::from(TRANSCODE_MAX_BITRATE),
        ) as u32
    }

    /// Brings the transcoded layer's viewers up to date with `changed` and
    /// starts the transcoder when it gained its first viewer (or arms its
    /// stop when it lost the last; Go `tcUpdate`). Never blocks.
    fn tc_update(self: &Arc<Self>, changed: &[Fw]) {
        if self.tc_index.is_none() {
            return;
        }
        let now = Instant::now();
        let mut tc = self.tc.lock().unwrap();
        if self.closed() {
            return;
        }
        for f in changed {
            let i = tc.viewers.iter().position(|v| v.same(f));
            match (f.held(), i) {
                (true, None) => tc.viewers.push(f.clone()),
                (false, Some(i)) => {
                    tc.viewers.swap_remove(i);
                }
                _ => {}
            }
        }
        let mut start = None;
        if !tc.viewers.is_empty() {
            if let Some(h) = tc.linger.take() {
                h.abort();
            }
            if tc.t.is_none() && !tc.starting {
                if !tc.slot {
                    let n = self.stats.transcoders.fetch_add(1, Ordering::SeqCst) + 1;
                    if n > self.conf().max(self.kind) {
                        self.stats.transcoders.fetch_sub(1, Ordering::SeqCst);
                        Live::tc_deny_all(&mut tc, now);
                    } else {
                        tc.slot = true;
                    }
                }
                if tc.slot && !tc.viewers.is_empty() {
                    tc.starting = true;
                    start = Some(self.tc_bitrate(&tc));
                }
            }
        }
        self.tc_arm_linger(&mut tc);
        drop(tc);
        if let Some(b) = start {
            self.blocking(move |me| {
                me.tc_start(b);
                me.ask(me.tc_source());
            });
        }
    }

    /// Refuses the transcoded layer to its viewers. Callers hold `tc`.
    fn tc_deny_all(tc: &mut TcState, now: Instant) {
        tc.viewers.retain(|f| f.denied(now));
    }

    /// Arms the stop of a transcoder without viewers. Callers hold `tc`.
    fn tc_arm_linger(self: &Arc<Self>, tc: &mut TcState) {
        if !tc.viewers.is_empty()
            || (tc.t.is_none() && !tc.starting)
            || tc.linger.is_some()
            || self.closed()
        {
            return;
        }
        let Some(rt) = &self.rt else { return };
        tc.linger_gen += 1;
        let (me, n, d) = (Arc::downgrade(self), tc.linger_gen, self.conf().linger);
        tc.linger = Some(
            rt.spawn(async move {
                tokio::time::sleep(d).await;
                if let Some(me) = me.upgrade() {
                    me.tc_linger_done(n);
                }
            })
            .abort_handle(),
        );
    }

    /// Stops the transcoder if it still has no viewers.
    fn tc_linger_done(self: &Arc<Self>, n: u64) {
        let mut tc = self.tc.lock().unwrap();
        if tc.linger_gen != n {
            return;
        }
        tc.linger = None;
        if !tc.viewers.is_empty() || self.closed() {
            return;
        }
        if tc.starting {
            self.tc_arm_linger(&mut tc); // try again once it is up
            return;
        }
        let h = self.tc_take(&mut tc);
        drop(tc);
        self.tc_close_async(h);
    }

    /// Takes the transcoder off the share (its emits are ignored from now
    /// on). A starting one keeps its slot: its start releases it. Callers
    /// hold `tc`.
    fn tc_take(&self, tc: &mut TcState) -> TcHandle {
        let t = tc.t.take();
        tc.seq += 1;
        if let Some(h) = tc.linger.take() {
            h.abort();
        }
        let slot = !tc.starting && tc.slot;
        if slot {
            tc.slot = false;
        }
        TcHandle { t, slot }
    }

    /// Closes a transcoder taken off the share (blocks: ffmpeg's grace
    /// period) and gives back its slot.
    fn tc_close(&self, h: TcHandle) {
        if let Some(t) = h.t
            && let Err(e) = t.close()
        {
            self.tc_log(&format!(
                "{}video: transcoder close share={} err={e:?}",
                crate::slog::DEBUG,
                self.id
            ));
        }
        if h.slot {
            self.stats.transcoders.fetch_sub(1, Ordering::SeqCst);
        }
    }

    fn tc_close_async(self: &Arc<Self>, h: TcHandle) {
        if h.t.is_none() {
            self.tc_close(h);
            return;
        }
        self.blocking(move |me| me.tc_close(h));
    }

    /// Runs `f` on a thread that may block: the runtime's blocking pool,
    /// or a thread of its own without a runtime.
    fn blocking(self: &Arc<Self>, f: impl FnOnce(&Arc<Live>) + Send + 'static) {
        let me = self.clone();
        match &self.rt {
            Some(rt) => {
                rt.spawn_blocking(move || f(&me));
            }
            None => {
                std::thread::spawn(move || f(&me));
            }
        }
    }

    fn tc_log(&self, line: &str) {
        if let Some(c) = &self.tc_conf {
            (c.log)(line);
        }
    }

    /// Starts the share's transcoder at `bitrate` (`starting` and `slot`
    /// are set; Go `tcStart`). Blocks: it runs on a thread of its own.
    fn tc_start(self: &Arc<Self>, bitrate: u32) {
        let Some(tci) = self.tc_index else { return };
        let (src, out) = (
            self.out_size(self.tc_source(), self.layers[self.tc_source()].temporal),
            self.out_size(tci, 1),
        );
        let seq = {
            let mut tc = self.tc.lock().unwrap();
            tc.seq += 1;
            tc.seq
        };
        let me = Arc::downgrade(self);
        let emit: Emit = Box::new(move |f| {
            if let Some(me) = me.upgrade() {
                me.tc_emit(seq, f);
            }
        });
        let r = (self.conf().factory)(src, out, TRANSCODE_FPS, bitrate, emit);
        let now = Instant::now();
        let mut tc = self.tc.lock().unwrap();
        tc.starting = false;
        match r {
            Ok(t) if !self.closed() && tc.seq == seq => {
                tc.t = Some(t);
                (tc.bitrate, tc.started) = (bitrate, Some(now));
                (tc.src_live, tc.out_ok) = (false, false);
                Stats::bump(&self.stats.transcode_starts);
                self.tc_arm_linger(&mut tc);
                drop(tc);
                self.tc_log(&format!(
                    "{}video: transcoder started share={} bitrate={bitrate} src={}x{} out={}x{}",
                    crate::slog::DEBUG,
                    self.id,
                    src.width,
                    src.height,
                    out.width,
                    out.height
                ));
            }
            r => {
                let mut h = TcHandle {
                    t: r.as_ref().ok().cloned(),
                    slot: false,
                };
                if tc.t.is_none() && tc.slot {
                    (h.slot, tc.slot) = (true, false);
                }
                if r.is_err() {
                    Live::tc_deny_all(&mut tc, now);
                }
                drop(tc);
                if let Err(e) = &r {
                    self.tc_log(&format!(
                        "{}video: transcoder did not start share={} err={e:?}",
                        crate::slog::WARN,
                        self.id
                    ));
                }
                self.tc_close(h);
            }
        }
    }

    /// The transcoder to push a relayed frame of `layer` to (`None` when it
    /// is not the source or no transcoder runs), and whether the transcoder
    /// should restart at a new bitrate (Go `tcFeed`).
    fn tc_feed(
        &self,
        layer: usize,
        key: bool,
        now: Instant,
    ) -> (Option<Arc<dyn Transcoder>>, bool) {
        if self.tc_index.is_none() || layer != self.tc_source() {
            return (None, false);
        }
        let mut tc = self.tc.lock().unwrap();
        let Some(t) = tc.t.clone() else {
            return (None, false);
        };
        if key {
            tc.src_live = true;
        }
        let feed = tc.src_live.then_some(t);
        let mut restart = false;
        if tc
            .started
            .is_some_and(|s| now.duration_since(s) >= self.conf().restart_every)
        {
            // Down as soon as it runs above what its slowest viewer can take
            // (it started on an older, higher estimate: at its viewer's link
            // it stalls them); otherwise only for a change of more than
            // half, as a restart costs a keyframe.
            let (want, cur) = (f64::from(self.tc_bitrate(&tc)), f64::from(tc.bitrate));
            restart = 2.0 * (want - cur).abs() > cur || cur > TRANSCODE_OVER * want;
        }
        (feed, restart)
    }

    /// Restarts the transcoder at the current bitrate (keeping its slot)
    /// and asks for a source keyframe (Go `tcRestart`), on a thread of its
    /// own.
    fn tc_restart(self: &Arc<Self>) {
        let (old, bitrate) = {
            let mut tc = self.tc.lock().unwrap();
            if tc.t.is_none() || tc.starting || self.closed() {
                return;
            }
            tc.starting = true;
            (tc.t.take(), self.tc_bitrate(&tc))
        };
        self.blocking(move |me| {
            if let Some(t) = old
                && let Err(e) = t.close()
            {
                me.tc_log(&format!(
                    "{}video: transcoder close share={} err={e:?}",
                    crate::slog::DEBUG,
                    me.id
                ));
            }
            me.tc_start(bitrate);
            me.ask(me.tc_source());
        });
    }

    /// Validates one output frame of transcoder `seq` and relays it as the
    /// transcoded layer (Go `tcEmit`).
    fn tc_emit(self: &Arc<Self>, seq: u64, f: TcFrame) {
        let Some(tci) = self.tc_index else { return };
        let gop = {
            let mut tc = self.tc.lock().unwrap();
            if self.closed() || seq != tc.seq {
                return;
            }
            if f.key {
                let out = self.layers[tci];
                tc.gop = Some(Gop::new(out.width, out.height, 1));
                tc.out_gop = tc.out_gop.wrapping_add(1);
                tc.out_ok = true;
            }
            if !tc.out_ok {
                return;
            }
            let ok = tc
                .gop
                .as_mut()
                .is_some_and(|g| g.check(&f.data, f.key, 0).is_ok());
            if !ok {
                tc.out_ok = false;
                drop(tc);
                Stats::bump(&self.stats.transcode_invalid);
                self.tc_log(&format!(
                    "{}video: invalid transcoder output share={} bytes={}",
                    crate::slog::WARN,
                    self.id,
                    f.data.len()
                ));
                return;
            }
            tc.out_gop
        };
        Stats::bump(&self.stats.transcode_frames);
        let Some(table) = self.table.upgrade() else {
            return;
        };
        let snap = table.read().unwrap().clone();
        let Some(e) = snap
            .by_id
            .get(&self.id)
            .filter(|e| Arc::ptr_eq(&e.live, self))
        else {
            return;
        };
        let frame = Frame {
            key: f.key,
            temporal: 0,
            ts: f.ts.to_be_bytes(),
            data: f.data,
        };
        relay_frame(self, &e.fwd, tci, gop, &frame);
    }
}

impl Relay {
    pub fn new() -> Relay {
        Relay::default()
    }

    /// A relay whose shares get a transcoded layer (Go `Options.Transcode`).
    pub fn with_transcoding(t: Transcoding) -> Relay {
        Relay {
            tc: Some(Arc::new(t)),
            ..Relay::default()
        }
    }

    /// Whether shares get a transcoded layer (Go `Relay.Transcoding`): the
    /// state owner lists one only then.
    pub fn transcoding(&self) -> bool {
        self.tc.is_some()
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
    /// that stays are kept; the streams of one that went are stopped, and
    /// so is its transcoder (on a thread of its own: `publish` never
    /// blocks).
    pub fn publish(&self, input: Input) {
        for (live, h) in self.publish_inner(input) {
            live.tc_close_async(h);
        }
    }

    /// Ends every share and, before it returns, every transcoder: none of
    /// the ffmpeg children outlives the server (`Manager::shutdown`).
    /// Transcoders still starting are closed by their own start, which this
    /// waits for (a few seconds at most).
    pub fn shutdown(&self) {
        let closing = self.publish_inner(Input::default());
        std::thread::scope(|s| {
            for (live, h) in closing {
                s.spawn(move || live.tc_close(h));
            }
        });
        let start = Instant::now();
        while self
            .stats
            .iter()
            .any(|st| st.transcoders.load(Ordering::SeqCst) > 0)
            && start.elapsed() < Duration::from_secs(5)
        {
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// `publish`, handing back the transcoders of the shares that ended,
    /// to close.
    fn publish_inner(&self, input: Input) -> Vec<(Arc<Live>, TcHandle)> {
        let old = self.snap();
        let mut lives = self.lives.lock().unwrap();
        let mut next = Snap::default();
        let mut link_limits = HashMap::<u32, usize>::new();
        // Viewers whose need of the transcoded layer changed.
        let mut changed: Vec<(Arc<Live>, Fw)> = Vec::new();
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
                    // The client layers, then the transcoded one; a
                    // transcoded layer without a transcoder is left out
                    // (Go `newShare`).
                    let (mut layers, mut client_layers, mut tc_index) = (Vec::new(), 0, None);
                    for l in &s.layers {
                        if l.transcoded {
                            if self.tc.is_some() && client_layers > 0 {
                                tc_index = Some(layers.len());
                                layers.push(LayerIn { temporal: 1, ..*l });
                            }
                            break;
                        }
                        if client_layers < MAX_LAYERS {
                            layers.push(*l);
                            client_layers += 1;
                        }
                    }
                    Arc::new(Live {
                        id: s.id,
                        kind: s.kind,
                        layers,
                        client_layers,
                        tc_conf: tc_index.and(self.tc.clone()),
                        tc_index,
                        tc: Mutex::new(TcState::default()),
                        table: Arc::downgrade(&self.snap),
                        rt: tokio::runtime::Handle::try_current().ok(),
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
                            }; ALL_LAYERS],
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
                let bound = link_limits.entry(v.session).or_default();
                *bound = (*bound).max(2 * limit);
                let link = next
                    .links
                    .entry(v.session)
                    .or_insert_with(|| old.links.get(&v.session).cloned().unwrap_or_default());
                let kept = before.and_then(|e| e.fwd.iter().find(|f| f.viewer == v.session));
                match kept {
                    Some(f) => {
                        if f.set_cap(&live, v.cap) {
                            changed.push((live.clone(), f.fw()));
                        }
                        fwd.push(f.clone());
                    }
                    None => {
                        if let Some(f) = Forwarder::spawn(
                            &live,
                            v.session,
                            out,
                            s.sender,
                            limit,
                            v.cap,
                            link.clone(),
                        ) {
                            // A cap that only the transcoded layer meets:
                            // its transcoder starts now, not at the first
                            // relayed frame.
                            if f.ladder.lock().unwrap().hold_tc() {
                                changed.push((live.clone(), f.fw()));
                            }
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
        for (viewer, limit) in link_limits {
            next.links[&viewer].limit.store(limit, Ordering::Relaxed);
        }
        let mut ended = Vec::new();
        lives.retain(|id, live| {
            if next.by_id.contains_key(id) {
                true
            } else {
                let _ = live.stop.send(true);
                ended.push(live.clone());
                false
            }
        });
        drop(lives);
        // Viewers that stopped watching (unwatch, a move, a share that
        // ended): their streams end now, not when their queue drains.
        let gone: Vec<(Arc<Live>, Arc<Forwarder>)> = old
            .by_id
            .iter()
            .flat_map(|(id, e)| {
                let kept = next.by_id.get(id);
                e.fwd
                    .iter()
                    .filter(move |f| !kept.is_some_and(|k| k.fwd.iter().any(|n| Arc::ptr_eq(n, f))))
                    .map(|f| (e.live.clone(), f.clone()))
            })
            .collect();
        *self.snap.write().unwrap() = Arc::new(next);
        for (live, f) in gone {
            if f.stop() {
                changed.push((live, f.fw()));
            }
        }
        // The transcoded layer's viewers (Go `share.apply` after `setCap`
        // and `stop`): a start or a linger runs on its own.
        for (live, fw) in changed {
            live.tc_update(std::slice::from_ref(&fw));
        }
        // Shares that ended: their streams stop, and so does their
        // transcoder (Go `share.close`).
        ended
            .into_iter()
            .map(|live| {
                let h = live.tc_take(&mut live.tc.lock().unwrap());
                (live, h)
            })
            .collect()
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
    fn relay(&self, live: &Arc<Live>, fwd: &[Arc<Forwarder>], layer: usize, gop: u32, f: &Frame) {
        relay_frame(live, fwd, layer, gop, f);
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

/// Test support shared with the state's tests: a viewer link of a set rate,
/// and a way to relay frames without a sharer's up stream.
#[cfg(test)]
pub(crate) mod paced {
    use super::*;
    use std::pin::Pin;
    use std::task::{Context, Poll};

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

    /// A viewer's video output whose streams take `.0` bits a second.
    pub(crate) struct PacedOut(pub(crate) f64);

    #[async_trait]
    impl Out for PacedOut {
        async fn open(&self, _: Kind) -> Result<BoxUniWrite, String> {
            Ok(Box::new(Paced {
                bps: self.0,
                sleep: None,
            }))
        }
    }

    impl Relay {
        /// Relays one frame of `size` bytes, GOP `gop`, on layer 0 of the
        /// live share (or camera) `id`, as its sharer's up stream would after
        /// the checks. Nothing when it is not live.
        pub(crate) fn relay_test_frame(&self, id: u32, gop: u32, key: bool, size: usize) {
            let s = self.snap();
            if let Some(e) = s.by_id.get(&id) {
                let f = Frame {
                    key,
                    temporal: 0,
                    ts: [0; 4],
                    data: vec![9; size],
                };
                self.relay(&e.live, &e.fwd, 0, gop, &f);
            }
        }
    }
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
        larger: Option<Arc<Gate>>,
        first: bool,
    }

    impl AsyncWrite for W {
        fn poll_write(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            let gate = if self.first && buf[5] == 0 {
                self.larger.as_ref().unwrap_or(&self.gate)
            } else {
                &self.gate
            };
            let mut wakers = gate.wakers.lock().unwrap();
            if !gate.open.load(Ordering::SeqCst) {
                wakers.push(cx.waker().clone());
                self.log.lock().unwrap().blocked += 1;
                return Poll::Pending;
            }
            drop(wakers);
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
        larger: Option<Arc<Gate>>,
    }

    #[async_trait]
    impl Out for O {
        async fn open(&self, _: Kind) -> Result<BoxUniWrite, String> {
            self.log.lock().unwrap().opened += 1;
            Ok(Box::new(W {
                log: self.log.clone(),
                gate: self.gate.clone(),
                larger: self.larger.clone(),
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
        viewer_with_probe_gate(None)
    }

    fn viewer_with_probe_gate(larger: Option<Arc<Gate>>) -> Viewer {
        let log = Arc::new(Mutex::new(Log::default()));
        let gate = Arc::new(Gate::default());
        let out: Arc<dyn Out> = Arc::new(O {
            log: log.clone(),
            gate: gate.clone(),
            larger,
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
                        transcoded: false,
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
    async fn a_lower_cap_applies_to_queued_frames_and_a_raise_allows_up_steps() {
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

        // Raising the cap allows another temporal rung once the link is calm.
        r.publish(input(Some((&v, Cap::default())), 3, 0, true));
        send(&r, 1, &frame(false, 2, 300));
        send(&r, 1, &frame(false, 1, 200));
        until("the t1 write", || v.log.lock().unwrap().writes.len() >= 3).await;
        let fwd = r.snap().by_id[&7].fwd[0].clone();
        fwd.ladder.lock().unwrap().calm -= UP_STABLE;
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
                transcoded: false,
            },
            LayerIn {
                width: 320,
                height: 180,
                temporal: 1,
                bitrate: 300_000,
                transcoded: false,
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
        l.down(t0 + s(6), true);
        assert_eq!(l.target, 1);
        assert_eq!(l.up_wait, s(10));
        assert_eq!(l.up(t0 + s(15), both), None);
        assert_eq!(l.up(t0 + s(16), both), Some(0));
        // The switch is made, then fails soon after: down a layer, and the
        // wait doubles again.
        l.cur = Some(0);
        l.down(t0 + s(18), true);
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
        l.down(t0 + s(1), true);
        assert_eq!((l.target, l.last_down), (1, None));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_viewer_starts_on_the_smallest_layer_and_steps_up_at_the_larger_ones_keyframe() {
        let larger = Arc::new(Gate::default());
        let v = viewer_with_probe_gate(Some(larger.clone()));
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
        until("the larger keyframe to block", || {
            v.log.lock().unwrap().blocked > 0
        })
        .await;
        send_l(&r, 1, 2, &frame(false, 0, 50));
        until("the old GOP to continue", || {
            v.log.lock().unwrap().writes.len() == 6
        })
        .await;
        assert_eq!(fwd.layer(), Some(1));
        let old_epoch = fwd.queue.lock().unwrap().epoch;
        larger.open();
        until("the larger GOP to drain", || {
            v.log.lock().unwrap().writes.len() == 8
        })
        .await;
        let live = r.snap().by_id[&7].live.clone();
        lost(&live, &fwd.fw(), &fwd.queue, &fwd.flushed, old_epoch);
        assert_eq!(r.stats(Kind::Camera).snapshot().congested, 0);
        send_l(&r, 1, 2, &frame(false, 0, 50));
        tokio::time::sleep(Duration::from_millis(50)).await;
        let log = v.log.lock().unwrap();
        assert_eq!(log.layers, vec![1, 1, 0]);
        assert_eq!(log.opened, 3);
        assert_eq!(log.writes.len(), 8, "{:?}", log.writes);
        assert_eq!(log.writes[7], encoded(300));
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
    async fn queue_age_drops_the_top_temporal_rung_before_the_byte_limit() {
        let r = Relay::new();
        let v = viewer();
        r.publish(input(Some((&v, Cap::default())), 3, 0, true));
        let fwd = r.snap().by_id[&7].fwd[0].clone();
        send(&r, 1, &frame(true, 0, 100));
        until("the keyframe to block", || {
            v.log.lock().unwrap().blocked > 0
        })
        .await;
        {
            let mut q = fwd.queue.lock().unwrap();
            q.writing.as_mut().unwrap().1 -= DOWN_DELAY + Duration::from_millis(1);
        }
        send(&r, 1, &frame(false, 2, 300));
        send(&r, 1, &frame(false, 1, 200));
        assert_eq!(fwd.queued(), encoded(200));
        assert_eq!(fwd.layer(), Some(0));
        assert_eq!(fwd.ceil_t.load(Ordering::SeqCst), 1);
        let stats = r.stats(Kind::Camera).snapshot();
        assert_eq!((stats.steps_down, stats.congested), (1, 0));
        v.gate.open();
        until("the lower temporal frame to drain", || {
            v.log.lock().unwrap().writes.len() == 2
        })
        .await;
        assert!(v.log.lock().unwrap().resets.is_empty());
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

    use super::paced::PacedOut;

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

    // --- the transcoded layer (Go adapt_test.go) -------------------------------

    const S320: [&[u8]; 8] = [
        include_bytes!("../../../server/internal/vp9/testdata/real/s320-00.bin"),
        include_bytes!("../../../server/internal/vp9/testdata/real/s320-01.bin"),
        include_bytes!("../../../server/internal/vp9/testdata/real/s320-02.bin"),
        include_bytes!("../../../server/internal/vp9/testdata/real/s320-03.bin"),
        include_bytes!("../../../server/internal/vp9/testdata/real/s320-04.bin"),
        include_bytes!("../../../server/internal/vp9/testdata/real/s320-05.bin"),
        include_bytes!("../../../server/internal/vp9/testdata/real/s320-06.bin"),
        include_bytes!("../../../server/internal/vp9/testdata/real/s320-07.bin"),
    ];

    /// Go `fakeTranscoder`: real 320x180 frames, s320-00 for each source
    /// keyframe and deltas s320-01.. for every third source frame; garbage
    /// when `bad`.
    struct FakeTc {
        emit: Emit,
        bitrate: u32,
        bad: bool,
        /// Pushed, closed, deltas since the keyframe.
        st: Mutex<(usize, bool, u32)>,
    }

    impl Transcoder for FakeTc {
        fn push(&self, key: bool, _: u32, _: &[u8]) {
            let out = {
                let mut st = self.st.lock().unwrap();
                if st.1 {
                    return;
                }
                st.0 += 1;
                if key {
                    st.2 = 0;
                    Some(TcFrame {
                        key: true,
                        ts: 0,
                        data: S320[0].to_vec(),
                    })
                } else if st.0.is_multiple_of(3) {
                    st.2 += 1;
                    Some(TcFrame {
                        key: false,
                        ts: st.2 * 100_000,
                        data: S320[1 + (st.2 as usize - 1) % 7].to_vec(),
                    })
                } else {
                    None
                }
            };
            if let Some(mut f) = out {
                if self.bad {
                    f.data = vec![0, 1, 2, 3];
                }
                (self.emit)(f);
            }
        }
        fn close(&self) -> Result<(), String> {
            self.st.lock().unwrap().1 = true;
            Ok(())
        }
    }

    /// Go `fakeFactory`: what it was asked for and what it made.
    #[derive(Default)]
    struct FakeFactory {
        bad: bool,
        made: Mutex<Vec<Arc<FakeTc>>>,
        asked: Mutex<Vec<(VideoSize, VideoSize, u32)>>,
    }

    impl FakeFactory {
        fn factory(self: &Arc<Self>) -> TranscoderFactory {
            let ff = self.clone();
            Arc::new(move |src, out, fps, bitrate, emit| {
                let t = Arc::new(FakeTc {
                    emit,
                    bitrate,
                    bad: ff.bad,
                    st: Mutex::new((0, false, 0)),
                });
                ff.made.lock().unwrap().push(t.clone());
                ff.asked.lock().unwrap().push((src, out, fps));
                Ok(t as Arc<dyn Transcoder>)
            })
        }
        fn made(&self) -> Vec<Arc<FakeTc>> {
            self.made.lock().unwrap().clone()
        }
        fn running(&self) -> usize {
            self.made()
                .iter()
                .filter(|t| !t.st.lock().unwrap().1)
                .count()
        }
    }

    /// A relay that transcodes with `ff`, at most `max` cameras at once;
    /// its log lines.
    fn tc_relay(
        ff: &Arc<FakeFactory>,
        max: usize,
        tune: impl FnOnce(&mut Transcoding),
    ) -> (Relay, Arc<Mutex<Vec<String>>>) {
        let lines = Arc::new(Mutex::new(Vec::new()));
        let l = lines.clone();
        let mut t = Transcoding::new(
            ff.factory(),
            0,
            max,
            Arc::new(move |s: &str| l.lock().unwrap().push(s.to_string())),
        );
        tune(&mut t);
        let r = Relay::with_transcoding(t);
        r.set_hooks(Arc::new(Asks::default()));
        (r, lines)
    }

    /// Go `tcLayers`: 640x360 at 1 Mbit/s, 320x180 at 600 kbit/s (L1T3),
    /// and the transcoded 320x180 at 250 kbit/s (what the state lists).
    fn tc_layers() -> Vec<LayerIn> {
        let l = |width, height, temporal, bitrate, transcoded| LayerIn {
            width,
            height,
            temporal,
            bitrate,
            transcoded,
        };
        vec![
            l(640, 360, 3, 1_000_000, false),
            l(320, 180, 3, 600_000, false),
            l(320, 180, 1, 250_000, true),
        ]
    }

    /// Camera shares `ids` (sender = id - 6) with the transcoded layer,
    /// each watched by its viewer, capped at `max_bitrate`.
    fn tc_input(shares: &[(u32, &Viewer)], max_bitrate: u32) -> Input {
        let mut i = input(None, 1, 0, false);
        for &(id, v) in shares {
            i.shares.push(ShareIn {
                id,
                sender: id - 6,
                kind: Kind::Camera,
                framerate: 30,
                has_audio: false,
                layers: tc_layers(),
                viewers: vec![ViewerIn {
                    cap: Cap {
                        max_short_side: 0,
                        max_fps: 0,
                        max_bitrate,
                    },
                    session: 2,
                    audio: None,
                    out: Some(v.out.clone()),
                }],
            });
        }
        i
    }

    /// The sharers of `ids` send GOPs of their smallest client layer (a
    /// keyframe, then deltas) until `done`.
    async fn pump(r: &Relay, ids: &[u32], what: &str, done: impl Fn() -> bool) {
        let start = Instant::now();
        let mut gop = 0;
        while !done() {
            assert!(
                start.elapsed() < Duration::from_secs(5),
                "timed out waiting for {what}"
            );
            gop += 1;
            for i in 0..6 {
                for id in ids {
                    let s = r.snap();
                    if let Some(e) = s.by_id.get(id) {
                        r.relay(&e.live, &e.fwd, 1, gop, &frame(i == 0, 0, 300));
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    fn cam(r: &Relay) -> StatsSnapshot {
        r.stats(Kind::Camera).snapshot()
    }

    /// Go `newShare`: the transcoded layer is listed only by a relay that
    /// transcodes, after the client layers, at one temporal layer; it is
    /// the server's, so a sharer's stream of it is invalid.
    #[test]
    fn the_transcoded_layer_needs_a_transcoding_relay() {
        let v = viewer();
        let r = Relay::new();
        r.publish(tc_input(&[(7, &v)], 0));
        let live = r.snap().by_id[&7].live.clone();
        assert_eq!((live.layers.len(), live.client_layers), (2, 2));
        assert_eq!(live.tc_index, None);

        let ff = Arc::new(FakeFactory::default());
        let (r, _) = tc_relay(&ff, 4, |_| {});
        let mut i = tc_input(&[(7, &v)], 0);
        i.shares[0].layers[2].temporal = 3;
        r.publish(i);
        let live = r.snap().by_id[&7].live.clone();
        assert_eq!((live.layers.len(), live.client_layers), (3, 2));
        assert_eq!(live.tc_index, Some(2));
        assert_eq!(live.layers[2].temporal, 1);
        assert!(matches!(live.open_gop(2, 1), Open::Invalid));
        assert!(matches!(live.open_gop(1, 1), Open::Ok));
        // The ladder: no keyframe wish for the transcoded layer; under the
        // smallest client layer only while it was not refused lately.
        let now = Instant::now();
        let mut l = Ladder::new(&live, Cap::default(), now);
        assert_eq!(l.target, 1, "the smallest client layer first");
        assert_eq!((l.key_bit(1), l.key_bit(2)), (bit(1), 0));
        assert!(l.below(1, now));
        l.tc_retry = Some(now + Duration::from_secs(10));
        assert!(!l.below(1, now));
        assert!(l.below(1, now + Duration::from_secs(10)));
        assert!(l.below(0, now));
        assert!(!l.below(2, now));
        // A cap that no client layer meets targets the transcoded one.
        let capped = Cap {
            max_short_side: 0,
            max_fps: 0,
            max_bitrate: 200_000,
        };
        let mut l = Ladder::new(&live, capped, now);
        assert_eq!(l.target, 2);
        assert!(l.hold_tc());
        assert_eq!(l.tc_want(), 200_000.0);
    }

    /// Go TestTranscodedLayer, with a cap instead of a slow link: a viewer
    /// that only the transcoded layer fits gets the transcoder's frames on
    /// it; the transcoder starts from the smallest client layer at the
    /// viewer's bitrate and stops `linger` after the viewer left.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_capped_viewer_gets_the_transcoded_layer_until_it_leaves() {
        let ff = Arc::new(FakeFactory::default());
        let (r, lines) = tc_relay(&ff, 4, |t| t.linger = Duration::from_millis(300));
        let v = viewer();
        v.gate.open();
        r.publish(tc_input(&[(7, &v)], 200_000));
        until("the start", || ff.running() == 1).await;
        pump(&r, &[7], "transcoded frames", || {
            v.log.lock().unwrap().writes.len() >= 10
        })
        .await;
        let asked = ff.asked.lock().unwrap().clone();
        assert_eq!(
            asked,
            vec![(
                VideoSize {
                    width: 320,
                    height: 180,
                    temporal: 3
                },
                VideoSize {
                    width: 320,
                    height: 180,
                    temporal: 1
                },
                TRANSCODE_FPS
            )]
        );
        assert_eq!(ff.made()[0].bitrate, 200_000, "the viewer's cap");
        let st = r.viewer_state(7, 2).unwrap();
        assert_eq!((st.layer, st.target), (2, 2), "{st:?}");
        {
            let log = v.log.lock().unwrap();
            assert!(
                !log.layers.is_empty() && log.layers.iter().all(|&l| l == 2),
                "{:?}",
                log.layers
            );
        }
        let s = cam(&r);
        assert_eq!(
            (s.transcode_starts, s.transcoders, s.transcode_invalid),
            (1, 1, 0)
        );
        assert!(s.transcode_frames >= 10, "{s:?}");
        assert!(
            lines.lock().unwrap()[0].contains("video: transcoder started share=7 bitrate=200000"),
            "{:?}",
            lines.lock().unwrap()
        );

        // The viewer leaves: the transcoder lingers, then stops.
        let mut i = tc_input(&[(7, &v)], 0);
        i.shares[0].viewers.clear();
        r.publish(i);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(ff.running(), 1, "stopped before the linger");
        until("the stop", || ff.running() == 0 && cam(&r).transcoders == 0).await;
        assert_eq!(ff.made().len(), 1);
    }

    /// Go `tcFeed`'s restart: a transcoder running above what its viewer
    /// now takes restarts at the lower bitrate, keeping its slot.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_lower_cap_restarts_the_transcoder_at_its_bitrate() {
        let ff = Arc::new(FakeFactory::default());
        let (r, _) = tc_relay(&ff, 1, |t| t.restart_every = Duration::from_millis(50));
        let v = viewer();
        v.gate.open();
        r.publish(tc_input(&[(7, &v)], 200_000));
        until("the start", || ff.running() == 1).await;
        r.publish(tc_input(&[(7, &v)], 150_000));
        pump(&r, &[7], "the restart", || ff.made().len() == 2).await;
        until("the old one closed", || ff.running() == 1).await;
        let made = ff.made();
        assert_eq!((made[0].bitrate, made[1].bitrate), (200_000, 150_000));
        assert!(made[0].st.lock().unwrap().1, "the old transcoder closed");
        let s = cam(&r);
        assert_eq!((s.transcode_starts, s.transcoders), (2, 1));
        // A cap below the floor runs it at TRANSCODE_MIN_BITRATE.
        r.publish(tc_input(&[(7, &v)], 50_000));
        pump(&r, &[7], "the second restart", || ff.made().len() == 3).await;
        assert_eq!(ff.made()[2].bitrate, TRANSCODE_MIN_BITRATE);
        tokio::task::block_in_place(|| r.shutdown());
        assert_eq!((ff.running(), cam(&r).transcoders), (0, 0));
    }

    /// Go TestTranscodeCap: past the relay's cap a viewer that needs a
    /// transcoder stays on the smallest client layer at the lowest temporal
    /// layer; `shutdown` closes the one that runs.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn past_the_cap_a_viewer_stays_on_the_smallest_client_layer() {
        let ff = Arc::new(FakeFactory::default());
        let (r, _) = tc_relay(&ff, 1, |_| {});
        let (a, b) = (viewer(), viewer());
        a.gate.open();
        b.gate.open();
        r.publish(tc_input(&[(7, &a), (8, &b)], 200_000));
        pump(&r, &[7, 8], "both viewers placed", || {
            let (s7, s8) = (r.viewer_state(7, 2).unwrap(), r.viewer_state(8, 2).unwrap());
            s7.layer >= 1 && s8.layer >= 1 && s7.layer != s8.layer
        })
        .await;
        assert_eq!(
            (ff.made().len(), ff.running(), cam(&r).transcoders),
            (1, 1, 1)
        );
        let (s7, s8) = (r.viewer_state(7, 2).unwrap(), r.viewer_state(8, 2).unwrap());
        let (on, off) = if s7.layer == 2 { (s7, s8) } else { (s8, s7) };
        assert_eq!(
            (on.layer, off.layer, off.target, off.max_temporal),
            (2, 1, 1, 0),
            "{s7:?} / {s8:?}"
        );

        tokio::task::block_in_place(|| r.shutdown());
        assert_eq!((ff.running(), cam(&r).transcoders), (0, 0));
    }

    /// Go TestTranscodeInvalidOutput: output that fails validation is not
    /// relayed.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn invalid_transcoder_output_is_not_relayed() {
        let ff = Arc::new(FakeFactory {
            bad: true,
            ..FakeFactory::default()
        });
        let (r, lines) = tc_relay(&ff, 4, |_| {});
        let v = viewer();
        v.gate.open();
        r.publish(tc_input(&[(7, &v)], 200_000));
        pump(&r, &[7], "invalid output", || {
            cam(&r).transcode_invalid >= 3
        })
        .await;
        let s = cam(&r);
        assert_eq!(s.transcode_frames, 0, "{s:?}");
        assert_eq!(v.log.lock().unwrap().opened, 0, "invalid output relayed");
        assert!(
            lines
                .lock()
                .unwrap()
                .iter()
                .any(|l| l.contains("video: invalid transcoder output share=7 bytes=4")),
            "{:?}",
            lines.lock().unwrap()
        );
        r.publish(Input::default());
        until("the close", || {
            ff.running() == 0 && cam(&r).transcoders == 0
        })
        .await;
    }
}
