package neotest

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

// The fixture reuses the test executable so it works without a shell and
// sees the same process-group and reaping code as the real server.
func TestMain(m *testing.M) {
	mode := os.Getenv("NEOTEST_READINESS_FIXTURE")
	if mode == "" {
		os.Exit(m.Run())
	}
	if err := serveReadinessFixture(mode); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func fixturePIDs(path string) ([]int, error) {
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var pids []int
	for _, field := range strings.Fields(string(b)) {
		pid, err := strconv.Atoi(field)
		if err != nil || pid <= 0 {
			return nil, fmt.Errorf("invalid fixture PID %q", field)
		}
		pids = append(pids, pid)
	}
	return pids, nil
}

func serveReadinessFixture(mode string) error {
	const pidFile = "readiness-pids"
	pids, err := fixturePIDs(pidFile)
	if err != nil {
		return err
	}
	for _, pid := range pids {
		if !errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
			return fmt.Errorf("previous child %d was not reaped before retry", pid)
		}
	}
	f, err := os.OpenFile(pidFile, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, writeErr := fmt.Fprintln(f, os.Getpid())
	if err := errors.Join(writeErr, f.Close()); err != nil {
		return err
	}
	var addr string
	for _, arg := range os.Args[1:] {
		if value, ok := strings.CutPrefix(arg, "-listen="); ok {
			addr = value
		}
	}
	if addr == "" {
		return errors.New("missing listen address")
	}
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprintln(w, `{"status":"ok"}`)
	})
	mux.HandleFunc("/api/v1/info", func(w http.ResponseWriter, _ *http.Request) {
		url := "https://" + addr + "/neo/v1"
		if mode == "wrong-url" {
			url += "/wrong"
		}
		if mode == "bad-status" {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
		fmt.Fprintf(w, `{"webtransport":{"url":%q}}`, url)
	})
	srv := httptest.NewUnstartedServer(mux)
	_ = srv.Listener.Close()
	srv.Listener = listener
	srv.StartTLS()
	select {}
}

func TestBinaryStartReapsRejectedChildBeforeRetry(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ mode, message string }{
		{"bad-status", "/api/v1/info: 503"},
		{"wrong-url", "/api/v1/info: WebTransport URL"},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			t.Setenv("NEOTEST_READINESS_FIXTURE", tc.mode)
			s := &Server{t: t, bin: exe, DataDir: t.TempDir(), logw: &testWriter{t: t}}
			err := s.startBinary("127.0.0.1:0")
			if err == nil || !strings.Contains(err.Error(), tc.message) {
				t.Fatalf("start error %v, want %q", err, tc.message)
			}
			pids, err := fixturePIDs(filepath.Join(s.DataDir, "readiness-pids"))
			if err != nil || len(pids) != 3 {
				t.Fatalf("started children %v, want 3: %v", pids, err)
			}
			for _, pid := range pids {
				if !errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
					t.Errorf("rejected child %d still exists", pid)
				}
			}
			if s.running || s.proc != nil {
				t.Fatal("published a rejected child as running")
			}
		})
	}
}
