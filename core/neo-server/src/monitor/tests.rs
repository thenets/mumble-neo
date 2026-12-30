//! Go: `monitor/monitor_test.go`, case for case.

use std::sync::atomic::AtomicI64;

use super::*;
use pb::ServerProblemSeverity as Sev;

/// 2026-10-28 12:00:00 UTC.
const T0: Ns = 1_793_188_800 * SEC;

/// A monitor on a fake clock with a scripted process reader.
struct Fx {
    m: Arc<Monitor>,
    clock: Arc<AtomicI64>,
    sys: Arc<Mutex<SysSample>>,
    vs: Arc<Mutex<VideoStats>>,
    cfg: Arc<Mutex<Config>>,
}

impl Fx {
    fn new() -> Fx {
        let clock = Arc::new(AtomicI64::new(T0));
        let c = clock.clone();
        let now: Clock = Arc::new(move || c.load(Ordering::SeqCst));
        let m = Arc::new(Monitor::new(Options {
            version: "v1.2.3".into(),
            commit: "abc1234".into(),
            now: Some(now.clone()),
            mono: Some(now),
            ..Default::default()
        }));
        let sys = Arc::new(Mutex::new(SysSample::default()));
        let s = sys.clone();
        m.set_sys(Box::new(move |_| *s.lock().unwrap()));
        let f = Fx {
            m,
            clock,
            sys,
            vs: Arc::default(),
            cfg: Arc::new(Mutex::new(Config::default())),
        };
        f.m.set_backend(f.backend());
        f
    }

    /// The configuration and the screen sharing counters of the fixture.
    fn backend(&self) -> Backend {
        let (c, v) = (self.cfg.clone(), self.vs.clone());
        Backend {
            config: Some(Arc::new(move || Some(c.lock().unwrap().clone()))),
            video: Some(Arc::new(move || *v.lock().unwrap())),
            ..Default::default()
        }
    }

    fn now(&self) -> Ns {
        self.clock.load(Ordering::SeqCst)
    }

    /// Advances the clock one interval and samples.
    fn tick(&self) {
        self.clock.fetch_add(INTERVAL_NS, Ordering::SeqCst);
        self.m.sample();
    }

    fn ticks(&self, n: usize) {
        for _ in 0..n {
            self.tick();
        }
    }

    fn sys(&self, f: impl FnOnce(&mut SysSample)) {
        f(&mut self.sys.lock().unwrap());
    }

    fn status(&self) -> pb::ServerStatus {
        let mut st = pb::ServerStatus::default();
        let cfg = self.cfg.lock().unwrap().clone();
        self.m.fill(&mut st, Some(&cfg));
        st
    }

    fn problem(&self, id: &str) -> Option<pb::ServerProblem> {
        self.status().problems.into_iter().find(|p| p.id == id)
    }

    #[track_caller]
    fn want_active(&self, id: &str, sev: Sev) -> pb::ServerProblem {
        match self.problem(id) {
            Some(p) if p.active && p.severity == sev as i32 => p,
            p => panic!("{id}: got {p:?}, want active {sev:?}"),
        }
    }

    #[track_caller]
    fn want_quiet(&self, id: &str) {
        if let Some(p) = self.problem(id).filter(|p| p.active) {
            panic!("{id}: active {p:?}, want none");
        }
    }
}

fn traffic<'a>(n: &'a pb::ServerStatusNetwork, name: &str) -> &'a pb::ServerTraffic {
    n.kinds.iter().find(|k| k.name == name).unwrap()
}

#[test]
fn traffic_rates_and_totals() {
    let f = Fx::new();
    let (a, b) = (Arc::new(Counters::default()), Arc::new(Counters::default()));
    let _ra = f.m.register(1, a.clone(), pb::SessionTransport::Quic);
    let rb = f.m.register(2, b.clone(), pb::SessionTransport::Relay);
    f.tick(); // baseline

    a.datagram_in(Kind::Voice, 1000);
    a.datagram_out(Kind::Voice, 3000);
    a.add_out(Kind::ShareVideo, 50000);
    b.add_in(Kind::Control, 200);
    b.frame_out(Kind::ShareAudio, 400);
    b.dropped();
    f.tick();

    let st = f.status();
    assert_eq!(
        (st.version.as_str(), st.commit.as_str(), st.uptime_secs),
        ("v1.2.3", "abc1234", 2)
    );
    assert_eq!(
        (st.now_ms, st.sample_interval_ms),
        (f.now() / 1_000_000, 1000)
    );
    let n = st.network.unwrap();
    let total = n.total.as_ref().unwrap();
    assert_eq!((total.in_rate, total.out_rate), (1200, 53400));
    assert_eq!(n.kinds.len(), NUM_KINDS);
    assert_eq!(
        (
            traffic(&n, "voice").in_rate,
            traffic(&n, "voice").out_rate,
            traffic(&n, "share-video").out_rate,
            traffic(&n, "control").in_rate,
            traffic(&n, "share-audio").out_rate,
        ),
        (1000, 3000, 50000, 200, 400)
    );
    let c = &n.carriers;
    assert_eq!(
        (
            c[0].name.as_str(),
            c[0].in_rate,
            c[0].out_rate,
            c[1].in_rate,
            c[1].out_rate
        ),
        ("datagrams", 1000, 3000, 200, 50400)
    );
    // Busiest first.
    assert_eq!(n.sessions.len(), 2);
    let (s1, s2) = (&n.sessions[0], &n.sessions[1]);
    assert_eq!(
        (
            s1.session,
            s1.voice_in_rate,
            s1.share_out_rate,
            s1.online_secs
        ),
        (1, 1000, 50000, 2)
    );
    assert_eq!(
        (s2.dropped, s2.share_out_rate, s2.transport),
        (1, 400, pb::SessionTransport::Relay as i32)
    );
    let ov = st.overview.unwrap();
    assert_eq!((ov.sessions_quic, ov.sessions_relay), (1, 1));

    // A quiet second: rates drop to zero, totals stay; a session leaving
    // keeps its bytes in the totals.
    drop(rb);
    f.tick();
    let n = f.status().network.unwrap();
    let t = n.total.unwrap();
    assert_eq!(
        (
            t.in_rate,
            t.out_rate,
            t.in_total,
            t.out_total,
            n.sessions.len()
        ),
        (0, 0, 1200, 53400, 1)
    );
    assert_eq!(t.out_history, vec![53400, 0]);
}

#[test]
fn a_session_id_that_comes_back_keeps_its_new_counters() {
    let f = Fx::new();
    let old =
        f.m.register(1, Arc::new(Counters::default()), pb::SessionTransport::Quic);
    let c = Arc::new(Counters::default());
    let _new = f.m.register(1, c.clone(), pb::SessionTransport::Relay);
    drop(old); // the earlier registration's guard: not the live one
    c.add_in(Kind::Control, 10);
    f.tick();
    let n = f.status().network.unwrap();
    assert_eq!(n.sessions.len(), 1);
    assert_eq!(n.sessions[0].transport, pb::SessionTransport::Relay as i32);
}

#[test]
fn histories_keep_a_minute() {
    let f = Fx::new();
    f.ticks(HISTORY_LEN + 25);
    let st = f.status();
    let (n, l) = (st.network.unwrap(), st.load.unwrap());
    assert_eq!(
        (
            n.total.unwrap().in_history.len(),
            l.cpu_history.len(),
            l.heap_history.len(),
            l.goroutine_history.len()
        ),
        (HISTORY_LEN, HISTORY_LEN, HISTORY_LEN, HISTORY_LEN)
    );
}

#[test]
fn load_numbers() {
    let f = Fx::new();
    f.sys(|s| {
        *s = SysSample {
            cpu_ok: true,
            cpu: Duration::from_secs(1),
            heap: 10 << 20,
            rss: 50 << 20,
            runtime_bytes: 50 << 20,
            mem_total: 1 << 30,
            threads: 42,
            load: [0.5, 0.4, 0.3],
            load_ok: true,
            disk_ok: true,
            disk_free: 5 << 30,
            disk_total: 10 << 30,
        }
    });
    f.tick();
    // Half of every core.
    f.sys(|s| s.cpu += Duration::from_millis(500) * num_cpu() as u32);
    f.tick();
    let l = f.status().load.unwrap();
    assert!(
        (49.0..=51.0).contains(&l.cpu_percent),
        "cpu {}",
        l.cpu_percent
    );
    assert_eq!(
        (
            l.heap_bytes,
            l.rss_bytes,
            l.runtime_bytes,
            l.system_memory_bytes,
            l.goroutines,
            l.load1,
            l.load15,
            l.disk_free_bytes,
            l.cores as usize,
            l.gc_cycles
        ),
        (
            10 << 20,
            50 << 20,
            50 << 20,
            1 << 30,
            42,
            0.5,
            0.3,
            5 << 30,
            num_cpu(),
            0
        )
    );
    // Unknown on this platform: -1 / 0.
    f.sys(|s| *s = SysSample::default());
    f.tick();
    let l = f.status().load.unwrap();
    assert_eq!(
        (l.cpu_percent, l.load1, l.rss_bytes, l.disk_total_bytes),
        (-1.0, -1.0, 0, 0)
    );
}

#[test]
fn log_tap() {
    let f = Fx::new();
    let out = Arc::new(Mutex::new(String::new()));
    let o = out.clone();
    let next = crate::slog::Logger::new(
        "error",
        "text",
        Box::new(move |rec| o.lock().unwrap().push_str(rec)),
    )
    .into_log();
    let log = f.m.log_tap(next);
    log("hello");
    log("WARN slow write session=7 db.took=\"2 s\"");
    log("ERROR state: store settings err=\"sqlite: disk I/O error\"");
    log("ERROR store: GetMeta err=\"database is locked (5) (SQLITE_BUSY)\"");

    // The next log still filters by its own level.
    let passed = out.lock().unwrap().clone();
    assert!(
        !passed.contains("hello")
            && !passed.contains("slow write")
            && passed.contains("store settings"),
        "passed through: {passed:?}"
    );
    f.tick();
    let st = f.status();
    assert_eq!((st.log_warnings, st.log_errors, st.log.len()), (1, 2, 3));
    let l = &st.log[0];
    assert_eq!(
        (
            l.level.as_str(),
            l.message.as_str(),
            l.attrs.as_str(),
            l.time_ms
        ),
        (
            "WARN",
            "slow write",
            "session=7 db.took=\"2 s\"",
            T0 / 1_000_000
        )
    );
    assert_eq!(st.log[2].level, "ERROR");
    f.want_active("log-errors", Sev::Error);
    f.want_active("log-warnings", Sev::Warning);
    f.want_active("store-errors", Sev::Error);
    f.want_active("db-busy", Sev::Warning);
    let p = f.problem("log-errors").unwrap();
    assert!(p.count == 2 && p.detail.contains("2 errors"), "{p:?}");

    // The tap keeps the last MAX_LOG_LINES.
    for _ in 0..MAX_LOG_LINES + 10 {
        log("WARN again");
    }
    assert_eq!(f.status().log.len(), MAX_LOG_LINES);
}

#[test]
fn cpu_probe_fires_and_clears() {
    let f = Fx::new();
    f.sys(|s| {
        s.cpu_ok = true;
        s.cpu = Duration::from_secs(1);
    });
    let busy = |frac: f64, n: usize| {
        for _ in 0..n {
            f.sys(|s| s.cpu += Duration::from_secs_f64(frac * num_cpu() as f64));
            f.tick();
        }
    };
    busy(0.5, 15);
    f.want_quiet("cpu");
    busy(0.9, 11);
    f.want_active("cpu", Sev::Warning);
    busy(0.99, 11);
    let p = f.want_active("cpu", Sev::Error);
    assert!(
        p.count == 1 && p.first_seen_ms != 0 && p.advice.contains("transcod"),
        "{p:?}"
    );
    // Back to idle: still active for the hold, then resolved (kept).
    busy(0.1, 10);
    assert!(f.problem("cpu").is_some_and(|p| p.active), "held");
    busy(0.1, 11);
    let p = f.problem("cpu").unwrap();
    assert!(!p.active && p.count == 1, "resolved: {p:?}");
    // A second spike counts again.
    busy(0.99, 12);
    assert_eq!(f.want_active("cpu", Sev::Error).count, 2);
    // Resolved problems are dropped after KEEP_RESOLVED.
    busy(0.0, 25);
    f.clock.fetch_add(probes::KEEP_RESOLVED, Ordering::SeqCst);
    f.tick();
    assert!(f.problem("cpu").is_none());
}

#[test]
fn memory_and_disk_probes() {
    let f = Fx::new();
    f.sys(|s| {
        *s = SysSample {
            rss: 700 << 20,
            mem_total: 1 << 30,
            disk_ok: true,
            disk_free: 50 << 30,
            disk_total: 100 << 30,
            ..Default::default()
        }
    });
    f.tick();
    f.want_quiet("memory");
    f.want_quiet("disk");
    f.sys(|s| s.rss = 900 << 20);
    f.tick();
    f.want_active("memory", Sev::Warning);
    f.sys(|s| s.rss = 1000 << 20);
    f.tick();
    f.want_active("memory", Sev::Error);

    f.sys(|s| s.disk_free = 8 << 30); // 8%
    f.tick();
    f.want_active("disk", Sev::Warning);
    f.sys(|s| s.disk_free = 2 << 30); // 2%
    f.tick();
    let p = f.want_active("disk", Sev::Error);
    assert!(p.detail.contains("2.0 GiB free"), "{:?}", p.detail);

    // A large heap (Go: "Large Go heap").
    f.sys(|s| {
        s.rss = 0;
        s.heap = 3 << 30;
    });
    f.tick();
    let p = f.want_active("memory", Sev::Warning);
    assert_eq!(
        (p.title.as_str(), p.detail.as_str()),
        ("Large heap", "The heap holds 3.0 GiB.")
    );
}

#[test]
fn leak_probes() {
    let f = Fx::new();
    // Flat for 10 minutes: nothing.
    f.sys(|s| {
        s.heap = 100 << 20;
        s.threads = 300;
    });
    f.ticks(600);
    f.want_quiet("memory-growth");
    f.want_quiet("goroutine-leak");
    // Then steady growth (with a sawtooth) for 10 minutes.
    for i in 0..600u64 {
        let saw = (i % 30) << 20;
        f.sys(|s| {
            s.heap = (100 << 20) + (i << 18) + saw; // +150 MiB over 10 min
            s.threads = 300 + i as u32;
        });
        f.tick();
    }
    f.want_active("memory-growth", Sev::Warning);
    let p = f.want_active("goroutine-leak", Sev::Warning);
    assert!(p.title.contains("Threads"), "{p:?}");

    assert_eq!(probes::floor_rise(&[5.0, 4.0, 3.0], 1.0), (0.0, 0.0, false));
    let vals: Vec<f64> = (0..60).map(|i| 1000.0 - f64::from(i)).collect();
    assert!(!probes::floor_rise(&vals, 1.0).2, "falling");
}

#[test]
fn event_probes() {
    let f = Fx::new();
    let ev = &f.m.events;
    f.tick();
    ev.rate_limited.fetch_add(19, Ordering::SeqCst);
    f.tick();
    f.want_quiet("rate-limited");
    ev.rate_limited.fetch_add(1, Ordering::SeqCst);
    f.tick();
    assert_eq!(f.want_active("rate-limited", Sev::Warning).count, 20);
    ev.rate_limited.fetch_add(5, Ordering::SeqCst);
    f.tick();
    assert_eq!(f.problem("rate-limited").unwrap().count, 25);
    // A minute later the window is empty; after the hold it resolves.
    f.ticks(70);
    f.want_quiet("rate-limited");

    ev.auth_failed.fetch_add(10, Ordering::SeqCst);
    ev.banned.fetch_add(5, Ordering::SeqCst);
    ev.slow_consumer.fetch_add(1, Ordering::SeqCst);
    f.tick();
    f.want_active("auth-failures", Sev::Warning);
    f.want_active("banned", Sev::Info);
    f.want_active("slow-consumer", Sev::Warning);
}

#[test]
fn voice_drop_probe() {
    let f = Fx::new();
    let c = Arc::new(Counters::default());
    let _r = f.m.register(1, c.clone(), pb::SessionTransport::Quic);
    f.tick();
    for _ in 0..1000 {
        c.datagram_out(Kind::Voice, 100);
    }
    for _ in 0..10 {
        c.dropped();
    }
    f.tick();
    f.want_quiet("voice-drops"); // 10 dropped: under 50
    for _ in 0..200 {
        c.dropped();
    }
    f.tick();
    f.want_active("voice-drops", Sev::Error); // 210 of 1210: 17%
}

#[test]
fn relay_fallback_probe() {
    let f = Fx::new();
    let reg = |id, t| f.m.register(id, Arc::new(Counters::default()), t);
    let _a = reg(1, pb::SessionTransport::Quic);
    let _b = reg(2, pb::SessionTransport::Relay);
    f.tick();
    f.want_active("relay-fallback", Sev::Info);
    let _c = reg(3, pb::SessionTransport::Relay);
    let _d = reg(4, pb::SessionTransport::Relay);
    f.tick();
    let p = f.want_active("relay-fallback", Sev::Warning);
    assert!(p.title.contains("UDP blocked"), "{:?}", p.title);
}

#[test]
fn cert_probes() {
    let f = Fx::new();
    let certs: Arc<Mutex<Vec<CertInfo>>> = Arc::default();
    let c = certs.clone();
    f.m.set_certs(Arc::new(move || c.lock().unwrap().clone()));
    let set = |i: usize, not_after: Ns, self_signed: bool| {
        certs.lock().unwrap()[i] = CertInfo {
            name: "HTTPS".into(),
            not_after: Some(not_after),
            self_signed,
            rotating: false,
        };
    };
    const DAY: Ns = 86_400 * SEC;
    *certs.lock().unwrap() = vec![
        CertInfo::default(),
        CertInfo {
            name: "QUIC".into(),
            not_after: Some(f.now() + 3600 * SEC),
            self_signed: true,
            rotating: true,
        },
    ];
    set(0, f.now() + 60 * DAY, false);
    f.tick();
    f.want_quiet("cert-expiry"); // the rotating one is not a problem
    f.want_quiet("cert-self-signed");
    set(0, f.now() + 10 * DAY, false);
    f.tick();
    let p = f.want_active("cert-expiry", Sev::Warning);
    assert_eq!(
        p.detail,
        "The HTTPS certificate expires in 9 days (2026-11-07)."
    );
    set(0, f.now() + DAY, false);
    f.tick();
    let p = f.want_active("cert-expiry", Sev::Error);
    assert_eq!(
        p.detail,
        "The HTTPS certificate expires in 24h0m0s (2026-10-29 12:00:02)."
    );
    set(0, f.now() - 3600 * SEC, false);
    f.tick();
    let p = f.want_active("cert-expiry", Sev::Error);
    assert_eq!(
        (p.title.as_str(), p.detail.as_str()),
        (
            "TLS certificate expired",
            "The HTTPS certificate expired on 2026-10-28."
        )
    );
    set(0, f.now() + 365 * DAY, true);
    f.ticks(3);
    f.want_quiet("cert-expiry");
    let p = f.want_active("cert-self-signed", Sev::Info);
    assert_eq!(p.detail, "Self-signed: [HTTPS].");
}

#[test]
fn share_and_transcoder_probes() {
    let f = Fx::new();
    f.m.set_backend(Backend {
        transcoding: true,
        max_transcoders: 2,
        ..f.backend()
    });
    f.tick();
    {
        let mut v = f.vs.lock().unwrap();
        v.over_bandwidth += 3;
        v.congested += 5;
        v.steps_down += 12;
        v.steps_up += 1;
        v.transcode_invalid += 5;
        v.transcoders = 2;
    }
    f.tick();
    for id in [
        "share-over-bandwidth",
        "share-congested",
        "share-stepping-down",
        "transcoder-failures",
        "transcoder-cap",
    ] {
        f.want_active(id, Sev::Warning);
    }
    f.want_quiet("transcoding-off");
    let st = f.status();
    let ov = st.overview.unwrap();
    assert_eq!(
        (
            ov.transcoders,
            ov.max_transcoders,
            st.relay.unwrap().over_bandwidth
        ),
        (2, 2, 3)
    );

    // -video-transcode auto without ffmpeg.
    f.m.set_backend(Backend {
        transcode_off: Some("ffmpeg".into()),
        ..f.backend()
    });
    f.tick();
    let p = f.want_active("transcoding-off", Sev::Info);
    assert_eq!(
        p.detail,
        "ffmpeg \"ffmpeg\" not found or cannot encode VP9."
    );
}

#[test]
fn uplink_probe() {
    let f = Fx::new();
    let c = Arc::new(Counters::default());
    let _r = f.m.register(1, c.clone(), pb::SessionTransport::Quic);
    f.tick();
    let send = |bytes_per_sec: usize, n: usize| {
        for _ in 0..n {
            c.add_out(Kind::ShareVideo, bytes_per_sec);
            f.tick();
        }
    };
    send(1_000_000, 10); // 8 Mbit/s, no uplink configured
    f.want_quiet("uplink");
    f.cfg.lock().unwrap().uplink_bandwidth = 10_000_000;
    send(1_000_000, 10); // 80%
    f.want_active("uplink", Sev::Warning);
    send(1_200_000, 10);
    let p = f.want_active("uplink", Sev::Error);
    assert_eq!(
        p.detail,
        "Sending 9.6 Mbit/s of 10.0 Mbit/s (96%) over the last 10 s."
    );
    assert_eq!(f.status().network.unwrap().uplink_bits, 10_000_000);
}

#[test]
fn invalid_queue_does_not_report_a_depth_or_raise_an_alarm() {
    let f = Fx::new();
    let mut cases = vec![(11, 10), (1, 0)];
    if let Ok(too_large) = usize::try_from(u64::from(u32::MAX) + 1) {
        cases.push((0, too_large));
    }
    for sample in cases {
        f.m.set_backend(Backend {
            queue: Some(Arc::new(move || sample)),
            ..Default::default()
        });
        f.tick();
        let load = f.status().load.unwrap();
        assert_eq!((load.actor_queue, load.actor_queue_cap), (0, 0));
        f.want_quiet("actor-queue");
    }
}

#[test]
fn queue_store_and_clock_probes() {
    let f = Fx::new();
    let q = Arc::new(Mutex::new(0usize));
    let qq = q.clone();
    f.m.set_backend(Backend {
        queue: Some(Arc::new(move || (*qq.lock().unwrap(), 100))),
        store_check: Some(Arc::new(|| Err("disk I/O error".into()))),
        ..Default::default()
    });
    *q.lock().unwrap() = 60;
    f.tick();
    f.want_active("actor-queue", Sev::Warning);
    *q.lock().unwrap() = 95;
    f.tick();
    f.want_active("actor-queue", Sev::Error);

    f.m.check_store();
    f.tick();
    let p = f.want_active("store", Sev::Error);
    assert_eq!(p.detail, "Store check failed: disk I/O error");

    // The clock probe reads the jump the sampler saw (a fake clock has no
    // monotonic reading of its own, so set it as `sample` would).
    {
        let mut i = f.m.inner.lock().unwrap();
        (i.s.clock_at, i.s.clock_by) = (Some(f.now()), -5 * SEC);
    }
    f.tick();
    let p = f.want_active("clock", Sev::Warning);
    assert!(p.detail.contains("back by 5s"), "{:?}", p.detail);
}

/// The sampler sees a wall clock that moves differently from the monotonic
/// one.
#[test]
fn a_clock_jump_is_seen() {
    let f = Fx::new();
    let mono = Arc::new(AtomicI64::new(0));
    let (c, mo) = (f.clock.clone(), mono.clone());
    let m = Monitor::new(Options {
        now: Some(Arc::new(move || c.load(Ordering::SeqCst))),
        mono: Some(Arc::new(move || mo.load(Ordering::SeqCst))),
        ..Default::default()
    });
    m.sample();
    mono.fetch_add(SEC, Ordering::SeqCst);
    f.clock.fetch_add(SEC + 90 * SEC, Ordering::SeqCst);
    m.sample();
    let mut st = pb::ServerStatus::default();
    m.fill(&mut st, None);
    let p = st.problems.iter().find(|p| p.id == "clock").unwrap();
    assert_eq!(p.detail, "The clock jumped forward by 1m30s.");
}

#[test]
fn problem_order() {
    let f = Fx::new();
    let _r = f.m.register(
        1,
        Arc::new(Counters::default()),
        pb::SessionTransport::Relay,
    ); // info
    f.sys(|s| {
        *s = SysSample {
            disk_ok: true,
            disk_free: 1 << 20,
            disk_total: 100 << 30,
            ..Default::default()
        }
    }); // error
    f.m.set_backend(Backend {
        queue: Some(Arc::new(|| (60, 100))),
        ..Default::default()
    }); // warning
    f.tick();
    let ids: Vec<String> = f.status().problems.into_iter().map(|p| p.id).collect();
    assert_eq!(ids.join(","), "disk,actor-queue,relay-fallback");
}

#[test]
fn run_samples() {
    let dir = tempfile::tempdir().unwrap();
    let m = Arc::new(Monitor::new(Options {
        data_dir: dir.path().to_string_lossy().into_owned(),
        ..Default::default()
    }));
    m.run();
    m.run(); // idempotent
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let mut st = pb::ServerStatus::default();
        m.fill(&mut st, None);
        let l = st.load.unwrap();
        if l.cores > 0 && l.disk_total_bytes > 0 {
            if cfg!(any(target_os = "linux", target_os = "macos")) {
                assert!(
                    l.rss_bytes > 0 && l.load1 >= 0.0 && l.goroutines > 0,
                    "load {l:?}"
                );
            }
            return;
        }
        assert!(std::time::Instant::now() < deadline, "no sample: {l:?}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn names_and_durations() {
    assert_eq!(
        KINDS.map(Kind::name),
        [
            "voice",
            "share-video",
            "share-audio",
            "control",
            "blobs",
            "camera-video"
        ]
    );
    assert_eq!(Kind::of_frame(&[0x20, 1]), Kind::ShareAudio);
    assert_eq!(Kind::of_frame(&[0x10, 1]), Kind::Voice);
    // Go's Duration.String of rounded durations.
    for (d, want) in [
        (0, "0s"),
        (250 * 1_000_000, "250ms"),
        (5 * SEC, "5s"),
        (90 * SEC, "1m30s"),
        (3600 * SEC, "1h0m0s"),
        (26 * 3600 * SEC + 5 * 60 * SEC, "26h5m0s"),
    ] {
        assert_eq!(probes::go_duration(d), want);
    }
    assert_eq!(probes::round_dur(1_499_999_999), "1s");
    assert_eq!(probes::round_dur(1_500_000_000), "2s");
    assert_eq!(probes::round_dur(3 * 86_400 * SEC), "3 days");
    assert_eq!(probes::mib(512 << 20), "512 MiB");
    assert_eq!(probes::mib(3 << 29), "1.5 GiB");
}
