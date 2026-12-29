//! One running transcoder: one ffmpeg child (Go: `transcode.Process`,
//! `transcode.New`, `sysproc_*.go`).
//!
//! ffmpeg is fed IVF on its stdin and read as IVF on its stdout; a crash or
//! a decoder bug stays in that process. Every output frame is validated
//! with [`crate::vp9`] against the output size before it is handed on,
//! exactly like client video. The child runs in its own process group (a
//! signal to the server's group, ^C in a terminal, does not reach it, and
//! the kill takes everything it might start); on Linux the kernel also
//! SIGKILLs it when the server dies (`PR_SET_PDEATHSIG`, set from one
//! spawning thread that lives as long as the process, as Go's runtime keeps
//! the thread that forked it).
//!
//! The threads are Go's goroutines: a writer (the queue to stdin), a reader
//! (stdout, validated and emitted), a logger (stderr at debug level) and a
//! reaper (waits for the child).

use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use super::ivf;
use crate::slog::{DEBUG, Log, WARN};
use crate::video::{Emit, TcFrame, Transcoder, TranscoderFactory, VideoSize};

/// The defaults of [`Options`] (Go: `DefaultThreads` ...).
pub const DEFAULT_THREADS: u32 = 2;
pub const DEFAULT_QUEUE: usize = 16;
pub const DEFAULT_KEYFRAME_INTERVAL: Duration = Duration::from_secs(2);
pub const DEFAULT_GRACE: Duration = Duration::from_millis(200);
/// Bounds one frame read from ffmpeg; anything larger means the stream is
/// out of sync (a 640x360 keyframe is a few KiB).
const MAX_OUTPUT_FRAME: usize = 4 << 20;

/// Go's `transcode.ErrConfig` text.
pub const ERR_CONFIG: &str = "transcode: bad configuration";

/// A test hook that sees a pts (µs).
pub type PtsHook = Arc<dyn Fn(i64) + Send + Sync>;

/// Tunes [`Process::new`] (Go: the `With*` options).
#[derive(Clone)]
pub struct Options {
    /// Where ffmpeg's stderr goes, at debug level, and the warnings.
    pub log: Option<Log>,
    /// The encoder's threads (the decoder runs on one: frame threading
    /// would delay every frame).
    pub threads: u32,
    /// How many source frames may wait for ffmpeg.
    pub queue: usize,
    /// The forced keyframe interval.
    pub key_int: Duration,
    /// How long `close` waits for ffmpeg to exit on its own after its
    /// stdin is closed before it SIGKILLs it.
    pub grace: Duration,
    /// Tests: a queued source frame's pts, and an output frame's pts.
    pub on_input: Option<PtsHook>,
    pub on_output: Option<PtsHook>,
}

impl Default for Options {
    fn default() -> Options {
        Options {
            log: None,
            threads: DEFAULT_THREADS,
            queue: DEFAULT_QUEUE,
            key_int: DEFAULT_KEYFRAME_INTERVAL,
            grace: DEFAULT_GRACE,
            on_input: None,
            on_output: None,
        }
    }
}

/// A transcoder's counters (Go `transcode.Stats`).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Stats {
    /// Source frames queued for ffmpeg; source frames refused (queue full,
    /// waiting for a keyframe, ffmpeg gone).
    pub pushed: u64,
    pub dropped: u64,
    /// Output frames handed to emit; output frames that failed validation;
    /// valid output frames dropped while waiting for a keyframe after an
    /// invalid one.
    pub emitted: u64,
    pub invalid: u64,
    pub skipped: u64,
}

#[derive(Default)]
struct Counters {
    pushed: AtomicU64,
    dropped: AtomicU64,
    emitted: AtomicU64,
    invalid: AtomicU64,
    skipped: AtomicU64,
}

fn bump(c: &AtomicU64) {
    c.fetch_add(1, Ordering::Relaxed);
}

/// Whether the child was reaped, and why it ended when that was before
/// `close`.
#[derive(Default)]
struct Exit {
    done: bool,
    err: Option<String>,
}

/// What the threads share with the process.
struct Shared {
    pid: u32,
    closed: AtomicBool,
    exit: Mutex<Exit>,
    exited: Condvar,
    c: Counters,
    log: Log,
    /// `component=transcode out=WxH@F bitrate=B`, after each line.
    attrs: String,
}

impl Shared {
    fn log(&self, level: &str, msg: &str) {
        (self.log)(&format!("{level}{msg} {}", self.attrs));
    }

    /// SIGKILLs the child's process group, unless it was reaped already
    /// (Go `killGroup`).
    fn kill_group(&self) {
        let e = self.exit.lock().unwrap();
        if !e.done {
            kill_group(self.pid);
        }
    }
}

#[cfg(unix)]
fn kill_group(pid: u32) {
    let pid = pid as libc::pid_t;
    // SAFETY: kill only sends a signal.
    unsafe {
        if libc::kill(-pid, libc::SIGKILL) != 0 {
            libc::kill(pid, libc::SIGKILL);
        }
    }
}

#[cfg(not(unix))]
fn kill_group(_pid: u32) {}

/// Whether neither the process `pid` nor its process group exists any more
/// (reaped, not a zombie). For tests that check no ffmpeg outlives them.
#[cfg(unix)]
pub fn process_gone(pid: u32) -> bool {
    let pid = pid as libc::pid_t;
    let gone = |p: libc::pid_t| {
        // SAFETY: signal 0 only checks that the target exists.
        let r = unsafe { libc::kill(p, 0) };
        r != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    };
    gone(pid) && gone(-pid)
}

#[cfg(not(unix))]
pub fn process_gone(_pid: u32) -> bool {
    true
}

/// Puts the child in its own process group and, on Linux, asks the kernel
/// to SIGKILL it when the server dies (Go `configure`).
fn configure(cmd: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
        #[cfg(target_os = "linux")]
        // SAFETY: prctl is async-signal-safe; nothing else runs between
        // fork and exec.
        unsafe {
            cmd.pre_exec(|| {
                if libc::prctl(
                    libc::PR_SET_PDEATHSIG,
                    libc::SIGKILL as libc::c_ulong,
                    0 as libc::c_ulong,
                    0 as libc::c_ulong,
                    0 as libc::c_ulong,
                ) == -1
                {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
}

type SpawnReq = (Command, std::sync::mpsc::Sender<std::io::Result<Child>>);

/// Starts `cmd`. On Linux from one thread that never exits: the parent
/// death signal fires when the thread that forked the child ends, and the
/// threads the relay runs on come and go.
fn spawn(mut cmd: Command) -> std::io::Result<Child> {
    if !cfg!(target_os = "linux") {
        return cmd.spawn();
    }
    static SPAWNER: std::sync::OnceLock<Mutex<std::sync::mpsc::Sender<SpawnReq>>> =
        std::sync::OnceLock::new();
    let tx = SPAWNER.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<SpawnReq>();
        std::thread::Builder::new()
            .name("transcode-spawn".into())
            .spawn(move || {
                for (mut cmd, reply) in rx {
                    let _ = reply.send(cmd.spawn());
                }
            })
            .expect("transcode: spawn thread");
        Mutex::new(tx)
    });
    let (reply, r) = std::sync::mpsc::channel();
    tx.lock()
        .unwrap()
        .send((cmd, reply))
        .map_err(|_| std::io::Error::other("transcode: spawn thread gone"))?;
    r.recv()
        .map_err(|_| std::io::Error::other("transcode: spawn thread gone"))?
}

/// Go's text for how a child ended (`exec.ExitError`).
fn exit_text(st: &std::io::Result<std::process::ExitStatus>) -> String {
    let st = match st {
        Ok(s) => s,
        Err(e) => return e.to_string(),
    };
    if st.success() {
        return "exited".into();
    }
    if let Some(c) = st.code() {
        return format!("exit status {c}");
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(s) = st.signal() {
            let name = match s {
                1 => "hangup".to_string(),
                2 => "interrupt".to_string(),
                6 => "aborted".to_string(),
                9 => "killed".to_string(),
                11 => "segmentation fault".to_string(),
                13 => "broken pipe".to_string(),
                15 => "terminated".to_string(),
                n => format!("signal {n}"),
            };
            return format!("signal: {name}");
        }
    }
    st.to_string()
}

/// Push's state (Go: under `Process.mu`).
#[derive(Default)]
struct PushState {
    /// A source keyframe was queued; drop until the next source keyframe.
    started: bool,
    need_key: bool,
    gop_base: i64,
    last_pts: i64,
    last_push: Option<Instant>,
}

/// One running transcoder: one ffmpeg child.
pub struct Process {
    sh: Arc<Shared>,
    opts: Options,
    /// The writer's queue; `None` once closed.
    tx: Mutex<Option<SyncSender<Vec<u8>>>>,
    push: Mutex<PushState>,
    threads: Mutex<Vec<JoinHandle<()>>>,
    /// Close's result, once it ran.
    closed: Mutex<Option<Result<(), String>>>,
}

fn dims_ok(s: VideoSize) -> bool {
    (2..=65535).contains(&s.width) && (2..=65535).contains(&s.height)
}

/// ffmpeg's command line (without the program name) for a decoder ("vp9"
/// or "libvpx-vp9") and an output of `out`'s size at `fps` and `bitrate`
/// (Go `transcode.Args`).
pub fn args(
    decoder: &str,
    out: VideoSize,
    fps: u32,
    bitrate: u32,
    threads: u32,
    key_int: Duration,
) -> Vec<String> {
    let gop = ((key_int.as_secs_f64() * f64::from(fps)).round() as i64).max(1);
    let br = bitrate.to_string();
    let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    let mut a = s(&["-hide_banner", "-nostdin", "-nostats", "-loglevel", "error"]);
    // Input: IVF, said up front, and stream probing cut to the first
    // packet. Not -fflags nobuffer: it throws away the packets probing
    // read, the source keyframe among them, and nothing comes out until
    // the next one.
    a.extend(s(&[
        "-probesize",
        "32",
        "-analyzeduration",
        "1",
        "-fpsprobesize",
        "0",
        "-flags",
        "low_delay",
        // Decoder: frame threading would hold frames back.
        "-threads",
        "1",
        "-f",
        "ivf",
        "-c:v",
        decoder,
        "-i",
        "pipe:0",
        "-map",
        "0:v:0",
        "-an",
        "-sn",
        "-dn",
    ]));
    // Cap the rate with select, not fps: fps holds every frame until the
    // next one shows when its slot ends; select decides on the frame
    // itself. A frame is kept when at least 95% of an output interval
    // passed since the last kept one, so a 30 fps source gives exactly
    // every third frame.
    a.push("-vf".into());
    a.push(format!(
        "select='isnan(prev_selected_t)+gte(t-prev_selected_t,{:.6})',scale={}:{}:flags=bilinear,format=yuv420p",
        0.95 / f64::from(fps),
        out.width,
        out.height
    ));
    a.extend(s(&[
        "-filter_threads",
        "1",
        "-fps_mode",
        "passthrough",
        "-c:v",
        "libvpx-vp9",
        "-profile:v",
        "0",
        "-pix_fmt",
        "yuv420p",
        "-deadline",
        "realtime",
        "-cpu-used",
        "8",
        "-row-mt",
        "1",
        "-threads",
    ]));
    a.push(threads.to_string());
    a.extend(s(&[
        "-lag-in-frames",
        "0",
        "-auto-alt-ref",
        "0",
        "-error-resilient",
        "1",
    ]));
    // CBR: minrate = maxrate = target; a half-second buffer.
    a.extend([
        "-b:v".into(),
        br.clone(),
        "-minrate".into(),
        br.clone(),
        "-maxrate".into(),
        br,
        "-bufsize".into(),
        (bitrate / 2).max(1000).to_string(),
    ]);
    // Keyframes come from the clock (force_key_frames, every key_int of
    // source time); -g, which counts frames and so drifts with the
    // selected rate, is only a backstop well behind it. Half an output
    // interval early, so the frame nearest each mark takes it rather than
    // the one after.
    a.push("-g".into());
    a.push((3 * gop).to_string());
    a.push("-force_key_frames".into());
    a.push(format!(
        "expr:gte(t,n_forced*{}-{})",
        key_int.as_secs_f64(),
        0.5 / f64::from(fps)
    ));
    a.extend(s(&["-f", "ivf", "-flush_packets", "1", "pipe:1"]));
    a
}

impl Process {
    /// Starts a transcoder (Go `transcode.New`): ffmpeg decodes frames of
    /// size `src` pushed with [`Process::push`] and encodes them at `out`'s
    /// size, `fps` frames a second and about `bitrate` bits a second, with
    /// a keyframe every `key_int`. `emit` is called, from one thread, with
    /// every valid output frame; it must not call `close`, and it is never
    /// called after `close` returns.
    pub fn new(
        ffmpeg: &str,
        src: VideoSize,
        out: VideoSize,
        fps: u32,
        bitrate: u32,
        emit: Emit,
        mut opts: Options,
    ) -> Result<Process, String> {
        opts.threads = opts.threads.max(1);
        opts.queue = opts.queue.max(1);
        if opts.key_int.is_zero() {
            opts.key_int = DEFAULT_KEYFRAME_INTERVAL;
        }
        if !dims_ok(src) || !dims_ok(out) || !(1..=240).contains(&fps) || bitrate < 1000 {
            return Err(format!(
                "{ERR_CONFIG}: src {}x{} out {}x{} fps {fps} bitrate {bitrate}",
                src.width, src.height, out.width, out.height
            ));
        }
        let (path, decoder) = super::probe(ffmpeg)?;
        let log = opts.log.clone().unwrap_or_else(|| Arc::new(|_: &str| {}));
        let mut cmd = Command::new(&path);
        cmd.args(args(
            &decoder,
            out,
            fps,
            bitrate,
            opts.threads,
            opts.key_int,
        ))
        // No inherited AV_LOG_FORCE_* and the like.
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        configure(&mut cmd);
        let mut child = spawn(cmd).map_err(|e| format!("transcode: start ffmpeg: {e}"))?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let (Some(stdin), Some(stdout), Some(stderr)) = (stdin, stdout, stderr) else {
            kill_group(child.id());
            let _ = child.wait();
            return Err("transcode: start ffmpeg: no pipes".into());
        };
        let sh = Arc::new(Shared {
            pid: child.id(),
            closed: AtomicBool::new(false),
            exit: Mutex::new(Exit::default()),
            exited: Condvar::new(),
            c: Counters::default(),
            log,
            attrs: format!(
                "component=transcode out={}x{}@{fps} bitrate={bitrate}",
                out.width, out.height
            ),
        });
        let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(opts.queue);
        // The file header goes first; push only queues frames after it.
        let header = ivf::file_header(src.width, src.height, 1_000_000, 1);
        // Like goroutines, the threads are assumed to start (a failure is
        // the process running out of resources).
        let thread = |n: &str, f: Box<dyn FnOnce() + Send>| {
            std::thread::Builder::new()
                .name(format!("transcode-{n}"))
                .spawn(f)
                .expect("transcode: start a thread")
        };
        let (s1, s2, s3, s4) = (sh.clone(), sh.clone(), sh.clone(), sh.clone());
        let on_output = opts.on_output.clone();
        let threads = vec![
            thread(
                "write",
                Box::new(move || write_loop(&s1, stdin, header, rx)),
            ),
            thread(
                "read",
                Box::new(move || read_loop(&s2, stdout, out, emit, on_output)),
            ),
            thread("log", Box::new(move || log_loop(&s3, stderr))),
            thread("reap", Box::new(move || reap(&s4, child))),
        ];
        Ok(Process {
            sh,
            opts,
            tx: Mutex::new(Some(tx)),
            push: Mutex::new(PushState {
                need_key: true,
                ..PushState::default()
            }),
            threads: Mutex::new(threads),
            closed: Mutex::new(None),
        })
    }

    /// The ffmpeg process id (its process group's too).
    pub fn pid(&self) -> u32 {
        self.sh.pid
    }

    /// Whether ffmpeg has ended (by `close` or on its own).
    pub fn exited(&self) -> bool {
        self.sh.exit.lock().unwrap().done
    }

    /// Waits up to `d` for ffmpeg to end; whether it did.
    pub fn wait_exited(&self, d: Duration) -> bool {
        let e = self.sh.exit.lock().unwrap();
        let (e, _) = self
            .sh
            .exited
            .wait_timeout_while(e, d, |e| !e.done)
            .unwrap();
        e.done
    }

    /// The counters.
    pub fn stats(&self) -> Stats {
        let c = &self.sh.c;
        let l = |a: &AtomicU64| a.load(Ordering::Relaxed);
        Stats {
            pushed: l(&c.pushed),
            dropped: l(&c.dropped),
            emitted: l(&c.emitted),
            invalid: l(&c.invalid),
            skipped: l(&c.skipped),
        }
    }

    /// Queues a source frame (a frame of the source layer as relayed: `ts`
    /// in µs since its GOP's keyframe). It never blocks: when ffmpeg is
    /// behind and the queue is full the frame is dropped, and so is
    /// everything after it up to the next source keyframe, the first point
    /// the decoder can restart cleanly from. Frames before the first
    /// keyframe are dropped too. `data` is copied.
    pub fn push_frame(&self, key: bool, ts: u32, data: &[u8]) {
        if self.sh.closed.load(Ordering::SeqCst) || data.is_empty() {
            bump(&self.sh.c.dropped);
            return;
        }
        let mut st = self.push.lock().unwrap();
        let now = Instant::now();
        if key {
            // Source pts keep increasing across GOPs: a new GOP starts after
            // the last frame by the wall time between the two pushes (at
            // least 1 ms), whatever its own ts says.
            let mut base = 0i64;
            if st.started {
                let since = st
                    .last_push
                    .map_or(0, |t| now.duration_since(t).as_micros() as i64);
                base = st.last_pts + since.max(1000);
            }
            st.gop_base = base - i64::from(ts);
        } else if st.need_key {
            bump(&self.sh.c.dropped);
            return;
        }
        let mut pts = st.gop_base + i64::from(ts);
        if st.started && pts <= st.last_pts {
            pts = st.last_pts + 1;
        }
        let sent = match self.tx.lock().unwrap().as_ref() {
            Some(tx) => match tx.try_send(ivf::frame(pts, data)) {
                Ok(()) => true,
                Err(TrySendError::Full(_) | TrySendError::Disconnected(_)) => false,
            },
            None => false,
        };
        if sent {
            bump(&self.sh.c.pushed);
            if let Some(f) = &self.opts.on_input {
                f(pts);
            }
            (st.started, st.need_key) = (true, false);
            (st.last_pts, st.last_push) = (pts, Some(now));
        } else {
            bump(&self.sh.c.dropped);
            st.need_key = true;
        }
    }

    /// Stops the transcoder (Go `Close`): closes ffmpeg's stdin, gives it
    /// the grace period to exit, SIGKILLs its process group, reaps it and
    /// waits for every thread. An error only if ffmpeg had ended on its own
    /// before. Idempotent; safe to call concurrently with `push_frame`.
    pub fn close(&self) -> Result<(), String> {
        let mut done = self.closed.lock().unwrap();
        if let Some(r) = done.as_ref() {
            return r.clone();
        }
        self.sh.closed.store(true, Ordering::SeqCst);
        // The writer ends and drops stdin: ffmpeg sees its end. (One blocked
        // in a write on a stalled ffmpeg ends when the kill closes the pipe.)
        self.tx.lock().unwrap().take();
        if !self.wait_exited(self.opts.grace) {
            self.sh.kill_group();
            let e = self.sh.exit.lock().unwrap();
            drop(self.sh.exited.wait_while(e, |e| !e.done).unwrap());
        }
        // The group is gone, so are the writers of the pipes: the readers
        // reach their ends.
        for t in self.threads.lock().unwrap().drain(..) {
            let _ = t.join();
        }
        let r = match self.sh.exit.lock().unwrap().err.clone() {
            Some(e) => Err(e),
            None => Ok(()),
        };
        *done = Some(r.clone());
        r
    }

    /// The threads' share of the process, for tests (1 once they ended).
    #[cfg(test)]
    pub(super) fn shared_count(&self) -> usize {
        Arc::strong_count(&self.sh)
    }
}

impl Drop for Process {
    /// A transcoder dropped without `close` still ends its ffmpeg.
    fn drop(&mut self) {
        let _ = self.close();
    }
}

impl Transcoder for Process {
    fn push(&self, key: bool, ts: u32, data: &[u8]) {
        self.push_frame(key, ts, data);
    }
    fn close(&self) -> Result<(), String> {
        Process::close(self)
    }
}

/// Feeds ffmpeg's stdin from the queue (Go `writeLoop`).
fn write_loop(
    sh: &Shared,
    mut stdin: std::process::ChildStdin,
    header: Vec<u8>,
    rx: Receiver<Vec<u8>>,
) {
    let mut failed = stdin.write_all(&header).err();
    if failed.is_none() {
        for b in rx.iter() {
            if sh.closed.load(Ordering::SeqCst) {
                return; // stdin drops: ffmpeg sees its end
            }
            if let Err(e) = stdin.write_all(&b) {
                failed = Some(e);
                break;
            }
        }
    }
    if let Some(e) = failed {
        if !sh.closed.load(Ordering::SeqCst) {
            sh.log(DEBUG, &format!("ffmpeg stdin err={:?}", e.to_string()));
        }
        drop(stdin);
        // ffmpeg is gone: drain so push keeps dropping cheaply rather than
        // filling the queue, until close.
        for _ in rx.iter() {
            bump(&sh.c.dropped);
        }
    }
}

/// Parses ffmpeg's IVF output, validates each frame and emits it (Go
/// `readLoop`).
fn read_loop(
    sh: &Shared,
    stdout: std::process::ChildStdout,
    out: VideoSize,
    emit: Emit,
    on_output: Option<PtsHook>,
) {
    let mut ir = ivf::Reader::new(BufReader::with_capacity(64 << 10, stdout), MAX_OUTPUT_FRAME);
    let mut err = ir.read_header().err();
    let mut need_key = true;
    let mut key_pts = 0i64;
    while err.is_none() {
        let (data, pts) = match ir.next_frame() {
            Ok(f) => f,
            Err(e) => {
                err = Some(e);
                break;
            }
        };
        let key = match crate::vp9::parse_frame(&data, out.width, out.height) {
            None => {
                bump(&sh.c.invalid);
                need_key = true;
                sh.log(DEBUG, &format!("invalid output frame bytes={}", data.len()));
                continue;
            }
            Some(true) => {
                (need_key, key_pts) = (false, pts);
                true
            }
            Some(false) if need_key => {
                bump(&sh.c.skipped);
                continue;
            }
            Some(false) => false,
        };
        if let Some(f) = &on_output {
            f(pts);
        }
        let ts = (pts - key_pts).clamp(0, i64::from(u32::MAX)) as u32;
        if sh.closed.load(Ordering::SeqCst) {
            continue; // keep draining until ffmpeg is gone
        }
        bump(&sh.c.emitted);
        emit(TcFrame { key, ts, data });
    }
    if !sh.closed.load(Ordering::SeqCst) && !matches!(err, Some(ivf::IvfError::Eof) | None) {
        // Out of sync with ffmpeg: nothing more can be trusted. Killing it
        // lets the reaper see the end.
        let e = err.map(|e| e.to_string()).unwrap_or_default();
        sh.log(
            WARN,
            &format!("ffmpeg output unreadable; stopping the transcoder err={e:?}"),
        );
        sh.kill_group();
    }
    // Until every writer is gone.
    let _ = std::io::copy(&mut ir.into_inner(), &mut std::io::sink());
}

/// Logs ffmpeg's stderr, a line at a time, at debug level (Go `logLoop`).
fn log_loop(sh: &Shared, stderr: std::process::ChildStderr) {
    let mut r = BufReader::with_capacity(4096, stderr);
    let mut line = Vec::new();
    loop {
        line.clear();
        // At most 64 KiB a line, as Go's scanner.
        match r.by_ref().take(64 << 10).read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let s = String::from_utf8_lossy(&line);
                let s = s.trim();
                if !s.is_empty() {
                    sh.log(DEBUG, &format!("ffmpeg line={s:?}"));
                }
            }
        }
    }
    let _ = std::io::copy(&mut r, &mut std::io::sink());
}

/// Waits for ffmpeg to exit (Go `reap`).
fn reap(sh: &Shared, mut child: Child) {
    let st = child.wait();
    let mut e = sh.exit.lock().unwrap();
    if !sh.closed.load(Ordering::SeqCst) {
        let why = exit_text(&st);
        sh.log(WARN, &format!("ffmpeg ended err={why:?}"));
        e.err = Some(format!("transcode: ffmpeg ended before Close: {why}"));
    }
    e.done = true;
    sh.exited.notify_all();
}

/// A constructor of the relay's transcoders running the ffmpeg at `path`
/// (Go `transcode.Factory`).
pub fn factory(path: PathBuf, opts: Options) -> TranscoderFactory {
    let ffmpeg = path.to_string_lossy().into_owned();
    Arc::new(move |src, out, fps, bitrate, emit| {
        let p = Process::new(&ffmpeg, src, out, fps, bitrate, emit, opts.clone())?;
        Ok(Arc::new(p) as Arc<dyn Transcoder>)
    })
}
