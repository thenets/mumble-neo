package main

import (
	"strings"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/netimpair"
)

func TestApplyCommand(t *testing.T) {
	c := netimpair.Config{DownRate: 20_000_000, Latency: 30 * time.Millisecond}
	if err := applyCommand(&c, "down 600k up 1.5M latency 50ms jitter 5ms loss 0.02 queue 150ms"); err != nil {
		t.Fatal(err)
	}
	want := netimpair.Config{DownRate: 600_000, UpRate: 1_500_000, Latency: 50 * time.Millisecond, Jitter: 5 * time.Millisecond, Loss: 0.02, QueueDelay: 150 * time.Millisecond}
	if c != want {
		t.Fatalf("got %+v, want %+v", c, want)
	}
	if err := applyCommand(&c, "down unlimited"); err != nil || c.DownRate != 0 {
		t.Fatalf("down unlimited: %v, %+v", err, c)
	}
	for _, bad := range []string{"down", "down fast", "speed 1M", "loss 2", "latency -1s", "down 1M up", "up 1M loss x"} {
		before := c
		if err := applyCommand(&c, bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
		if c != before {
			t.Errorf("%q changed the config on error: %+v", bad, c)
		}
	}
}

func TestControl(t *testing.T) {
	p, err := netimpair.Listen("127.0.0.1:0", "127.0.0.1:9", netimpair.Config{DownRate: 2_000_000})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	var said []string
	reports := 0
	control(p, strings.NewReader("down 800k up 1M\n\nbogus 1\nstats\ncut\nrestore\n"), func(s string) { said = append(said, s) }, func() { reports++ })
	if len(said) != 4 || !strings.HasPrefix(said[0], "ok ") || !strings.Contains(said[0], "down=800k up=1M") ||
		!strings.HasPrefix(said[1], "error ") || said[2] != "ok cut" || said[3] != "ok restored" || reports != 1 {
		t.Fatalf("answers %q, %d reports", said, reports)
	}
	if c := p.Config(); c.DownRate != 800_000 || c.UpRate != 1_000_000 {
		t.Fatalf("config %+v", c)
	}
	if st := p.Stats(); st.Down.RateBitsPerSec != 800_000 || st.Up.RateBitsPerSec != 1_000_000 {
		t.Fatalf("links %+v %+v", st.Down, st.Up)
	}
}
