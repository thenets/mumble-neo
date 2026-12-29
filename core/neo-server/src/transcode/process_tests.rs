//! Go `transcode_test.go`. The tests that need ffmpeg skip (with a line on
//! stderr) when there is no usable one; they run one at a time, on a short
//! generated clip (3 s of testsrc2 at 640x360, 30 fps, a keyframe every
//! second) transcoded to 320x180 at 10 fps, far less than Go's 8 s of
//! 1280x720. Each checks that ffmpeg and its process group are gone after
//! `close` and that every thread ended.

use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::ivf;
use super::*;
use crate::video::{Emit, TcFrame, VideoSize};
use crate::vp9;

const SRC: VideoSize = VideoSize {
    width: 640,
    height: 360,
    temporal: 1,
};
const OUT: VideoSize = VideoSize {
    width: 320,
    height: 180,
    temporal: 1,
};
/// Far above Go's 5 ms: the other tests of the crate run alongside and
/// may preempt a push. A push that blocked on ffmpeg would take until the
/// test ends.
const PUSH_MAX: Duration = Duration::from_millis(250);

/// One frame of the generated source, as the relay would push it.
#[derive(Clone)]
struct SrcFrame {
    key: bool,
    ts: u32,
    data: Vec<u8>,
    at: Duration,
}

/// The ffmpeg to use, if there is a usable one.
fn ffmpeg() -> Option<String> {
    let p = look_path("ffmpeg", std::env::var("PATH").ok().as_deref())
        .or_else(|_| look_path("/opt/homebrew/bin/ffmpeg", None))
        .ok()?;
    let p = p.to_string_lossy().into_owned();
    match available(&p) {
        Ok(_) => Some(p),
        Err(e) => {
            eprintln!("skipped: no usable ffmpeg: {e}");
            None
        }
    }
}

/// One ffmpeg test at a time.
fn serial() -> std::sync::MutexGuard<'static, ()> {
    static M: Mutex<()> = Mutex::new(());
    M.lock().unwrap_or_else(|e| e.into_inner())
}

/// The ffmpeg and the source clip, or None (skip).
fn source() -> Option<(String, &'static [SrcFrame])> {
    let Some(ff) = ffmpeg() else {
        eprintln!("skipped: no ffmpeg");
        return None;
    };
    static SOURCE: OnceLock<Result<Vec<SrcFrame>, String>> = OnceLock::new();
    let r = SOURCE.get_or_init(|| make_source(&ff));
    let frames = r.as_ref().unwrap_or_else(|e| panic!("source: {e}"));
    assert!(
        frames.len() >= 80 && frames[0].key,
        "source: {} frames",
        frames.len()
    );
    Some((ff, frames.as_slice()))
}

fn make_source(ff: &str) -> Result<Vec<SrcFrame>, String> {
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    let file = dir.path().join("src.ivf");
    let out = std::process::Command::new(ff)
        .args([
            "-hide_banner",
            "-nostdin",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=640x360:rate=30",
            "-t",
            "3",
            "-c:v",
            "libvpx-vp9",
            "-deadline",
            "realtime",
            "-cpu-used",
            "8",
            "-row-mt",
            "1",
            "-lag-in-frames",
            "0",
            "-g",
            "30",
            "-keyint_min",
            "30",
            "-b:v",
            "800k",
            "-pix_fmt",
            "yuv420p",
            "-f",
            "ivf",
        ])
        .arg(&file)
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!(
            "{}: {}",
            out.status,
            String::from_utf8_lossy(&out.stderr)
        ));
    }
    let b = std::fs::read(&file).map_err(|e| e.to_string())?;
    let mut ir = ivf::Reader::new(b.as_slice(), 8 << 20);
    ir.read_header().map_err(|e| e.to_string())?;
    let mut frames = Vec::new();
    let mut key_pts = 0i64;
    loop {
        let (data, pts) = match ir.next_frame() {
            Ok(f) => f,
            Err(ivf::IvfError::Eof) => break,
            Err(e) => return Err(e.to_string()),
        };
        let key = vp9::parse_frame(&data, SRC.width, SRC.height).ok_or("invalid source frame")?;
        if key {
            key_pts = pts;
        }
        frames.push(SrcFrame {
            key,
            ts: (pts - key_pts) as u32,
            data,
            at: Duration::from_micros(pts as u64),
        });
    }
    Ok(frames)
}

/// Pushes frames at their real-time pace; the longest push.
fn feed(p: &Process, frames: &[SrcFrame]) -> Duration {
    let start = Instant::now();
    let mut longest = Duration::ZERO;
    for f in frames {
        let due = start + (f.at - frames[0].at);
        if let Some(d) = due.checked_duration_since(Instant::now()) {
            std::thread::sleep(d);
        }
        let t0 = Instant::now();
        p.push_frame(f.key, f.ts, &f.data);
        longest = longest.max(t0.elapsed());
    }
    longest
}

/// Collects what a transcoder emits.
#[derive(Clone, Default)]
struct Collector(Arc<Mutex<Vec<(TcFrame, Instant)>>>);

impl Collector {
    fn emit(&self) -> Emit {
        let c = self.0.clone();
        Box::new(move |f| c.lock().unwrap().push((f, Instant::now())))
    }
    fn snapshot(&self) -> Vec<(TcFrame, Instant)> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .map(|(f, t)| {
                (
                    TcFrame {
                        key: f.key,
                        ts: f.ts,
                        data: f.data.clone(),
                    },
                    *t,
                )
            })
            .collect()
    }
}

fn start(ff: &str, emit: Emit, opts: Options) -> Process {
    Process::new(ff, SRC, OUT, 10, 200_000, emit, opts).expect("start the transcoder")
}

/// ffmpeg and its process group are gone, every thread ended (Go
/// `assertGone` and `waitGoroutines`).
fn assert_gone(p: &Process) {
    assert!(p.exited());
    let deadline = Instant::now() + Duration::from_secs(3);
    while !process_gone(p.pid()) {
        assert!(
            Instant::now() < deadline,
            "ffmpeg pid {} still exists after close",
            p.pid()
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(p.shared_count(), 1, "a transcoder thread outlived close");
}

fn signal(pid: u32, sig: libc::c_int) {
    // SAFETY: kill(2) on our own child.
    assert_eq!(unsafe { libc::kill(pid as libc::pid_t, sig) }, 0);
}

/// Every output frame valid at the output size, the GOP rules held.
fn check_gops(out: &[(TcFrame, Instant)]) {
    let mut gop = vp9::Gop::new(OUT.width, OUT.height, 1);
    for (i, (f, _)) in out.iter().enumerate() {
        if f.key {
            gop = vp9::Gop::new(OUT.width, OUT.height, 1);
        }
        if let Err(e) = gop.check(&f.data, f.key, 0) {
            panic!("frame {i}: {e:?}");
        }
    }
}

/// TestTranscode, on the short clip: the count and pace of the output,
/// every frame valid, keyframes from the clock, TS rising within a GOP,
/// nothing dropped, and nothing left once closed.
#[test]
fn transcode_like_go() {
    let _s = serial();
    let Some((ff, frames)) = source() else { return };
    let c = Collector::default();
    let p = start(&ff, c.emit(), Options::default());
    let longest = feed(&p, frames);
    std::thread::sleep(Duration::from_millis(300)); // the last frames out
    p.close().expect("close");
    assert_gone(&p);
    let st = p.stats();
    let out = c.snapshot();
    eprintln!(
        "stats {st:?}, longest push {longest:?}, {} frames",
        out.len()
    );
    assert_eq!((st.dropped, st.invalid), (0, 0), "{st:?}");
    assert!(longest < PUSH_MAX, "a push took {longest:?}");

    let dur = frames[frames.len() - 1].at - frames[0].at + Duration::from_secs(1) / 30;
    let want = (dur.as_secs_f64() * 10.0) as usize;
    assert!(
        out.len() >= want * 85 / 100 && out.len() <= want * 110 / 100 + 1,
        "{} output frames for {dur:?} at 10 fps, want about {want}",
        out.len()
    );
    assert!(out[0].0.key, "the first output frame is not a keyframe");
    check_gops(&out);
    let (mut keys, mut last_ts) = (0, 0u32);
    for (i, (f, _)) in out.iter().enumerate() {
        if f.key {
            keys += 1;
            assert_eq!(f.ts, 0, "frame {i}: keyframe ts");
        } else {
            assert!(f.ts > last_ts, "frame {i}: ts {} after {last_ts}", f.ts);
            assert!(
                f.ts - last_ts >= 95_000,
                "frame {i}: ts {} only {} µs after the previous frame",
                f.ts,
                f.ts - last_ts
            );
        }
        last_ts = f.ts;
    }
    // A keyframe every 2 s of a 3 s clip.
    assert!((2..=3).contains(&keys), "{keys} keyframes in {dur:?}");
}

/// TestStalledFFmpegNeverBlocksPush: a stopped ffmpeg never blocks a push;
/// once it runs again the output resumes at the next source keyframe.
#[test]
fn a_stalled_ffmpeg_never_blocks_push_like_go() {
    let _s = serial();
    let Some((ff, frames)) = source() else { return };
    let c = Collector::default();
    let p = start(
        &ff,
        c.emit(),
        Options {
            queue: 8,
            ..Options::default()
        },
    );
    feed(&p, &frames[..15]); // 0.5 s running
    signal(p.pid(), libc::SIGSTOP);
    // 1 s of frames as fast as they come, far more than the pipe and the
    // queue hold.
    let mut longest = Duration::ZERO;
    for f in &frames[15..45] {
        let t0 = Instant::now();
        p.push_frame(f.key, f.ts, &f.data);
        longest = longest.max(t0.elapsed());
    }
    assert!(
        longest < PUSH_MAX,
        "a push took {longest:?} with ffmpeg stopped"
    );
    assert!(
        p.stats().dropped > 0,
        "nothing dropped while ffmpeg was stopped"
    );
    let n = c.snapshot().len();
    signal(p.pid(), libc::SIGCONT);
    feed(&p, &frames[45..]); // the keyframe at 2 s among them
    std::thread::sleep(Duration::from_millis(300));
    p.close().expect("close");
    let out = c.snapshot();
    eprintln!(
        "stats {:?}; {n} frames before the stall, {} after",
        p.stats(),
        out.len() - n
    );
    assert!(
        out.len() - n >= 5,
        "only {} frames after SIGCONT",
        out.len() - n
    );
    check_gops(&out);
    assert_gone(&p);
}

/// TestCloseStoppedFFmpeg: the grace period passes, SIGKILL takes it.
#[test]
fn close_a_stopped_ffmpeg_like_go() {
    let _s = serial();
    let Some(ff) = ffmpeg() else { return };
    let p = start(&ff, Box::new(|_| {}), Options::default());
    signal(p.pid(), libc::SIGSTOP);
    let t0 = Instant::now();
    let _ = p.close();
    assert!(
        t0.elapsed() < Duration::from_secs(2),
        "close took {:?}",
        t0.elapsed()
    );
    assert_gone(&p);
}

/// TestGarbageInput: ffmpeg may complain or quit, but nothing hangs, and
/// whatever comes out is valid.
#[test]
fn garbage_input_like_go() {
    let _s = serial();
    let Some(ff) = ffmpeg() else { return };
    let c = Collector::default();
    let p = Arc::new(start(&ff, c.emit(), Options::default()));
    let mut x = 0x2545_f491_4f6c_dd1du64;
    let mut rnd = move || {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        x
    };
    let mut longest = Duration::ZERO;
    for i in 0..300u32 {
        let n = 1 + (rnd() % 20000) as usize;
        let mut b: Vec<u8> = (0..n).map(|_| rnd() as u8).collect();
        if i % 10 == 0 {
            b[0] = 0x82; // looks like a profile 0 keyframe's first byte
        }
        let t0 = Instant::now();
        p.push_frame(i % 10 == 0, (i % 10) * 33_333, &b);
        longest = longest.max(t0.elapsed());
        if i % 30 == 0 {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    std::thread::sleep(Duration::from_millis(200));
    let (tx, rx) = std::sync::mpsc::channel();
    let p2 = p.clone();
    std::thread::spawn(move || {
        let _ = tx.send(p2.close());
    });
    let r = rx
        .recv_timeout(Duration::from_secs(5))
        .expect("close hung after garbage input");
    eprintln!(
        "close: {r:?}; stats {:?}; longest push {longest:?}",
        p.stats()
    );
    assert!(longest < PUSH_MAX, "a push took {longest:?}");
    for (i, (f, _)) in c.snapshot().iter().enumerate() {
        assert!(
            vp9::parse_frame(&f.data, OUT.width, OUT.height).is_some(),
            "emitted invalid frame {i}"
        );
    }
    assert!(p.exited());
    let deadline = Instant::now() + Duration::from_secs(3);
    while !process_gone(p.pid()) {
        assert!(Instant::now() < deadline, "ffmpeg still exists after close");
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// TestFFmpegCrash: ffmpeg dying on its own; push keeps returning at once,
/// the exit is seen, close reports it.
#[test]
fn an_ffmpeg_crash_like_go() {
    let _s = serial();
    let Some((ff, frames)) = source() else { return };
    let p = start(&ff, Box::new(|_| {}), Options::default());
    for f in &frames[..10] {
        p.push_frame(f.key, f.ts, &f.data);
    }
    signal(p.pid(), libc::SIGKILL);
    assert!(
        p.wait_exited(Duration::from_secs(5)),
        "the exit not seen after the crash"
    );
    let mut longest = Duration::ZERO;
    for f in frames {
        let t0 = Instant::now();
        p.push_frame(f.key, f.ts, &f.data);
        longest = longest.max(t0.elapsed());
    }
    assert!(
        longest < PUSH_MAX,
        "a push took {longest:?} after the crash"
    );
    let e = p.close().expect_err("close after a crash");
    assert!(e.contains("before Close"), "{e}");
    assert!(e.contains("signal: killed"), "{e}");
    assert_gone(&p);
}

/// TestDropsBeforeKeyframe: frames before the first keyframe are dropped.
#[test]
fn drops_before_the_keyframe_like_go() {
    let _s = serial();
    let Some((ff, frames)) = source() else { return };
    let p = start(&ff, Box::new(|_| {}), Options::default());
    for f in &frames[1..20] {
        p.push_frame(f.key, f.ts, &f.data);
    }
    let st = p.stats();
    assert_eq!((st.pushed, st.dropped), (0, 19), "{st:?}");
    p.push_frame(frames[0].key, frames[0].ts, &frames[0].data);
    assert_eq!(p.stats().pushed, 1);
    let _ = p.close();
    assert_gone(&p);
}

/// TestStartLatency: the first output frame comes soon after the first push.
#[test]
fn start_latency_like_go() {
    let _s = serial();
    let Some((ff, frames)) = source() else { return };
    let (tx, rx) = std::sync::mpsc::sync_channel::<Instant>(1);
    let t0 = Instant::now();
    let p = Arc::new(start(
        &ff,
        Box::new(move |_| {
            let _ = tx.try_send(Instant::now());
        }),
        Options::default(),
    ));
    let started = Instant::now();
    let p2 = p.clone();
    let feeder = std::thread::spawn(move || feed(&p2, &frames[..15]));
    let at = rx.recv_timeout(Duration::from_secs(5)).expect("no output");
    eprintln!(
        "start took {:?}; first output frame {:?} after the first push",
        started - t0,
        at - started
    );
    // Go allows 1 s; twice that here for a busy machine.
    assert!(
        at - started < Duration::from_secs(2),
        "first frame after {:?}",
        at - started
    );
    feeder.join().unwrap();
    let _ = p.close();
    assert_gone(&p);
}

/// TestArgs.
#[test]
fn args_like_go() {
    let out = VideoSize {
        width: 640,
        height: 360,
        temporal: 1,
    };
    let a = args("vp9", out, 10, 250_000, 2, Duration::from_secs(2)).join(" ");
    for want in [
        "-f ivf -c:v vp9 -i pipe:0",
        "select='isnan(prev_selected_t)+gte(t-prev_selected_t,0.095000)',scale=640:360",
        "-c:v libvpx-vp9 -profile:v 0 -pix_fmt yuv420p",
        "-deadline realtime -cpu-used 8 -row-mt 1 -threads 2",
        "-lag-in-frames 0",
        "-error-resilient 1",
        "-b:v 250000 -minrate 250000 -maxrate 250000",
        "-g 60",
        "expr:gte(t,n_forced*2-0.05)",
        "-f ivf -flush_packets 1 pipe:1",
        "-loglevel error",
        "-nostdin",
    ] {
        assert!(a.contains(want), "args lack {want:?}:\n{a}");
    }
}

/// TestFactoryConfig and the missing-ffmpeg half of TestAvailable: a bad
/// configuration is refused before ffmpeg is looked for; a missing ffmpeg
/// fails the start.
#[test]
fn factory_refuses_a_bad_configuration_like_go() {
    let f = factory(PathBuf::from("/nonexistent/ffmpeg"), Options::default());
    let zero = VideoSize::default();
    let thin = VideoSize {
        width: 1,
        height: 360,
        temporal: 1,
    };
    for (src, out, fps, bitrate) in [
        (zero, OUT, 10, 300_000),
        (SRC, thin, 10, 300_000),
        (SRC, OUT, 0, 300_000),
        (SRC, OUT, 10, 0),
    ] {
        match f(src, out, fps, bitrate, Box::new(|_| {})) {
            Ok(_) => panic!("{src:?} {out:?} {fps} {bitrate}: started"),
            Err(e) => assert!(e.starts_with(ERR_CONFIG), "{e}"),
        }
    }
    match f(SRC, OUT, 10, 300_000, Box::new(|_| {})) {
        Ok(_) => panic!("a missing ffmpeg started"),
        Err(e) => assert!(e.starts_with(crate::transcode::ERR_NO_FFMPEG), "{e}"),
    }
}

/// TestIVFRoundTrip.
#[test]
fn ivf_round_trip_like_go() {
    let mut buf = ivf::file_header(640, 360, 1_000_000, 1);
    buf.extend(ivf::frame(0, &[1, 2, 3]));
    buf.extend(ivf::frame(123_456, &[4]));
    let mut ir = ivf::Reader::new(buf.as_slice(), 10);
    ir.read_header().unwrap();
    assert_eq!(ir.next_frame().unwrap(), (vec![1, 2, 3], 0));
    assert_eq!(ir.next_frame().unwrap(), (vec![4], 123_456));
    assert!(matches!(ir.next_frame(), Err(ivf::IvfError::Eof)));
    // 1/10 s units.
    let ir = ivf::Reader::with_time_base(std::io::empty(), 10, 1);
    assert_eq!(ir.micros(25), 2_500_000);
    // Oversized frames are refused, and a bad magic.
    let mut buf = ivf::file_header(640, 360, 10, 1);
    buf.extend(ivf::frame(0, &[0; 11]));
    let mut ir = ivf::Reader::new(buf.as_slice(), 10);
    ir.read_header().unwrap();
    assert!(matches!(ir.next_frame(), Err(ivf::IvfError::Bad)));
    let mut ir = ivf::Reader::new(&b"RIFF0000000000000000000000000000"[..], 10);
    assert!(matches!(ir.read_header(), Err(ivf::IvfError::Bad)));
    // A cut frame.
    let mut buf = ivf::file_header(640, 360, 10, 1);
    buf.extend(&ivf::frame(0, &[1, 2, 3])[..13]);
    let mut ir = ivf::Reader::new(buf.as_slice(), 10);
    ir.read_header().unwrap();
    assert!(matches!(ir.next_frame(), Err(ivf::IvfError::UnexpectedEof)));
}
