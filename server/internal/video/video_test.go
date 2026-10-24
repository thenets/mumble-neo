package video

import (
	"bufio"
	"bytes"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/transport"
	"github.com/mumble-neo/server/internal/voice"
	"github.com/mumble-neo/server/internal/vp9"
	"github.com/mumble-neo/server/internal/wire"
)

var errCancelled = errors.New("fake: stream reset")

// fakeStream is a 0x14 stream. While gate is closed (blocked), writes wait,
// as a write to a viewer whose flow control window is exhausted does.
type fakeStream struct {
	mu      sync.Mutex
	cond    *sync.Cond
	buf     bytes.Buffer
	blocked bool
	reset   uint32 // 0 = not reset
	fin     bool
}

func newFakeStream(blocked bool) *fakeStream {
	s := &fakeStream{blocked: blocked}
	s.cond = sync.NewCond(&s.mu)
	return s
}

func (s *fakeStream) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for s.blocked && s.reset == 0 {
		s.cond.Wait()
	}
	if s.reset != 0 {
		return 0, errCancelled
	}
	return s.buf.Write(p)
}

func (s *fakeStream) Close() error {
	s.mu.Lock()
	s.fin = true
	s.mu.Unlock()
	return nil
}

func (s *fakeStream) CancelWrite(c transport.StreamErrorCode) {
	s.mu.Lock()
	if s.reset == 0 {
		s.reset = uint32(c)
	}
	s.cond.Broadcast()
	s.mu.Unlock()
}

func (s *fakeStream) SetWriteDeadline(time.Time) error { return nil }

func (s *fakeStream) unblock() {
	s.mu.Lock()
	s.blocked = false
	s.cond.Broadcast()
	s.mu.Unlock()
}

func (s *fakeStream) state() (reset uint32, fin bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.reset, s.fin
}

// parse decodes what was written: header and frames.
func (s *fakeStream) parse(t *testing.T) (wire.VideoHeader, []wire.VideoFrame) {
	t.Helper()
	s.mu.Lock()
	b := append([]byte(nil), s.buf.Bytes()...)
	s.mu.Unlock()
	r := bufio.NewReader(bytes.NewReader(b))
	h, err := wire.ReadVideoDownHeader(r)
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return h, nil // not written yet
	}
	if err != nil {
		t.Fatalf("header: %v", err)
	}
	var out []wire.VideoFrame
	for {
		f, err := wire.ReadVideoFrame(r, nil, 1<<20)
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return h, out // the last frame may be half written
		}
		if err != nil {
			t.Fatalf("frame: %v", err)
		}
		out = append(out, f)
	}
}

// fakeSink is a viewer.
type fakeSink struct {
	mu      sync.Mutex
	streams []*fakeStream
	block   bool // new streams start blocked
	dgrams  [][]byte
	fb      [][]byte
	maxDg   int
	opened  chan struct{}
}

func newFakeSink() *fakeSink {
	return &fakeSink{maxDg: wire.MaxVoiceDatagram, opened: make(chan struct{}, 64)}
}

func (k *fakeSink) SendDatagram(b []byte) error {
	k.mu.Lock()
	k.dgrams = append(k.dgrams, append([]byte(nil), b...))
	k.mu.Unlock()
	return nil
}

func (k *fakeSink) SendFallback(b []byte) error {
	k.mu.Lock()
	k.fb = append(k.fb, append([]byte(nil), b...))
	k.mu.Unlock()
	return nil
}

func (k *fakeSink) MaxDatagramSize() int { return k.maxDg }

func (k *fakeSink) OpenVideoStream() (transport.SendStream, error) {
	k.mu.Lock()
	s := newFakeStream(k.block)
	k.streams = append(k.streams, s)
	k.mu.Unlock()
	k.opened <- struct{}{}
	return s, nil
}

func (k *fakeSink) all() []*fakeStream {
	k.mu.Lock()
	defer k.mu.Unlock()
	return append([]*fakeStream(nil), k.streams...)
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(time.Millisecond)
	}
}

func testRelay(t *testing.T, queue int) (*Relay, *[]uint32) {
	r := NewRelay(Options{QueueBytes: queue, Logger: slog.New(slog.NewTextHandler(io.Discard, nil))})
	var mu sync.Mutex
	asks := &[]uint32{}
	r.SetHooks(Hooks{Keyframe: func(id uint32) { mu.Lock(); *asks = append(*asks, id); mu.Unlock() }})
	t.Cleanup(func() { r.Publish(&Input{}) })
	return r, asks
}

func publishOne(r *Relay, viewers map[model.SessionID]Sink) {
	s := Share{ID: 7, Sender: 1, Config: vp9.Config{Width: 64, Height: 64}, HasAudio: true}
	for id := model.SessionID(2); id < 10; id++ {
		if k, ok := viewers[id]; ok {
			s.Viewers = append(s.Viewers, Viewer{Session: id, Sink: k})
		}
	}
	r.Publish(&Input{MaxBitrate: 1_000_000, MaxAudioBitrate: 128_000, MaxFrameBytes: 1 << 20, Shares: []Share{s}})
}

func frame(key bool, n int, tag byte) wire.VideoFrame {
	return wire.VideoFrame{Keyframe: key, TS: uint32(tag) * 1000, Data: bytes.Repeat([]byte{tag}, n)}
}

// relayFrames pushes frames of gop through the share's fan-out.
func relayFrames(r *Relay, gop uint32, frames ...wire.VideoFrame) {
	e := r.snap.Load().byID[7]
	for _, f := range frames {
		e.live.relay(e.fwd, gop, f)
	}
}

func endGOP(r *Relay, gop uint32, code uint32) {
	e := r.snap.Load().byID[7]
	e.live.mu.Lock()
	e.live.ups[nil] = struct{}{}
	e.live.mu.Unlock()
	e.live.endGOP(nil, gop, code)
}

func TestForwarderOneStreamPerGOP(t *testing.T) {
	r, _ := testRelay(t, 1<<20)
	v := newFakeSink()
	publishOne(r, map[model.SessionID]Sink{2: v})

	// A delta before any keyframe is dropped (the viewer joined mid-GOP).
	relayFrames(r, 1, frame(false, 10, 1))
	relayFrames(r, 2, frame(true, 100, 2), frame(false, 10, 3), frame(false, 10, 4))
	endGOP(r, 2, 0)
	waitFor(t, "GOP 2 finished", func() bool { s := v.all(); return len(s) == 1 && func() bool { _, fin := s[0].state(); return fin }() })
	relayFrames(r, 3, frame(true, 100, 5))
	waitFor(t, "two streams", func() bool { return len(v.all()) == 2 })
	waitFor(t, "second stream's frame", func() bool { _, fs := v.all()[1].parse(t); return len(fs) == 1 })

	s := v.all()
	h, fs := s[0].parse(t)
	if h != (wire.VideoHeader{Sender: 1, ShareID: 7, GOP: 2}) {
		t.Fatalf("header %+v", h)
	}
	if len(fs) != 3 || !fs[0].Keyframe || fs[1].Keyframe || fs[2].TS != 4000 || fs[1].Data[0] != 3 {
		t.Fatalf("GOP 2 frames %+v", fs)
	}
	if reset, fin := s[0].state(); reset != 0 || !fin {
		t.Fatalf("GOP 2 stream: reset %#x fin %v", reset, fin)
	}
	if h, _ := s[1].parse(t); h.GOP != 3 {
		t.Fatalf("second header %+v", h)
	}

	// Ending the share resets the open stream with 0x13.
	r.Publish(&Input{})
	waitFor(t, "0x13 on share end", func() bool { reset, _ := s[1].state(); return reset == wire.VideoResetEnded })
}

func TestForwarderSlowViewer(t *testing.T) {
	r, asks := testRelay(t, 1000)
	slow, fast := newFakeSink(), newFakeSink()
	slow.block = true
	publishOne(r, map[model.SessionID]Sink{2: slow, 3: fast})

	relayFrames(r, 1, frame(true, 300, 1))
	<-slow.opened // the slow viewer's forwarder is now stuck writing
	// Deltas pile up for the slow viewer only, until its queue overflows.
	for i := 0; i < 8; i++ {
		relayFrames(r, 1, frame(false, 200, byte(10+i)))
		time.Sleep(5 * time.Millisecond) // frames arrive spaced; the fast viewer keeps up
	}
	waitFor(t, "congestion reset", func() bool { reset, _ := slow.all()[0].state(); return reset == wire.VideoResetCongestion })
	waitFor(t, "keyframe ask", func() bool { return len(*asks) > 0 })
	if (*asks)[0] != 7 {
		t.Fatalf("asked for share %d", (*asks)[0])
	}
	// Deltas while dropping are discarded, the next keyframe recovers.
	slow.mu.Lock()
	slow.block = false
	slow.mu.Unlock()
	relayFrames(r, 1, frame(false, 10, 30))
	// The fast viewer got all of GOP 1 meanwhile.
	waitFor(t, "fast viewer's GOP 1", func() bool { _, fs := fast.all()[0].parse(t); return len(fs) == 10 })
	relayFrames(r, 2, frame(true, 50, 31), frame(false, 10, 32))
	waitFor(t, "recovery stream", func() bool {
		s := slow.all()
		if len(s) != 2 {
			return false
		}
		_, fs := s[1].parse(t)
		return len(fs) == 2
	})
	waitFor(t, "fast viewer frames", func() bool {
		s := fast.all()
		if len(s) != 2 {
			return false
		}
		_, fs0 := s[0].parse(t)
		_, fs1 := s[1].parse(t)
		return len(fs0) == 10 && len(fs1) == 2
	})
	if reset, fin := fast.all()[0].state(); reset != 0 || !fin {
		t.Fatalf("fast viewer's first stream: reset %#x fin %v", reset, fin)
	}
	if st := r.Stats(); st.Congested != 1 || st.Superseded != 0 {
		t.Fatalf("stats %+v", st)
	}
}

func TestForwarderSuperseded(t *testing.T) {
	r, _ := testRelay(t, 1<<20)
	v := newFakeSink()
	v.block = true
	publishOne(r, map[model.SessionID]Sink{2: v})

	relayFrames(r, 1, frame(true, 100, 1), frame(false, 10, 2), frame(false, 10, 3))
	<-v.opened
	// A new GOP while GOP 1 frames are still queued: 0x11 and jump ahead.
	v.mu.Lock()
	v.block = false
	v.mu.Unlock()
	relayFrames(r, 2, frame(true, 100, 4))
	waitFor(t, "0x11", func() bool { reset, _ := v.all()[0].state(); return reset == wire.VideoResetSuperseded })
	waitFor(t, "GOP 2", func() bool {
		s := v.all()
		if len(s) != 2 {
			return false
		}
		h, fs := s[1].parse(t)
		return h.GOP == 2 && len(fs) == 1
	})
	// Frames of the superseded GOP that still arrive are not relayed.
	relayFrames(r, 1, frame(false, 10, 5))
	relayFrames(r, 2, frame(false, 10, 6))
	waitFor(t, "GOP 2 delta", func() bool { _, fs := v.all()[1].parse(t); return len(fs) == 2 })
	if _, fs := v.all()[1].parse(t); fs[1].Data[0] != 6 {
		t.Fatalf("GOP 2 got %+v", fs[1])
	}
	// An invalid GOP end resets the viewer's stream with the same code.
	endGOP(r, 2, wire.VideoResetInvalid)
	waitFor(t, "0x10", func() bool { reset, _ := v.all()[1].state(); return reset == wire.VideoResetInvalid })
	if st := r.Stats(); st.Superseded != 1 {
		t.Fatalf("stats %+v", st)
	}
}

func TestForwarderStopsWhenUnwatched(t *testing.T) {
	r, _ := testRelay(t, 1<<20)
	a, b := newFakeSink(), newFakeSink()
	publishOne(r, map[model.SessionID]Sink{2: a, 3: b})
	relayFrames(r, 1, frame(true, 10, 1))
	waitFor(t, "streams", func() bool { return len(a.all()) == 1 && len(b.all()) == 1 })
	publishOne(r, map[model.SessionID]Sink{3: b})
	waitFor(t, "0x13 for the unwatched viewer", func() bool { reset, _ := a.all()[0].state(); return reset == wire.VideoResetEnded })
	if reset, _ := b.all()[0].state(); reset != 0 {
		t.Fatalf("the other viewer's stream was reset %#x", reset)
	}
}

func TestStrikes(t *testing.T) {
	r := NewRelay(Options{})
	var out []uint32
	r.SetHooks(Hooks{StruckOut: func(id uint32) { out = append(out, id) }})
	s := newShare(r, 5, 1, 1_000_000, 128_000, 1<<20)
	now := time.Now()
	s.strike(now)
	s.strike(now.Add(5 * time.Second))
	s.strike(now.Add(11 * time.Second)) // the first one expired
	if len(out) != 0 {
		t.Fatalf("struck out early: %v", out)
	}
	s.strike(now.Add(12 * time.Second))
	s.strike(now.Add(13 * time.Second))
	if len(out) != 1 || out[0] != 5 {
		t.Fatalf("strike-outs %v", out)
	}
}

func TestShareAudio(t *testing.T) {
	r, _ := testRelay(t, 1<<20)
	v, w := newFakeSink(), newFakeSink()
	w.maxDg = 0 // no datagrams: fallback stream
	publishOne(r, map[model.SessionID]Sink{2: v, 3: w})

	encBody := bytes.Repeat([]byte{0xf8}, voice.MinBody) // an encrypted body, as far as the relay can tell
	body := (&wire.ShareAudio{Seq: 4, Body: encBody}).AppendClient(nil)
	if err := r.RouteShareAudio(1, body); err != nil {
		t.Fatal(err)
	}
	if len(v.dgrams) != 1 || len(w.fb) != 1 {
		t.Fatalf("deliveries: %d datagrams, %d fallback", len(v.dgrams), len(w.fb))
	}
	got, err := wire.ParseServerShareAudio(v.dgrams[0])
	if err != nil || got.Sender != 1 || got.Seq != 4 || !bytes.Equal(got.Body, encBody) {
		t.Fatalf("relayed %+v %v", got, err)
	}
	if err := r.RouteShareAudio(1, (&wire.ShareAudio{Terminator: true, Body: encBody}).AppendClient(nil)); err != nil {
		t.Fatalf("terminator: %v", err)
	}

	for _, tc := range []struct {
		name string
		from model.SessionID
		body []byte
		want error
	}{
		{"not a sharer", 2, body, ErrNoShare},
		{"body too short", 1, (&wire.ShareAudio{Body: make([]byte, voice.MinBody-1)}).AppendClient(nil), ErrBadBody},
		{"empty terminator", 1, (&wire.ShareAudio{Terminator: true}).AppendClient(nil), ErrBadBody},
		{"voice type", 1, []byte{0x00, 0, 0, 0xf8}, wire.ErrDatagramType},
	} {
		if err := r.RouteShareAudio(tc.from, tc.body); !errors.Is(err, tc.want) {
			t.Errorf("%s: %v, want %v", tc.name, err, tc.want)
		}
	}

	// Audio off: dropped.
	r.Publish(&Input{MaxBitrate: 1_000_000, MaxAudioBitrate: 128_000, MaxFrameBytes: 1 << 20,
		Shares: []Share{{ID: 7, Sender: 1, Config: vp9.Config{Width: 64, Height: 64}, Viewers: []Viewer{{Session: 2, Sink: v}}}}})
	if err := r.RouteShareAudio(1, body); !errors.Is(err, ErrAudioOff) {
		t.Fatalf("audio off: %v", err)
	}

	// The bucket: 16 kbit/s holds 1000 bytes over 500 ms.
	r.Publish(&Input{MaxBitrate: 1_000_000, MaxAudioBitrate: 16_000, MaxFrameBytes: 1 << 20,
		Shares: []Share{{ID: 8, Sender: 1, HasAudio: true, Config: vp9.Config{Width: 64, Height: 64}}}})
	big := (&wire.ShareAudio{Body: append([]byte{0xf8}, make([]byte, 400)...)}).AppendClient(nil)
	var refused int
	for i := 0; i < 5; i++ {
		if errors.Is(r.RouteShareAudio(1, big), ErrBandwidth) {
			refused++
		}
	}
	if refused == 0 || refused == 5 {
		t.Fatalf("bucket refused %d of 5", refused)
	}
}

func TestVideoBucketFitsLargestFrame(t *testing.T) {
	r := NewRelay(Options{})
	// 1 Mbit/s holds 125 kB in a second; a 1 MiB frame must still pass once.
	s := newShare(r, 5, 1, 1_000_000, 128_000, 1<<20)
	now := time.Now()
	if !s.video.Allow(1<<20+wire.VideoFrameHeaderMax, now) {
		t.Fatal("the largest allowed frame does not fit the bucket")
	}
	if s.video.Allow(1000, now) {
		t.Fatal("bucket not drained")
	}
	s = newShare(r, 6, 1, 4_000_000, 128_000, 16<<10)
	if s.video.Allow(600_000, now) {
		t.Fatal("small frames: burst above one second")
	}
}
