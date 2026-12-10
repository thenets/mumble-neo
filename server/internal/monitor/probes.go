package monitor

import (
	"fmt"
	"runtime"
	"slices"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

// Severities.
const (
	sevNone = pb.ServerProblemSeverity_SERVER_PROBLEM_SEVERITY_UNSPECIFIED
	sevInfo = pb.ServerProblemSeverity_SERVER_PROBLEM_SEVERITY_INFO
	sevWarn = pb.ServerProblemSeverity_SERVER_PROBLEM_SEVERITY_WARNING
	sevErr  = pb.ServerProblemSeverity_SERVER_PROBLEM_SEVERITY_ERROR
)

// defaultHold is how long a problem stays active after its probe stopped
// firing (so a value hovering at a threshold does not flap).
const defaultHold = 10 * time.Second

// Resolved problems are kept this long, and at most maxProblems problems
// in all.
const (
	keepResolved = 30 * time.Minute
	maxProblems  = 50
)

// env is what a probe sees.
type env struct {
	now     time.Time
	m       *Monitor
	s       *sample
	cfg     *config.Config // nil before the backend is set
	backend Backend
	certs   []CertInfo
	store   *storeResult
	clockAt time.Time
	clockBy time.Duration
}

// finding is a probe's verdict this sample.
type finding struct {
	sev    pb.ServerProblemSeverity // sevNone: not firing
	detail string
	// title and advice, when set, replace the probe's.
	title, advice string
	// n is how many events the problem stands for when it becomes active
	// (0 counts it once); delta the new events since the last sample,
	// added while it stays active.
	n, delta uint64
}

// probe checks one kind of problem every sample.
type probe struct {
	id, title, advice string
	hold              time.Duration
	eval              func(e *env) finding
}

// problem is a probe's tracked state.
type problem struct {
	id, title, detail, advice string
	sev                       pb.ServerProblemSeverity
	first, last               time.Time
	count                     uint64
	active                    bool
}

// evaluate runs every probe and updates the problems; m.mu is held.
func (m *Monitor) evaluate(e *env) {
	for _, p := range m.probes {
		f := p.eval(e)
		pr := m.problems[p.id]
		hold := p.hold
		if hold == 0 {
			hold = defaultHold
		}
		if f.sev == sevNone {
			if pr != nil && pr.active && e.now.Sub(pr.last) >= hold {
				pr.active = false
			}
			continue
		}
		if pr == nil {
			pr = &problem{id: p.id, first: e.now}
			m.problems[p.id] = pr
		}
		if !pr.active {
			pr.active = true
			pr.count += max(f.n, 1)
		} else {
			pr.count += f.delta
		}
		pr.last = e.now
		pr.sev = f.sev
		pr.detail = f.detail
		pr.title, pr.advice = p.title, p.advice
		if f.title != "" {
			pr.title = f.title
		}
		if f.advice != "" {
			pr.advice = f.advice
		}
	}
	// Forget old resolved problems, and the oldest beyond maxProblems.
	for id, pr := range m.problems {
		if !pr.active && e.now.Sub(pr.last) > keepResolved {
			delete(m.problems, id)
		}
	}
	if len(m.problems) > maxProblems {
		list := m.problemList()
		for _, pr := range list[maxProblems:] {
			delete(m.problems, pr.id)
		}
	}
}

// problemList is the problems, active first, then by severity, then the
// most recently seen.
func (m *Monitor) problemList() []*problem {
	list := make([]*problem, 0, len(m.problems))
	for _, pr := range m.problems {
		list = append(list, pr)
	}
	slices.SortFunc(list, func(a, b *problem) int {
		switch {
		case a.active != b.active:
			if a.active {
				return -1
			}
			return 1
		case a.sev != b.sev:
			return int(b.sev) - int(a.sev)
		case !a.last.Equal(b.last):
			return b.last.Compare(a.last)
		}
		if a.id < b.id {
			return -1
		}
		return 1
	})
	return list
}

// eventProbe fires while a counter's events over span reach warnAt (or
// errAt, when not 0); sev is the severity at warnAt.
func eventProbe(id, title, advice, counter string, span time.Duration, sev pb.ServerProblemSeverity, warnAt, errAt uint64, detail func(n uint64) string) probe {
	return probe{id: id, title: title, advice: advice, eval: func(e *env) finding {
		n := e.m.events(counter, span)
		if n < warnAt || n == 0 {
			return finding{}
		}
		s := sev
		if errAt > 0 && n >= errAt {
			s = sevErr
		}
		return finding{sev: s, detail: detail(n), n: n, delta: e.m.events(counter, Interval)}
	}}
}

func plural(n uint64, one, many string) string {
	if n == 1 {
		return "1 " + one
	}
	return fmt.Sprintf("%d %s", n, many)
}

// mib formats bytes as MiB or GiB.
func mib(b uint64) string {
	if b >= 1<<30 {
		return fmt.Sprintf("%.1f GiB", float64(b)/(1<<30))
	}
	return fmt.Sprintf("%.0f MiB", float64(b)/(1<<20))
}

// floorRise reports whether a long history rises steadily over its last
// 10 minutes: split into 5 buckets of 2 minutes, each bucket's minimum (the
// floor, after garbage collection or idle goroutines exit) is at least the
// previous one's and the last is at least 1.5 times and minRise above the
// first. It returns the first and last floors.
func floorRise(vals []float64, minRise float64) (from, to float64, rising bool) {
	const buckets, per = 5, 12 // 12 long samples (10 s) = 2 minutes
	if len(vals) < buckets*per {
		return 0, 0, false
	}
	vals = vals[len(vals)-buckets*per:]
	floors := make([]float64, buckets)
	for i := range buckets {
		floors[i] = slices.Min(vals[i*per : (i+1)*per])
	}
	for i := 1; i < buckets; i++ {
		if floors[i] < floors[i-1] {
			return floors[0], floors[buckets-1], false
		}
	}
	from, to = floors[0], floors[buckets-1]
	return from, to, to >= from*1.5 && to-from >= minRise
}

func toFloats[T uint64 | uint32](v []T) []float64 {
	out := make([]float64, len(v))
	for i, x := range v {
		out[i] = float64(x)
	}
	return out
}

// avg is the mean of the last n values of r (0 when it holds fewer).
func avg(r *ring[float64], n int) (float64, bool) {
	if r.len() < n {
		return 0, false
	}
	var s float64
	for _, v := range r.last(n) {
		s += v
	}
	return s / float64(n), true
}

func avgU(r *ring[uint64], n int) uint64 {
	vals := r.last(n)
	if len(vals) == 0 {
		return 0
	}
	var s uint64
	for _, v := range vals {
		s += v
	}
	return s / uint64(len(vals))
}

// defaultProbes are the server's probes, in display order for ties.
func defaultProbes() []probe {
	return []probe{
		{
			id: "cpu", title: "High CPU use",
			advice: "The server is close to using all of its CPU, so voice and screen shares will start to stutter. Check what else runs on the machine, lower -video-transcode-max (transcoding is the heaviest work) or move to a bigger machine.",
			eval: func(e *env) finding {
				a, ok := avg(e.m.hist.cpu, 10)
				if !ok || a < 80 {
					return finding{}
				}
				s := sevWarn
				if a >= 95 {
					s = sevErr
				}
				return finding{sev: s, detail: fmt.Sprintf("The server process averaged %.0f%% of all %d cores over the last 10 s.", a, runtime.NumCPU())}
			},
		},
		{
			id: "load", title: "High system load",
			advice: "More work is waiting for the CPU than the machine has cores, so everything (this server included) gets delayed. Look for other busy processes on the machine.",
			eval: func(e *env) finding {
				if !e.s.sys.loadOK {
					return finding{}
				}
				cores := float64(runtime.NumCPU())
				l := e.s.sys.load[0]
				if l < 1.5*cores {
					return finding{}
				}
				s := sevWarn
				if l >= 3*cores {
					s = sevErr
				}
				return finding{sev: s, detail: fmt.Sprintf("Load average %.2f (1 min) on %d cores.", l, runtime.NumCPU())}
			},
		},
		{
			id: "memory", title: "Memory nearly full",
			advice: "The machine is running out of memory; the kernel may kill the server. Restart it at a quiet moment if the memory keeps growing, and report it with the Problems tab's details.",
			eval: func(e *env) finding {
				sys := e.s.sys
				if sys.rss > 0 && sys.memTotal > 0 {
					frac := float64(sys.rss) / float64(sys.memTotal)
					if frac >= 0.8 {
						s := sevWarn
						if frac >= 0.9 {
							s = sevErr
						}
						return finding{sev: s, detail: fmt.Sprintf("The server uses %s of %s (%.0f%%).", mib(sys.rss), mib(sys.memTotal), 100*frac)}
					}
				}
				if sys.heap >= 2<<30 {
					return finding{sev: sevWarn, title: "Large Go heap", detail: fmt.Sprintf("The Go heap holds %s.", mib(sys.heap))}
				}
				return finding{}
			},
		},
		{
			id: "memory-growth", title: "Memory keeps growing",
			advice: "The heap has grown steadily for 10 minutes without coming back down, which looks like a leak. Note what people were doing (sharing, transfers) and restart the server at a quiet moment if it continues.",
			hold:   time.Minute,
			eval: func(e *env) finding {
				from, to, rising := floorRise(toFloats(e.m.hist.longHeap.all()), 64<<20)
				if !rising {
					return finding{}
				}
				return finding{sev: sevWarn, detail: fmt.Sprintf("The heap floor rose from %s to %s in the last 10 minutes.", mib(uint64(from)), mib(uint64(to)))}
			},
		},
		{
			id: "goroutine-leak", title: "Goroutines keep growing",
			advice: "The number of goroutines has grown steadily for 10 minutes, which usually means connections or streams that never finish. Compare with the number of users; restart the server at a quiet moment if it continues and report it.",
			hold:   time.Minute,
			eval: func(e *env) finding {
				from, to, rising := floorRise(toFloats(e.m.hist.longGor.all()), 200)
				if !rising {
					return finding{}
				}
				return finding{sev: sevWarn, detail: fmt.Sprintf("Goroutines rose from %.0f to %.0f in the last 10 minutes.", from, to)}
			},
		},
		{
			id: "uplink", title: "Outgoing bandwidth near the limit",
			advice: "The server sends close to -uplink-bandwidth. Past it, voice and video queue up and drop. Lower -max-video-bandwidth or -max-bandwidth, limit screen shares per channel, or get a faster uplink.",
			eval: func(e *env) finding {
				if e.cfg == nil || e.cfg.UplinkBandwidth == 0 {
					return finding{}
				}
				bits := float64(avgU(e.m.hist.totOut, 10)) * 8
				frac := bits / float64(e.cfg.UplinkBandwidth)
				if frac < 0.8 {
					return finding{}
				}
				s := sevWarn
				if frac >= 0.95 {
					s = sevErr
				}
				return finding{sev: s, detail: fmt.Sprintf("Sending %.1f Mbit/s of %.1f Mbit/s (%.0f%%) over the last 10 s.", bits/1e6, float64(e.cfg.UplinkBandwidth)/1e6, 100*frac)}
			},
		},
		eventProbe("rate-limited", "Requests rate limited",
			"Some clients send control requests faster than the server allows and get RATE_LIMITED answers. A misbehaving client or script is the usual cause: find it in the Network tab and kick it if needed.",
			"rate-limited", time.Minute, sevWarn, 20, 0,
			func(n uint64) string {
				return plural(n, "request was", "requests were") + " refused in the last minute."
			}),
		eventProbe("voice-bandwidth", "Voice over the bandwidth limit",
			"Clients send more voice than -max-bandwidth allows, so the server drops part of it and they sound choppy. Raise max_bandwidth (Administration > Server settings) or ask them to lower their audio quality.",
			"voice-bandwidth", time.Minute, sevWarn, 250, 0,
			func(n uint64) string {
				return plural(n, "voice frame was", "voice frames were") + " dropped for -max-bandwidth in the last minute."
			}),
		{
			id: "voice-drops", title: "Voice frames dropped",
			advice: "The server could not hand voice to some clients' connections (datagrams refused or their fallback stream full), so they hear gaps. Usually their network is congested; check the dropped column in the Network tab.",
			eval: func(e *env) finding {
				dropped := e.m.events("dropped", 10*time.Second)
				sent := e.m.events("frames-out", 10*time.Second)
				if dropped < 50 {
					return finding{}
				}
				frac := float64(dropped) / float64(dropped+sent)
				if frac < 0.02 {
					return finding{}
				}
				s := sevWarn
				if frac >= 0.1 {
					s = sevErr
				}
				return finding{sev: s, detail: fmt.Sprintf("%d of %d frames (%.1f%%) could not be sent in the last 10 s.", dropped, dropped+sent, 100*frac),
					n: dropped, delta: e.m.events("dropped", Interval)}
			},
		},
		{
			id: "relay-fallback", title: "Clients on the WebSocket relay",
			advice: "These clients could not use WebTransport (QUIC over UDP) and fell back to the slower WebSocket relay over TCP. If it is many of them, UDP to the server's port is probably blocked by a firewall or a proxy: open it.",
			eval: func(e *env) finding {
				relay := e.s.byTransport[pb.SessionTransport_SESSION_TRANSPORT_RELAY]
				quic := e.s.byTransport[pb.SessionTransport_SESSION_TRANSPORT_QUIC]
				if relay == 0 {
					return finding{}
				}
				d := fmt.Sprintf("%d of %d web sessions use the WebSocket relay.", relay, relay+quic)
				if relay >= 3 && relay*2 >= relay+quic {
					return finding{sev: sevWarn, title: "Many clients on the WebSocket relay (UDP blocked?)", detail: d}
				}
				return finding{sev: sevInfo, detail: d}
			},
		},
		{
			id: "cert-expiry", title: "TLS certificate expiring",
			advice: "Renew the certificate before it expires, or browsers will refuse to connect. With -tls-cert, replace the files (the server reloads them on change or SIGHUP); with ACME, check that the domain still reaches this server on port 443 or 80.",
			hold:   time.Second,
			eval: func(e *env) finding {
				var worst finding
				for _, c := range e.certs {
					if c.Rotating || c.NotAfter.IsZero() {
						continue
					}
					left := c.NotAfter.Sub(e.now)
					var f finding
					switch {
					case left <= 0:
						f = finding{sev: sevErr, title: "TLS certificate expired", detail: fmt.Sprintf("The %s certificate expired on %s.", c.Name, c.NotAfter.UTC().Format(time.DateOnly))}
					case left < 3*24*time.Hour:
						f = finding{sev: sevErr, detail: fmt.Sprintf("The %s certificate expires in %s (%s).", c.Name, roundDur(left), c.NotAfter.UTC().Format(time.DateTime))}
					case left < 14*24*time.Hour:
						f = finding{sev: sevWarn, detail: fmt.Sprintf("The %s certificate expires in %s (%s).", c.Name, roundDur(left), c.NotAfter.UTC().Format(time.DateOnly))}
					}
					if f.sev > worst.sev {
						worst = f
					}
				}
				return worst
			},
		},
		{
			id: "cert-self-signed", title: "Self-signed TLS certificate",
			advice: "Browsers warn about this certificate until each person accepts it once. For a public server, use -acme-domains (Let's Encrypt) or -tls-cert with a certificate from a CA.",
			hold:   time.Second,
			eval: func(e *env) finding {
				var names []string
				for _, c := range e.certs {
					if c.SelfSigned && !c.Rotating {
						names = append(names, c.Name)
					}
				}
				if len(names) == 0 {
					return finding{}
				}
				return finding{sev: sevInfo, detail: fmt.Sprintf("Self-signed: %v.", names)}
			},
		},
		{
			id: "disk", title: "Disk space low",
			advice: "The data directory's disk is nearly full; the database and uploaded pictures need room to write. Free space, lower -blob-store-max-bytes or -blob-gc-age, or move -data-dir to a bigger disk.",
			eval: func(e *env) finding {
				sys := e.s.sys
				if !sys.diskOK || sys.diskTotal == 0 {
					return finding{}
				}
				frac := float64(sys.diskFree) / float64(sys.diskTotal)
				d := fmt.Sprintf("%s free of %s (%.1f%%) on the data directory's disk.", mib(sys.diskFree), mib(sys.diskTotal), 100*frac)
				switch {
				case frac < 0.03 || sys.diskFree < 256<<20:
					return finding{sev: sevErr, detail: d}
				case frac < 0.10 || sys.diskFree < 1<<30:
					return finding{sev: sevWarn, detail: d}
				}
				return finding{}
			},
		},
		{
			id: "store", title: "Database not answering",
			advice: "The server could not read its database (neo.db in -data-dir). Check the disk, its permissions and the log; channel changes, registrations and bans cannot be saved meanwhile.",
			hold:   time.Second,
			eval: func(e *env) finding {
				st := e.store
				if st == nil || e.now.Sub(st.at) > time.Minute {
					return finding{}
				}
				if st.err != nil {
					return finding{sev: sevErr, detail: "Store check failed: " + st.err.Error()}
				}
				if st.latency > time.Second {
					return finding{sev: sevWarn, title: "Database slow", detail: fmt.Sprintf("A trivial read took %s.", roundDur(st.latency))}
				}
				return finding{}
			},
		},
		eventProbe("store-errors", "Database errors",
			"The server logged database errors: some changes may not have been saved. Check the log below, the disk and the permissions on -data-dir.",
			"store-error", 5*time.Minute, sevErr, 1, 0,
			func(n uint64) string {
				return plural(n, "database error was", "database errors were") + " logged in the last 5 minutes."
			}),
		eventProbe("db-busy", "Database busy",
			"SQLite reported the database as locked or busy. Another process (a backup tool, a second server) may have neo.db open: make sure only this server uses -data-dir.",
			"db-busy", 5*time.Minute, sevWarn, 1, 0,
			func(n uint64) string {
				return plural(n, "busy/locked error", "busy/locked errors") + " in the last 5 minutes."
			}),
		eventProbe("share-over-bandwidth", "Screen shares over the bandwidth limit",
			"A sharer sends more video than -max-video-bandwidth allows, so the server resets its stream and viewers see freezes. The client should adapt; if it keeps happening, raise -max-video-bandwidth or ask them to share a smaller window.",
			"share-over-bandwidth", time.Minute, sevWarn, 3, 0,
			func(n uint64) string {
				return plural(n, "stream was", "streams were") + " reset for -max-video-bandwidth in the last minute."
			}),
		eventProbe("share-invalid", "Invalid screen share video",
			"The relay refused malformed video from a sharer (bad headers, frames or GOP order). An outdated or buggy client is the usual cause; three in 10 s end the share.",
			"share-invalid", time.Minute, sevWarn, 3, 0,
			func(n uint64) string {
				return plural(n, "GOP was", "GOPs were") + " rejected as invalid in the last minute."
			}),
		eventProbe("share-congested", "Screen share viewers congested",
			"Some viewers' connections cannot take the video fast enough, so the relay resets their streams. Their network is the bottleneck; the transcoded layer (-video-transcode) helps them.",
			"share-congested", time.Minute, sevWarn, 5, 0,
			func(n uint64) string {
				return plural(n, "viewer stream was", "viewer streams were") + " reset as congested in the last minute."
			}),
		{
			id: "share-stepping-down", title: "Screen share viewers stepping down",
			advice: "Viewers keep stepping down to smaller layers and rarely step back up: their bandwidth (or the server's uplink) is short. Check the uplink in the Network tab and each viewer's estimate in Screen sharing.",
			hold:   30 * time.Second,
			eval: func(e *env) finding {
				down := e.m.events("share-steps-down", time.Minute)
				up := e.m.events("share-steps-up", time.Minute)
				if down < 10 || up*4 > down {
					return finding{}
				}
				return finding{sev: sevWarn, detail: fmt.Sprintf("%d steps down and %d up in the last minute.", down, up)}
			},
		},
		{
			id: "transcoder-failures", title: "Transcoder failures",
			advice: "The ffmpeg transcoder keeps restarting or producing invalid video. Check the log for its errors and that -ffmpeg has libvpx-vp9; -video-transcode off turns the transcoded layer off.",
			hold:   30 * time.Second,
			eval: func(e *env) finding {
				bad := e.m.events("transcode-invalid", time.Minute)
				starts := e.m.events("transcode-starts", time.Minute)
				if bad < 5 && starts < 5 {
					return finding{}
				}
				return finding{sev: sevWarn, detail: fmt.Sprintf("%s and %s in the last minute.", plural(starts, "transcoder start", "transcoder starts"), plural(bad, "invalid transcoded frame", "invalid transcoded frames"))}
			},
		},
		{
			id: "transcoder-cap", title: "Transcoder limit reached",
			advice: "Every transcoder slot is in use, so more viewers that need the transcoded layer stay on the smallest client layer. Raise -video-transcode-max if the CPU has room.",
			eval: func(e *env) finding {
				b := e.backend
				if !b.Transcoding || b.MaxTranscoders <= 0 || e.s.video.Transcoders < b.MaxTranscoders {
					return finding{}
				}
				return finding{sev: sevWarn, detail: fmt.Sprintf("%d of %d transcoders running.", e.s.video.Transcoders, b.MaxTranscoders)}
			},
		},
		{
			id: "transcoding-off", title: "Screen share transcoding off",
			advice: "-video-transcode auto found no usable ffmpeg, so shares have no server-made low layer for viewers on slow links. Install ffmpeg with libvpx-vp9 (or set -ffmpeg) and restart, or set -video-transcode off to silence this.",
			hold:   time.Second,
			eval: func(e *env) finding {
				if e.cfg == nil || !e.cfg.ScreenShare || e.cfg.VideoTranscode != "auto" || e.backend.Transcoding || e.backend.Video == nil {
					return finding{}
				}
				return finding{sev: sevInfo, detail: fmt.Sprintf("ffmpeg %q not found or cannot encode VP9.", e.cfg.FFmpeg)}
			},
		},
		eventProbe("auth-failures", "Failed logins",
			"Many joins were refused for a bad signature, a wrong password, an invalid link code or registered-only. Someone may be guessing the password; consider a ban (Administration > Bans).",
			"auth-failed", 5*time.Minute, sevWarn, 10, 0,
			func(n uint64) string { return plural(n, "join was", "joins were") + " refused in the last 5 minutes." }),
		eventProbe("banned", "Banned clients retrying",
			"Banned users or addresses keep trying to join. Nothing to do unless it grows; the bans hold.",
			"banned", 5*time.Minute, sevInfo, 5, 0,
			func(n uint64) string { return plural(n, "banned join", "banned joins") + " in the last 5 minutes." }),
		eventProbe("slow-consumer", "Slow clients removed",
			"Some sessions could not read the server's messages fast enough and were removed (SLOW_CONSUMER). Their connection stalled or the machine is overloaded.",
			"slow-consumer", 5*time.Minute, sevWarn, 1, 0,
			func(n uint64) string {
				return plural(n, "session was", "sessions were") + " removed in the last 5 minutes."
			}),
		{
			id: "clock", title: "System clock jumped",
			advice: "The wall clock moved by more than the time that passed. Timestamps, certificate checks and bans depend on it: make sure NTP (or chrony/systemd-timesyncd) runs on the machine.",
			hold:   time.Second,
			eval: func(e *env) finding {
				if e.clockAt.IsZero() || e.now.Sub(e.clockAt) > 10*time.Minute {
					return finding{}
				}
				return finding{sev: sevWarn, detail: fmt.Sprintf("The clock jumped %s %s.", map[bool]string{true: "forward by", false: "back by"}[e.clockBy > 0], roundDur(absDur(e.clockBy)))}
			},
		},
		{
			id: "actor-queue", title: "Server falling behind",
			advice: "Requests queue up in the state actor faster than it handles them. A flood of requests or a slow database (synchronous writes) is the usual cause: check the CPU and the database problems.",
			eval: func(e *env) finding {
				if e.s.qcap == 0 {
					return finding{}
				}
				frac := float64(e.s.queue) / float64(e.s.qcap)
				if frac < 0.5 {
					return finding{}
				}
				s := sevWarn
				if frac >= 0.9 {
					s = sevErr
				}
				return finding{sev: s, detail: fmt.Sprintf("%d of %d inbox slots in use.", e.s.queue, e.s.qcap)}
			},
		},
		eventProbe("log-errors", "Errors logged",
			"The server logged errors recently; the log below has them.",
			"log-error", 5*time.Minute, sevErr, 1, 0,
			func(n uint64) string { return plural(n, "error", "errors") + " logged in the last 5 minutes." }),
		eventProbe("log-warnings", "Warnings logged",
			"The server logged warnings recently; the log below has them.",
			"log-warn", 5*time.Minute, sevWarn, 1, 0,
			func(n uint64) string { return plural(n, "warning", "warnings") + " logged in the last 5 minutes." }),
	}
}

func roundDur(d time.Duration) string {
	switch {
	case d >= 48*time.Hour:
		return fmt.Sprintf("%d days", int(d/(24*time.Hour)))
	case d >= time.Hour:
		return d.Round(time.Minute).String()
	case d >= time.Second:
		return d.Round(time.Second).String()
	}
	return d.Round(time.Millisecond).String()
}

func absDur(d time.Duration) time.Duration {
	if d < 0 {
		return -d
	}
	return d
}
