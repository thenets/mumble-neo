package video

import (
	"bufio"
	"bytes"
	"errors"
	"io"
	"log/slog"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/transport"
	"github.com/thenets/mumble-neo/server/internal/voice"
	"github.com/thenets/mumble-neo/server/internal/vp9"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

var errCancelled = errors.New("fake: stream reset")

// fakeStream is a 0x14 stream. While blocked, writes wait, as a write to a
// viewer whose flow control window is exhausted does; with a rate (bits/s)
// each write takes len*8/rate (virtual time inside synctest).
type fakeStream struct {
	mu      sync.Mutex
	cond    *sync.Cond
	buf     bytes.Buffer
	blocked bool
	rate    *atomic.Uint64 // math.Float64bits; 0 = unlimited
	reset   uint32         // 0 = not reset
	fin     bool
	cancel  chan struct{}
	// waiting gets a token each time a write starts waiting on blocked.
	waiting chan struct{}
	// link, when set, is the viewer's one link that all its streams share:
	// writes go through it in packet-sized pieces, one stream's piece after
	// another's, as QUIC interleaves the streams of a connection.
	link chan struct{}
	// win, when set, is the viewer's link with a congestion window (see
	// fakeWindow); it replaces rate and link.
	win *fakeWindow
	// frames: when each complete frame was written (virtual time), in order.
	writes []time.Time
	// kind is the share kind it was opened for (0x14 or 0x15).
	kind Kind
}

func newFakeStream(blocked bool, rate *atomic.Uint64) *fakeStream {
	s := &fakeStream{blocked: blocked, rate: rate, cancel: make(chan struct{}), waiting: make(chan struct{}, 1)}
	s.cond = sync.NewCond(&s.mu)
	return s
}

// fakeWindow is a viewer's link as QUIC presents it to a writer: a
// bottleneck of rate bits/s behind a congestion window of win bytes. A
// write is handed to the connection at once while what is still on its way
// (written, not yet through the bottleneck) fits the window, and blocks
// only for the part beyond it: a write that fits returns at once whatever
// the link's rate, and says nothing about it. All the sink's
// streams share it.
type fakeWindow struct {
	mu   sync.Mutex
	rate float64
	win  int
	free time.Time // when the bottleneck has carried everything written
}

// setRate changes the bottleneck's rate (bits/s) from now on.
func (w *fakeWindow) setRate(bps float64) {
	w.mu.Lock()
	defer w.mu.Unlock()
	now := time.Now()
	if w.free.After(now) {
		// What is still on its way goes at the new rate.
		w.free = now.Add(time.Duration(float64(w.free.Sub(now)) * w.rate / bps))
	}
	w.rate = bps
}

// write takes n bytes of s; false when s was reset while it blocked.
func (w *fakeWindow) write(s *fakeStream, n int) bool {
	w.mu.Lock()
	now := time.Now()
	per := func(b int) time.Duration { return time.Duration(float64(b) * 8 / w.rate * float64(time.Second)) }
	w.free = later(w.free, now).Add(per(n))
	done := w.free.Add(-per(w.win))
	w.mu.Unlock()
	if !done.After(now) {
		return true
	}
	return s.sleepOrCancel(done.Sub(now))
}

func later(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

// fakePacket is the piece a shared link carries at a time.
const fakePacket = 1200

// sleepOrCancel waits d; false when the stream was reset meanwhile.
func (s *fakeStream) sleepOrCancel(d time.Duration) bool {
	t := time.NewTimer(d)
	select {
	case <-t.C:
		return true
	case <-s.cancel:
		t.Stop()
		return false
	}
}

func (s *fakeStream) Write(p []byte) (int, error) {
	s.mu.Lock()
	if s.blocked && s.reset == 0 {
		select {
		case s.waiting <- struct{}{}:
		default:
		}
	}
	for s.blocked && s.reset == 0 {
		s.cond.Wait()
	}
	if s.reset != 0 {
		s.mu.Unlock()
		return 0, errCancelled
	}
	s.mu.Unlock()
	if s.win != nil {
		if !s.win.write(s, len(p)) {
			return 0, errCancelled
		}
	} else if s.rate != nil {
		if r := math.Float64frombits(s.rate.Load()); r > 0 {
			per := func(n int) time.Duration { return time.Duration(float64(n) * 8 / r * float64(time.Second)) }
			if s.link == nil {
				if !s.sleepOrCancel(per(len(p))) {
					return 0, errCancelled
				}
			} else {
				for off := 0; off < len(p); off += fakePacket {
					s.link <- struct{}{} // a channel, not a mutex: durably blocking in a synctest bubble
					ok := s.sleepOrCancel(per(min(fakePacket, len(p)-off)))
					<-s.link
					if !ok {
						return 0, errCancelled
					}
					runtime.Gosched() // the other streams' pieces go next
				}
			}
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.reset != 0 {
		return 0, errCancelled
	}
	n, err := s.buf.Write(p)
	s.writes = append(s.writes, time.Now())
	return n, err
}

// frameTimes is when each complete frame (header write and data write) of
// the stream was written: the second write of each pair after the stream
// header's.
func (s *fakeStream) frameTimes() []time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []time.Time
	for i := 2; i < len(s.writes); i += 2 {
		out = append(out, s.writes[i])
	}
	return out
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
		close(s.cancel)
	}
	s.cond.Broadcast()
	s.mu.Unlock()
}

func (s *fakeStream) SetWriteDeadline(time.Time) error { return nil }

func (s *fakeStream) state() (reset uint32, fin bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.reset, s.fin
}

// parse decodes what was written: header and frames.
func (s *fakeStream) parse(t testing.TB) (wire.VideoHeader, []wire.VideoFrame) {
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
	rate    atomic.Uint64
	dgrams  [][]byte
	fb      [][]byte
	maxDg   int
	opened  chan struct{}
	// gate, when set, holds OpenVideoStream (after the stream is created
	// and opened signalled) until it is closed.
	gate   chan struct{}
	shared bool // the streams share one link (fakeStream.link)
	link   chan struct{}
	win    *fakeWindow // the streams share one windowed link (setWindow)
}

// setWindow puts the sink's streams behind one link of rate bits/s with a
// congestion window of win bytes (fakeWindow).
func (k *fakeSink) setWindow(rate float64, win int) *fakeWindow {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.win = &fakeWindow{rate: rate, win: win}
	return k.win
}

func newFakeSink() *fakeSink {
	return &fakeSink{maxDg: wire.MaxVoiceDatagram, opened: make(chan struct{}, 1024)}
}

// setRate sets the bits/s every stream of the sink takes (0: unlimited).
func (k *fakeSink) setRate(bps float64) { k.rate.Store(math.Float64bits(bps)) }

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

func (k *fakeSink) OpenVideoStream(kind Kind) (transport.SendStream, error) {
	k.mu.Lock()
	s := newFakeStream(k.block, &k.rate)
	s.win = k.win
	s.kind = kind
	if k.shared {
		if k.link == nil {
			k.link = make(chan struct{}, 1)
		}
		s.link = k.link
	}
	k.streams = append(k.streams, s)
	gate := k.gate
	k.mu.Unlock()
	select {
	case k.opened <- struct{}{}:
	default:
	}
	if gate != nil {
		<-gate
	}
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

type ask struct {
	share uint32
	layer int
}

func quietLogger() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func testRelay(t *testing.T, queue int) (*Relay, func() []ask) {
	r := NewRelay(Options{QueueBytes: queue, Logger: quietLogger()})
	var mu sync.Mutex
	var asks []ask
	r.SetHooks(Hooks{Keyframe: func(id uint32, l int) { mu.Lock(); asks = append(asks, ask{id, l}); mu.Unlock() }})
	t.Cleanup(func() { r.Publish(&Input{}) })
	return r, func() []ask { mu.Lock(); defer mu.Unlock(); return append([]ask(nil), asks...) }
}

func oneLayer(w, h int) []Layer {
	return []Layer{{Config: vp9.Config{Width: w, Height: h}, Bitrate: 1_000_000}}
}

func publishOne(r *Relay, viewers map[model.SessionID]Sink) {
	s := Share{ID: 7, Sender: 1, Layers: oneLayer(64, 64), HasAudio: true}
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

// relayFrames pushes frames of layer 0's gop through the share's fan-out.
func relayFrames(r *Relay, gop uint32, frames ...wire.VideoFrame) {
	relayLayer(r, 7, 0, gop, frames...)
}

func relayLayer(r *Relay, share uint32, layer int, gop uint32, frames ...wire.VideoFrame) {
	e := r.snap.Load().byID[share]
	for _, f := range frames {
		e.live.relay(e.fwd, layer, gop, f)
	}
}

// fakeUp is a registered 0x04 stream for endGOP.
type fakeUp struct{ code atomic.Uint32 }

func (*fakeUp) Read([]byte) (int, error)                 { return 0, io.EOF }
func (u *fakeUp) CancelRead(c transport.StreamErrorCode) { u.code.Store(uint32(c)) }
func (*fakeUp) SetReadDeadline(time.Time) error          { return nil }

func endGOP(r *Relay, gop uint32, code uint32) {
	e := r.snap.Load().byID[7]
	up := &fakeUp{}
	e.live.mu.Lock()
	e.live.ups[up] = 0
	e.live.lay[0].open++
	e.live.mu.Unlock()
	e.live.endGOP(up, 0, gop, code)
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
	// The 0x14 gop is the viewer's own counter, not the sharer's.
	if h != (wire.VideoHeader{Sender: 1, ShareID: 7, Layer: 0, GOP: 1}) {
		t.Fatalf("header %+v", h)
	}
	if len(fs) != 3 || !fs[0].Keyframe || fs[1].Keyframe || fs[2].TS != 4000 || fs[1].Data[0] != 3 {
		t.Fatalf("GOP 2 frames %+v", fs)
	}
	if reset, fin := s[0].state(); reset != 0 || !fin {
		t.Fatalf("GOP 2 stream: reset %#x fin %v", reset, fin)
	}
	if h, _ := s[1].parse(t); h.GOP != 2 {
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
	waitFor(t, "keyframe ask", func() bool { return len(asks()) > 0 })
	if a := asks()[0]; a != (ask{7, 0}) {
		t.Fatalf("asked for %+v", a)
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
	// Wait until the forwarder is blocked writing stream 0's header, so it
	// has taken the viewer's GOP 1: a new GOP arriving before that drops
	// stream 0 unnumbered (TestForwarderSupersededBeforeHeader) and the
	// next stream carries GOP 1.
	<-v.all()[0].waiting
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

// TestForwarderSupersededBeforeHeader: a new GOP that arrives while the
// forwarder is opening the previous GOP's stream, before it wrote that
// stream's header, drops the stream (0x11) without spending a viewer GOP
// number, so the next stream carries GOP 1.
func TestForwarderSupersededBeforeHeader(t *testing.T) {
	r, _ := testRelay(t, 1<<20)
	v := newFakeSink()
	v.gate = make(chan struct{})
	publishOne(r, map[model.SessionID]Sink{2: v})

	relayFrames(r, 1, frame(true, 100, 1), frame(false, 10, 2), frame(false, 10, 3))
	<-v.opened // the forwarder is inside OpenVideoStream for GOP 1
	relayFrames(r, 2, frame(true, 100, 4))
	close(v.gate)

	waitFor(t, "0x11", func() bool { reset, _ := v.all()[0].state(); return reset == wire.VideoResetSuperseded })
	waitFor(t, "second stream's keyframe", func() bool {
		s := v.all()
		if len(s) != 2 {
			return false
		}
		_, fs := s[1].parse(t)
		return len(fs) == 1
	})
	s := v.all()
	s[0].mu.Lock()
	n := s[0].buf.Len()
	s[0].mu.Unlock()
	if n != 0 {
		t.Fatalf("dropped stream got %d bytes", n)
	}
	h, fs := s[1].parse(t)
	if h != (wire.VideoHeader{Sender: 1, ShareID: 7, Layer: 0, GOP: 1}) {
		t.Fatalf("header %+v", h)
	}
	if !fs[0].Keyframe || fs[0].Data[0] != 4 {
		t.Fatalf("frame %+v", fs[0])
	}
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
	// Watching again continues the viewer's gop counter.
	publishOne(r, map[model.SessionID]Sink{2: a, 3: b})
	relayFrames(r, 2, frame(true, 10, 2))
	waitFor(t, "a's second stream", func() bool {
		s := a.all()
		return len(s) == 2 && len(func() []wire.VideoFrame { _, fs := s[1].parse(t); return fs }()) == 1
	})
	if h, _ := a.all()[1].parse(t); h.GOP != 2 {
		t.Fatalf("rewatch header %+v", h)
	}
}

// TestForwarderTemporalFlags: K and T are rebuilt on the viewer's stream.
func TestForwarderTemporalFlags(t *testing.T) {
	r, _ := testRelay(t, 1<<20)
	v := newFakeSink()
	s := Share{ID: 7, Sender: 1, Layers: []Layer{{Config: vp9.Config{Width: 64, Height: 64, TemporalLayers: 3}, Bitrate: 1_000_000}},
		Viewers: []Viewer{{Session: 2, Sink: v}}}
	r.Publish(&Input{MaxBitrate: 1_000_000, MaxFrameBytes: 1 << 20, Shares: []Share{s}})
	fs := []wire.VideoFrame{frame(true, 10, 1)}
	for i, tid := range []uint8{2, 1, 2, 0} {
		f := frame(false, 10, byte(2+i))
		f.Temporal = tid
		fs = append(fs, f)
	}
	relayFrames(r, 1, fs...)
	waitFor(t, "frames", func() bool {
		st := v.all()
		return len(st) == 1 && len(func() []wire.VideoFrame { _, got := st[0].parse(t); return got }()) == 5
	})
	_, got := v.all()[0].parse(t)
	for i, f := range got {
		if f.Keyframe != fs[i].Keyframe || f.Temporal != fs[i].Temporal {
			t.Fatalf("frame %d: K %v T %d, want K %v T %d", i, f.Keyframe, f.Temporal, fs[i].Keyframe, fs[i].Temporal)
		}
	}
}

func TestStrikes(t *testing.T) {
	r := NewRelay(Options{})
	var out []uint32
	r.SetHooks(Hooks{StruckOut: func(id uint32) { out = append(out, id) }})
	s := newShare(r, 5, 1, oneLayer(64, 64), 1_000_000, 128_000, 1<<20)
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

// TestOpenGOPPerLayer: each client layer has its own GOP sequence and its
// own bound of open 0x04 streams; a layer that is not a client layer is
// invalid.
func TestOpenGOPPerLayer(t *testing.T) {
	r := NewRelay(Options{Logger: quietLogger(), Transcode: func(vp9.Config, vp9.Config, int, int, func(wire.VideoFrame)) (Transcoder, error) {
		return nil, errors.New("unused")
	}})
	layers := []Layer{
		{Config: vp9.Config{Width: 640, Height: 360}, Bitrate: 1},
		{Config: vp9.Config{Width: 320, Height: 180}, Bitrate: 1},
		{Config: vp9.Config{Width: 320, Height: 180}, Bitrate: 1, Transcoded: true},
	}
	s := newShare(r, 5, 1, layers, 1_000_000, 0, 1<<20)
	if s.clientLayers != 2 || s.tcIndex != 2 {
		t.Fatalf("client layers %d, transcoded index %d", s.clientLayers, s.tcIndex)
	}
	type res struct{ invalid, refused, closed bool }
	open := func(layer int, gop uint32) res {
		i, rf, c := s.openGOP(layer, gop, &fakeUp{})
		return res{i, rf, c}
	}
	for _, tc := range []struct {
		layer int
		gop   uint32
		want  res
	}{
		{0, 5, res{}},
		{1, 1, res{}},              // its own sequence
		{1, 1, res{invalid: true}}, // not increasing
		{0, 6, res{}},
		{0, 7, res{refused: true}}, // two open on layer 0 already
		{1, 2, res{}},
		{2, 1, res{invalid: true}}, // the transcoded layer is the server's
		{3, 1, res{invalid: true}},
	} {
		if got := open(tc.layer, tc.gop); got != tc.want {
			t.Errorf("layer %d gop %d: %+v, want %+v", tc.layer, tc.gop, got, tc.want)
		}
	}
	// Without a factory a listed transcoded layer is dropped.
	s = newShare(NewRelay(Options{}), 6, 1, layers, 1_000_000, 0, 1<<20)
	if s.tcIndex != -1 || len(s.layers) != 2 {
		t.Fatalf("no factory: tc %d, %d layers", s.tcIndex, len(s.layers))
	}
}

func vector(t testing.TB, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("../vp9/testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// upStream is a 0x04 stream with its bytes behind it.
type upStream struct {
	*bytes.Reader
	code atomic.Uint32
}

func (u *upStream) CancelRead(c transport.StreamErrorCode) { u.code.Store(uint32(c)) }
func (*upStream) SetReadDeadline(time.Time) error          { return nil }

// TestServeUpTemporal: ServeUp checks T against the share's temporal layer
// count and validates against the layer's own size.
func TestServeUpTemporal(t *testing.T) {
	r, _ := testRelay(t, 1<<20)
	v := newFakeSink()
	cfg := vp9.Config{Width: 320, Height: 180, TemporalLayers: 2}
	s := Share{ID: 7, Sender: 1, Layers: []Layer{
		{Config: vp9.Config{Width: 640, Height: 360, TemporalLayers: 2}, Bitrate: 1_000_000},
		{Config: cfg, Bitrate: 300_000},
	}, Viewers: []Viewer{{Session: 2, Sink: v}}}
	r.Publish(&Input{MaxBitrate: 4_000_000, MaxFrameBytes: 1 << 20, Shares: []Share{s}})
	up := func(layer uint8, gop uint32, frames ...wire.VideoFrame) *upStream {
		b := wire.AppendVideoUpHeader(nil, wire.VideoHeader{ShareID: 7, Layer: layer, GOP: gop})
		for _, f := range frames {
			b = wire.AppendVideoFrame(b, f)
		}
		u := &upStream{Reader: bytes.NewReader(b)}
		r.ServeUp(1, KindScreen, u)
		return u
	}
	key := wire.VideoFrame{Keyframe: true, Data: vector(t, "real/s320-00.bin")}
	d1 := wire.VideoFrame{Temporal: 1, TS: 33333, Data: vector(t, "real/s320-01.bin")}
	if u := up(1, 1, key, d1); u.code.Load() != 0 {
		t.Fatalf("valid GOP reset %#x", u.code.Load())
	}
	waitFor(t, "relayed", func() bool {
		st := v.all()
		return len(st) == 1 && len(func() []wire.VideoFrame { _, fs := st[0].parse(t); return fs }()) == 2
	})
	if h, fs := v.all()[0].parse(t); h.Layer != 1 || fs[1].Temporal != 1 {
		t.Fatalf("header %+v, T %d", h, fs[1].Temporal)
	}
	d2 := d1
	d2.Temporal = 2
	if u := up(1, 2, key, d2); u.code.Load() != wire.VideoResetInvalid {
		t.Fatalf("T 2 of 2: reset %#x", u.code.Load())
	}
	// A 320x180 keyframe on the 640x360 layer.
	if u := up(0, 1, key); u.code.Load() != wire.VideoResetInvalid {
		t.Fatalf("wrong size for layer 0: reset %#x", u.code.Load())
	}
	if st := r.Stats(); st.Invalid != 2 {
		t.Fatalf("stats %+v", st)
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
		Shares: []Share{{ID: 7, Sender: 1, Layers: oneLayer(64, 64), Viewers: []Viewer{{Session: 2, Sink: v}}}}})
	if err := r.RouteShareAudio(1, body); !errors.Is(err, ErrAudioOff) {
		t.Fatalf("audio off: %v", err)
	}

	// The bucket: 16 kbit/s holds 1000 bytes over 500 ms.
	r.Publish(&Input{MaxBitrate: 1_000_000, MaxAudioBitrate: 16_000, MaxFrameBytes: 1 << 20,
		Shares: []Share{{ID: 8, Sender: 1, HasAudio: true, Layers: oneLayer(64, 64)}}})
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
	s := newShare(r, 5, 1, oneLayer(64, 64), 1_000_000, 128_000, 1<<20)
	now := time.Now()
	if !s.video.Allow(1<<20+wire.VideoFrameHeaderMax, now) {
		t.Fatal("the largest allowed frame does not fit the bucket")
	}
	if s.video.Allow(1000, now) {
		t.Fatal("bucket not drained")
	}
	s = newShare(r, 6, 1, oneLayer(64, 64), 4_000_000, 128_000, 16<<10)
	if s.video.Allow(600_000, now) {
		t.Fatal("small frames: burst above one second")
	}
}

func TestEstimator(t *testing.T) {
	var e estimator
	const skip, sample = 100 * time.Millisecond, 16 << 10
	t0 := time.Now()
	at := t0
	// writes: n writes of b bytes back to back, d each.
	writes := func(n, b int, d time.Duration) {
		for range n {
			e.write(b, at, at.Add(d), skip, sample)
			at = at.Add(d)
		}
	}
	// Writes separated by waits (the queue went empty) measure nothing,
	// however large: they fit the congestion window.
	for range 50 {
		writes(1, 64<<10, 0)
		e.breakRun()
		at = at.Add(time.Second)
	}
	if e.est != 0 {
		t.Fatalf("separate writes gave %v", e.est)
	}
	// The start of a run (the window filling) does not count either...
	writes(9, 20<<10, time.Millisecond)
	if e.est != 0 {
		t.Fatalf("a run of 9 ms gave %v", e.est)
	}
	// ...the writes once it went skip do: 2 Mbit/s, 2500 bytes per 10 ms.
	writes(10, 2500, 10*time.Millisecond)
	if e.est != 0 {
		t.Fatalf("estimate %v before skip", e.est)
	}
	writes(20, 2500, 10*time.Millisecond)
	if e.est < 1.9e6 || e.est > 2.1e6 {
		t.Fatalf("estimate %v, want ~2e6", e.est)
	}
	if !e.fresh(at, 10*time.Second) || e.fresh(at.Add(10*time.Second), 10*time.Second) {
		t.Fatal("freshness")
	}
	// A sample well above the estimate moves it, but does not make it fresh:
	// the link was not measured at its limit.
	e.at, e.accBytes, e.accTime = t0, 0, 0
	writes(4, 5000, 10*time.Millisecond) // one sample, 4 Mbit/s
	if e.est < 2.9e6 || e.est > 3.1e6 || e.fresh(at, 10*time.Second) {
		t.Fatalf("rising sample: estimate %v, fresh %v", e.est, e.fresh(at, 10*time.Second))
	}
	// One like the estimate does.
	writes(20, 3750, 10*time.Millisecond) // 3 Mbit/s
	if !e.fresh(at, 10*time.Second) {
		t.Fatal("a sample at the estimate did not make it fresh")
	}
	// Several packets taken at once in a counting run: the window had room
	// after all, and the run starts over.
	if !e.counting {
		t.Fatal("not counting in a long run")
	}
	writes(1, 3000, 0)
	writes(5, 2500, 10*time.Millisecond)
	if e.counting {
		t.Fatal("an instant 3000-byte write did not restart the run")
	}
	// A broken run starts over.
	e.breakRun()
	before := e.est
	writes(5, 50<<10, 0)
	if e.est != before {
		t.Fatalf("estimate %v after a new run's first writes", e.est)
	}
}

func TestNeed(t *testing.T) {
	l := &Layer{Config: vp9.Config{TemporalLayers: 3}, Bitrate: 1000}
	if need(l, 0) != 500 || need(l, 1) != 700 || need(l, 2) != 1000 || topTemporal(l) != 2 {
		t.Fatalf("L1T3 needs %v %v %v", need(l, 0), need(l, 1), need(l, 2))
	}
	l.Config.TemporalLayers = 0
	if need(l, 0) != 1000 || topTemporal(l) != 0 {
		t.Fatal("no temporal layers")
	}
	l.Config.TemporalLayers = 3
	if got := fitTemporal(l, 1000, 1.3, false); got != 1 {
		t.Fatalf("fit 1000 with headroom: %d", got)
	}
	if got := fitTemporal(l, 600, 1.3, false); got != -1 {
		t.Fatalf("fit 600 with headroom: %d", got)
	}
	if got := fitTemporal(l, 0, 1.3, false); got != 2 {
		t.Fatalf("unknown estimate: %d", got)
	}
}

// TestFinPaused: a layer whose sharer ends its last stream with FIN and
// opens no next one is inactive after FinPaused, not PausedAfter; a reset
// does not count, and a new stream makes it active again.
func TestFinPaused(t *testing.T) {
	r := NewRelay(Options{Logger: quietLogger()})
	layers := []Layer{
		{Config: vp9.Config{Width: 640, Height: 360}, Bitrate: 1},
		{Config: vp9.Config{Width: 320, Height: 180}, Bitrate: 1},
	}
	s := newShare(r, 5, 1, layers, 1_000_000, 0, 1<<20)
	up0, up1 := &fakeUp{}, &fakeUp{}
	s.openGOP(0, 1, up0)
	s.openGOP(1, 1, up1)
	now := time.Now()
	s.mu.Lock()
	s.lay[0].lastFrame, s.lay[1].lastFrame = now, now
	s.mu.Unlock()
	active := func(at time.Time) uint8 {
		s.mu.Lock()
		defer s.mu.Unlock()
		return s.active(at)
	}
	if a := active(now); a != 0b11 {
		t.Fatalf("both sending: %b", a)
	}
	s.endGOP(up0, 0, 1, 0) // FIN, no next stream
	if a := active(time.Now()); a != 0b11 {
		t.Fatalf("right after the FIN (a GOP boundary, maybe): %b", a)
	}
	if a := active(time.Now().Add(FinPaused)); a != 0b10 {
		t.Fatalf("FinPaused after the FIN: %b, want only layer 1", a)
	}
	s.openGOP(0, 2, &fakeUp{})
	if a := active(time.Now().Add(FinPaused)); a != 0b11 {
		t.Fatalf("a new stream: %b", a)
	}
	// A reset (here the bandwidth cap) is not a pause.
	s.endGOP(up1, 1, 1, wire.VideoResetBandwidth)
	if a := active(time.Now().Add(FinPaused)); a&0b10 == 0 {
		t.Fatalf("reset layer 1 counted as paused: %b", a)
	}
}
