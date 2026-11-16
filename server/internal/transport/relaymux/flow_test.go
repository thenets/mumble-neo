package relaymux

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// The frame fixtures the TypeScript relay (web/src/net/relay.test.ts)
// checks too: both sides encode and decode the same bytes.
func TestFrameFixtures(t *testing.T) {
	raw, err := os.ReadFile("testdata/frames.json")
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		Valid []struct {
			Hex   string
			Frame struct {
				Type      string
				ID        uint64
				Uni       bool
				Code      uint32
				Reason    string
				Token     string
				Increment uint64
				Payload   string
			}
		}
		Invalid []struct{ Hex, Why string }
	}
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatal(err)
	}
	types := map[string]FrameType{}
	for ft := FrameDatagram; ft <= FrameSessionWindow; ft++ {
		types[ft.String()] = ft
	}
	seen := map[FrameType]bool{}
	for _, v := range fx.Valid {
		ft, ok := types[v.Frame.Type]
		if !ok {
			t.Fatalf("unknown type %q", v.Frame.Type)
		}
		seen[ft] = true
		want := Frame{Type: ft, ID: v.Frame.ID, Uni: v.Frame.Uni, Code: v.Frame.Code, Reason: v.Frame.Reason, Increment: v.Frame.Increment}
		if v.Frame.Token != "" {
			tok, _ := hex.DecodeString(v.Frame.Token)
			for _, b := range tok {
				want.Token = want.Token<<8 | uint64(b)
			}
		}
		if ft == FrameDatagram || ft == FrameData {
			want.Payload, _ = hex.DecodeString(v.Frame.Payload)
		}
		b, err := hex.DecodeString(v.Hex)
		if err != nil {
			t.Fatalf("%s: %v", v.Hex, err)
		}
		if got := AppendFrame(nil, want); !bytes.Equal(got, b) {
			t.Errorf("%s encodes as %x, want %s", v.Frame.Type, got, v.Hex)
		}
		got, err := ParseFrame(b)
		if err != nil {
			t.Errorf("%s: %v", v.Hex, err)
			continue
		}
		if got.Payload == nil && want.Payload != nil {
			got.Payload = []byte{}
		}
		if got.Type != want.Type || got.ID != want.ID || got.Uni != want.Uni || got.Code != want.Code ||
			got.Reason != want.Reason || got.Token != want.Token || got.Increment != want.Increment ||
			!bytes.Equal(got.Payload, want.Payload) {
			t.Errorf("%s parses as %+v, want %+v", v.Hex, got, want)
		}
	}
	for ft := FrameDatagram; ft <= FrameSessionWindow; ft++ {
		if !seen[ft] {
			t.Errorf("no fixture for %v", ft)
		}
	}
	for _, v := range fx.Invalid {
		b, err := hex.DecodeString(v.Hex)
		if err != nil {
			t.Fatalf("%s: %v", v.Hex, err)
		}
		if _, err := ParseFrame(b); !errors.Is(err, ErrMalformed) {
			t.Errorf("%s (%s): err %v", v.Hex, v.Why, err)
		}
	}
}

// A stream whose reader does not read stalls its sender at the stream's
// credit instead of killing the session, and resumes as the reader reads:
// more than the old 1 MiB unread cap goes through.
func TestStreamFlowControl(t *testing.T) {
	client, server := pair(t)
	cs, err := client.OpenStream()
	if err != nil {
		t.Fatal(err)
	}
	payload := make([]byte, 3<<20)
	for i := range payload {
		payload[i] = byte(i * 7)
	}
	wrote := make(chan error, 1)
	go func() {
		_, err := cs.Write(payload)
		_ = cs.Close()
		wrote <- err
	}()
	ss, err := server.AcceptStream(tctx(t))
	if err != nil {
		t.Fatal(err)
	}
	// The reader is paused (a blob precheck): the sender fills the
	// stream's credit and stops there.
	awaitBuffered(t, func() (int, int) {
		server.mu.Lock()
		defer server.mu.Unlock()
		return len(ss.s.rbuf), len(ss.s.rbuf)
	}, StreamWindow, StreamWindow)
	client.mu.Lock()
	sent := cs.s.ssent
	client.mu.Unlock()
	if sent != StreamWindow {
		t.Fatalf("sender sent %d bytes without credit for more", sent)
	}
	if client.Err() != nil || server.Err() != nil {
		t.Fatalf("session ended: %v / %v", client.Err(), server.Err())
	}
	got, err := io.ReadAll(ss)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("read %d bytes, want %d", len(got), len(payload))
	}
	if err := <-wrote; err != nil {
		t.Fatal(err)
	}
}

// awaitBuffered waits until a paused receiver has buffered at least min
// bytes, failing as soon as it holds more than max (buffered or received),
// then watches a little longer for an overshoot. It polls instead of
// sleeping a fixed time: on a slow runner (CI, -race, a loaded machine) the
// senders take far longer than on a laptop to fill the credit, and a fixed
// sleep failed there with "credit not used" while the credit was only
// still being used.
func awaitBuffered(t *testing.T, sample func() (buffered, received int), min, max int) {
	t.Helper()
	check := func() int {
		b, r := sample()
		if b > max || r > max {
			t.Fatalf("%d bytes buffered (%d received), over the credit %d", b, r, max)
		}
		return b
	}
	deadline := time.Now().Add(10 * time.Second)
	for check() < min {
		if time.Now().After(deadline) {
			t.Fatalf("only %d bytes buffered after 10s: credit not used (want %d)", check(), min)
		}
		time.Sleep(5 * time.Millisecond)
	}
	settle := time.Now().Add(100 * time.Millisecond)
	for time.Now().Before(settle) {
		check()
		time.Sleep(5 * time.Millisecond)
	}
}

// Many paused streams cannot make the receiver buffer more than the
// session's credit in all; the session survives, and every stream
// completes once read.
func TestSessionFlowControl(t *testing.T) {
	client, server := pair(t)
	const streams, each = 24, 512 << 10 // 12 MiB offered
	for i := 0; i < streams; i++ {
		s, err := client.OpenUniStream()
		if err != nil {
			t.Fatal(err)
		}
		go func(i int) {
			_, _ = s.Write(bytes.Repeat([]byte{byte(i)}, each))
			_ = s.Close()
		}(i)
	}
	awaitBuffered(t, func() (int, int) {
		server.mu.Lock()
		defer server.mu.Unlock()
		buffered := 0
		for _, s := range server.streams {
			buffered += len(s.rbuf)
		}
		return buffered, int(server.recvd)
	}, SessionWindow-StreamWindow, SessionWindow)
	var wg sync.WaitGroup
	errs := make(chan error, streams)
	for i := 0; i < streams; i++ {
		rs, err := server.AcceptUniStream(tctx(t))
		if err != nil {
			t.Fatal(err)
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			b, err := io.ReadAll(rs)
			if err == nil && len(b) != each {
				err = errors.New("short stream")
			}
			if err != nil {
				errs <- err
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	if client.Err() != nil || server.Err() != nil {
		t.Fatalf("session ended: %v / %v", client.Err(), server.Err())
	}
}

// The receiver grants credit as its reader consumes: a WINDOW once half a
// stream's window was read, a SESSION_WINDOW once half the session's; the
// sender sends exactly what it was granted.
func TestWindowGrants(t *testing.T) {
	m, r := serverWithRaw(t, Config{KeepAlive: -1})
	// Receiving.
	r.send(Frame{Type: FrameOpen, ID: 0, Uni: true})
	for i := 0; i < StreamWindow/MaxData; i++ {
		r.send(Frame{Type: FrameData, ID: 0, Payload: make([]byte, MaxData)})
	}
	rs, err := m.AcceptUniStream(tctx(t))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.ReadFull(rs, make([]byte, StreamWindow/2-1)); err != nil {
		t.Fatal(err)
	}
	r.send(Frame{Type: FramePing, Token: 1})
	if f := r.next(); f.Type != FramePong {
		t.Fatalf("before half the window was read: %+v", f)
	}
	if _, err := io.ReadFull(rs, make([]byte, 1)); err != nil {
		t.Fatal(err)
	}
	if f := r.next(); f.Type != FrameWindow || f.ID != 0 || f.Increment != StreamWindow/2 {
		t.Fatalf("got %+v, want WINDOW 0 +%d", f, StreamWindow/2)
	}
	// Half the session window consumed across streams (read or discarded).
	rs.CancelRead(0) // discards the rest of stream 0's buffer
	if f := r.next(); f.Type != FrameStop {
		t.Fatalf("got %+v, want STOP", f)
	}
	total := StreamWindow
	for id := uint64(2); total < SessionWindow/2; id += 2 {
		r.send(Frame{Type: FrameOpen, ID: id, Uni: true})
		for i := 0; i < StreamWindow/MaxData; i++ {
			r.send(Frame{Type: FrameData, ID: id, Payload: make([]byte, MaxData)})
		}
		r.send(Frame{Type: FrameFin, ID: id})
		total += StreamWindow
		rs, err := m.AcceptUniStream(tctx(t))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.Copy(io.Discard, rs); err != nil {
			t.Fatal(err)
		}
	}
	for {
		f := r.next()
		if f.Type == FrameWindow {
			continue // grants for the streams above
		}
		if f.Type != FrameSessionWindow || f.Increment != SessionWindow/2 {
			t.Fatalf("got %+v, want SESSION_WINDOW +%d", f, SessionWindow/2)
		}
		break
	}

	// Sending: no more than the credit.
	ss, err := m.OpenUniStream()
	if err != nil {
		t.Fatal(err)
	}
	go func() { _, _ = ss.Write(make([]byte, 2*StreamWindow)) }()
	if f := r.next(); f.Type != FrameOpen {
		t.Fatalf("got %+v", f)
	}
	got := 0
	for got < StreamWindow {
		f := r.next()
		if f.Type != FrameData {
			t.Fatalf("got %+v", f)
		}
		got += len(f.Payload)
	}
	if got != StreamWindow {
		t.Fatalf("sent %d bytes on %d credit", got, StreamWindow)
	}
	r.send(Frame{Type: FramePing, Token: 2})
	if f := r.next(); f.Type != FramePong {
		t.Fatalf("sent %+v without credit", f)
	}
	r.send(Frame{Type: FrameWindow, ID: ss.ID(), Increment: 1000})
	if f := r.next(); f.Type != FrameData || len(f.Payload) != 1000 {
		t.Fatalf("got %+v, want 1000 bytes of DATA", f)
	}
	if m.Err() != nil {
		t.Fatal(m.Err())
	}
}

// A sender blocked on session credit resumes on SESSION_WINDOW.
func TestSessionCreditResumes(t *testing.T) {
	m, r := serverWithRaw(t, Config{KeepAlive: -1})
	n := SessionWindow/StreamWindow + 1
	for i := 0; i < n; i++ {
		s, err := m.OpenUniStream()
		if err != nil {
			t.Fatal(err)
		}
		go func() { _, _ = s.Write(make([]byte, StreamWindow)); _ = s.Close() }()
	}
	got := 0
	for got < SessionWindow {
		if f := r.next(); f.Type == FrameData {
			got += len(f.Payload)
		}
	}
	r.send(Frame{Type: FramePing, Token: 3})
	for {
		f := r.next()
		if f.Type == FramePong {
			break
		}
		if f.Type == FrameData {
			t.Fatalf("DATA past the session credit: %+v", f.ID)
		}
	}
	r.send(Frame{Type: FrameSessionWindow, Increment: StreamWindow})
	for got < SessionWindow+StreamWindow {
		if f := r.next(); f.Type == FrameData {
			got += len(f.Payload)
		}
	}
	if m.Err() != nil {
		t.Fatal(m.Err())
	}
}

// A PING flood from a peer that does not read does not queue a PONG per
// PING: only the latest is owed.
func TestPongCoalesced(t *testing.T) {
	a, c := newPipe()
	bc := &blockConn{pipeConn: c, release: make(chan struct{})}
	m := New(bc, Config{Role: Server, KeepAlive: -1})
	t.Cleanup(func() { _ = m.CloseWithError(0, "") })
	r := raw{t, a}
	if _, err := m.OpenUniStream(); err != nil { // the writer blocks on the OPEN
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond)
	const pings = 1000
	for i := 1; i <= pings; i++ {
		r.send(Frame{Type: FramePing, Token: uint64(i)})
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		m.mu.Lock()
		q, p := len(m.ctrlQ), m.pong
		m.mu.Unlock()
		if q > 1 {
			t.Fatalf("%d control frames queued for %d PINGs", q, pings)
		}
		if p != nil && *p == pings {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("PINGs not handled")
		}
		time.Sleep(5 * time.Millisecond)
	}
	close(bc.release)
	if f := r.next(); f.Type != FrameOpen {
		t.Fatalf("got %+v", f)
	}
	if f := r.next(); f.Type != FramePong || f.Token != pings {
		t.Fatalf("got %+v, want PONG %d", f, pings)
	}
}

// stuckConn's writes never complete: the peer stopped reading and its TCP
// window is shut.
type stuckConn struct{ *pipeConn }

func (s stuckConn) Write(ctx context.Context, _ websocket.MessageType, _ []byte) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-s.done:
		return errors.New("closed")
	}
}

// A peer that never reads is dropped after WriteTimeout, instead of
// holding the session (and everything queued for it) forever.
func TestWriteTimeoutDropsPeer(t *testing.T) {
	_, c := newPipe()
	m := New(stuckConn{c}, Config{Role: Server, KeepAlive: -1, WriteTimeout: 100 * time.Millisecond})
	t.Cleanup(func() { _ = m.CloseWithError(0, "") })
	start := time.Now()
	if _, err := m.OpenUniStream(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-m.Context().Done():
	case <-time.After(3 * time.Second):
		t.Fatal("session still open with a peer that does not read")
	}
	if !errors.Is(m.Err(), ErrConnectionLost) {
		t.Fatalf("end error %v", m.Err())
	}
	if d := time.Since(start); d < 90*time.Millisecond {
		t.Fatalf("dropped after %v", d)
	}
}

// What the peer opened or sent before the session ended is still handed
// out after it ended, never lost to a race with the end.
func TestQueuedSurvivesEnd(t *testing.T) {
	for i := 0; i < 50; i++ {
		m, r := serverWithRaw(t, Config{KeepAlive: -1})
		r.send(Frame{Type: FrameOpen, ID: 0, Uni: true})
		r.send(Frame{Type: FrameData, ID: 0, Payload: []byte("last words")})
		r.send(Frame{Type: FrameOpen, ID: 2})
		r.send(Frame{Type: FrameDatagram, Payload: []byte("dgram")})
		r.send(Frame{Type: FrameClose, Code: 7, Reason: "bye"})
		<-m.Context().Done()
		us, err := m.AcceptUniStream(context.Background())
		if err != nil {
			t.Fatalf("run %d: AcceptUniStream after the end: %v", i, err)
		}
		if b, _ := io.ReadAll(us); string(b) != "last words" {
			t.Fatalf("run %d: read %q", i, b)
		}
		if _, err := m.AcceptStream(context.Background()); err != nil {
			t.Fatalf("run %d: AcceptStream after the end: %v", i, err)
		}
		if b, err := m.ReceiveDatagram(context.Background()); err != nil || string(b) != "dgram" {
			t.Fatalf("run %d: ReceiveDatagram after the end: %q %v", i, b, err)
		}
		if _, err := m.AcceptUniStream(context.Background()); err == nil || !strings.Contains(err.Error(), "bye") {
			t.Fatalf("run %d: second accept: %v", i, err)
		}
	}
}
