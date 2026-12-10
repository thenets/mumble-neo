package session

import (
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/wire"
)

func vdg(seq uint16, term bool, size int) []byte {
	v := wire.ClientVoice{Seq: seq, Terminator: term, Body: make([]byte, max(0, size-4))}
	return v.AppendTo(nil)
}

func TestVoiceStatsLoss(t *testing.T) {
	t.Parallel()
	t0 := time.Unix(1000, 0)
	for _, tc := range []struct {
		name string
		seqs []int // negative: terminator with seq -s
		want uint32
	}{
		{"in order", []int{0, 2, 4, 6}, 0},
		{"one gap", []int{0, 2, 8, 10}, 2},
		{"wraps", []int{65532, 65534, 2, 4}, 1},
		{"late and duplicate", []int{0, 4, 2, 4, 6}, 1},
		{"terminator resets", []int{0, 2, -4, -4, 900, 902}, 0},
		{"huge jump is a new spurt", []int{0, 2, 5000, 5002}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var v voiceStats
			for _, s := range tc.seqs {
				if s < 0 {
					v.datagram(vdg(uint16(-s), true, 4), t0)
				} else {
					v.datagram(vdg(uint16(s), false, 50), t0)
				}
			}
			if lost, _ := v.snapshot(t0); lost != tc.want {
				t.Fatalf("lost %d, want %d", lost, tc.want)
			}
		})
	}
}

func TestVoiceStatsRate(t *testing.T) {
	t.Parallel()
	var v voiceStats
	now := time.Unix(1000, 0)
	// 100-byte frames every 20 ms for 5 s: 5000 B/s.
	for i := 0; i < 250; i++ {
		v.datagram(vdg(uint16(2*i), false, 100), now)
		now = now.Add(20 * time.Millisecond)
	}
	if _, r := v.snapshot(now); r < 4500 || r > 5500 {
		t.Fatalf("rate %d, want ~5000", r)
	}
	if _, r := v.snapshot(now.Add(10 * time.Second)); r > 10 {
		t.Fatalf("rate %d after 10 s of silence", r)
	}
}
