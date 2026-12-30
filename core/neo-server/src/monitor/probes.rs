//! The probes (Go: `monitor/probes.go`): each sample, every probe looks at
//! the samples and either finds nothing or a problem with a severity, a
//! detail and advice. A problem stays active for its hold after its probe
//! stopped firing (so a value hovering at a threshold does not flap); a
//! resolved one is kept for a while.
//!
//! The thresholds, windows, holds and texts are Go's. Two probes watch
//! Rust's stand-ins for Go runtime figures: `memory` (its "Large Go heap"
//! rule reads the allocator's count, titled "Large heap") and
//! `goroutine-leak` (threads, titled "Threads keep growing").

use std::collections::BTreeMap;

use neo_proto::neo::v1 as pb;

use super::{CertInfo, INTERVAL_NS, Ns, SEC, Sampler, StoreResult, num_cpu};
use crate::config::Config;

use pb::ServerProblemSeverity as Sev;

const MIN: Ns = 60 * SEC;
const HOUR: Ns = 60 * MIN;
const DAY: Ns = 24 * HOUR;

/// How long a problem stays active after its probe stopped firing.
const DEFAULT_HOLD: Ns = 10 * SEC;

/// Resolved problems are kept this long, and at most `MAX_PROBLEMS` in all.
pub(super) const KEEP_RESOLVED: Ns = 30 * MIN;
const MAX_PROBLEMS: usize = 50;

/// What a probe sees.
pub(super) struct Env<'a> {
    pub now: Ns,
    pub s: &'a Sampler,
    /// `None` before the backend is set.
    pub cfg: Option<&'a Config>,
    pub backend: &'a super::Backend,
    pub certs: &'a [CertInfo],
    pub store: Option<&'a StoreResult>,
}

impl Env<'_> {
    fn events(&self, name: &str, span: Ns) -> u64 {
        self.s.events(name, span)
    }
}

/// A probe's verdict this sample.
#[derive(Default)]
pub(super) struct Finding {
    /// `Unspecified`: not firing.
    sev: Sev,
    detail: String,
    /// Replaces the probe's title when set.
    title: Option<String>,
    /// How many events the problem stands for when it becomes active (0
    /// counts it once); the new events since the last sample, added while
    /// it stays active.
    n: u64,
    delta: u64,
}

fn found(sev: Sev, detail: String) -> Finding {
    Finding {
        sev,
        detail,
        ..Default::default()
    }
}

type Eval = Box<dyn Fn(&Env) -> Finding + Send + Sync>;

/// Checks one kind of problem every sample.
pub(super) struct Probe {
    id: &'static str,
    title: &'static str,
    advice: &'static str,
    /// 0: `DEFAULT_HOLD`.
    hold: Ns,
    eval: Eval,
}

/// A probe's tracked state.
#[derive(Clone, Debug)]
pub(super) struct Problem {
    pub id: &'static str,
    pub title: String,
    pub detail: String,
    pub advice: String,
    pub sev: Sev,
    pub first: Ns,
    pub last: Ns,
    pub count: u64,
    pub active: bool,
}

/// Runs every probe and updates the problems.
pub(super) fn evaluate(probes: &[Probe], problems: &mut BTreeMap<&'static str, Problem>, e: &Env) {
    for p in probes {
        let f = (p.eval)(e);
        let hold = if p.hold == 0 { DEFAULT_HOLD } else { p.hold };
        if f.sev == Sev::Unspecified {
            if let Some(pr) = problems.get_mut(p.id)
                && pr.active
                && e.now - pr.last >= hold
            {
                pr.active = false;
            }
            continue;
        }
        let pr = problems.entry(p.id).or_insert_with(|| Problem {
            id: p.id,
            title: String::new(),
            detail: String::new(),
            advice: String::new(),
            sev: Sev::Unspecified,
            first: e.now,
            last: e.now,
            count: 0,
            active: false,
        });
        if !pr.active {
            pr.active = true;
            pr.count += f.n.max(1);
        } else {
            pr.count += f.delta;
        }
        pr.last = e.now;
        pr.sev = f.sev;
        pr.detail = f.detail;
        pr.title = f.title.unwrap_or_else(|| p.title.to_string());
        pr.advice = p.advice.to_string();
    }
    // Forget old resolved problems, and the oldest beyond MAX_PROBLEMS.
    problems.retain(|_, pr| pr.active || e.now - pr.last <= KEEP_RESOLVED);
    if problems.len() > MAX_PROBLEMS {
        let drop: Vec<&'static str> = problem_list(problems)[MAX_PROBLEMS..]
            .iter()
            .map(|p| p.id)
            .collect();
        for id in drop {
            problems.remove(id);
        }
    }
}

/// The problems, active first, then by severity, then the most recently
/// seen.
pub(super) fn problem_list<'a>(problems: &'a BTreeMap<&'static str, Problem>) -> Vec<&'a Problem> {
    let mut list: Vec<&Problem> = problems.values().collect();
    list.sort_by(|a, b| {
        b.active
            .cmp(&a.active)
            .then((b.sev as i32).cmp(&(a.sev as i32)))
            .then(b.last.cmp(&a.last))
            .then(a.id.cmp(b.id))
    });
    list
}

/// Fires while a counter's events over `span` reach `warn_at`, with `sev`.
#[expect(
    clippy::too_many_arguments,
    reason = "keeps the complete probe declaration together"
)]
fn event_probe(
    id: &'static str,
    title: &'static str,
    advice: &'static str,
    counter: &'static str,
    span: Ns,
    sev: Sev,
    warn_at: u64,
    detail: fn(u64) -> String,
) -> Probe {
    Probe {
        id,
        title,
        advice,
        hold: 0,
        eval: Box::new(move |e| {
            let n = e.events(counter, span);
            if n < warn_at || n == 0 {
                return Finding::default();
            }
            Finding {
                sev,
                detail: detail(n),
                n,
                delta: e.events(counter, INTERVAL_NS),
                ..Default::default()
            }
        }),
    }
}

fn plural(n: u64, one: &str, many: &str) -> String {
    if n == 1 {
        format!("1 {one}")
    } else {
        format!("{n} {many}")
    }
}

/// Bytes as MiB or GiB.
pub(super) fn mib(b: u64) -> String {
    if b >= 1 << 30 {
        format!("{:.1} GiB", b as f64 / (1u64 << 30) as f64)
    } else {
        format!("{:.0} MiB", b as f64 / (1u64 << 20) as f64)
    }
}

/// Whether a long history rises steadily over its last 10 minutes: split
/// into 5 buckets of 2 minutes, each bucket's minimum (the floor) is at
/// least the previous one's and the last is at least 1.5 times and
/// `min_rise` above the first. Returns the first and last floors.
pub(super) fn floor_rise(vals: &[f64], min_rise: f64) -> (f64, f64, bool) {
    const BUCKETS: usize = 5;
    const PER: usize = 12; // 12 long samples (10 s) = 2 minutes
    if vals.len() < BUCKETS * PER {
        return (0.0, 0.0, false);
    }
    let vals = &vals[vals.len() - BUCKETS * PER..];
    let floors: Vec<f64> = vals
        .chunks(PER)
        .map(|c| c.iter().copied().fold(f64::INFINITY, f64::min))
        .collect();
    let (from, to) = (floors[0], floors[BUCKETS - 1]);
    if floors.windows(2).any(|w| w[1] < w[0]) {
        return (from, to, false);
    }
    (from, to, to >= from * 1.5 && to - from >= min_rise)
}

/// The mean of the last `n` values (`None` when it holds fewer).
fn avg(r: &super::Ring<f64>, n: usize) -> Option<f64> {
    if r.len() < n {
        return None;
    }
    Some(r.last(n).iter().sum::<f64>() / n as f64)
}

fn avg_u(r: &super::Ring<u64>, n: usize) -> u64 {
    let v = r.last(n);
    if v.is_empty() {
        0
    } else {
        v.iter().sum::<u64>() / v.len() as u64
    }
}

/// Go's `time.Duration.String` for a non-negative duration rounded to the
/// millisecond (or coarser).
pub(super) fn go_duration(d: Ns) -> String {
    if d == 0 {
        return "0s".into();
    }
    if d < SEC {
        let ms = d / 1_000_000;
        let rest = d % 1_000_000;
        return if rest == 0 {
            format!("{ms}ms")
        } else {
            format!("{}ms", trim_frac(d as f64 / 1e6))
        };
    }
    let (h, m) = (d / HOUR, (d % HOUR) / MIN);
    let s = (d % MIN) as f64 / SEC as f64;
    let s = trim_frac(s);
    if h > 0 {
        format!("{h}h{m}m{s}s")
    } else if m > 0 {
        format!("{m}m{s}s")
    } else {
        format!("{s}s")
    }
}

fn trim_frac(v: f64) -> String {
    let t = format!("{v:.9}");
    let t = t.trim_end_matches('0').trim_end_matches('.');
    t.to_string()
}

/// `d` rounded to a multiple of `m`, halves away from zero (Go
/// `Duration.Round`, for d >= 0).
fn round(d: Ns, m: Ns) -> Ns {
    let r = d % m;
    if r + r < m { d - r } else { d + m - r }
}

pub(super) fn round_dur(d: Ns) -> String {
    if d >= 48 * HOUR {
        format!("{} days", d / DAY)
    } else if d >= HOUR {
        go_duration(round(d, MIN))
    } else if d >= SEC {
        go_duration(round(d, SEC))
    } else {
        go_duration(round(d, 1_000_000))
    }
}

/// A Unix time (ns) as Go's `time.DateOnly` (UTC), or with the time of day
/// (`time.DateTime`).
fn date(t: Ns, with_time: bool) -> String {
    let Ok(dt) = time::OffsetDateTime::from_unix_timestamp_nanos(i128::from(t)) else {
        return String::new();
    };
    let d = format!(
        "{:04}-{:02}-{:02}",
        dt.year(),
        u8::from(dt.month()),
        dt.day()
    );
    if with_time {
        format!("{d} {:02}:{:02}:{:02}", dt.hour(), dt.minute(), dt.second())
    } else {
        d
    }
}

/// The server's probes, in display order for ties.
pub(super) fn default_probes() -> Vec<Probe> {
    vec![
        Probe {
            id: "cpu",
            title: "High CPU use",
            advice: "The server is close to using all of its CPU, so voice and screen shares will start to stutter. Check what else runs on the machine, lower -video-transcode-max (transcoding is the heaviest work) or move to a bigger machine.",
            hold: 0,
            eval: Box::new(|e| {
                let Some(a) = avg(&e.s.hist.cpu, 10).filter(|a| *a >= 80.0) else {
                    return Finding::default();
                };
                let sev = if a >= 95.0 { Sev::Error } else { Sev::Warning };
                found(
                    sev,
                    format!(
                        "The server process averaged {a:.0}% of all {} cores over the last 10 s.",
                        num_cpu()
                    ),
                )
            }),
        },
        Probe {
            id: "load",
            title: "High system load",
            advice: "More work is waiting for the CPU than the machine has cores, so everything (this server included) gets delayed. Look for other busy processes on the machine.",
            hold: 0,
            eval: Box::new(|e| {
                let sys = &e.s.cur.sys;
                if !sys.load_ok {
                    return Finding::default();
                }
                let cores = num_cpu() as f64;
                let l = sys.load[0];
                if l < 1.5 * cores {
                    return Finding::default();
                }
                let sev = if l >= 3.0 * cores {
                    Sev::Error
                } else {
                    Sev::Warning
                };
                found(
                    sev,
                    format!("Load average {l:.2} (1 min) on {} cores.", num_cpu()),
                )
            }),
        },
        Probe {
            id: "memory",
            title: "Memory nearly full",
            advice: "The machine is running out of memory; the kernel may kill the server. Restart it at a quiet moment if the memory keeps growing, and report it with the Problems tab's details.",
            hold: 0,
            eval: Box::new(|e| {
                let sys = &e.s.cur.sys;
                if sys.rss > 0 && sys.mem_total > 0 {
                    let frac = sys.rss as f64 / sys.mem_total as f64;
                    if frac >= 0.8 {
                        let sev = if frac >= 0.9 {
                            Sev::Error
                        } else {
                            Sev::Warning
                        };
                        return found(
                            sev,
                            format!(
                                "The server uses {} of {} ({:.0}%).",
                                mib(sys.rss),
                                mib(sys.mem_total),
                                100.0 * frac
                            ),
                        );
                    }
                }
                if sys.heap >= 2 << 30 {
                    return Finding {
                        sev: Sev::Warning,
                        title: Some("Large heap".into()),
                        detail: format!("The heap holds {}.", mib(sys.heap)),
                        ..Default::default()
                    };
                }
                Finding::default()
            }),
        },
        Probe {
            id: "memory-growth",
            title: "Memory keeps growing",
            advice: "The heap has grown steadily for 10 minutes without coming back down, which looks like a leak. Note what people were doing (sharing, transfers) and restart the server at a quiet moment if it continues.",
            hold: MIN,
            eval: Box::new(|e| {
                let v: Vec<f64> = e.s.hist.long_heap.all().iter().map(|&x| x as f64).collect();
                let (from, to, rising) = floor_rise(&v, (64u64 << 20) as f64);
                if !rising {
                    return Finding::default();
                }
                found(
                    Sev::Warning,
                    format!(
                        "The heap floor rose from {} to {} in the last 10 minutes.",
                        mib(from as u64),
                        mib(to as u64)
                    ),
                )
            }),
        },
        Probe {
            id: "goroutine-leak",
            title: "Threads keep growing",
            advice: "The number of threads has grown steadily for 10 minutes, which usually means work that never finishes. Compare with the number of users; restart the server at a quiet moment if it continues and report it.",
            hold: MIN,
            eval: Box::new(|e| {
                let v: Vec<f64> =
                    e.s.hist
                        .long_threads
                        .all()
                        .iter()
                        .map(|&x| f64::from(x))
                        .collect();
                let (from, to, rising) = floor_rise(&v, 200.0);
                if !rising {
                    return Finding::default();
                }
                found(
                    Sev::Warning,
                    format!("Threads rose from {from:.0} to {to:.0} in the last 10 minutes."),
                )
            }),
        },
        Probe {
            id: "uplink",
            title: "Outgoing bandwidth near the limit",
            advice: "The server sends close to -uplink-bandwidth. Past it, voice and video queue up and drop. Lower -max-video-bandwidth or -max-bandwidth, limit screen shares per channel, or get a faster uplink.",
            hold: 0,
            eval: Box::new(|e| {
                let Some(up) = e.cfg.map(|c| c.uplink_bandwidth).filter(|u| *u > 0) else {
                    return Finding::default();
                };
                let bits = avg_u(&e.s.hist.tot_out, 10) as f64 * 8.0;
                let frac = bits / up as f64;
                if frac < 0.8 {
                    return Finding::default();
                }
                let sev = if frac >= 0.95 {
                    Sev::Error
                } else {
                    Sev::Warning
                };
                found(
                    sev,
                    format!(
                        "Sending {:.1} Mbit/s of {:.1} Mbit/s ({:.0}%) over the last 10 s.",
                        bits / 1e6,
                        up as f64 / 1e6,
                        100.0 * frac
                    ),
                )
            }),
        },
        event_probe(
            "rate-limited",
            "Requests rate limited",
            "Some clients send control requests faster than the server allows and get RATE_LIMITED answers. A misbehaving client or script is the usual cause: find it in the Network tab and kick it if needed.",
            "rate-limited",
            MIN,
            Sev::Warning,
            20,
            |n| plural(n, "request was", "requests were") + " refused in the last minute.",
        ),
        event_probe(
            "voice-bandwidth",
            "Voice over the bandwidth limit",
            "Clients send more voice than -max-bandwidth allows, so the server drops part of it and they sound choppy. Raise max_bandwidth (Administration > Server settings) or ask them to lower their audio quality.",
            "voice-bandwidth",
            MIN,
            Sev::Warning,
            250,
            |n| {
                plural(n, "voice frame was", "voice frames were")
                    + " dropped for -max-bandwidth in the last minute."
            },
        ),
        Probe {
            id: "voice-drops",
            title: "Voice frames dropped",
            advice: "The server could not hand voice to some clients' connections (datagrams refused or their fallback stream full), so they hear gaps. Usually their network is congested; check the dropped column in the Network tab.",
            hold: 0,
            eval: Box::new(|e| {
                let dropped = e.events("dropped", 10 * SEC);
                let sent = e.events("frames-out", 10 * SEC);
                if dropped < 50 {
                    return Finding::default();
                }
                let frac = dropped as f64 / (dropped + sent) as f64;
                if frac < 0.02 {
                    return Finding::default();
                }
                let sev = if frac >= 0.1 {
                    Sev::Error
                } else {
                    Sev::Warning
                };
                Finding {
                    sev,
                    detail: format!(
                        "{dropped} of {} frames ({:.1}%) could not be sent in the last 10 s.",
                        dropped + sent,
                        100.0 * frac
                    ),
                    n: dropped,
                    delta: e.events("dropped", INTERVAL_NS),
                    ..Default::default()
                }
            }),
        },
        Probe {
            id: "relay-fallback",
            title: "Clients on the WebSocket relay",
            advice: "These clients could not use WebTransport (QUIC over UDP) and fell back to the slower WebSocket relay over TCP. If it is many of them, UDP to the server's port is probably blocked by a firewall or a proxy: open it.",
            hold: 0,
            eval: Box::new(|e| {
                let relay = e.s.cur.transport(pb::SessionTransport::Relay);
                let quic = e.s.cur.transport(pb::SessionTransport::Quic);
                if relay == 0 {
                    return Finding::default();
                }
                let d = format!(
                    "{relay} of {} web sessions use the WebSocket relay.",
                    relay + quic
                );
                if relay >= 3 && relay * 2 >= relay + quic {
                    return Finding {
                        sev: Sev::Warning,
                        title: Some("Many clients on the WebSocket relay (UDP blocked?)".into()),
                        detail: d,
                        ..Default::default()
                    };
                }
                found(Sev::Info, d)
            }),
        },
        Probe {
            id: "cert-expiry",
            title: "TLS certificate expiring",
            advice: "Renew the certificate before it expires, or browsers will refuse to connect. With -tls-cert, replace the files (the server reloads them on change or SIGHUP); with ACME, check that the domain still reaches this server on port 443 or 80.",
            hold: SEC,
            eval: Box::new(|e| {
                let mut worst = Finding::default();
                for c in e.certs {
                    let Some(na) = c.not_after.filter(|_| !c.rotating) else {
                        continue;
                    };
                    let left = na - e.now;
                    let f = if left <= 0 {
                        Finding {
                            sev: Sev::Error,
                            title: Some("TLS certificate expired".into()),
                            detail: format!(
                                "The {} certificate expired on {}.",
                                c.name,
                                date(na, false)
                            ),
                            ..Default::default()
                        }
                    } else if left < 3 * DAY {
                        found(
                            Sev::Error,
                            format!(
                                "The {} certificate expires in {} ({}).",
                                c.name,
                                round_dur(left),
                                date(na, true)
                            ),
                        )
                    } else if left < 14 * DAY {
                        found(
                            Sev::Warning,
                            format!(
                                "The {} certificate expires in {} ({}).",
                                c.name,
                                round_dur(left),
                                date(na, false)
                            ),
                        )
                    } else {
                        Finding::default()
                    };
                    if (f.sev as i32) > (worst.sev as i32) {
                        worst = f;
                    }
                }
                worst
            }),
        },
        Probe {
            id: "cert-self-signed",
            title: "Self-signed TLS certificate",
            advice: "Browsers warn about this certificate until each person accepts it once. For a public server, use -acme-domains (Let's Encrypt) or -tls-cert with a certificate from a CA.",
            hold: SEC,
            eval: Box::new(|e| {
                let names: Vec<&str> = e
                    .certs
                    .iter()
                    .filter(|c| c.self_signed && !c.rotating)
                    .map(|c| c.name.as_str())
                    .collect();
                if names.is_empty() {
                    return Finding::default();
                }
                found(Sev::Info, format!("Self-signed: [{}].", names.join(" ")))
            }),
        },
        Probe {
            id: "disk",
            title: "Disk space low",
            advice: "The data directory's disk is nearly full; the database and uploaded pictures need room to write. Free space, lower -blob-store-max-bytes or -blob-gc-age, or move -data-dir to a bigger disk.",
            hold: 0,
            eval: Box::new(|e| {
                let sys = &e.s.cur.sys;
                if !sys.disk_ok || sys.disk_total == 0 {
                    return Finding::default();
                }
                let frac = sys.disk_free as f64 / sys.disk_total as f64;
                let d = format!(
                    "{} free of {} ({:.1}%) on the data directory's disk.",
                    mib(sys.disk_free),
                    mib(sys.disk_total),
                    100.0 * frac
                );
                if frac < 0.03 || sys.disk_free < 256 << 20 {
                    found(Sev::Error, d)
                } else if frac < 0.10 || sys.disk_free < 1 << 30 {
                    found(Sev::Warning, d)
                } else {
                    Finding::default()
                }
            }),
        },
        Probe {
            id: "store",
            title: "Database not answering",
            advice: "The server could not read its database (neo.db in -data-dir). Check the disk, its permissions and the log; channel changes, registrations and bans cannot be saved meanwhile.",
            hold: SEC,
            eval: Box::new(|e| {
                let Some(st) = e.store.filter(|st| e.now - st.at <= MIN) else {
                    return Finding::default();
                };
                if let Some(err) = &st.err {
                    return found(Sev::Error, format!("Store check failed: {err}"));
                }
                if st.latency > std::time::Duration::from_secs(1) {
                    return Finding {
                        sev: Sev::Warning,
                        title: Some("Database slow".into()),
                        detail: format!(
                            "A trivial read took {}.",
                            round_dur(st.latency.as_nanos() as Ns)
                        ),
                        ..Default::default()
                    };
                }
                Finding::default()
            }),
        },
        event_probe(
            "store-errors",
            "Database errors",
            "The server logged database errors: some changes may not have been saved. Check the log below, the disk and the permissions on -data-dir.",
            "store-error",
            5 * MIN,
            Sev::Error,
            1,
            |n| {
                plural(n, "database error was", "database errors were")
                    + " logged in the last 5 minutes."
            },
        ),
        event_probe(
            "db-busy",
            "Database busy",
            "SQLite reported the database as locked or busy. Another process (a backup tool, a second server) may have neo.db open: make sure only this server uses -data-dir.",
            "db-busy",
            5 * MIN,
            Sev::Warning,
            1,
            |n| plural(n, "busy/locked error", "busy/locked errors") + " in the last 5 minutes.",
        ),
        event_probe(
            "share-over-bandwidth",
            "Screen shares over the bandwidth limit",
            "A sharer sends more video than -max-video-bandwidth allows, so the server resets its stream and viewers see freezes. The client should adapt; if it keeps happening, raise -max-video-bandwidth or ask them to share a smaller window.",
            "share-over-bandwidth",
            MIN,
            Sev::Warning,
            3,
            |n| {
                plural(n, "stream was", "streams were")
                    + " reset for -max-video-bandwidth in the last minute."
            },
        ),
        event_probe(
            "share-invalid",
            "Invalid screen share video",
            "The relay refused malformed video from a sharer (bad headers, frames or GOP order). An outdated or buggy client is the usual cause; three in 10 s end the share.",
            "share-invalid",
            MIN,
            Sev::Warning,
            3,
            |n| plural(n, "GOP was", "GOPs were") + " rejected as invalid in the last minute.",
        ),
        event_probe(
            "share-congested",
            "Screen share viewers congested",
            "Some viewers' connections cannot take the video fast enough, so the relay resets their streams. Their network is the bottleneck; the transcoded layer (-video-transcode) helps them.",
            "share-congested",
            MIN,
            Sev::Warning,
            5,
            |n| {
                plural(n, "viewer stream was", "viewer streams were")
                    + " reset as congested in the last minute."
            },
        ),
        Probe {
            id: "share-stepping-down",
            title: "Screen share viewers stepping down",
            advice: "Viewers keep stepping down to smaller layers and rarely step back up: their bandwidth (or the server's uplink) is short. Check the uplink in the Network tab and each viewer's estimate in Screen sharing.",
            hold: 30 * SEC,
            eval: Box::new(|e| {
                let down = e.events("share-steps-down", MIN);
                let up = e.events("share-steps-up", MIN);
                if down < 10 || up * 4 > down {
                    return Finding::default();
                }
                found(
                    Sev::Warning,
                    format!("{down} steps down and {up} up in the last minute."),
                )
            }),
        },
        Probe {
            id: "transcoder-failures",
            title: "Transcoder failures",
            advice: "The ffmpeg transcoder keeps restarting or producing invalid video. Check the log for its errors and that -ffmpeg has libvpx-vp9; -video-transcode off turns the transcoded layer off.",
            hold: 30 * SEC,
            eval: Box::new(|e| {
                let bad = e.events("transcode-invalid", MIN);
                let starts = e.events("transcode-starts", MIN);
                if bad < 5 && starts < 5 {
                    return Finding::default();
                }
                found(
                    Sev::Warning,
                    format!(
                        "{} and {} in the last minute.",
                        plural(starts, "transcoder start", "transcoder starts"),
                        plural(bad, "invalid transcoded frame", "invalid transcoded frames")
                    ),
                )
            }),
        },
        Probe {
            id: "transcoder-cap",
            title: "Transcoder limit reached",
            advice: "Every transcoder slot is in use, so more viewers that need the transcoded layer stay on the smallest client layer. Raise -video-transcode-max if the CPU has room.",
            hold: 0,
            eval: Box::new(|e| {
                let b = e.backend;
                let running = e.s.cur.video.transcoders as usize;
                if !b.transcoding || b.max_transcoders == 0 || running < b.max_transcoders {
                    return Finding::default();
                }
                found(
                    Sev::Warning,
                    format!("{running} of {} transcoders running.", b.max_transcoders),
                )
            }),
        },
        Probe {
            id: "transcoding-off",
            title: "Screen share transcoding off",
            advice: "-video-transcode auto found no usable ffmpeg, so shares have no server-made low layer for viewers on slow links. Install ffmpeg with libvpx-vp9 (or set -ffmpeg) and restart, or set -video-transcode off to silence this.",
            hold: SEC,
            eval: Box::new(|e| {
                let b = e.backend;
                let (Some(cfg), Some(ffmpeg)) = (e.cfg, b.transcode_off.as_deref()) else {
                    return Finding::default();
                };
                if !cfg.screen_share || b.transcoding || b.video.is_none() {
                    return Finding::default();
                }
                found(
                    Sev::Info,
                    format!(
                        "ffmpeg {} not found or cannot encode VP9.",
                        crate::relay::go_quote(ffmpeg)
                    ),
                )
            }),
        },
        event_probe(
            "auth-failures",
            "Failed logins",
            "Many joins were refused for a bad signature, a wrong password, an invalid link code or registered-only. Someone may be guessing the password; consider a ban (Administration > Bans).",
            "auth-failed",
            5 * MIN,
            Sev::Warning,
            10,
            |n| plural(n, "join was", "joins were") + " refused in the last 5 minutes.",
        ),
        event_probe(
            "banned",
            "Banned clients retrying",
            "Banned users or addresses keep trying to join. Nothing to do unless it grows; the bans hold.",
            "banned",
            5 * MIN,
            Sev::Info,
            5,
            |n| plural(n, "banned join", "banned joins") + " in the last 5 minutes.",
        ),
        event_probe(
            "slow-consumer",
            "Slow clients removed",
            "Some sessions could not read the server's messages fast enough and were removed (SLOW_CONSUMER). Their connection stalled or the machine is overloaded.",
            "slow-consumer",
            5 * MIN,
            Sev::Warning,
            1,
            |n| plural(n, "session was", "sessions were") + " removed in the last 5 minutes.",
        ),
        Probe {
            id: "clock",
            title: "System clock jumped",
            advice: "The wall clock moved by more than the time that passed. Timestamps, certificate checks and bans depend on it: make sure NTP (or chrony/systemd-timesyncd) runs on the machine.",
            hold: SEC,
            eval: Box::new(|e| {
                if e.s.clock_at.is_none_or(|at| e.now - at > 10 * MIN) {
                    return Finding::default();
                }
                let by = e.s.clock_by;
                found(
                    Sev::Warning,
                    format!(
                        "The clock jumped {} {}.",
                        if by > 0 { "forward by" } else { "back by" },
                        round_dur(by.abs())
                    ),
                )
            }),
        },
        Probe {
            id: "actor-queue",
            title: "Server falling behind",
            advice: "Requests queue up in the state actor faster than it handles them. A flood of requests or a slow database (synchronous writes) is the usual cause: check the CPU and the database problems.",
            hold: 0,
            eval: Box::new(|e| {
                let (q, cap) = (e.s.cur.queue, e.s.cur.qcap);
                if cap == 0 {
                    return Finding::default();
                }
                let frac = q as f64 / cap as f64;
                if frac < 0.5 {
                    return Finding::default();
                }
                let sev = if frac >= 0.9 {
                    Sev::Error
                } else {
                    Sev::Warning
                };
                found(sev, format!("{q} of {cap} inbox slots in use."))
            }),
        },
        event_probe(
            "log-errors",
            "Errors logged",
            "The server logged errors recently; the log below has them.",
            "log-error",
            5 * MIN,
            Sev::Error,
            1,
            |n| plural(n, "error", "errors") + " logged in the last 5 minutes.",
        ),
        event_probe(
            "log-warnings",
            "Warnings logged",
            "The server logged warnings recently; the log below has them.",
            "log-warn",
            5 * MIN,
            Sev::Warning,
            1,
            |n| plural(n, "warning", "warnings") + " logged in the last 5 minutes.",
        ),
    ]
}
