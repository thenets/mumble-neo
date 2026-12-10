package camera

import (
	"slices"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/pb"
)

// Ported from web/src/video/cameraWatch.test.ts.

func vc(s uint32) ViewCap { return ViewCap{MaxShortSide: s} }

func sessionsOf(b []Entry) []uint32 {
	var out []uint32
	for _, e := range b {
		out = append(out, e.Session)
	}
	return out
}

func wants(cap ViewCap, ss ...uint32) []Wanted {
	var out []Wanted
	for _, s := range ss {
		out = append(out, Wanted{s, cap})
	}
	return out
}

func refusal(code pb.Code, session uint32) *pb.Result {
	return &pb.Result{Code: code, Session: session}
}

func TestWatchOneBatchNeverSelf(t *testing.T) {
	p := NewWatchPlanner()
	p.SetSelf(1)
	for _, s := range []uint32{1, 2, 3, 4} {
		p.SetLive(s, 100+s)
	}
	p.SetWanted(wants(vc(360), 1, 2, 3, 5))
	b := p.Next()
	want := []Entry{{2, true, vc(360)}, {3, true, vc(360)}}
	if !slices.Equal(b, want) {
		t.Fatalf("batch %v, want %v", b, want)
	}
	if p.OnResult(b, true, nil) != WatchOK || p.Next() != nil {
		t.Fatal("not settled")
	}
	if _, ok := p.Applied(2); !ok {
		t.Fatal("2 not applied")
	}
}

func TestWatchCapChangeAndUnsubscribeFirst(t *testing.T) {
	p := NewWatchPlanner()
	p.SetLive(2, 2)
	p.SetLive(3, 3)
	p.SetWanted(wants(vc(360), 2, 3))
	p.OnResult(p.Next(), true, nil)
	p.SetWanted(wants(vc(180), 2))
	b := p.Next()
	want := []Entry{{3, false, ViewCap{}}, {2, true, vc(180)}}
	if !slices.Equal(b, want) {
		t.Fatalf("batch %v, want %v", b, want)
	}
	p.OnResult(b, true, nil)
	if c, ok := p.Applied(2); !ok || c != vc(180) {
		t.Fatalf("applied 2: %v %v", c, ok)
	}
	if _, ok := p.Applied(3); ok {
		t.Fatal("3 still applied")
	}
	// The CameraWatch message carries the caps of watch entries only.
	m := Message(b)
	if len(m.Subscriptions) != 2 || m.Subscriptions[0].Cap != nil || m.Subscriptions[1].GetCap().GetMaxShortSide() != 180 {
		t.Fatalf("message %v", m)
	}
}

func TestWatchSplitsBatches(t *testing.T) {
	p := NewWatchPlanner()
	var ws []Wanted
	for i := range uint32(70) {
		p.SetLive(10+i, 10+i)
		ws = append(ws, Wanted{10 + i, ViewCap{}})
	}
	p.SetWanted(ws)
	b1 := p.Next()
	if len(b1) != MaxBatch {
		t.Fatalf("first batch %d", len(b1))
	}
	p.OnResult(b1, true, nil)
	if n := len(p.Next()); n != 6 {
		t.Fatalf("second batch %d", n)
	}
}

func TestWatchNotFoundSetAside(t *testing.T) {
	p := NewWatchPlanner()
	for _, s := range []uint32{2, 3, 4} {
		p.SetLive(s, s)
	}
	p.SetWanted(wants(ViewCap{}, 2, 3, 4))
	b := p.Next()
	if o := p.OnResult(b, false, refusal(pb.Code_CODE_NOT_FOUND, 3)); o != WatchRefused {
		t.Fatalf("outcome %v", o)
	}
	if _, ok := p.Applied(2); ok {
		t.Fatal("a failed batch applied something")
	}
	again := p.Next()
	if !slices.Equal(sessionsOf(again), []uint32{2, 4}) {
		t.Fatalf("again %v", again)
	}
	p.OnResult(again, true, nil)
	if p.Next() != nil {
		t.Fatal("not settled")
	}
	p.SetLive(3, 3)
	if p.Next() != nil {
		t.Fatal("same share id retried")
	}
	p.SetLive(3, 33)
	if b := p.Next(); !slices.Equal(b, []Entry{{3, true, ViewCap{}}}) {
		t.Fatalf("new share id: %v", b)
	}
}

func TestWatchRefusedRetries(t *testing.T) {
	p := NewWatchPlanner()
	p.SetLive(2, 2)
	p.SetWanted(wants(ViewCap{}, 2))
	p.OnResult(p.Next(), false, refusal(pb.Code_CODE_INVALID_ARGUMENT, 2))
	if p.Next() != nil {
		t.Fatal("refused one sent again")
	}
	p.ChannelChanged()
	if p.Next() == nil {
		t.Fatal("not retried after a channel change")
	}
	p.OnResult(p.Next(), false, refusal(pb.Code_CODE_NOT_FOUND, 2))
	p.SetWanted(nil)
	p.SetWanted(wants(ViewCap{}, 2))
	if p.Next() == nil {
		t.Fatal("not retried after wanted again")
	}
}

func TestWatchLaterLostAndEnded(t *testing.T) {
	p := NewWatchPlanner()
	p.SetLive(2, 2)
	p.SetWanted(wants(ViewCap{}, 2))
	b := p.Next()
	if o := p.OnResult(b, false, &pb.Result{Code: pb.Code_CODE_RATE_LIMITED}); o != WatchLater {
		t.Fatalf("rate limited: %v", o)
	}
	if !slices.Equal(p.Next(), b) {
		t.Fatal("not the same batch again")
	}
	// A refusal without a session, or naming an unsubscribe, is retried later.
	if o := p.OnResult(b, false, refusal(pb.Code_CODE_NOT_FOUND, 0)); o != WatchLater {
		t.Fatalf("no session: %v", o)
	}
	if o := p.OnResult(b, false, nil); o != WatchLost {
		t.Fatalf("lost: %v", o)
	}
	p.OnResult(b, true, nil)
	p.SetLive(2, 0)
	if _, ok := p.Applied(2); ok || p.Next() != nil {
		t.Fatal("ended camera still applied")
	}
}

func TestWatchChannelChangedForgetsApplied(t *testing.T) {
	p := NewWatchPlanner()
	p.SetLive(2, 2)
	p.SetWanted(wants(ViewCap{}, 2))
	p.OnResult(p.Next(), true, nil)
	p.ChannelChanged()
	if b := p.Next(); !slices.Equal(b, []Entry{{2, true, ViewCap{}}}) {
		t.Fatalf("after channel change: %v", b)
	}
	// Reset forgets live cameras too.
	p.Reset()
	if p.Next() != nil {
		t.Fatal("reset kept live cameras")
	}
}
