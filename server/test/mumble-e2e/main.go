// Command mumble-e2e drives one scenario of the real-Mumble-client end-to-end
// test (scripts/mumble-client-e2e/run.sh sets up everything else: the server
// under test, Xvfb, a PulseAudio daemon per client, the client's settings,
// certificate and trusted server digest).
//
// What it does, in order:
//
//  1. Connects a classictest peer ("e2e-peer") to the server, over the TCP
//     tunnel only, so that every UDP packet on the server's port is the Mumble
//     client's.
//  2. Creates an nftables table that counts those UDP packets both ways (and,
//     for the blocked scenarios, drops them).
//  3. Starts the recorder (parec on the client's output sink) and the Mumble
//     client (the launcher script), and waits until the server announces the
//     client's user: that moment is t=0 of the timeline.
//  4. Sends a tone (-peer-hz) as Opus from the peer for the whole run, decodes
//     what the client sends (its PulseAudio input is a -client-hz sine), and
//     every second samples the user's presence and session, the client
//     process, the UDP counters, the server's UserStats for the client (when
//     the server answers them) and /healthz (when -healthz is set).
//  5. Runs the scenario's phases (and blocks or unblocks UDP between them),
//     then judges each phase: the client stayed connected (same session), the
//     tone went both ways, and the transport was the expected one (UDP both
//     ways at voice rate, or blocked UDP with voice still flowing, i.e. the
//     TCP tunnel).
//
// Exit status: 0 passed, 1 failed, 3 could not run.
package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/mumble/classictest"
	"github.com/thenets/mumble-neo/server/internal/mumble/mumblepb"
	"github.com/thenets/mumble-neo/server/internal/mumble/mumblewire"
	"github.com/thenets/mumble-neo/server/internal/opusprobe"
)

type config struct {
	addr        string
	clientName  string
	peerName    string
	scenario    string
	soak        time.Duration
	warmup      time.Duration
	fallback    time.Duration
	lead        time.Duration
	outage      time.Duration
	restore     time.Duration
	recover     time.Duration
	joinTimeout time.Duration
	launch      string
	feed        string
	record      string
	recording   string
	nftTable    string
	sudo        string
	healthz     string
	peerHz      float64
	clientHz    float64
	minShare    float64
	minRate     float64
	report      string
}

// phase is a stretch of the timeline with one expected transport. Its
// checks look at [Start+Settle, End): Settle lets the client notice a change
// (UDP lost or back) before its audio and transport are judged; presence is
// judged over the whole phase.
type phase struct {
	Name   string        `json:"name"`
	Start  time.Duration `json:"start"`
	End    time.Duration `json:"end"`
	Settle time.Duration `json:"settle"`
	// Transport is what the phase expects: "udp" (voice both ways over UDP),
	// "tunnel" (UDP blocked, voice both ways over TCP) or "outage" (UDP
	// blocked after it worked: the client stays connected and keeps trying
	// UDP; voice is not expected).
	Transport string `json:"transport"`
}

type action struct {
	At    time.Duration
	Block bool
}

func plan(c *config) (phases []phase, actions []action, preBlock bool, err error) {
	switch c.scenario {
	case "udp":
		phases = []phase{{"udp", 0, c.soak, c.warmup, "udp"}}
	case "udp-blocked":
		preBlock = true
		phases = []phase{{"tunnel", 0, c.soak, c.fallback, "tunnel"}}
	case "udp-lost":
		// A stock Mumble 1.5 client switches to the TCP tunnel only when UDP
		// never worked (ServerHandler: the good counters are still 0 after
		// 20 s). Once UDP has worked, an outage just silences voice until
		// UDP comes back; the client must stay connected and recover.
		l, o := c.lead, c.outage
		phases = []phase{
			{"udp", 0, l, c.warmup, "udp"},
			{"udp-outage", l, l + o, 0, "outage"},
			{"udp-restored", l + o, l + o + c.restore, c.recover, "udp"},
		}
		actions = []action{{l, true}, {l + o, false}}
	default:
		err = fmt.Errorf("unknown scenario %q (udp, udp-blocked, udp-lost)", c.scenario)
	}
	return
}

// sample is the state seen at one second of the timeline.
type sample struct {
	T        float64  `json:"t"`
	Present  bool     `json:"present"`
	Session  uint32   `json:"session"`
	Alive    bool     `json:"alive"`
	Counters Counters `json:"udp"`
	Sessions *int     `json:"healthz_sessions,omitempty"`
}

// statSample is one UserStats answer about the client.
type statSample struct {
	T          float64 `json:"t"`
	Good       uint32  `json:"from_client_good"`
	Lost       uint32  `json:"from_client_lost"`
	UDPPackets uint32  `json:"udp_packets"`
	TCPPackets uint32  `json:"tcp_packets"`
	UDPPingAvg float32 `json:"udp_ping_avg"`
	TCPPingAvg float32 `json:"tcp_ping_avg"`
}

// recvSecond counts the client's voice packets received in one second.
type recvSecond struct {
	Packets int `json:"packets"`
	UDP     int `json:"via_udp"`
	Tunnel  int `json:"via_tunnel"`
}

type check struct {
	Phase   string `json:"phase"`
	Name    string `json:"name"`
	OK      bool   `json:"ok"`
	Skipped bool   `json:"skipped,omitempty"`
	Detail  string `json:"detail"`
}

type report struct {
	Scenario   string                `json:"scenario"`
	Pass       bool                  `json:"pass"`
	Phases     []phase               `json:"phases"`
	Checks     []check               `json:"checks"`
	Samples    []sample              `json:"samples"`
	Stats      []statSample          `json:"user_stats"`
	FromClient []ToneResult          `json:"tone_from_client"`
	ToClient   []ToneResult          `json:"tone_to_client"`
	Received   map[string]recvSecond `json:"received_per_second"`
	Error      string                `json:"error,omitempty"`
}

var start = time.Now()

func logf(format string, args ...any) {
	fmt.Printf("[%7.1fs] %s\n", time.Since(start).Seconds(), fmt.Sprintf(format, args...))
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "tone" {
		toneMain(os.Args[2:])
		return
	}
	var c config
	flag.StringVar(&c.addr, "addr", "", "server host:port (classic Mumble TCP and UDP)")
	flag.StringVar(&c.clientName, "client-name", "mumble-e2e", "the Mumble client's user name")
	flag.StringVar(&c.peerName, "peer-name", "e2e-peer", "the peer's user name")
	flag.StringVar(&c.scenario, "scenario", "udp", "udp | udp-blocked | udp-lost")
	flag.DurationVar(&c.soak, "soak", 2*time.Minute, "length of the main phase")
	flag.DurationVar(&c.warmup, "warmup", 5*time.Second, "settle time of a UDP phase that starts with the connection")
	flag.DurationVar(&c.fallback, "fallback", 30*time.Second, "settle time after UDP is blocked or unblocked (the client's switch)")
	flag.DurationVar(&c.lead, "lead", 30*time.Second, "udp-lost: UDP phase before the block")
	flag.DurationVar(&c.outage, "outage", 40*time.Second, "udp-lost: how long UDP is blocked mid-call")
	flag.DurationVar(&c.restore, "restore", 60*time.Second, "udp-lost: phase after UDP is unblocked")
	flag.DurationVar(&c.recover, "recover", 10*time.Second, "udp-lost: settle time after UDP is unblocked")
	flag.DurationVar(&c.joinTimeout, "join-timeout", 60*time.Second, "how long the client may take to appear")
	flag.StringVar(&c.launch, "launch", "", "script that runs the Mumble client in the foreground")
	flag.StringVar(&c.feed, "feed", "", "script that plays the client's input tone (runs for the whole scenario)")
	flag.StringVar(&c.record, "record", "", "script that writes the client's output as raw s16le mono 48 kHz to stdout")
	flag.StringVar(&c.recording, "recording", "", "where the recording goes")
	flag.StringVar(&c.nftTable, "nft-table", "", "nftables table name for the UDP counters and blocks")
	flag.StringVar(&c.sudo, "sudo", "sudo -n", "prefix for nft (empty when root)")
	flag.StringVar(&c.healthz, "healthz", "", "mumble-neo /healthz URL; when set, its session count must stay >= 2")
	flag.Float64Var(&c.peerHz, "peer-hz", 660, "tone the peer sends")
	flag.Float64Var(&c.clientHz, "client-hz", 440, "tone the client's input plays")
	flag.Float64Var(&c.minShare, "min-share", 0.9, "share of seconds in which a tone must be detected")
	flag.Float64Var(&c.minRate, "min-udp-rate", 30, "UDP packets per second each way, in every 10 s window, for a UDP phase")
	flag.StringVar(&c.report, "report", "", "write the JSON report here")
	flag.Parse()
	if c.addr == "" || c.launch == "" || c.record == "" || c.recording == "" || c.nftTable == "" {
		fmt.Fprintln(os.Stderr, "mumble-e2e: -addr, -launch, -record, -recording and -nft-table are required")
		os.Exit(3)
	}
	rep, err := run(&c)
	if rep == nil {
		rep = &report{Scenario: c.scenario}
	}
	if err != nil {
		rep.Error = err.Error()
		rep.Pass = false
		logf("ERROR: %v", err)
	}
	if c.report != "" {
		if b, jerr := json.MarshalIndent(rep, "", "  "); jerr == nil {
			_ = os.WriteFile(c.report, b, 0o644)
		}
	}
	printSummary(rep)
	switch {
	case err != nil && len(rep.Checks) == 0:
		os.Exit(3)
	case !rep.Pass:
		os.Exit(1)
	}
}

// runner holds the state shared by the run's goroutines.
type runner struct {
	c    *config
	peer *classictest.Client
	nft  *nft

	mu       sync.Mutex
	t0       time.Time
	session  uint32 // the client's session, once seen
	stats    []statSample
	received map[int]*recvSecond
	fromCli  []ToneResult
}

func (r *runner) since(t time.Time) float64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return t.Sub(r.t0).Seconds()
}

func run(c *config) (*report, error) {
	phases, actions, preBlock, err := plan(c)
	if err != nil {
		return nil, err
	}
	if err := opusprobe.Load(); err != nil {
		return nil, fmt.Errorf("libopus is needed to encode and decode the tones: %w", err)
	}
	host, portStr, err := net.SplitHostPort(c.addr)
	if err != nil {
		return nil, err
	}
	port, _ := strconv.Atoi(portStr)
	r := &runner{c: c, received: map[int]*recvSecond{}}
	r.nft = &nft{table: c.nftTable, host: host, port: port, sudo: strings.Fields(c.sudo)}

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	// 1. The peer.
	cert, err := classictest.SelfSignedCert(c.peerName)
	if err != nil {
		return nil, err
	}
	dctx, dcancel := context.WithTimeout(ctx, 15*time.Second)
	peer, err := classictest.Dial(dctx, classictest.Config{
		Addr:        c.addr,
		Username:    c.peerName,
		Certificate: &cert,
		Tunnel:      true,
		OnMessage:   r.onMessage,
	})
	dcancel()
	if err != nil {
		return nil, fmt.Errorf("peer: %w", err)
	}
	defer peer.Close()
	r.peer = peer
	logf("peer %q connected: session %d, server %s, UDP format %s (peer uses the TCP tunnel only)",
		c.peerName, peer.Session(), peer.ServerVersion(), peer.Format())

	// 2. The UDP counters (and the block, from the start, for udp-blocked).
	if err := r.nft.setup(); err != nil {
		return nil, err
	}
	defer func() {
		if err := r.nft.teardown(); err != nil {
			logf("nft teardown: %v", err)
		}
	}()
	if preBlock {
		if err := r.nft.block(); err != nil {
			return nil, err
		}
		logf("UDP to and from %s blocked before the client starts", c.addr)
	}

	// 3. The client's microphone, the recorder and the client.
	if c.feed != "" {
		feed := exec.Command("bash", c.feed)
		feed.Stderr = os.Stderr
		feed.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if err := feed.Start(); err != nil {
			return nil, err
		}
		go func() { _ = feed.Wait() }()
		defer stopProcess(feed, "tone feed")
	}
	rec, recStart, err := startRecorder(c)
	if err != nil {
		return nil, err
	}
	defer stopProcess(rec, "recorder")
	mumble, exited, err := startClient(c)
	if err != nil {
		return nil, err
	}
	defer stopProcess(mumble, "mumble")
	logf("Mumble client started (pid %d)", mumble.Process.Pid)

	jctx, jcancel := context.WithTimeout(ctx, c.joinTimeout)
	u, err := waitUser(jctx, peer, c.clientName, exited)
	jcancel()
	if err != nil {
		return nil, fmt.Errorf("the Mumble client never appeared on the server: %w", err)
	}
	r.mu.Lock()
	r.t0 = time.Now()
	r.session = u.GetSession()
	r.mu.Unlock()
	logf("t=0: server announced %q (session %d, channel %d)", c.clientName, u.GetSession(), u.GetChannelId())

	// 4. Tone out, tone in, sampling.
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Go(func() { r.sendTone(stop) })
	wg.Go(func() { r.receive(stop) })

	end := phases[len(phases)-1].End
	var samples []sample
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	nextAction := 0
	lastStats := time.Time{}
	var runErr error
	httpc := &http.Client{Timeout: 2 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}}
loop:
	for {
		select {
		case <-ctx.Done():
			runErr = fmt.Errorf("interrupted")
			break loop
		case <-peer.Done():
			runErr = fmt.Errorf("the peer lost its connection: %v", peer.Err())
			break loop
		case <-tick.C:
		}
		el := time.Since(r.t0)
		for nextAction < len(actions) && el >= actions[nextAction].At {
			a := actions[nextAction]
			if a.Block {
				err = r.nft.block()
				logf("t=%.0fs: UDP blocked", el.Seconds())
			} else {
				err = r.nft.unblock()
				logf("t=%.0fs: UDP unblocked", el.Seconds())
			}
			if err != nil {
				runErr = err
				break loop
			}
			nextAction++
		}
		s := sample{T: el.Seconds()}
		for _, us := range peer.Users() {
			if us.GetName() == c.clientName {
				s.Present, s.Session = true, us.GetSession()
			}
		}
		select {
		case <-exited:
		default:
			s.Alive = true
		}
		if s.Counters, err = r.nft.counters(); err != nil {
			runErr = err
			break loop
		}
		if c.healthz != "" {
			if n, err := healthzSessions(httpc, c.healthz); err == nil {
				s.Sessions = &n
			}
		}
		samples = append(samples, s)
		if time.Since(lastStats) >= 5*time.Second && s.Present {
			lastStats = time.Now()
			_ = peer.Send(&mumblepb.UserStats{Session: proto.Uint32(s.Session), StatsOnly: proto.Bool(true)})
		}
		if int(s.T)%10 == 0 {
			logf("t=%3.0fs present=%v session=%d alive=%v udp c2s=%d s2c=%d dropped c2s=%d s2c=%d",
				s.T, s.Present, s.Session, s.Alive, s.Counters.C2S, s.Counters.S2C, s.Counters.C2SDrop, s.Counters.S2CDrop)
		}
		if el >= end {
			break
		}
	}
	close(stop)
	wg.Wait()
	stopProcess(mumble, "mumble")
	stopProcess(rec, "recorder")

	// 5. Judge.
	rep := &report{Scenario: c.scenario, Phases: phases, Samples: samples, Received: map[string]recvSecond{}}
	r.mu.Lock()
	rep.Stats = r.stats
	rep.FromClient = r.fromCli
	for k, v := range r.received {
		rep.Received[strconv.Itoa(k)] = *v
	}
	t0 := r.t0
	r.mu.Unlock()
	offset := int(recStart.Sub(t0).Round(time.Second) / time.Second)
	toClient, err := analyzeRecording(c.recording, offset, c.peerHz)
	if err != nil {
		logf("recording: %v", err)
	}
	rep.ToClient = toClient
	rep.Checks = judge(c, phases, rep)
	rep.Pass = runErr == nil
	for _, ch := range rep.Checks {
		if !ch.OK && !ch.Skipped {
			rep.Pass = false
		}
	}
	return rep, runErr
}

func (r *runner) onMessage(t mumblewire.MessageType, m proto.Message) {
	st, ok := m.(*mumblepb.UserStats)
	if !ok {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.session == 0 || st.GetSession() != r.session {
		return
	}
	r.stats = append(r.stats, statSample{
		T:          time.Since(r.t0).Seconds(),
		Good:       st.GetFromClient().GetGood(),
		Lost:       st.GetFromClient().GetLost(),
		UDPPackets: st.GetUdpPackets(),
		TCPPackets: st.GetTcpPackets(),
		UDPPingAvg: st.GetUdpPingAvg(),
		TCPPingAvg: st.GetTcpPingAvg(),
	})
}

// sendTone sends the peer's tone, one 20 ms Opus packet every 20 ms.
func (r *runner) sendTone(stop <-chan struct{}) {
	enc, err := opusprobe.NewEncoder(40000, 1)
	if err != nil {
		logf("tone encoder: %v", err)
		return
	}
	defer enc.Close()
	gen := &toneGen{hz: r.c.peerHz, amp: 0.3}
	var frame uint64
	next := time.Now()
	sent := 0
	for {
		select {
		case <-stop:
			logf("peer sent %d tone packets", sent)
			return
		default:
		}
		pkt, err := enc.Encode(gen.frame(SampleRate / 50))
		if err != nil {
			logf("encode: %v", err)
			return
		}
		if _, err := r.peer.SendAudio(mumblewire.Audio{FrameNumber: frame, Opus: pkt}); err != nil {
			logf("peer send: %v", err)
			return
		}
		sent++
		frame += 2
		next = next.Add(20 * time.Millisecond)
		if d := time.Until(next); d > 0 {
			time.Sleep(d)
		} else if d < -time.Second {
			next = time.Now() // fell far behind (suspended?): do not burst
		}
	}
}

// receive decodes the client's voice and analyses it one second at a time.
func (r *runner) receive(stop <-chan struct{}) {
	dec, err := opusprobe.NewDecoder()
	if err != nil {
		logf("decoder: %v", err)
		return
	}
	defer dec.Close()
	r.mu.Lock()
	session, t0 := r.session, r.t0
	r.mu.Unlock()
	cur := -1
	var buf []float32
	flush := func() {
		if cur >= 0 {
			res := analyze(cur, buf, r.c.clientHz)
			r.mu.Lock()
			r.fromCli = append(r.fromCli, res)
			r.mu.Unlock()
		}
		buf = buf[:0]
	}
	for {
		select {
		case <-stop:
			flush()
			return
		case p := <-r.peer.Audio():
			if p.Sender != session {
				continue
			}
			sec := int(p.At.Sub(t0) / time.Second)
			if p.At.Before(t0) {
				sec = -1
			}
			if sec != cur {
				flush()
				cur = sec
			}
			r.mu.Lock()
			rs := r.received[sec]
			if rs == nil {
				rs = &recvSecond{}
				r.received[sec] = rs
			}
			rs.Packets++
			if p.Via == classictest.PathUDP {
				rs.UDP++
			} else {
				rs.Tunnel++
			}
			r.mu.Unlock()
			if len(p.Opus) == 0 {
				continue
			}
			pcm, err := dec.Decode(p.Opus)
			if err != nil {
				continue
			}
			for i := 0; i+1 < len(pcm); i += 2 {
				buf = append(buf, pcm[i]) // left channel of the stereo decode
			}
		}
	}
}

func waitUser(ctx context.Context, peer *classictest.Client, name string, exited <-chan struct{}) (*mumblepb.UserState, error) {
	type res struct {
		u   *mumblepb.UserState
		err error
	}
	ch := make(chan res, 1)
	go func() {
		u, err := peer.WaitUser(ctx, name)
		ch <- res{u, err}
	}()
	select {
	case r := <-ch:
		return r.u, r.err
	case <-exited:
		return nil, fmt.Errorf("the Mumble client exited")
	}
}

func startClient(c *config) (*exec.Cmd, <-chan struct{}, error) {
	cmd := exec.Command("bash", c.launch)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr // the launcher redirects Mumble's own log
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, nil, err
	}
	exited := make(chan struct{})
	go func() {
		err := cmd.Wait()
		logf("Mumble client exited: %v", err)
		close(exited)
	}()
	return cmd, exited, nil
}

func startRecorder(c *config) (*exec.Cmd, time.Time, error) {
	f, err := os.Create(c.recording)
	if err != nil {
		return nil, time.Time{}, err
	}
	cmd := exec.Command("bash", c.record)
	cmd.Stdout = f
	cmd.Stderr = os.Stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	t := time.Now()
	if err := cmd.Start(); err != nil {
		f.Close()
		return nil, t, err
	}
	go func() { _ = cmd.Wait(); f.Close() }()
	// The recording's first byte is its start; wait for it (up to 5 s).
	for i := 0; i < 100; i++ {
		if st, err := os.Stat(c.recording); err == nil && st.Size() > 0 {
			t = time.Now().Add(-time.Duration(st.Size()/2) * time.Second / SampleRate)
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	return cmd, t, nil
}

// stopProcess ends a process group started with Setpgid: SIGTERM, then
// SIGKILL after 5 s. Safe to call twice.
func stopProcess(cmd *exec.Cmd, name string) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pgid := cmd.Process.Pid
	if err := syscall.Kill(-pgid, syscall.SIGTERM); err != nil {
		return // already gone
	}
	for i := 0; i < 50; i++ {
		if syscall.Kill(-pgid, 0) != nil {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	logf("%s did not exit on SIGTERM; killing it", name)
	_ = syscall.Kill(-pgid, syscall.SIGKILL)
}

func healthzSessions(c *http.Client, url string) (int, error) {
	resp, err := c.Get(url)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		return 0, err
	}
	var h struct {
		Sessions int `json:"sessions"`
	}
	if err := json.Unmarshal(b, &h); err != nil {
		return 0, err
	}
	return h.Sessions, nil
}

// judge evaluates every phase.
func judge(c *config, phases []phase, rep *report) []check {
	var out []check
	firstSession := uint32(0)
	for _, s := range rep.Samples {
		if s.Present {
			firstSession = s.Session
			break
		}
	}
	for _, p := range phases {
		add := func(name string, ok bool, format string, args ...any) {
			out = append(out, check{Phase: p.Name, Name: name, OK: ok, Detail: fmt.Sprintf(format, args...)})
		}
		skip := func(name, why string) {
			out = append(out, check{Phase: p.Name, Name: name, OK: true, Skipped: true, Detail: why})
		}
		from, to := p.Start.Seconds(), p.End.Seconds()
		jfrom := (p.Start + p.Settle).Seconds()
		in := func(t float64) bool { return t >= from && t < to }
		judged := func(t float64) bool { return t >= jfrom && t < to }

		// Stayed connected: present, same session, process alive, every second.
		var n, bad int
		var firstBad string
		for _, s := range rep.Samples {
			if !in(s.T) {
				continue
			}
			n++
			if !s.Present || s.Session != firstSession || !s.Alive {
				bad++
				if firstBad == "" {
					firstBad = fmt.Sprintf(" (first at t=%.0fs: present=%v session=%d alive=%v)", s.T, s.Present, s.Session, s.Alive)
				}
			}
		}
		add("stays connected", n > 0 && bad == 0 && float64(n) >= (to-from)*0.9,
			"%d one-second samples, %d without the client in its first session %d%s", n, bad, firstSession, firstBad)

		// Tones.
		toneCheck := func(name string, res []ToneResult, hz float64) {
			var m, ok int
			var peaks []float64
			for _, t := range res {
				if !judged(float64(t.Second)) || float64(t.Second+1) > to {
					continue
				}
				m++
				if t.Detected {
					ok++
				}
				peaks = append(peaks, t.PeakHz)
			}
			want := int((to - jfrom) * 0.5)
			share := 0.0
			if m > 0 {
				share = float64(ok) / float64(m)
			}
			med := 0.0
			if len(peaks) > 0 {
				sort.Float64s(peaks)
				med = peaks[len(peaks)/2]
			}
			detail := fmt.Sprintf("%.0f Hz heard in %d of %d seconds (%.0f%%, need %.0f%%), median peak %.1f Hz", hz, ok, m, 100*share, 100*c.minShare, med)
			if p.Transport == "outage" {
				skip(name, "not expected during a UDP outage: "+detail)
				return
			}
			add(name, m >= want && share >= c.minShare, "%s", detail)
		}
		toneCheck("tone client -> peer", rep.FromClient, c.clientHz)
		toneCheck("tone peer -> client", rep.ToClient, c.peerHz)

		// Transport, from the UDP counters.
		var judgedSamples []sample
		for _, s := range rep.Samples {
			if judged(s.T) {
				judgedSamples = append(judgedSamples, s)
			}
		}
		if len(judgedSamples) < 2 {
			add("transport "+p.Transport, false, "no samples in the judged window")
			continue
		}
		a, b := judgedSamples[0], judgedSamples[len(judgedSamples)-1]
		dur := b.T - a.T
		switch p.Transport {
		case "udp":
			// Every 10 s window: voice-rate UDP both ways.
			minC, minS := 1e18, 1e18
			for i := 0; i < len(judgedSamples); i++ {
				j := i
				for j < len(judgedSamples) && judgedSamples[j].T-judgedSamples[i].T < 10 {
					j++
				}
				if j >= len(judgedSamples) {
					break
				}
				w := judgedSamples[j].T - judgedSamples[i].T
				minC = min(minC, float64(judgedSamples[j].Counters.C2S-judgedSamples[i].Counters.C2S)/w)
				minS = min(minS, float64(judgedSamples[j].Counters.S2C-judgedSamples[i].Counters.S2C)/w)
				i = j - 1
			}
			if minC == 1e18 { // shorter than one window
				minC = float64(b.Counters.C2S-a.Counters.C2S) / dur
				minS = float64(b.Counters.S2C-a.Counters.S2C) / dur
			}
			add("UDP both ways", minC >= c.minRate && minS >= c.minRate,
				"client->server %d, server->client %d UDP packets in %.0fs; slowest 10 s window %.1f / %.1f pkt/s (need %.0f)",
				b.Counters.C2S-a.Counters.C2S, b.Counters.S2C-a.Counters.S2C, dur, minC, minS, c.minRate)
		case "tunnel":
			delivered := (b.Counters.C2S - a.Counters.C2S) + (b.Counters.S2C - a.Counters.S2C)
			tried := b.Counters.C2SDrop - a.Counters.C2SDrop
			add("UDP blocked, voice over the TCP tunnel", delivered == 0 && tried > 0,
				"%d UDP packets delivered (must be 0), %d client UDP packets dropped (the client keeps probing); voice above went through TCP",
				delivered, tried)
		case "outage":
			delivered := (b.Counters.C2S - a.Counters.C2S) + (b.Counters.S2C - a.Counters.S2C)
			tried := b.Counters.C2SDrop - a.Counters.C2SDrop
			add("UDP outage, client keeps trying UDP", delivered == 0 && tried > 0,
				"%d UDP packets delivered (must be 0), %d client UDP packets dropped, %d server UDP packets dropped",
				delivered, tried, b.Counters.S2CDrop-a.Counters.S2CDrop)
		}

		// The server's view of the client, when it answers UserStats.
		var st []statSample
		for _, s := range rep.Stats {
			if judged(s.T) {
				st = append(st, s)
			}
		}
		if len(st) < 2 {
			skip("server UserStats", "the server answered no UserStats for the client in this window")
		} else {
			x, y := st[0], st[len(st)-1]
			d := y.T - x.T
			switch p.Transport {
			case "udp":
				rate := float64(y.Good-x.Good) / d
				add("server UserStats", rate >= c.minRate,
					"server decrypted %d UDP packets from the client in %.0fs (%.1f/s), client reports udp_packets +%d tcp_packets +%d, UDP ping %.1f ms",
					y.Good-x.Good, d, rate, y.UDPPackets-x.UDPPackets, y.TCPPackets-x.TCPPackets, y.UDPPingAvg)
			case "outage":
				add("server UserStats", y.Good == x.Good,
					"server decrypted %d UDP packets from the client (must be 0)", y.Good-x.Good)
			case "tunnel":
				add("server UserStats", y.Good == x.Good && y.TCPPackets > x.TCPPackets,
					"server decrypted %d UDP packets from the client (must be 0); client reports tcp_packets +%d udp_packets +%d",
					y.Good-x.Good, y.TCPPackets-x.TCPPackets, y.UDPPackets-x.UDPPackets)
			}
		}

		// mumble-neo: the bridged session is a real session.
		if c.healthz != "" {
			var hn, hbad, hmin = 0, 0, 1 << 30
			for _, s := range rep.Samples {
				if !in(s.T) || s.Sessions == nil {
					continue
				}
				hn++
				hmin = min(hmin, *s.Sessions)
				if *s.Sessions < 2 {
					hbad++
				}
			}
			if hn == 0 {
				add("healthz sessions", false, "/healthz never answered")
			} else {
				add("healthz sessions", hbad == 0, "%d samples, minimum %d sessions (need 2: peer and client)", hn, hmin)
			}
		}
	}
	return out
}

func printSummary(rep *report) {
	fmt.Println()
	fmt.Printf("scenario %s:\n", rep.Scenario)
	for _, p := range rep.Phases {
		fmt.Printf("  phase %-13s t=%3.0f..%3.0fs (judged from %.0fs), expect %s\n",
			p.Name, p.Start.Seconds(), p.End.Seconds(), (p.Start + p.Settle).Seconds(), p.Transport)
		for _, ch := range rep.Checks {
			if ch.Phase != p.Name {
				continue
			}
			mark := "PASS"
			switch {
			case ch.Skipped:
				mark = "SKIP"
			case !ch.OK:
				mark = "FAIL"
			}
			fmt.Printf("    %s  %-40s %s\n", mark, ch.Name, ch.Detail)
		}
	}
	if rep.Error != "" {
		fmt.Printf("  ERROR %s\n", rep.Error)
	}
	if rep.Pass {
		fmt.Printf("scenario %s: PASS\n", rep.Scenario)
	} else {
		fmt.Printf("scenario %s: FAIL\n", rep.Scenario)
	}
}
