package voiceprobe

import (
	"strings"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/opus"
)

func TestFrameRoundTrip(t *testing.T) {
	f := Frame(3, 0xDEADBEEF)
	if len(f) != Size || f[0] != 19<<3 {
		t.Fatalf("frame % x", f)
	}
	if !Verify(3, f) || Verify(4, f) {
		t.Fatal("Verify")
	}
	if id, ok := ID(f); !ok || id != 3 {
		t.Fatal("ID")
	}
	if Seq(f) != 0xDEADBEEF {
		t.Fatal("Seq")
	}
	if !strings.Contains(Describe(f), "peer D seq 3735928559") {
		t.Fatal(Describe(f))
	}
	// Any filler byte changed is detected; the seq may vary.
	for i := 6; i < Size; i++ {
		g := append([]byte(nil), f...)
		g[i] ^= 1
		if Verify(3, g) {
			t.Fatalf("byte %d corruption not detected", i)
		}
		if _, ok := ID(g); ok {
			t.Fatalf("byte %d: ID accepted", i)
		}
	}
	g := append([]byte(nil), f...)
	g[2] ^= 0xFF
	if !Verify(3, g) {
		t.Fatal("seq change rejected")
	}
	if Verify(3, f[:Size-1]) || Seq(f[:10]) != 0 {
		t.Fatal("short frame")
	}
	if !strings.Contains(Describe([]byte{1, 2}), "2 bytes") {
		t.Fatal(Describe([]byte{1, 2}))
	}
}

func TestFrameIsTwentyMilliseconds(t *testing.T) {
	d, err := opus.Duration(Frame(1, 0))
	if err != nil || d != 20*time.Millisecond {
		t.Fatalf("probe frame declares %v (%v), want 20ms", d, err)
	}
}
