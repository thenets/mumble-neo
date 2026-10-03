package hub

import (
	"testing"
	"time"

	"github.com/mumble-neo/gateway/internal/transport"
)

// The browser's WebRTC link failing while the gateway's own UDP channel to
// Mumble is fine must read as NOT connected: that is the state where nobody can
// hear you. It used to read "connected", because a healthy Mumble channel was
// OR-ed into the flag, and the UI said "connected" under a "voice connection
// lost" banner.
func TestStatsNotConnectedWhenBrowserMediaIsDown(t *testing.T) {
	mumbleUp := mumbleVoice{recv: 100, sent: 0, rtt: 12 * time.Millisecond, ready: true}

	for _, tc := range []struct {
		name string
		tr   *transport.Stats
	}{
		{"ice failed", &transport.Stats{Transport: "webrtc", Connected: false}},
		{"no transport negotiated yet", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := buildStats("webrtc", tc.tr, mumbleUp)
			if got.Connected {
				t.Errorf("connected = true, want false: browser media is down")
			}
			if got.MumbleRTTms != 12 {
				t.Errorf("mumble rtt = %d, want 12 (still worth showing)", got.MumbleRTTms)
			}
		})
	}

	got := buildStats("webrtc", &transport.Stats{Transport: "webrtc", Connected: true}, mumbleUp)
	if !got.Connected {
		t.Error("connected = false with browser media up")
	}
}
