package libneo

import (
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

type recEvent struct {
	kind    int32
	payload []byte
}

// fakeSink records what the client delivers. gate, when set, makes Event
// block until it is closed.
type fakeSink struct {
	mu     sync.Mutex
	events []recEvent
	voices atomic.Int64
	gate   chan struct{}
	inside atomic.Int32 // Sink calls running right now
	sig    []byte
	sigErr error
	notify chan struct{}
}

func newSink() *fakeSink { return &fakeSink{notify: make(chan struct{}, 1<<16)} }

func (s *fakeSink) Event(kind int32, payload []byte) {
	s.inside.Add(1)
	defer s.inside.Add(-1)
	if s.gate != nil {
		<-s.gate
	}
	s.mu.Lock()
	s.events = append(s.events, recEvent{kind, append([]byte(nil), payload...)})
	s.mu.Unlock()
	s.notify <- struct{}{}
}

func (s *fakeSink) Voice(f *VoiceFrame) {
	s.inside.Add(1)
	defer s.inside.Add(-1)
	time.Sleep(time.Millisecond)
	s.voices.Add(1)
}

func (s *fakeSink) Sign(msg []byte) ([]byte, error) { return s.sig, s.sigErr }

func (s *fakeSink) snapshot() []recEvent {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]recEvent(nil), s.events...)
}

// waitEvents waits until at least n events arrived.
func (s *fakeSink) waitEvents(t *testing.T, n int) []recEvent {
	t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		if ev := s.snapshot(); len(ev) >= n {
			return ev
		}
		select {
		case <-s.notify:
		case <-deadline:
			t.Fatalf("got %d events, want %d", len(s.snapshot()), n)
		}
	}
}

func mustConfig(t *testing.T, c *lnpb.ClientConfig) []byte {
	t.Helper()
	b, err := proto.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func newTestClient(t *testing.T, s *fakeSink) *Client {
	t.Helper()
	c, err := NewClient(mustConfig(t, &lnpb.ClientConfig{ClientName: "test"}), s)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	return c
}

func decodeLog(t *testing.T, ev recEvent) *lnpb.Log {
	t.Helper()
	if ev.kind != EventLog {
		t.Fatalf("event kind %d, want LOG", ev.kind)
	}
	var l lnpb.Log
	if err := proto.Unmarshal(ev.payload, &l); err != nil {
		t.Fatal(err)
	}
	return &l
}

func TestNewClientSendsIdleStatusThenEcho(t *testing.T) {
	s := newSink()
	c := newTestClient(t, s)
	if got := c.Config().GetClientName(); got != "test" {
		t.Fatalf("client name %q", got)
	}
	if !c.DebugEcho("hello") {
		t.Fatal("echo not queued")
	}
	ev := s.waitEvents(t, 2)
	if ev[0].kind != EventStatus {
		t.Fatalf("first event kind %d, want STATUS", ev[0].kind)
	}
	var st lnpb.Status
	if err := proto.Unmarshal(ev[0].payload, &st); err != nil {
		t.Fatal(err)
	}
	if st.GetPhase() != lnpb.Phase_PHASE_IDLE {
		t.Fatalf("phase %v", st.GetPhase())
	}
	if l := decodeLog(t, ev[1]); l.GetMessage() != "echo: hello" || l.GetSubsystem() != "abi" || l.GetTimeUnixUs() == 0 {
		t.Fatalf("echo log %+v", l)
	}
}

func TestNewClientRejectsBadConfig(t *testing.T) {
	if _, err := NewClient([]byte{0xff, 0xff, 0xff}, newSink()); err == nil {
		t.Fatal("garbage config accepted")
	}
	if _, err := NewClient(nil, nil); err == nil {
		t.Fatal("nil sink accepted")
	}
	// An empty buffer is a valid, empty ClientConfig.
	c, err := NewClient(nil, newSink())
	if err != nil {
		t.Fatal(err)
	}
	c.Close()
}

func TestEventsArriveInOrder(t *testing.T) {
	s := newSink()
	c := newTestClient(t, s)
	const n = 2000
	for i := 0; i < n; i++ {
		c.Post(EventServerMessage, []byte{byte(i), byte(i >> 8)})
	}
	ev := s.waitEvents(t, n+1)
	for i, e := range ev[1:] {
		if got := int(e.payload[0]) | int(e.payload[1])<<8; got != i {
			t.Fatalf("event %d carries %d", i, got)
		}
	}
}

func TestFullQueueDropsAndReports(t *testing.T) {
	s := newSink()
	s.gate = make(chan struct{})
	c := newTestClient(t, s)
	// The dispatcher is now stuck inside the first event (the idle Status).
	deadline := time.Now().Add(5 * time.Second)
	for s.inside.Load() == 0 {
		if time.Now().After(deadline) {
			t.Fatal("dispatcher never called the sink")
		}
		time.Sleep(time.Millisecond)
	}
	queued := 0
	for i := 0; i < EventQueueSize+100; i++ {
		if c.Post(EventStats, []byte{1}) {
			queued++
		}
	}
	if queued != EventQueueSize || c.EventsDropped() != 100 {
		t.Fatalf("queued %d, dropped %d; want %d and 100", queued, c.EventsDropped(), EventQueueSize)
	}
	close(s.gate)
	ev := s.waitEvents(t, 1+EventQueueSize+1)
	l := decodeLog(t, ev[len(ev)-1])
	if l.GetLevel() != lnpb.LogLevel_LOG_LEVEL_WARN || !strings.Contains(l.GetMessage(), "100 event(s) dropped") {
		t.Fatalf("drop report %+v", l)
	}
}

func TestCloseWaitsForInFlightCallbacks(t *testing.T) {
	s := newSink()
	s.gate = make(chan struct{})
	c, err := NewClient(nil, s)
	if err != nil {
		t.Fatal(err)
	}
	for s.inside.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	c.Post(EventStats, []byte{1})
	closed := make(chan struct{})
	go func() { c.Close(); close(closed) }()
	select {
	case <-closed:
		t.Fatal("Close returned while a callback was in flight")
	case <-time.After(50 * time.Millisecond):
	}
	close(s.gate)
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("Close never returned")
	}
	// The queued Stats event was discarded, and nothing gets in any more.
	if n := len(s.snapshot()); n != 1 {
		t.Fatalf("%d events delivered, want only the first", n)
	}
	if c.Post(EventStats, nil) || c.DebugEcho("late") || c.CallVoice(&VoiceFrame{}) {
		t.Fatal("a closed client accepted work")
	}
	if _, err := c.Sign([]byte("x")); !errors.Is(err, ErrClientClosed) {
		t.Fatalf("Sign after Close: %v", err)
	}
	c.Close() // twice is harmless
}

func TestCloseWaitsForConcurrentVoice(t *testing.T) {
	s := newSink()
	c, err := NewClient(nil, s)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	stop := make(chan struct{})
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
					c.CallVoice(&VoiceFrame{Sender: 1, Opus: []byte{1, 2, 3}})
				}
			}
		}()
	}
	time.Sleep(20 * time.Millisecond)
	c.Close()
	if n := s.inside.Load(); n != 0 {
		t.Fatalf("%d sink calls still running after Close", n)
	}
	after := s.voices.Load()
	time.Sleep(10 * time.Millisecond)
	if s.voices.Load() != after {
		t.Fatal("voice delivered after Close")
	}
	close(stop)
	wg.Wait()
	if after == 0 {
		t.Fatal("no voice was delivered at all")
	}
}

func TestSign(t *testing.T) {
	s := newSink()
	c := newTestClient(t, s)
	s.sig = make([]byte, 64)
	if sig, err := c.Sign([]byte("m")); err != nil || len(sig) != 64 {
		t.Fatalf("sign: %v %d", err, len(sig))
	}
	s.sig = make([]byte, 63)
	if _, err := c.Sign([]byte("m")); err == nil {
		t.Fatal("short signature accepted")
	}
	s.sigErr = errors.New("user said no")
	if _, err := c.Sign([]byte("m")); err == nil {
		t.Fatal("sink error swallowed")
	}
}

func TestLogLevel(t *testing.T) {
	s := newSink()
	c := newTestClient(t, s)
	c.Logf(lnpb.LogLevel_LOG_LEVEL_DEBUG, "t", "hidden") // below the default INFO
	if err := c.SetLogLevel(int32(lnpb.LogLevel_LOG_LEVEL_DEBUG)); err != nil {
		t.Fatal(err)
	}
	c.Logf(lnpb.LogLevel_LOG_LEVEL_DEBUG, "t", "shown %d", 1)
	if err := c.SetLogLevel(0); err == nil {
		t.Fatal("UNSPECIFIED accepted as a level")
	}
	if err := c.SetLogLevel(99); err == nil {
		t.Fatal("level 99 accepted")
	}
	ev := s.waitEvents(t, 2)
	if l := decodeLog(t, ev[1]); l.GetMessage() != "shown 1" || l.GetSubsystem() != "t" {
		t.Fatalf("log %+v", l)
	}
}

func TestGuardRecoversPanics(t *testing.T) {
	s := newSink()
	c := newTestClient(t, s)
	r := Guard(c, "neo_test", func() int32 { panic("boom") })
	if r != ErrPanic {
		t.Fatalf("Guard returned %d", r)
	}
	if r := Guard(nil, "neo_test", func() int64 { panic("no client") }); r != ErrPanic {
		t.Fatalf("Guard without a client returned %d", r)
	}
	if r := Guard(c, "neo_test", func() int64 { return 42 }); r != 42 {
		t.Fatalf("Guard changed a result: %d", r)
	}
	ev := s.waitEvents(t, 2)
	l := decodeLog(t, ev[1])
	if l.GetLevel() != lnpb.LogLevel_LOG_LEVEL_ERROR || !strings.Contains(l.GetMessage(), "panic in neo_test: boom") || !strings.Contains(l.GetMessage(), "goroutine") {
		t.Fatalf("panic log %+v", l)
	}
}

func TestRegistry(t *testing.T) {
	var r Registry
	a, b := &Client{}, &Client{}
	ha, hb := r.Add(a), r.Add(b)
	if ha <= 0 || hb <= 0 || ha == hb {
		t.Fatalf("handles %d %d", ha, hb)
	}
	if r.Get(ha) != a || r.Get(hb) != b || r.Len() != 2 {
		t.Fatal("lookup")
	}
	if r.Remove(ha) != a || r.Get(ha) != nil || r.Remove(ha) != nil || r.Get(0) != nil {
		t.Fatal("remove")
	}
	if hc := r.Add(&Client{}); hc == ha {
		t.Fatal("handle reused")
	}
}

// Without a connection every call validates its arguments, then says why
// it cannot act: ErrState (nothing connected), ErrNotSynced (voice), or
// ErrInvalid for a transfer that does not exist.
func TestCallsWhileDisconnected(t *testing.T) {
	c := newTestClient(t, newSink())
	opts, _ := proto.Marshal(&lnpb.ConnectOptions{Address: "localhost:8443"})
	msg, _ := proto.Marshal(&pb.ClientMessage{Req: 1, Msg: &pb.ClientMessage_Ping{Ping: &pb.Ping{}}})
	hello, _ := proto.Marshal(&pb.ClientMessage{Msg: &pb.ClientMessage_Hello{Hello: &pb.Hello{}}})
	put, _ := proto.Marshal(&lnpb.BlobPut{Mime: "image/png"})
	pos := &[3]float32{1, 2, 3}
	for name, tc := range map[string]struct{ got, want int64 }{
		"connect without identity": {int64(c.Connect(opts)), ErrInvalid},
		"connect empty":            {int64(c.Connect(nil)), ErrInvalid},
		"disconnect":               {int64(c.Disconnect()), OK},
		"retry":                    {int64(c.RetryNow()), ErrState},
		"send":                     {c.Send(msg), ErrState},
		"send empty":               {c.Send(nil), ErrInvalid},
		"send hello":               {c.Send(hello), ErrInvalid},
		"voice":                    {int64(c.SendVoice(0, 2, 0, nil, []byte{1})), ErrNotSynced},
		"voice pos":                {int64(c.SendVoice(31, 2, VoicePositional, pos, []byte{1})), ErrNotSynced},
		"voice target":             {int64(c.SendVoice(32, 2, 0, nil, nil)), ErrInvalid},
		"voice flags":              {int64(c.SendVoice(0, 2, 0x4, nil, nil)), ErrInvalid},
		"voice no pos":             {int64(c.SendVoice(0, 2, VoicePositional, nil, nil)), ErrInvalid},
		"blob get":                 {c.BlobGet(make([]byte, 32)), ErrState},
		"blob get short":           {c.BlobGet(make([]byte, 31)), ErrInvalid},
		"blob put":                 {c.BlobPut(put, []byte("x")), ErrState},
		"blob put empty":           {c.BlobPut(put, nil), ErrInvalid},
		"cancel unknown":           {int64(c.BlobCancel(1)), ErrInvalid},
		"cancel zero":              {int64(c.BlobCancel(0)), ErrInvalid},
	} {
		if tc.got != tc.want {
			t.Errorf("%s: %d, want %d", name, tc.got, tc.want)
		}
	}
}

func TestVersionString(t *testing.T) {
	v := VersionString("")
	if !strings.HasPrefix(v, "libneo dev (protocol 2, go") {
		t.Fatalf("version %q", v)
	}
	if v := VersionString("v1.2.3"); !strings.HasPrefix(v, "libneo v1.2.3 ") {
		t.Fatalf("version %q", v)
	}
}
