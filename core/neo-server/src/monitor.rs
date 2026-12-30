//! The admin status window's measurements (Go: `server/internal/monitor`;
//! `ServerStatusGet`, docs/protocol.md "Server status"): traffic counters
//! the session layer bumps with atomics on its hot paths, the process's CPU
//! and memory, the machine's load and the data directory's disk, all
//! sampled into ring buffers once a second by one thread; probes that turn
//! those samples into problems (warnings and errors with advice); and a log
//! tap that keeps the last WARN and ERROR lines.
//!
//! Nothing here takes a lock on a voice or video hot path: those only touch
//! a session's [`Counters`] (atomic adds) and [`Events`]. The sampler takes
//! the session registry's mutex once a second; [`Monitor::register`] and its
//! unregister take it once per session.
//!
//! Where Rust has no Go runtime figure, the nearest one stands in (see
//! `sys.rs`): `heap_bytes` is what the allocator has handed out and not
//! taken back (the binary installs [`alloc::Counting`]; 0 without it),
//! `runtime_bytes` the resident set, `goroutines` the process's threads, and
//! the garbage collector fields stay 0.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use neo_proto::neo::v1 as pb;

use crate::config::Config;
use crate::video::StatsSnapshot as VideoStats;

pub mod alloc;
mod logtap;
mod probes;
mod sys;
#[cfg(test)]
mod tests;

use logtap::LogBook;
pub use logtap::{LogLine, MAX_LOG_LINES};
use probes::{Probe, Problem};
use sys::SysSample;

/// Nanoseconds: wall clock times (since the Unix epoch), monotonic readings
/// and spans.
type Ns = i64;
const SEC: Ns = 1_000_000_000;

/// How often the sampler runs.
pub const INTERVAL: Duration = Duration::from_secs(1);
const INTERVAL_NS: Ns = SEC;

/// How many samples the histories keep (one minute).
pub const HISTORY_LEN: usize = 60;

/// Every `LONG_EVERY`th sample goes into the long histories (heap, threads)
/// the leak probes read: one per 10 s, 30 minutes.
const LONG_EVERY: usize = 10;
const LONG_LEN: usize = 180;

/// How many seconds of event deltas are kept.
const EVENT_WINDOW: usize = 900;

/// Bounds `ServerStatusNetwork.sessions`.
const MAX_SESSIONS: usize = 200;

/// How long a store check may take before it counts as failed.
const STORE_TIMEOUT: Duration = Duration::from_secs(5);

// --- counters ---------------------------------------------------------------

/// A kind of session traffic.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Kind {
    Voice,
    ShareVideo,
    ShareAudio,
    Control,
    Blob,
    CameraVideo,
}

/// The number of [`Kind`]s.
pub const NUM_KINDS: usize = 6;

const KINDS: [Kind; NUM_KINDS] = [
    Kind::Voice,
    Kind::ShareVideo,
    Kind::ShareAudio,
    Kind::Control,
    Kind::Blob,
    Kind::CameraVideo,
];

impl Kind {
    /// The kind's name in `ServerStatusNetwork.kinds`.
    pub fn name(self) -> &'static str {
        match self {
            Kind::Voice => "voice",
            Kind::ShareVideo => "share-video",
            Kind::ShareAudio => "share-audio",
            Kind::Control => "control",
            Kind::Blob => "blobs",
            Kind::CameraVideo => "camera-video",
        }
    }

    fn idx(self) -> usize {
        self as usize
    }

    /// The kind of a voice or share audio body (by its type nibble).
    pub fn of_frame(b: &[u8]) -> Kind {
        if b.first()
            .is_some_and(|b| b >> 4 == neo_wire::TYPE_SHARE_AUDIO)
        {
            Kind::ShareAudio
        } else {
            Kind::Voice
        }
    }
}

/// One session's traffic counters (Go `monitor.Counters`). The session
/// layer updates them on its hot paths (one atomic add per frame, no lock);
/// the sampler reads them once a second.
#[derive(Default)]
pub struct Counters {
    rx: [AtomicU64; NUM_KINDS],
    tx: [AtomicU64; NUM_KINDS],
    /// The datagram part of `rx` / `tx`.
    dg_in: AtomicU64,
    dg_out: AtomicU64,
    /// Voice and share audio frames handed to the session's transport, and
    /// those it refused (datagram error, fallback queue full).
    frames_out: AtomicU64,
    dropped: AtomicU64,
}

impl Counters {
    /// Counts `n` bytes of kind `k` read from a stream.
    pub fn add_in(&self, k: Kind, n: usize) {
        if n > 0 {
            self.rx[k.idx()].fetch_add(n as u64, Ordering::Relaxed);
        }
    }

    /// Counts `n` bytes of kind `k` written to a stream.
    pub fn add_out(&self, k: Kind, n: usize) {
        if n > 0 {
            self.tx[k.idx()].fetch_add(n as u64, Ordering::Relaxed);
        }
    }

    /// Counts one received datagram of `n` bytes.
    pub fn datagram_in(&self, k: Kind, n: usize) {
        self.rx[k.idx()].fetch_add(n as u64, Ordering::Relaxed);
        self.dg_in.fetch_add(n as u64, Ordering::Relaxed);
    }

    /// Counts one sent voice or share audio datagram of `n` bytes.
    pub fn datagram_out(&self, k: Kind, n: usize) {
        self.tx[k.idx()].fetch_add(n as u64, Ordering::Relaxed);
        self.dg_out.fetch_add(n as u64, Ordering::Relaxed);
        self.frames_out.fetch_add(1, Ordering::Relaxed);
    }

    /// Counts one voice or share audio frame of `n` bytes queued on the
    /// fallback stream.
    pub fn frame_out(&self, k: Kind, n: usize) {
        self.tx[k.idx()].fetch_add(n as u64, Ordering::Relaxed);
        self.frames_out.fetch_add(1, Ordering::Relaxed);
    }

    /// Counts one voice or share audio frame the transport refused.
    pub fn dropped(&self) {
        self.dropped.fetch_add(1, Ordering::Relaxed);
    }

    fn load(&self) -> Totals {
        let mut t = Totals::default();
        for k in 0..NUM_KINDS {
            t.rx[k] = self.rx[k].load(Ordering::Relaxed);
            t.tx[k] = self.tx[k].load(Ordering::Relaxed);
        }
        t.dg_in = self.dg_in.load(Ordering::Relaxed);
        t.dg_out = self.dg_out.load(Ordering::Relaxed);
        t.frames_out = self.frames_out.load(Ordering::Relaxed);
        t.dropped = self.dropped.load(Ordering::Relaxed);
        t
    }
}

/// A plain copy of [`Counters`].
#[derive(Clone, Copy, Debug, Default)]
struct Totals {
    rx: [u64; NUM_KINDS],
    tx: [u64; NUM_KINDS],
    dg_in: u64,
    dg_out: u64,
    frames_out: u64,
    dropped: u64,
}

impl Totals {
    fn add(&mut self, o: &Totals) {
        for k in 0..NUM_KINDS {
            self.rx[k] += o.rx[k];
            self.tx[k] += o.tx[k];
        }
        self.dg_in += o.dg_in;
        self.dg_out += o.dg_out;
        self.frames_out += o.frames_out;
        self.dropped += o.dropped;
    }

    /// `self - prev`, each counter clamped at 0.
    fn sub(&self, prev: &Totals) -> Totals {
        let mut o = Totals::default();
        for k in 0..NUM_KINDS {
            o.rx[k] = self.rx[k].saturating_sub(prev.rx[k]);
            o.tx[k] = self.tx[k].saturating_sub(prev.tx[k]);
        }
        o.dg_in = self.dg_in.saturating_sub(prev.dg_in);
        o.dg_out = self.dg_out.saturating_sub(prev.dg_out);
        o.frames_out = self.frames_out.saturating_sub(prev.frames_out);
        o.dropped = self.dropped.saturating_sub(prev.dropped);
        o
    }

    fn sum_in(&self) -> u64 {
        self.rx.iter().sum()
    }

    fn sum_out(&self) -> u64 {
        self.tx.iter().sum()
    }
}

/// Server-wide event counters other modules bump (Go `monitor.Events`).
#[derive(Default)]
pub struct Events {
    /// Control requests answered RATE_LIMITED.
    pub rate_limited: AtomicU64,
    /// Voice frames the router refused for -max-bandwidth.
    pub voice_over_bandwidth: AtomicU64,
    /// Joins refused for a bad signature, a wrong password, an invalid link
    /// code or registered-only.
    pub auth_failed: AtomicU64,
    /// Joins refused because of a ban.
    pub banned: AtomicU64,
    /// Sessions whose control queue overflowed.
    pub slow_consumer: AtomicU64,
}

impl Events {
    /// Counts one event.
    pub fn bump(c: &AtomicU64) {
        c.fetch_add(1, Ordering::Relaxed);
    }
}

// --- rings ------------------------------------------------------------------

/// Keeps the last `buf.len()` values pushed.
#[derive(Clone)]
struct Ring<T> {
    buf: Vec<T>,
    next: usize,
    full: bool,
}

impl<T: Clone + Default> Ring<T> {
    fn new(n: usize) -> Ring<T> {
        Ring {
            buf: vec![T::default(); n],
            next: 0,
            full: false,
        }
    }

    fn push(&mut self, v: T) {
        self.buf[self.next] = v;
        self.next += 1;
        if self.next == self.buf.len() {
            self.next = 0;
            self.full = true;
        }
    }

    /// How many values it holds.
    fn len(&self) -> usize {
        if self.full { self.buf.len() } else { self.next }
    }

    /// The `n` most recent values, oldest first (fewer when it holds fewer).
    fn last(&self, n: usize) -> Vec<T> {
        let n = n.min(self.len());
        let size = self.buf.len();
        let start = (self.next + size - n) % size.max(1);
        (0..n)
            .map(|i| self.buf[(start + i) % size].clone())
            .collect()
    }

    /// Every value, oldest first.
    fn all(&self) -> Vec<T> {
        self.last(self.len())
    }
}

/// A ring of per-second event deltas, and the counter's last value.
struct Window {
    r: Ring<u64>,
    prev: u64,
}

impl Window {
    /// The total of the last `n` deltas.
    fn sum(&self, n: usize) -> u64 {
        self.r.last(n).iter().sum()
    }
}

// --- the monitor ------------------------------------------------------------

/// A clock: nanoseconds (wall: since the Unix epoch).
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

/// Configures a [`Monitor`].
#[derive(Clone, Default)]
pub struct Options {
    pub version: String,
    pub commit: String,
    /// The directory whose disk space is watched.
    pub data_dir: String,
    /// The wall clock (default: the system's).
    pub now: Option<Clock>,
    /// The monotonic clock rates are measured with (default: the system's;
    /// tests set it to their fake wall clock).
    pub mono: Option<Clock>,
}

/// One TLS certificate the server serves.
#[derive(Clone, Debug, Default)]
pub struct CertInfo {
    /// Which listener: "HTTPS", "QUIC".
    pub name: String,
    /// Its expiry, nanoseconds since the Unix epoch (`None`: unknown).
    pub not_after: Option<i64>,
    /// Browsers do not trust it without an exception (or a pinned hash).
    pub self_signed: bool,
    /// The server renews it itself (the development QUIC certificate,
    /// pinned by hash), so its short life is not a problem.
    pub rotating: bool,
}

type Get<T> = Option<Arc<dyn Fn() -> T + Send + Sync>>;

/// The parts of the backend the sampler reads; any may be unset.
#[derive(Clone, Default)]
pub struct Backend {
    /// The configuration in effect.
    pub config: Get<Option<Config>>,
    /// The screen sharing relay's counters, and the camera ones.
    pub video: Get<VideoStats>,
    pub camera: Get<VideoStats>,
    /// Shares get a transcoded layer, capped at `max_transcoders`
    /// (`max_camera_transcoders` for the cameras).
    pub transcoding: bool,
    pub max_transcoders: usize,
    pub max_camera_transcoders: usize,
    /// `-video-transcode auto` found no usable ffmpeg: the `-ffmpeg` value
    /// (Go reads the configuration for this).
    pub transcode_off: Option<String>,
    /// The state's request queue length and capacity.
    pub queue: Get<(usize, usize)>,
    /// Reads the store (run every 10 s, off the sampler).
    pub store_check: Get<Result<(), String>>,
}

type CertsFn = Arc<dyn Fn() -> Vec<CertInfo> + Send + Sync>;

struct SessEntry {
    c: Arc<Counters>,
    transport: pb::SessionTransport,
    joined: Ns,
    prev: Totals,
}

#[derive(Default)]
struct Sessions {
    map: HashMap<u32, (u64, SessEntry)>,
    /// What sessions that left had counted.
    gone: Totals,
    /// Tells registrations apart (a session id may come back).
    seq: u64,
}

#[derive(Clone, Debug)]
struct StoreResult {
    at: Ns,
    err: Option<String>,
    latency: Duration,
}

#[derive(Clone, Copy)]
struct SessionRate {
    session: u32,
    transport: pb::SessionTransport,
    joined: Ns,
    rate: Totals,
    total: Totals,
}

/// The latest sampled state.
#[derive(Clone, Default)]
struct Sample {
    sys: SysSample,
    /// -1: unknown.
    cpu_percent: f64,
    queue: usize,
    qcap: usize,
    /// Cumulative, every session that ever joined.
    total: Totals,
    /// Per second over the last interval.
    rate: Totals,
    by_transport: HashMap<i32, usize>,
    sessions: Vec<SessionRate>,
    video: VideoStats,
    camera: VideoStats,
}

impl Sample {
    fn transport(&self, t: pb::SessionTransport) -> usize {
        self.by_transport.get(&(t as i32)).copied().unwrap_or(0)
    }
}

struct Histories {
    cpu: Ring<f64>,
    heap: Ring<u64>,
    threads: Ring<u32>,
    rx: Vec<Ring<u64>>,
    tx: Vec<Ring<u64>>,
    dg_in: Ring<u64>,
    dg_out: Ring<u64>,
    tot_in: Ring<u64>,
    tot_out: Ring<u64>,
    long_heap: Ring<u64>,
    long_threads: Ring<u32>,
}

/// What the sampler keeps between samples (guarded by `Monitor::inner`).
struct Sampler {
    samples: usize,
    prev_wall: Ns,
    prev_mono: Ns,
    prev_cpu: Duration,
    prev_total: Totals,
    cur: Sample,
    hist: Histories,
    wins: HashMap<&'static str, Window>,
    clock_at: Option<Ns>,
    clock_by: Ns,
}

impl Sampler {
    /// Pushes the delta of a cumulative counter into its window.
    fn event(&mut self, name: &'static str, v: u64) {
        // Counters start at 0 with the process: what happened before the
        // first sample lands in it.
        let w = self.wins.entry(name).or_insert_with(|| Window {
            r: Ring::new(EVENT_WINDOW),
            prev: 0,
        });
        let d = v.saturating_sub(w.prev);
        w.prev = v;
        w.r.push(d);
    }

    /// The sum of a counter's deltas over the last `span`.
    fn events(&self, name: &str, span: Ns) -> u64 {
        self.wins
            .get(name)
            .map_or(0, |w| w.sum((span / INTERVAL_NS) as usize))
    }
}

struct Inner {
    s: Sampler,
    problems: BTreeMap<&'static str, Problem>,
}

type SystemSampler = Box<dyn FnMut(&str) -> SysSample + Send>;

/// Collects the server's status (Go `monitor.Monitor`). Create one with
/// [`Monitor::new`]; it samples once [`Monitor::run`] is called (or when
/// [`Monitor::sample`] is).
pub struct Monitor {
    opts: Options,
    now: Clock,
    mono: Clock,
    start: Ns,
    book: Arc<Mutex<LogBook>>,
    sys: Mutex<SystemSampler>,
    /// Bumped by the session layer.
    pub events: Events,
    hooks: Mutex<(Backend, Option<CertsFn>)>,
    sessions: Mutex<Sessions>,
    store: Mutex<Option<StoreResult>>,
    probes: Vec<Probe>,
    inner: Mutex<Inner>,
    running: AtomicBool,
}

fn system_mono() -> Clock {
    let base = std::time::Instant::now();
    Arc::new(move || base.elapsed().as_nanos() as i64)
}

/// The number of logical CPUs the process may use (Go `runtime.NumCPU`).
fn num_cpu() -> usize {
    std::thread::available_parallelism().map_or(1, |n| n.get())
}

impl Monitor {
    pub fn new(opts: Options) -> Monitor {
        let now = opts
            .now
            .clone()
            .unwrap_or_else(|| Arc::new(crate::state::system_now));
        let mono = opts.mono.clone().unwrap_or_else(system_mono);
        let start = now();
        let hist = Histories {
            cpu: Ring::new(HISTORY_LEN),
            heap: Ring::new(HISTORY_LEN),
            threads: Ring::new(HISTORY_LEN),
            rx: (0..NUM_KINDS).map(|_| Ring::new(HISTORY_LEN)).collect(),
            tx: (0..NUM_KINDS).map(|_| Ring::new(HISTORY_LEN)).collect(),
            dg_in: Ring::new(HISTORY_LEN),
            dg_out: Ring::new(HISTORY_LEN),
            tot_in: Ring::new(HISTORY_LEN),
            tot_out: Ring::new(HISTORY_LEN),
            long_heap: Ring::new(LONG_LEN),
            long_threads: Ring::new(LONG_LEN),
        };
        let mut reader = sys::Reader;
        Monitor {
            opts,
            now,
            mono,
            start,
            book: Arc::new(Mutex::new(LogBook::new())),
            sys: Mutex::new(Box::new(move |dir: &str| reader.read(dir))),
            events: Events::default(),
            hooks: Mutex::new((Backend::default(), None)),
            sessions: Mutex::new(Sessions::default()),
            store: Mutex::new(None),
            probes: probes::default_probes(),
            inner: Mutex::new(Inner {
                s: Sampler {
                    samples: 0,
                    prev_wall: 0,
                    prev_mono: 0,
                    prev_cpu: Duration::ZERO,
                    prev_total: Totals::default(),
                    cur: Sample {
                        cpu_percent: -1.0,
                        ..Sample::default()
                    },
                    hist,
                    wins: HashMap::new(),
                    clock_at: None,
                    clock_by: 0,
                },
                problems: BTreeMap::new(),
            }),
            running: AtomicBool::new(false),
        }
    }

    /// Wraps `next`: every line still reaches it, and WARN and ERROR lines
    /// are also kept for the status window (Go `LogHandler`).
    pub fn log_tap(&self, next: crate::slog::Log) -> crate::slog::Log {
        logtap::tap(self.book.clone(), self.now.clone(), next)
    }

    /// Tells the sampler where the backend's numbers are.
    pub fn set_backend(&self, b: Backend) {
        self.hooks.lock().unwrap().0 = b;
    }

    /// Tells the sampler how to read the served certificates.
    pub fn set_certs(&self, f: CertsFn) {
        self.hooks.lock().unwrap().1 = Some(f);
    }

    fn hooks(&self) -> (Backend, Option<CertsFn>) {
        self.hooks.lock().unwrap().clone()
    }

    /// Replaces the process reader (tests).
    #[cfg(test)]
    fn set_sys(&self, f: Box<dyn FnMut(&str) -> SysSample + Send>) {
        *self.sys.lock().unwrap() = f;
    }

    /// Adds a session's counters (after it was admitted). Dropping the
    /// returned guard removes them; what they counted stays in the server
    /// totals.
    pub fn register(
        self: &Arc<Self>,
        session: u32,
        c: Arc<Counters>,
        transport: pb::SessionTransport,
    ) -> Registration {
        let e = SessEntry {
            c,
            transport,
            joined: (self.now)(),
            prev: Totals::default(),
        };
        let mut s = self.sessions.lock().unwrap();
        s.seq += 1;
        let g = s.seq;
        s.map.insert(session, (g, e));
        Registration {
            m: Arc::downgrade(self),
            session,
            seq: g,
        }
    }

    fn unregister(&self, session: u32, seq: u64) {
        let mut s = self.sessions.lock().unwrap();
        if s.map.get(&session).is_some_and(|(g, _)| *g == seq)
            && let Some((_, e)) = s.map.remove(&session)
        {
            let t = e.c.load();
            s.gone.add(&t);
        }
    }

    /// Samples every [`INTERVAL`] on a thread of its own until the monitor
    /// is dropped. Calling it again does nothing.
    pub fn run(self: &Arc<Self>) {
        if self.running.swap(true, Ordering::SeqCst) {
            return;
        }
        let weak = Arc::downgrade(self);
        let _ = std::thread::Builder::new()
            .name("neo-monitor".into())
            .spawn(move || run(weak));
    }

    /// Reads the store with a timeout and records how it went (Go
    /// `checkStore`).
    pub fn check_store(&self) {
        let (b, _) = self.hooks();
        let Some(check) = b.store_check else {
            return;
        };
        let (tx, rx) = std::sync::mpsc::channel();
        let start = std::time::Instant::now();
        let _ = std::thread::Builder::new()
            .name("neo-store-check".into())
            .spawn(move || {
                let _ = tx.send(check());
            });
        let err = match rx.recv_timeout(STORE_TIMEOUT) {
            Ok(r) => r.err(),
            Err(_) => Some("context deadline exceeded".to_string()),
        };
        *self.store.lock().unwrap() = Some(StoreResult {
            at: (self.now)(),
            err,
            latency: start.elapsed(),
        });
    }

    /// Takes one sample now and evaluates the probes (the sampler calls it
    /// every [`INTERVAL`]; tests call it directly).
    pub fn sample(&self) {
        let now = (self.now)();
        let mono = (self.mono)();
        let (b, certs_fn) = self.hooks();
        let sys = (self.sys.lock().unwrap())(&self.opts.data_dir);
        let (qn, qc) = b.queue.as_ref().map_or((0, 0), |f| f());
        // The wire uses u32. An impossible sample cannot drive queue alarms.
        let (qn, qc) = if qn <= qc && u32::try_from(qc).is_ok() {
            (qn, qc)
        } else {
            (0, 0)
        };
        let vs = b.video.as_ref().map(|f| f()).unwrap_or_default();
        let cs = b.camera.as_ref().map(|f| f()).unwrap_or_default();
        let cfg = b.config.as_ref().and_then(|f| f());
        let certs = certs_fn.map(|f| f()).unwrap_or_default();
        let store = self.store.lock().unwrap().clone();

        let mut inner = self.inner.lock().unwrap();
        let Inner { s: m, problems } = &mut *inner;
        let first = m.samples == 0;
        let mut dt = INTERVAL_NS;
        if !first {
            dt = mono - m.prev_mono;
            if dt <= 0 {
                dt = INTERVAL_NS;
            }
            // The wall clock moved differently from the monotonic one.
            let jump = (now - m.prev_wall) - dt;
            if jump.abs() > 2 * SEC {
                (m.clock_at, m.clock_by) = (Some(now), jump);
            }
        }
        let per_sec = |n: u64| (n as f64 * SEC as f64 / dt as f64) as u64;
        let scale = |t: &Totals| {
            let mut o = Totals::default();
            for k in 0..NUM_KINDS {
                o.rx[k] = per_sec(t.rx[k]);
                o.tx[k] = per_sec(t.tx[k]);
            }
            o.dg_in = per_sec(t.dg_in);
            o.dg_out = per_sec(t.dg_out);
            // Per interval.
            (o.frames_out, o.dropped) = (t.frames_out, t.dropped);
            o
        };

        // Sessions.
        let mut s = Sample {
            sys,
            cpu_percent: -1.0,
            queue: qn,
            qcap: qc,
            video: vs,
            camera: cs,
            ..Sample::default()
        };
        {
            let mut reg = self.sessions.lock().unwrap();
            let mut total = reg.gone;
            for (&id, (_, e)) in reg.map.iter_mut() {
                let t = e.c.load();
                total.add(&t);
                let rate = scale(&t.sub(&e.prev));
                e.prev = t;
                *s.by_transport.entry(e.transport as i32).or_default() += 1;
                s.sessions.push(SessionRate {
                    session: id,
                    transport: e.transport,
                    joined: e.joined,
                    rate,
                    total: t,
                });
            }
            s.total = total;
        }
        if !first {
            s.rate = scale(&s.total.sub(&m.prev_total));
        }
        m.prev_total = s.total;
        s.sessions.sort_by(|a, b| {
            let ra = a.rate.sum_in() + a.rate.sum_out();
            let rb = b.rate.sum_in() + b.rate.sum_out();
            rb.cmp(&ra).then(a.session.cmp(&b.session))
        });

        // CPU.
        if s.sys.cpu_ok {
            if !first && !m.prev_cpu.is_zero() {
                let used = s.sys.cpu.saturating_sub(m.prev_cpu).as_nanos() as f64;
                let pct = 100.0 * used / (dt as f64 * num_cpu() as f64);
                s.cpu_percent = pct.clamp(0.0, 100.0);
            }
            m.prev_cpu = s.sys.cpu;
        }

        // Histories.
        if !first {
            m.hist.cpu.push(s.cpu_percent.max(0.0));
            for k in 0..NUM_KINDS {
                m.hist.rx[k].push(s.rate.rx[k]);
                m.hist.tx[k].push(s.rate.tx[k]);
            }
            m.hist.dg_in.push(s.rate.dg_in);
            m.hist.dg_out.push(s.rate.dg_out);
            m.hist.tot_in.push(s.rate.sum_in());
            m.hist.tot_out.push(s.rate.sum_out());
        }
        m.hist.heap.push(s.sys.heap);
        m.hist.threads.push(s.sys.threads);
        if m.samples % LONG_EVERY == 0 {
            m.hist.long_heap.push(s.sys.heap);
            m.hist.long_threads.push(s.sys.threads);
        }

        // Event windows: per-second deltas of every cumulative counter the
        // probes read.
        let (warns, errs, store_errs, db_busy) = self.book.lock().unwrap().counts();
        let ld = |c: &AtomicU64| c.load(Ordering::Relaxed);
        m.event("rate-limited", ld(&self.events.rate_limited));
        m.event("voice-bandwidth", ld(&self.events.voice_over_bandwidth));
        m.event("auth-failed", ld(&self.events.auth_failed));
        m.event("banned", ld(&self.events.banned));
        m.event("slow-consumer", ld(&self.events.slow_consumer));
        m.event("frames-out", s.total.frames_out);
        m.event("dropped", s.total.dropped);
        m.event("log-warn", warns);
        m.event("log-error", errs);
        m.event("store-error", store_errs);
        m.event("db-busy", db_busy);
        m.event("share-over-bandwidth", vs.over_bandwidth);
        m.event("share-invalid", vs.invalid);
        m.event("share-congested", vs.congested);
        m.event("share-steps-down", vs.steps_down);
        m.event("share-steps-up", vs.steps_up);
        m.event("transcode-starts", vs.transcode_starts);
        m.event("transcode-invalid", vs.transcode_invalid);

        m.cur = s;
        m.prev_wall = now;
        m.prev_mono = mono;
        m.samples += 1;

        let e = probes::Env {
            now,
            s: m,
            cfg: cfg.as_ref(),
            backend: &b,
            certs: &certs,
            store: store.as_ref(),
        };
        probes::evaluate(&self.probes, problems, &e);
    }

    /// Writes what the monitor knows into `st`: everything except the
    /// overview's users, channels, sessions by transport and shares, the
    /// shares themselves and the sessions' names, channels and round trips
    /// (the state adds those). Before the first sample the numbers are zero.
    /// `cfg` is the configuration in effect (the state's: Go reads it from
    /// the backend, which here would lock the state again).
    pub fn fill(&self, st: &mut pb::ServerStatus, cfg: Option<&Config>) {
        let (b, _) = self.hooks();
        let inner = self.inner.lock().unwrap();
        let m = &inner.s;
        let s = &m.cur;
        let now = (self.now)();
        st.now_ms = now.div_euclid(1_000_000);
        st.sample_interval_ms = INTERVAL.as_millis() as u32;
        st.uptime_secs = ((now - self.start).max(0) / SEC) as u64;
        st.version = self.opts.version.clone();
        st.commit = self.opts.commit.clone();

        let ov = st.overview.get_or_insert_with(Default::default);
        ov.transcoders = s.video.transcoders;
        if b.transcoding {
            ov.max_transcoders = b.max_transcoders as u32;
        }
        ov.camera_transcoders = s.camera.transcoders;
        if b.transcoding && cfg.is_some_and(|c| c.camera && c.camera_transcode) {
            ov.max_camera_transcoders = b.max_camera_transcoders as u32;
        }
        ov.sessions_quic = s.transport(pb::SessionTransport::Quic) as u32;
        ov.sessions_relay = s.transport(pb::SessionTransport::Relay) as u32;
        ov.sessions_classic = s.transport(pb::SessionTransport::Classic) as u32;

        let sys = &s.sys;
        let mut ld = pb::ServerStatusLoad {
            cpu_percent: s.cpu_percent,
            cores: num_cpu() as u32,
            load1: -1.0,
            load5: -1.0,
            load15: -1.0,
            heap_bytes: sys.heap,
            runtime_bytes: sys.runtime_bytes,
            rss_bytes: sys.rss,
            system_memory_bytes: sys.mem_total,
            goroutines: sys.threads,
            gc_cycles: 0,
            gc_pause_max_us: 0,
            gc_pause_p99_us: 0,
            actor_queue: s.queue as u32,
            actor_queue_cap: s.qcap as u32,
            cpu_history: m.hist.cpu.all(),
            heap_history: m.hist.heap.all(),
            goroutine_history: m.hist.threads.all(),
            ..Default::default()
        };
        if sys.load_ok {
            (ld.load1, ld.load5, ld.load15) = (sys.load[0], sys.load[1], sys.load[2]);
        }
        if sys.disk_ok {
            (ld.disk_free_bytes, ld.disk_total_bytes) = (sys.disk_free, sys.disk_total);
        }
        st.load = Some(ld);

        let (in_h, out_h) = (m.hist.tot_in.all(), m.hist.tot_out.all());
        let (dg_in_h, dg_out_h) = (m.hist.dg_in.all(), m.hist.dg_out.all());
        let mut net = pb::ServerStatusNetwork {
            total: Some(pb::ServerTraffic {
                name: "total".into(),
                in_rate: s.rate.sum_in(),
                out_rate: s.rate.sum_out(),
                in_total: s.total.sum_in(),
                out_total: s.total.sum_out(),
                in_history: in_h.clone(),
                out_history: out_h.clone(),
            }),
            ..Default::default()
        };
        for k in KINDS {
            let i = k.idx();
            net.kinds.push(pb::ServerTraffic {
                name: k.name().into(),
                in_rate: s.rate.rx[i],
                out_rate: s.rate.tx[i],
                in_total: s.total.rx[i],
                out_total: s.total.tx[i],
                in_history: m.hist.rx[i].all(),
                out_history: m.hist.tx[i].all(),
            });
        }
        let st_in: Vec<u64> = in_h
            .iter()
            .zip(&dg_in_h)
            .map(|(a, b)| a.saturating_sub(*b))
            .collect();
        let st_out: Vec<u64> = out_h
            .iter()
            .zip(&dg_out_h)
            .map(|(a, b)| a.saturating_sub(*b))
            .collect();
        net.carriers = vec![
            pb::ServerTraffic {
                name: "datagrams".into(),
                in_rate: s.rate.dg_in,
                out_rate: s.rate.dg_out,
                in_total: s.total.dg_in,
                out_total: s.total.dg_out,
                in_history: dg_in_h,
                out_history: dg_out_h,
            },
            pb::ServerTraffic {
                name: "streams".into(),
                in_rate: s.rate.sum_in().saturating_sub(s.rate.dg_in),
                out_rate: s.rate.sum_out().saturating_sub(s.rate.dg_out),
                in_total: s.total.sum_in().saturating_sub(s.total.dg_in),
                out_total: s.total.sum_out().saturating_sub(s.total.dg_out),
                in_history: st_in,
                out_history: st_out,
            },
        ];
        net.uplink_bits = cfg.map_or(0, |c| c.uplink_bandwidth);
        for r in s.sessions.iter().take(MAX_SESSIONS) {
            let (rate, total) = (&r.rate, &r.total);
            net.sessions.push(pb::ServerStatusSession {
                session: r.session,
                transport: r.transport as i32,
                in_rate: rate.sum_in(),
                out_rate: rate.sum_out(),
                voice_in_rate: rate.rx[Kind::Voice.idx()],
                voice_out_rate: rate.tx[Kind::Voice.idx()],
                share_in_rate: rate.rx[Kind::ShareVideo.idx()] + rate.rx[Kind::ShareAudio.idx()],
                share_out_rate: rate.tx[Kind::ShareVideo.idx()] + rate.tx[Kind::ShareAudio.idx()],
                camera_in_rate: rate.rx[Kind::CameraVideo.idx()],
                camera_out_rate: rate.tx[Kind::CameraVideo.idx()],
                in_total: total.sum_in(),
                out_total: total.sum_out(),
                dropped: rate.dropped.min(u64::from(u32::MAX)) as u32,
                online_secs: ((now - r.joined).max(0) / SEC).min(i64::from(u32::MAX)) as u32,
                ..Default::default()
            });
        }
        st.network = Some(net);

        st.relay = Some(relay_status(&s.video));
        st.camera_relay = Some(relay_status(&s.camera));

        for pr in probes::problem_list(&inner.problems) {
            st.problems.push(pb::ServerProblem {
                id: pr.id.to_string(),
                severity: pr.sev as i32,
                title: pr.title.clone(),
                detail: pr.detail.clone(),
                advice: pr.advice.clone(),
                first_seen_ms: pr.first.div_euclid(1_000_000),
                last_seen_ms: pr.last.div_euclid(1_000_000),
                count: pr.count,
                active: pr.active,
            });
        }
        drop(inner);

        let book = self.book.lock().unwrap();
        for l in book.lines() {
            st.log.push(pb::ServerLogLine {
                time_ms: l.time.div_euclid(1_000_000),
                level: if l.error { "ERROR" } else { "WARN" }.into(),
                message: l.message.clone(),
                attrs: l.attrs.clone(),
            });
        }
        let (warns, errs, _, _) = book.counts();
        (st.log_warnings, st.log_errors) = (warns, errs);
    }
}

/// Removes a session's counters from the monitor when dropped.
pub struct Registration {
    m: Weak<Monitor>,
    session: u32,
    seq: u64,
}

impl Drop for Registration {
    fn drop(&mut self) {
        if let Some(m) = self.m.upgrade() {
            m.unregister(self.session, self.seq);
        }
    }
}

/// The sampler thread: one sample at once, then one every interval, and a
/// store check every 10 of them, until the monitor is gone.
fn run(weak: Weak<Monitor>) {
    let mut n = 0u64;
    loop {
        {
            let Some(m) = weak.upgrade() else { return };
            m.sample();
            if n % 10 == 1 {
                let w = weak.clone();
                let _ = std::thread::Builder::new()
                    .name("neo-store-check".into())
                    .spawn(move || {
                        if let Some(m) = w.upgrade() {
                            m.check_store();
                        }
                    });
            }
        }
        n += 1;
        std::thread::sleep(INTERVAL);
    }
}

/// The relay's counters of one kind of share.
fn relay_status(v: &VideoStats) -> pb::ServerStatusRelay {
    pb::ServerStatusRelay {
        frames: v.frames,
        forwarded: v.forwarded,
        invalid: v.invalid,
        over_bandwidth: v.over_bandwidth,
        wrong_share: v.wrong_share,
        superseded: v.superseded,
        congested: v.congested,
        steps_down: v.steps_down,
        steps_up: v.steps_up,
        switches: v.switches,
        transcode_starts: v.transcode_starts,
        transcode_frames: v.transcode_frames,
        transcode_invalid: v.transcode_invalid,
        audio: v.audio,
        audio_forwarded: v.audio_forwarded,
        audio_dropped: v.audio_dropped,
        audio_send_errors: v.audio_send_errors,
    }
}
