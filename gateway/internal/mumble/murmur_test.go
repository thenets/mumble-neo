package mumble

import (
	"context"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
	"time"
)

// The tests in this package that need a real murmur get their own, started on
// first use and stopped when the test binary ends.
//
// They used to dial the shared development server on 127.0.0.1:64738, which
// made them depend on whatever else was using it: under load it reset TLS
// handshakes and TestClientRejectsOversizedPayload flaked. internal/murmurtest
// is the suite's launcher, but it imports this package (its readiness probe is
// a real Mumble session), so a test inside this package cannot use it without
// an import cycle. This is the minimum of it: a private config, a kernel-chosen
// port, and readiness meaning "a client can authenticate".

var (
	murmurOnce sync.Once
	murmurAddr string
	murmurErr  error
	murmurCmd  *exec.Cmd
	murmurDir  string
)

func TestMain(m *testing.M) {
	code := m.Run()
	if murmurCmd != nil && murmurCmd.Process != nil {
		_ = murmurCmd.Process.Signal(syscall.SIGTERM)
		done := make(chan struct{})
		go func() { _, _ = murmurCmd.Process.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			_ = syscall.Kill(-murmurCmd.Process.Pid, syscall.SIGKILL)
		}
	}
	if murmurDir != "" {
		_ = os.RemoveAll(murmurDir)
	}
	os.Exit(code)
}

// testMurmur returns the address of this package's private murmur, starting it
// if needed, or skips the test when mumble-server is not installed.
func testMurmur(t *testing.T) string {
	t.Helper()
	bin := os.Getenv("MURMUR_BIN")
	if bin == "" {
		bin = "mumble-server"
	}
	if _, err := exec.LookPath(bin); err != nil {
		t.Skipf("%s is not installed; skipping", bin)
	}
	murmurOnce.Do(func() { murmurAddr, murmurErr = startMurmur(bin) })
	if murmurErr != nil {
		t.Fatalf("starting a private murmur: %v", murmurErr)
	}
	return murmurAddr
}

func startMurmur(bin string) (string, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()

	dir, err := os.MkdirTemp("", "mumble-test-murmur-")
	if err != nil {
		return "", err
	}
	murmurDir = dir
	if err := os.MkdirAll(filepath.Join(dir, "data"), 0o755); err != nil {
		return "", err
	}
	// Autoban off: these tests open many sessions from one address quickly.
	ini := fmt.Sprintf(`logfile=
dbDriver=QSQLITE
database=data/mumble.sqlite
port=%d
host=127.0.0.1
users=100
allowping=true
messageburst=10
messagelimit=20
autobanAttempts=0
autobanTimeframe=0
logLevel=warning
`, port)
	if err := os.WriteFile(filepath.Join(dir, "murmur.ini"), []byte(ini), 0o644); err != nil {
		return "", err
	}
	logf, err := os.Create(filepath.Join(dir, "murmur.log"))
	if err != nil {
		return "", err
	}
	cmd := exec.Command(bin, "-ini", filepath.Join(dir, "murmur.ini"), "-fg")
	cmd.Dir = dir
	cmd.Stdout, cmd.Stderr = logf, logf
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL}
	if err := cmd.Start(); err != nil {
		return "", err
	}
	murmurCmd = cmd

	addr := fmt.Sprintf("127.0.0.1:%d", port)
	// Murmur listens before it has made its TLS certificate, so readiness is
	// a session that authenticates, not an open port.
	deadline := time.Now().Add(20 * time.Second)
	var last error
	for time.Now().Before(deadline) {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		c, err := Dial(ctx, Config{
			Address: addr, Username: "readiness-probe",
			InsecureSkipVerify: true, DialTimeout: 2 * time.Second, DisableUDP: true,
		})
		cancel()
		if err == nil {
			_ = c.Close()
			return addr, nil
		}
		last = err
		time.Sleep(200 * time.Millisecond)
	}
	log, _ := os.ReadFile(filepath.Join(dir, "murmur.log"))
	return "", fmt.Errorf("murmur at %s never accepted a session: %v\n%s", addr, last, log)
}
