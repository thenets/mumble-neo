package integration

import (
	"context"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/mumble-neo/gateway/internal/voiceprobe"
)

// logger forwards a Mumble client's own diagnostics into the test output.
//
// The client logs at debug, which is exactly the wrong volume for a suite that
// opens dozens of sessions, so it is routed rather than discarded: when a
// scenario fails for no visible reason, that session's account of what happened
// is usually the answer. Without -v it stays silent.
func quietLogger(t *testing.T) *slog.Logger {
	var w io.Writer = io.Discard
	if testing.Verbose() {
		w = testWriter{t}
	}
	return slog.New(slog.NewTextHandler(w, &slog.HandlerOptions{Level: slog.LevelDebug}))
}

type testWriter struct{ t *testing.T }

func (w testWriter) Write(p []byte) (int, error) {
	w.t.Logf("%s", trimNewline(p))
	return len(p), nil
}

func trimNewline(p []byte) string {
	for len(p) > 0 && p[len(p)-1] == '\n' {
		p = p[:len(p)-1]
	}
	return string(p)
}

// assertNoCorruption is what makes a byte-level check meaningful. A path can
// deliver plenty of frames and still deliver the wrong ones, and an audio
// decoder would have hidden it.
func assertNoCorruption(t *testing.T, who string, corrupt int) {
	t.Helper()
	if corrupt > 0 {
		t.Errorf("%s: %d frames arrived with the wrong byte pattern, which a decoder would have concealed", who, corrupt)
	}
}

// waitFor polls a condition that has no event to wait on.
func waitFor(t *testing.T, what string, within time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out after %s waiting for %s", within, what)
}

// describeFrame renders a received payload for a failure message, naming the
// speaker when the payload is one of ours.
func describeFrame(payload []byte) string { return voiceprobe.Describe(payload) }

// ctxFor builds a short-lived context for one operation inside a test.
func ctxFor(t *testing.T, d time.Duration) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), d)
	t.Cleanup(cancel)
	return ctx
}
