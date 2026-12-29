package neotest

// The binary backend: with NEO_SERVER_BIN naming a server binary other than
// this tree's Go one (the Rust port, say), Start runs that binary as a child
// process instead of app.Run in-process. The child gets the configuration a
// test asks for as command-line flags (every config.Config field that differs
// from config.Default, through config.RegisterFlags, so a new flag needs no
// change here), a fresh data directory, free 127.0.0.1 ports, and the
// transport knobs that have no flag as NEO_TEST_* environment variables
// (testKnobEnv). It is ready when /healthz answers 200; URL, certificate
// hashes and the relay certificate come from /api/v1/info and the TLS
// handshake, as a browser gets them.
//
// The child runs in its own process group. It is stopped with SIGTERM (then
// SIGKILL for the whole group after a grace period) at Kill, Restart and test
// cleanup, and killed by a context whose deadline falls before the test
// binary's own -timeout, so a hung test cannot leave it behind.

import (
	"bufio"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/transport"
	"github.com/thenets/mumble-neo/server/internal/web"
)

// ServerBinEnv names the server binary under test (the variable every
// harness uses; scripts/rust-port/server-bin.sh).
const ServerBinEnv = "NEO_SERVER_BIN"

// The transport knobs a binary reads from its environment, test-only (the Go
// binary has no equivalent: its tests run it in-process). Durations are Go
// duration strings, rates decimal numbers. The binary reads none of them
// unless EnvKnobs is 1 (so a stray variable cannot weaken a production
// server's limits) and logs each one in effect at WARN
// (docs/rust-port/server.md, "Test-only transport knobs").
const (
	EnvKnobs              = "NEO_TEST_KNOBS"
	EnvConnectRate        = "NEO_TEST_CONNECT_RATE"
	EnvConnectBurst       = "NEO_TEST_CONNECT_BURST"
	EnvMaxUnauthenticated = "NEO_TEST_MAX_UNAUTHENTICATED"
	EnvIdleTimeout        = "NEO_TEST_IDLE_TIMEOUT"
	EnvKeepAlive          = "NEO_TEST_KEEP_ALIVE"
	EnvClassicConnectRate = "NEO_TEST_CLASSIC_CONNECT_RATE"
	EnvClassicBurst       = "NEO_TEST_CLASSIC_CONNECT_BURST"
)

// stopGrace is how long a binary may take to shut down after SIGTERM before
// its process group is killed.
const stopGrace = 15 * time.Second

// ServerBin returns the server binary the tests target: "" for the Go server
// in-process (NEO_SERVER_BIN unset, or naming this tree's Go binary
// server/bin/mumble-neo, which runs the same code), else the absolute path of
// the binary to start. An error means NEO_SERVER_BIN names nothing usable.
func ServerBin() (string, error) {
	want := os.Getenv(ServerBinEnv)
	if want == "" {
		return "", nil
	}
	abs, err := filepath.Abs(want)
	if err != nil {
		return "", fmt.Errorf("%s=%s: %v", ServerBinEnv, want, err)
	}
	fi, err := os.Stat(abs)
	if err != nil {
		return "", fmt.Errorf("%s=%s: %v", ServerBinEnv, want, err)
	}
	if fi.IsDir() || fi.Mode()&0o111 == 0 {
		return "", fmt.Errorf("%s=%s is not an executable file", ServerBinEnv, want)
	}
	if goBin := goBinary(); goBin != "" {
		if gi, err := os.Stat(goBin); err == nil && os.SameFile(fi, gi) {
			return "", nil
		}
	}
	return abs, nil
}

// goBinary is this tree's Go server binary (server/bin/mumble-neo), found
// from this source file's location.
func goBinary() string {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		return ""
	}
	return filepath.Join(filepath.Dir(file), "..", "..", "bin", "mumble-neo")
}

// proc is a running server binary.
type proc struct {
	cmd    *exec.Cmd
	cancel context.CancelFunc
	exited chan struct{} // closed when Wait returned
	err    error         // Wait's result, once exited is closed
	tail   *lineTail
}

// configFlags returns the flags that give a binary cfg: -name=value for every
// flag whose value in cfg differs from config.Default's.
func configFlags(cfg config.Config) []string {
	def := config.Default()
	dfs := flag.NewFlagSet("default", flag.ContinueOnError)
	def.RegisterFlags(dfs)
	cfs := flag.NewFlagSet("cfg", flag.ContinueOnError)
	cfg.RegisterFlags(cfs)
	var out []string
	cfs.VisitAll(func(f *flag.Flag) {
		if d := dfs.Lookup(f.Name); d == nil || d.Value.String() != f.Value.String() {
			out = append(out, "-"+f.Name+"="+f.Value.String())
		}
	})
	return out
}

// testKnobEnv turns the in-process transport defaults (no per-IP CONNECT
// limit, the idle timeout and keepalive of Options) and Options.Transport
// into NEO_TEST_* variables. It fails on a Transport that sets anything a
// binary cannot be told.
func (s *Server) testKnobEnv() ([]string, error) {
	o := transport.Options{ConnectRate: 1e6, ConnectBurst: 1e6, IdleTimeout: s.opts.IdleTimeout, KeepAlive: s.opts.KeepAlive}
	if s.opts.Transport != nil {
		s.opts.Transport(&o)
	}
	env := []string{
		EnvKnobs + "=1",
		EnvConnectRate + "=" + strconv.FormatFloat(o.ConnectRate, 'g', -1, 64),
		EnvConnectBurst + "=" + strconv.Itoa(o.ConnectBurst),
	}
	if o.MaxUnauthenticated > 0 {
		env = append(env, EnvMaxUnauthenticated+"="+strconv.Itoa(o.MaxUnauthenticated))
	}
	if o.IdleTimeout > 0 {
		env = append(env, EnvIdleTimeout+"="+o.IdleTimeout.String())
	}
	if o.KeepAlive > 0 {
		env = append(env, EnvKeepAlive+"="+o.KeepAlive.String())
	}
	// Every classic test client dials from 127.0.0.1 too.
	env = append(env, EnvClassicConnectRate+"=1e+06", EnvClassicBurst+"=1000000")
	rest := o
	rest.ConnectRate, rest.ConnectBurst, rest.MaxUnauthenticated, rest.IdleTimeout, rest.KeepAlive = 0, 0, 0, 0, 0
	if !reflect.ValueOf(rest).IsZero() {
		return nil, fmt.Errorf("Options.Transport sets transport options a server binary cannot be given: %+v", rest)
	}
	return env, nil
}

// freePorts returns n 127.0.0.1 port numbers that were free for both TCP and
// UDP a moment ago (the server binds both on one number).
func freePorts(n int) ([]int, error) {
	var out []int
	var held []io.Closer
	defer func() {
		for _, c := range held {
			_ = c.Close()
		}
	}()
	for tries := 0; len(out) < n && tries < 100; tries++ {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return nil, err
		}
		port := l.Addr().(*net.TCPAddr).Port
		u, err := net.ListenPacket("udp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
		if err != nil {
			_ = l.Close()
			continue
		}
		held = append(held, l, u)
		out = append(out, port)
	}
	if len(out) < n {
		return nil, errors.New("no free TCP+UDP port pair on 127.0.0.1")
	}
	return out, nil
}

// startBinary starts the binary on listen ("127.0.0.1:0": free ports) and
// waits until it serves.
func (s *Server) startBinary(listen string) error {
	fresh := listen == "127.0.0.1:0"
	var err error
	for attempt := 0; attempt < 3; attempt++ {
		addr, classic := listen, s.ClassicAddr
		if fresh {
			ports, perr := freePorts(2)
			if perr != nil {
				return perr
			}
			addr = net.JoinHostPort("127.0.0.1", strconv.Itoa(ports[0]))
			classic = net.JoinHostPort("127.0.0.1", strconv.Itoa(ports[1]))
		} else if classic == "" {
			ports, perr := freePorts(1)
			if perr != nil {
				return perr
			}
			classic = net.JoinHostPort("127.0.0.1", strconv.Itoa(ports[0]))
		}
		if err = s.runBinary(addr, classic); err == nil || !fresh {
			return err
		}
	}
	return err
}

func (s *Server) runBinary(addr, classic string) error {
	cfg := config.Default()
	cfg.ServerName = "neotest"
	if s.opts.Configure != nil {
		s.opts.Configure(&cfg)
	}
	cfg.Listen = addr
	cfg.DataDir = s.DataDir
	cfg.Classic = s.opts.Classic
	cfg.ClassicListen = classic
	// The child logs at info at least: the bootstrap token's lines are info
	// and warn. Lines below Options.LogLevel are not shown.
	cfg.LogLevel, cfg.LogFormat = "info", "text"
	if s.opts.LogLevel < slog.LevelInfo {
		cfg.LogLevel = "debug"
	}
	env, err := s.testKnobEnv()
	if err != nil {
		return err
	}
	args := configFlags(cfg)

	ctx, cancel := context.WithCancel(context.Background())
	if dl, ok := s.deadline(); ok {
		// Before the test binary's own -timeout panics (cleanups do not
		// run then), so the child never outlives it.
		ctx, cancel = context.WithDeadline(context.Background(), dl.Add(-10*time.Second))
	}
	cmd := exec.CommandContext(ctx, s.bin, args...)
	cmd.Dir = s.DataDir
	cmd.Env = append(childEnv(), env...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return killGroup(cmd) }
	cmd.WaitDelay = stopGrace
	out, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		return err
	}
	cmd.Stderr = cmd.Stdout
	p := &proc{cmd: cmd, cancel: cancel, exited: make(chan struct{}), tail: &lineTail{}}
	s.logf("starting %s %s", s.bin, strings.Join(args, " "))
	if err := cmd.Start(); err != nil {
		cancel()
		return err
	}
	logDone := make(chan struct{})
	go func() {
		defer close(logDone)
		s.readLog(out, p.tail)
	}()
	go func() {
		<-logDone
		p.err = cmd.Wait()
		close(p.exited)
	}()

	info, err := waitReady(addr, p)
	if err != nil {
		_ = s.stopProc(p)
		return fmt.Errorf("%v\nlast output:\n%s", err, p.tail.String())
	}
	var hashes [][32]byte
	for _, h := range info.WebTransport.CertHashes {
		b, err := base64.StdEncoding.DecodeString(h)
		if err != nil || len(b) != 32 {
			_ = s.stopProc(p)
			return fmt.Errorf("/api/v1/info: bad certificate hash %q", h)
		}
		hashes = append(hashes, [32]byte(b))
	}
	relayHash, err := tlsLeafHash(addr)
	if err != nil {
		_ = s.stopProc(p)
		return err
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	s.cfg, s.proc, s.running = cfg, p, true
	s.Addr = addr
	if cfg.Classic {
		s.ClassicAddr = classic
	}
	s.BaseURL = "https://" + s.Addr
	s.URL = s.BaseURL + "/neo/v1"
	s.RelayURL = "wss://" + s.Addr + "/neo/v1/ws"
	s.InfoURL = s.BaseURL + "/api/v1/info"
	s.CertHashes = hashes
	s.RelayCertHashes = [][32]byte{relayHash}
	if info.WebTransport.URL != s.URL {
		return fmt.Errorf("/api/v1/info: WebTransport URL %q, want %q", info.WebTransport.URL, s.URL)
	}
	// The token is logged right at the start; give the log reader a moment
	// to have seen it.
	if tok := s.binTokenLocked(); tok != "" {
		s.AdminToken = tok
	}
	return nil
}

// deadline is the test's deadline (go test -timeout), when it has one.
func (s *Server) deadline() (time.Time, bool) {
	if d, ok := s.t.(interface{ Deadline() (time.Time, bool) }); ok {
		return d.Deadline()
	}
	return time.Time{}, false
}

// childEnv is the test's environment without MUMBLE_NEO_* variables (they
// would configure the child behind the test's back) and NEO_TEST_* ones.
func childEnv() []string {
	var out []string
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "MUMBLE_NEO_") || strings.HasPrefix(kv, "NEO_TEST_") {
			continue
		}
		out = append(out, kv)
	}
	return out
}

// killGroup kills the child's whole process group.
func killGroup(cmd *exec.Cmd) error {
	if cmd.Process == nil {
		return nil
	}
	if err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
		return cmd.Process.Kill()
	}
	return nil
}

// stopProc stops p the way a service manager does: SIGTERM to the group,
// then SIGKILL to the group if it is still running after stopGrace. It
// returns an error when the binary did not exit cleanly on SIGTERM.
func (s *Server) stopProc(p *proc) error {
	defer p.cancel()
	select {
	case <-p.exited:
		return fmt.Errorf("server exited on its own: %v", p.err)
	default:
	}
	_ = syscall.Kill(-p.cmd.Process.Pid, syscall.SIGTERM)
	select {
	case <-p.exited:
		// Anything else the binary started in its group (ffmpeg) goes too.
		_ = syscall.Kill(-p.cmd.Process.Pid, syscall.SIGKILL)
		if p.err != nil {
			return fmt.Errorf("server exit after SIGTERM: %v", p.err)
		}
		return nil
	case <-time.After(stopGrace):
		_ = killGroup(p.cmd)
		<-p.exited
		return fmt.Errorf("server did not stop within %v of SIGTERM; killed", stopGrace)
	}
}

// waitReady polls /healthz until it answers 200, then reads /api/v1/info.
func waitReady(addr string, p *proc) (web.Info, error) {
	hc := &http.Client{Timeout: 2 * time.Second, Transport: &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, //nolint:gosec // self-signed dev cert
	}}
	defer hc.CloseIdleConnections()
	deadline := time.Now().Add(15 * time.Second)
	for {
		select {
		case <-p.exited:
			return web.Info{}, fmt.Errorf("server exited during start: %v", p.err)
		default:
		}
		rsp, err := hc.Get("https://" + addr + "/healthz")
		if err == nil {
			_, _ = io.Copy(io.Discard, rsp.Body)
			_ = rsp.Body.Close()
			if rsp.StatusCode == http.StatusOK {
				break
			}
			err = fmt.Errorf("/healthz: %s", rsp.Status)
		}
		if time.Now().After(deadline) {
			return web.Info{}, fmt.Errorf("server not ready after 15 s: %v", err)
		}
		time.Sleep(25 * time.Millisecond)
	}
	rsp, err := hc.Get("https://" + addr + "/api/v1/info")
	if err != nil {
		return web.Info{}, err
	}
	defer rsp.Body.Close()
	var info web.Info
	if err := json.NewDecoder(rsp.Body).Decode(&info); err != nil {
		return web.Info{}, fmt.Errorf("/api/v1/info: %v", err)
	}
	return info, nil
}

// healthz reads GET /healthz of the server on addr.
func healthz(addr string) (web.Health, error) {
	hc := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, //nolint:gosec // self-signed dev cert
	}}
	defer hc.CloseIdleConnections()
	rsp, err := hc.Get("https://" + addr + "/healthz")
	if err != nil {
		return web.Health{}, err
	}
	defer rsp.Body.Close()
	var h web.Health
	if err := json.NewDecoder(rsp.Body).Decode(&h); err != nil {
		return web.Health{}, fmt.Errorf("/healthz %s: %v", rsp.Status, err)
	}
	return h, nil
}

// tlsLeafHash is the SHA-256 of the certificate addr serves over TLS (the
// relay's, which neoclient pins as RelayCertHashes).
func tlsLeafHash(addr string) ([32]byte, error) {
	d := &net.Dialer{Timeout: 5 * time.Second}
	c, err := tls.DialWithDialer(d, "tcp", addr, &tls.Config{InsecureSkipVerify: true}) //nolint:gosec // self-signed dev cert
	if err != nil {
		return [32]byte{}, fmt.Errorf("TLS certificate: %v", err)
	}
	defer c.Close()
	certs := c.ConnectionState().PeerCertificates
	if len(certs) == 0 {
		return [32]byte{}, errors.New("TLS certificate: none served")
	}
	return sha256.Sum256(certs[0].Raw), nil
}

// readLog copies the child's output to the test log (records below
// Options.LogLevel left out) and follows the admin bootstrap token.
func (s *Server) readLog(r io.Reader, tail *lineTail) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		line := sc.Text()
		tail.add(line)
		s.followToken(line)
		if lvl, ok := lineLevel(line); !ok || lvl >= s.opts.LogLevel {
			s.logw.Write([]byte(line))
		}
	}
	_, _ = io.Copy(io.Discard, r)
}

// lineLevel reads level=X from a slog text line.
func lineLevel(line string) (slog.Level, bool) {
	i := strings.Index(line, " level=")
	if i < 0 {
		return 0, false
	}
	v := line[i+len(" level="):]
	if j := strings.IndexByte(v, ' '); j >= 0 {
		v = v[:j]
	}
	var l slog.Level
	if err := l.UnmarshalText([]byte(v)); err != nil {
		return 0, false
	}
	return l, true
}

// followToken tracks the pending admin bootstrap token from the log lines
// the server writes about it (generated, armed from -admin-token, still
// pending after a restart, redeemed).
func (s *Server) followToken(line string) {
	s.tokMu.Lock()
	defer s.tokMu.Unlock()
	switch {
	case strings.Contains(line, "admin_bootstrap_token="):
		v := line[strings.Index(line, "admin_bootstrap_token=")+len("admin_bootstrap_token="):]
		if j := strings.IndexByte(v, ' '); j >= 0 {
			v = v[:j]
		}
		s.binToken, s.firstToken = strings.Trim(v, `"`), true
	case strings.Contains(line, "admin bootstrap token armed from -admin-token"):
		s.binToken, s.firstToken = s.cfgAdminToken(), true
	case strings.Contains(line, "admin bootstrap token pending"):
		s.binToken = s.AdminToken
	case strings.Contains(line, "admin bootstrap token redeemed"):
		s.binToken = ""
	}
}

func (s *Server) cfgAdminToken() string {
	cfg := config.Default()
	if s.opts.Configure != nil {
		s.opts.Configure(&cfg)
	}
	return cfg.AdminToken
}

// binTokenLocked is the pending token of the running binary. At the first
// start it waits briefly for the line that logs it.
func (s *Server) binTokenLocked() string {
	for deadline := time.Now().Add(time.Second); ; {
		s.tokMu.Lock()
		tok, seen := s.binToken, s.firstToken
		s.tokMu.Unlock()
		if seen || s.AdminToken != "" || time.Now().After(deadline) {
			return tok
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func (s *Server) logf(format string, args ...any) {
	s.logw.Write([]byte(fmt.Sprintf(format, args...)))
}

// lineTail keeps the last lines of the child's output for start errors.
type lineTail struct {
	mu    sync.Mutex
	lines []string
}

func (l *lineTail) add(line string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.lines = append(l.lines, line)
	if len(l.lines) > 40 {
		l.lines = l.lines[len(l.lines)-40:]
	}
}

func (l *lineTail) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return strings.Join(l.lines, "\n")
}
