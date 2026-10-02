// Package murmurtest runs a real mumble-server for integration tests.
//
// The integration suite deliberately does not reuse the development server in
// server/. Three reasons, in increasing order of how much pain they cause:
//
//   - Isolation. The dev server's SQLite database holds the state of every
//     manual session, every earlier test run, and the autoban list. A test that
//     asserts "exactly two users are present" is not deterministic against it.
//   - Port conflicts. server/up.sh refuses to start when 64738 is busy, so a
//     developer with the dev server running could not run the suite at all.
//     Here the port is chosen by the kernel and never collides.
//   - Recovery. Murmur's autoban is a global ban keyed on IP, stored in the
//     database. The dev config disables it so a test loop cannot lock itself
//     out; this package does the same, but because the database is temporary
//     the question does not arise.
//
// Tests skip rather than fail when mumble-server is not installed, so a bare
// checkout still has a working `go test ./...`.
package murmurtest

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/mumble-neo/gateway/internal/mumble"
)

// Server is a running mumble-server owned by a test.
type Server struct {
	// Addr is the host:port carrying both the TCP control channel and the UDP
	// voice channel.
	Addr string

	// Password is the server password. Empty means guests may join with any
	// username, which is what the default configuration allows.
	Password string

	dir    string
	cmd    *exec.Cmd
	stderr *os.File
}

// Available reports whether a mumble-server binary exists. Tests use it to skip.
func Available() bool {
	_, err := exec.LookPath(murmurBinary())
	return err == nil
}

func murmurBinary() string {
	if p := os.Getenv("MURMUR_BIN"); p != "" {
		return p
	}
	return "mumble-server"
}

// freePort asks the kernel for an unused TCP port and returns it.
//
// There is an unavoidable race between this returning and murmur binding it.
// It is not worth closing: nothing else on a developer machine or CI runner is
// going to grab a specific random port in the microseconds in between, and a
// retry loop would be more machinery than the problem deserves.
func freePort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("murmurtest: reserve a port: %v", err)
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port
}

// Start launches a mumble-server on an ephemeral port and waits until it is
// accepting both TCP and UDP. The server is killed when the test finishes.
func Start(t *testing.T, opts ...Option) *Server {
	t.Helper()
	if !Available() {
		t.Skipf("murmurtest: %s is not installed; skipping integration test", murmurBinary())
	}

	port := freePort(t)
	cfg := &config{host: "127.0.0.1", port: port, logLevel: "warning"}
	for _, o := range opts {
		o(cfg)
	}

	// A fresh database per server. Murmur self-signs its TLS certificate into
	// this file on first boot, so this also means each server presents its own
	// throwaway certificate, which is why the client skips verification.
	dir := t.TempDir()
	writeINI(t, dir, cfg)

	// murmur writes diagnostics to stderr. Keep it: when a test fails to see a
	// server come up, that output is the whole story.
	logPath := filepath.Join(dir, "murmur.log")
	stderr, err := os.Create(logPath)
	if err != nil {
		t.Fatalf("murmurtest: create log: %v", err)
	}

	cmd := exec.Command(murmurBinary(), "-ini", filepath.Join(dir, "murmur.ini"), "-fg")
	cmd.Dir = dir
	cmd.Stdout = stderr
	cmd.Stderr = stderr
	cmd.SysProcAttr = childAttrs()

	if err := cmd.Start(); err != nil {
		stderr.Close()
		t.Fatalf("murmurtest: start %s: %v", murmurBinary(), err)
	}

	s := &Server{
		Addr:     fmt.Sprintf("%s:%d", cfg.host, port),
		Password: cfg.password,
		dir:      dir,
		cmd:      cmd,
		stderr:   stderr,
	}
	t.Cleanup(func() { s.stop(t) })

	if err := s.waitReady(15 * time.Second); err != nil {
		t.Fatalf("murmurtest: %v\n%s", err, tail(logPath, 20))
	}
	return s
}

// waitReady blocks until the server is genuinely usable: a Mumble client can
// authenticate and its UDP voice channel answers.
//
// A TCP dial is not enough, and the ordering in murmur's own startup log is why.
// It binds and logs "Server listening on" *before* it generates its TLS
// certificate, so a port probe succeeds while a TLS handshake would still fail.
// Waiting for a real session instead also confirms the CryptSetup exchange and
// the voice socket, which is what every test in the suite actually depends on.
func (s *Server) waitReady(timeout time.Duration) error {
	deadline := time.Now().Add(timeout)

	// Cheap gate first, so the common case does not pay for a TLS handshake
	// inside a tight retry loop.
	for time.Now().Before(deadline) {
		if s.exited() {
			return fmt.Errorf("mumble-server exited with %v before becoming ready", s.cmd.ProcessState)
		}
		if s.listening() {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}

	ctx, cancel := context.WithDeadline(context.Background(), deadline)
	defer cancel()
	var last error
	for {
		last = s.voiceReady(ctx)
		if last == nil {
			return nil
		}
		if s.exited() {
			return fmt.Errorf("mumble-server exited with %v before becoming ready", s.cmd.ProcessState)
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("no Mumble voice channel at %s within the deadline: %w", s.Addr, last)
		case <-time.After(200 * time.Millisecond):
		}
	}
}

// voiceReady dials for real and waits for the UDP channel to be confirmed. The
// probe session is closed again, so the roster starts empty.
func (s *Server) voiceReady(ctx context.Context) error {
	client, err := mumble.Dial(ctx, mumble.Config{
		Address:            s.Addr,
		Username:           "readiness-probe",
		Password:           s.Password,
		InsecureSkipVerify: true,
		DialTimeout:        3 * time.Second,
		DisableUDP:         false,
		Log:                slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		return err
	}
	defer client.Close()

	// Voice setup is not part of Dial: the server pushes CryptSetup and the
	// client confirms the UDP path with an unencrypted ping in its own time.
	deadline, ok := ctx.Deadline()
	if !ok {
		deadline = time.Now().Add(3 * time.Second)
	}
	for time.Now().Before(deadline) {
		if _, _, _, up := client.VoiceStats(); up {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-client.Done():
			return errors.New("probe session closed before the voice channel came up")
		case <-time.After(50 * time.Millisecond):
		}
	}
	return errors.New("voice channel did not come up")
}

func (s *Server) exited() bool {
	// ProcessState is written by Wait, which we only call during shutdown, so
	// this checks the signal-delivery outcome instead.
	return s.cmd.ProcessState != nil && s.cmd.ProcessState.Exited()
}

// listening reports whether murmur has reached the point where it answers on
// the port, read from its own log rather than guessed at.
func (s *Server) listening() bool {
	data, err := os.ReadFile(filepath.Join(s.dir, "murmur.log"))
	if err != nil {
		return false
	}
	return strings.Contains(string(data), "Server listening on")
}

// SuperUser returns the administrator's password.
//
// Murmur generates it randomly and logs it on first boot, because there is no
// other way to learn it. That first boot is guaranteed here: the database is
// temporary, so every server this package starts is a first boot.
//
// This is the only way to act as an administrator, and therefore the only way to
// arrange a server before a test connects to it -- murmur grants guests almost
// nothing, including the right to create a channel.
func (s *Server) SuperUser(t *testing.T) string {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if pw, ok := parseSuperUser(s.Log()); ok {
			return pw
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("murmurtest: could not find the SuperUser password in murmur's output")
	return ""
}

var superUserLine = regexp.MustCompile(`Password for 'SuperUser' set to '([^']+)'`)

func parseSuperUser(log string) (string, bool) {
	m := superUserLine.FindStringSubmatch(log)
	if m == nil {
		return "", false
	}
	return m[1], true
}

// Log returns everything murmur wrote to its output file, which is what a
// failure message should quote.
func (s *Server) Log() string {
	data, err := os.ReadFile(filepath.Join(s.dir, "murmur.log"))
	if err != nil {
		return ""
	}
	return string(data)
}

func (s *Server) stop(t *testing.T) {
	t.Helper()
	if s.cmd.Process == nil {
		return
	}
	// SIGTERM, then the whole process group in case of children, then check
	// that the port is actually free before returning. A leaked murmur holding
	// the port would make the *next* test fail for a reason it cannot see.
	_ = s.cmd.Process.Signal(syscall.SIGTERM)
	done := make(chan struct{})
	go func() {
		_, _ = s.cmd.Process.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		_ = syscall.Kill(-s.cmd.Process.Pid, syscall.SIGKILL)
		<-done
	}
	s.stderr.Close()

	for i := 0; i < 20; i++ {
		ln, err := net.Listen("tcp", s.Addr)
		if err == nil {
			ln.Close()
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Logf("murmurtest: port %s still bound after shutdown", s.Addr)
}

// Restart stops the server and starts another one on the same port. It is how
// the resilience tests simulate a server bounce without needing a supervisor.
func (s *Server) Restart(t *testing.T) {
	t.Helper()
	s.stop(t)
	cfg := &config{host: "127.0.0.1", port: portOf(s.Addr), password: s.Password, logLevel: "warning"}
	writeINI(t, s.dir, cfg)

	logPath := filepath.Join(s.dir, "murmur.log")
	stderr, err := os.OpenFile(logPath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatalf("murmurtest: reopen log: %v", err)
	}
	cmd := exec.Command(murmurBinary(), "-ini", filepath.Join(s.dir, "murmur.ini"), "-fg")
	cmd.Dir = s.dir
	cmd.Stdout = stderr
	cmd.Stderr = stderr
	cmd.SysProcAttr = childAttrs()
	if err := cmd.Start(); err != nil {
		t.Fatalf("murmurtest: restart: %v", err)
	}
	s.cmd = cmd
	s.stderr = stderr
	t.Cleanup(func() { s.stop(t) })
	if err := s.waitReady(15 * time.Second); err != nil {
		t.Fatalf("murmurtest: after restart: %v\n%s", err, tail(logPath, 20))
	}
}

// Stop kills the server early, for tests that need it gone while they still run.
func (s *Server) Stop(t *testing.T) { t.Helper(); s.stop(t) }

func portOf(addr string) int {
	_, port, err := net.SplitHostPort(addr)
	if err != nil {
		return 0
	}
	var n int
	fmt.Sscanf(port, "%d", &n)
	return n
}

// config collects the knobs a test may want to turn.
type config struct {
	host     string
	port     int
	password string
	logLevel string
	// extra ini lines, appended verbatim. Kept as a string because the point is
	// to reproduce a stock murmur option verbatim, and escaping a value into a
	// map loses the original spelling.
	extra string
}

// Option customises the server a test asks for.
type Option func(*config)

// WithPassword requires a server password, for testing the rejection path.
func WithPassword(password string) Option {
	return func(c *config) { c.password = password }
}

// WithINI appends raw lines to the generated configuration. Used to reproduce a
// stock murmur option verbatim, such as:
//
//	murmurtest.WithINI("messagelimit=1", "messageburst=1")
func WithINI(lines ...string) Option {
	return func(c *config) { c.extra += strings.Join(lines, "\n") + "\n" }
}

// WithLogLevel sets murmur's own verbosity. "warning" keeps test output clean;
// raise it to "info" when diagnosing why a session did not appear.
func WithLogLevel(level string) Option {
	return func(c *config) { c.logLevel = level }
}

// writeINI generates the configuration. The values mirror server/murmur.ini, so
// the tests exercise the same server shape a developer runs by hand.
func writeINI(t *testing.T, dir string, c *config) {
	t.Helper()
	// murmur spells the SQLite driver with its Qt name.
	ini := fmt.Sprintf(`; generated by murmurtest, safe to delete
logfile=
dbDriver=QSQLITE
database=data/mumble.sqlite
port=%d
host=%s
users=100

; Answer the unauthenticated UDP probe. This is how the test waits for the voice
; socket to be open, which TCP alone cannot show.
allowping=true

serverpassword=%s
opusthreshold=0

; Raised from the stock burst 5 / 1 per second, which throttles a client that
; batches roster updates. Matches server/murmur.ini.
messageburst=10
messagelimit=20

; Disabled because it is a global ban keyed on IP, and a test loop opening and
; closing many sessions from 127.0.0.1 would trip it. The database is temporary
; here, so even a ban could not outlive the test, but a ban inside a run would
; break every later test in the package.
autobanAttempts=0
autobanTimeframe=0

welcometext="<br />Welcome to <b>mumble-neo</b> integration test server.<br />"

; The Ice/ZeroC admin interface is not used and would need two more ports.
logLevel=%s

%s`, c.port, c.host, c.password, c.logLevel, c.extra)

	if err := os.MkdirAll(filepath.Join(dir, "data"), 0o755); err != nil {
		t.Fatalf("murmurtest: create data dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "murmur.ini"), []byte(ini), 0o644); err != nil {
		t.Fatalf("murmurtest: write ini: %v", err)
	}
}

// childAttrs protects the server from outliving the test binary.
//
// Two mechanisms, because each covers a gap the other does not. Setpgid puts the
// server in its own process group, so a Ctrl-C aimed at `go test` does not race the
// cleanup handler for the same signal. Pdeathsig makes the kernel kill the server
// when this process dies, which covers the case cleanup cannot: a test binary
// killed by its own timeout, killed by a panic, or a developer pressing Ctrl-C
// twice.
//
// Without Pdeathsig an interrupted suite leaves a murmur behind for every test it
// was in the middle of, which is an unpleasant surprise for whoever runs the tests
// next.
func childAttrs() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL}
}

func tail(path string, lines int) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	all := strings.Split(strings.TrimRight(string(data), "\n"), "\n")
	if len(all) > lines {
		all = all[len(all)-lines:]
	}
	return "--- murmur output ---\n" + strings.Join(all, "\n")
}

// Ping is a convenience for tests that want to assert the server is alive
// without going through the protocol.
func (s *Server) Ping(ctx context.Context) error {
	var d net.Dialer
	conn, err := d.DialContext(ctx, "tcp", s.Addr)
	if err != nil {
		return err
	}
	return conn.Close()
}
