package relaymux

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/quic-go/quic-go"
	"github.com/quic-go/webtransport-go"

	"github.com/thenets/mumble-neo/server/internal/wire"
)

// pipeConn is one end of an in-memory message pipe standing in for a
// WebSocket. Closing either end ends both, after already written messages
// are read.
type pipeConn struct {
	in   chan pipeMsg
	out  chan pipeMsg
	done chan struct{}
	once *sync.Once
}

type pipeMsg struct {
	typ websocket.MessageType
	b   []byte
}

func newPipe() (*pipeConn, *pipeConn) {
	a, b := make(chan pipeMsg, 1024), make(chan pipeMsg, 1024)
	done, once := make(chan struct{}), &sync.Once{}
	return &pipeConn{in: a, out: b, done: done, once: once}, &pipeConn{in: b, out: a, done: done, once: once}
}

func (p *pipeConn) Read(ctx context.Context) (websocket.MessageType, []byte, error) {
	select {
	case m := <-p.in:
		return m.typ, m.b, nil
	default:
	}
	select {
	case m := <-p.in:
		return m.typ, m.b, nil
	case <-p.done:
		select {
		case m := <-p.in:
			return m.typ, m.b, nil
		default:
		}
		return 0, nil, net.ErrClosed
	case <-ctx.Done():
		return 0, nil, ctx.Err()
	}
}

func (p *pipeConn) Write(ctx context.Context, typ websocket.MessageType, b []byte) error {
	select {
	case <-p.done:
		return net.ErrClosed
	default:
	}
	select {
	case p.out <- pipeMsg{typ, append([]byte(nil), b...)}:
		return nil
	case <-p.done:
		return net.ErrClosed
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (p *pipeConn) Close(websocket.StatusCode, string) error { return p.CloseNow() }
func (p *pipeConn) CloseNow() error                          { p.once.Do(func() { close(p.done) }); return nil }

// raw is a test peer that speaks frames by hand.
type raw struct {
	t *testing.T
	c *pipeConn
}

func (r raw) send(f Frame) {
	r.t.Helper()
	if err := r.c.Write(context.Background(), websocket.MessageBinary, AppendFrame(nil, f)); err != nil {
		r.t.Fatal(err)
	}
}

// next returns the next frame that is not a PING (those are answered).
func (r raw) next() Frame {
	r.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for {
		_, b, err := r.c.Read(ctx)
		if err != nil {
			r.t.Fatalf("raw read: %v", err)
		}
		f, err := ParseFrame(b)
		if err != nil {
			r.t.Fatalf("raw parse: %v", err)
		}
		if f.Type == FramePing {
			r.send(Frame{Type: FramePong, Token: f.Token})
			continue
		}
		return f
	}
}

// expectClose reads until a CLOSE and checks its code.
func (r raw) expectClose(code wire.CloseCode) Frame {
	r.t.Helper()
	for {
		f := r.next()
		if f.Type == FrameClose {
			if f.Code != uint32(code) {
				r.t.Fatalf("CLOSE %d %q, want %d", f.Code, f.Reason, code)
			}
			return f
		}
	}
}

func pair(t *testing.T, cfg ...Config) (client, server *Mux) {
	t.Helper()
	a, b := newPipe()
	var cc, sc Config
	if len(cfg) > 0 {
		cc, sc = cfg[0], cfg[0]
	}
	cc.Role, sc.Role = Client, Server
	client, server = New(a, cc), New(b, sc)
	t.Cleanup(func() {
		_ = client.CloseWithError(0, "")
		_ = server.CloseWithError(0, "")
	})
	return client, server
}

func serverWithRaw(t *testing.T, cfg Config) (*Mux, raw) {
	t.Helper()
	a, b := newPipe()
	cfg.Role = Server
	m := New(b, cfg)
	t.Cleanup(func() { _ = m.CloseWithError(0, "") })
	return m, raw{t, a}
}

func tctx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	t.Cleanup(cancel)
	return ctx
}

func TestFrameRoundTrip(t *testing.T) {
	for _, f := range []Frame{
		{Type: FrameDatagram, Payload: []byte{1, 2, 3}},
		{Type: FrameDatagram, Payload: []byte{}},
		{Type: FrameOpen, ID: 0},
		{Type: FrameOpen, ID: 1 << 40, Uni: true},
		{Type: FrameData, ID: 7, Payload: bytes.Repeat([]byte{9}, MaxData)},
		{Type: FrameFin, ID: 300},
		{Type: FrameReset, ID: 4, Code: 0xffffffff},
		{Type: FrameStop, ID: 5, Code: 3},
		{Type: FrameClose, Code: 205, Reason: "server shutting down"},
		{Type: FrameClose, Code: 0, Reason: ""},
		{Type: FramePing, Token: 0x0102030405060708},
		{Type: FramePong, Token: 42},
		{Type: FrameWindow, ID: 9, Increment: StreamWindow},
		{Type: FrameSessionWindow, Increment: MaxCredit},
	} {
		b := AppendFrame(nil, f)
		g, err := ParseFrame(b)
		if err != nil {
			t.Fatalf("%v: %v", f.Type, err)
		}
		if g.Type != f.Type || g.ID != f.ID || g.Uni != f.Uni || g.Code != f.Code || g.Reason != f.Reason ||
			g.Token != f.Token || g.Increment != f.Increment || !bytes.Equal(g.Payload, f.Payload) {
			t.Fatalf("round trip %+v -> %+v", f, g)
		}
	}
	// The wire bytes are the documented ones.
	if got := AppendFrame(nil, Frame{Type: FrameReset, ID: 300, Code: 4}); !bytes.Equal(got, []byte{0x04, 0xac, 0x02, 0x04}) {
		t.Fatalf("RESET encoding % x", got)
	}
	if got := AppendFrame(nil, Frame{Type: FramePing, Token: 1}); !bytes.Equal(got, []byte{0x07, 0, 0, 0, 0, 0, 0, 0, 1}) {
		t.Fatalf("PING encoding % x", got)
	}
	// Long reasons are cut at a rune boundary.
	long := AppendFrame(nil, Frame{Type: FrameClose, Code: 1, Reason: string(bytes.Repeat([]byte("é"), 600))})
	if f, err := ParseFrame(long); err != nil || len(f.Reason) != 1024 {
		t.Fatalf("long reason: %d bytes, %v", len(f.Reason), err)
	}
}

func TestParseFrameRejects(t *testing.T) {
	for name, b := range map[string][]byte{
		"empty":            {},
		"unknown type":     {0x0b},
		"window zero":      {0x09, 0x02, 0x00},
		"session window 0": {0x0a, 0x00},
		"open no id":       {0x01},
		"open no dir":      {0x01, 0x00},
		"open bad dir":     {0x01, 0x00, 0x02},
		"open trailing":    {0x01, 0x00, 0x01, 0x00},
		"data empty":       {0x02, 0x00},
		"data bad varint":  {0x02, 0x80},
		"fin trailing":     {0x03, 0x00, 0x00},
		"reset no code":    {0x04, 0x00},
		"stop code > u32":  append([]byte{0x05, 0x00}, 0x80, 0x80, 0x80, 0x80, 0x10),
		"close bad utf8":   {0x06, 0x00, 0xff},
		"ping short":       {0x07, 1, 2, 3},
		"pong long":        {0x08, 0, 0, 0, 0, 0, 0, 0, 0, 0},
		"id over 2^53":     append([]byte{0x03}, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10),
		"data over 64 KiB": append([]byte{0x02, 0x00}, make([]byte, MaxData+1)...),
		"message too long": append([]byte{0x00}, make([]byte, MaxMessage)...),
	} {
		if _, err := ParseFrame(b); !errors.Is(err, ErrMalformed) {
			t.Errorf("%s: err %v", name, err)
		}
	}
}

// FuzzParseFrame: the parser never panics, and what it accepts re-encodes
// to a frame it parses the same way.
func FuzzParseFrame(f *testing.F) {
	for _, s := range [][]byte{{0x00, 1}, {0x01, 0, 0}, {0x02, 2, 'x'}, {0x03, 4}, {0x04, 1, 2},
		{0x05, 3, 4}, {0x06, 1, 'h', 'i'}, {0x07, 0, 0, 0, 0, 0, 0, 0, 1}, {0x02, 0x80, 0x01, 1},
		{0x09, 1, 0x80, 0x80, 0x10}, {0x0a, 0x80, 0x80, 0x80, 0x02}} {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		fr, err := ParseFrame(b)
		if err != nil {
			return
		}
		g, err := ParseFrame(AppendFrame(nil, fr))
		if err != nil {
			t.Fatalf("re-encoded %+v does not parse: %v", fr, err)
		}
		if g.Type != fr.Type || g.ID != fr.ID || g.Uni != fr.Uni || g.Code != fr.Code ||
			g.Reason != fr.Reason || g.Token != fr.Token || g.Increment != fr.Increment || !bytes.Equal(g.Payload, fr.Payload) {
			t.Fatalf("%+v re-parsed as %+v", fr, g)
		}
	})
}

// FuzzMux feeds arbitrary messages (split on a separator) to a server Mux:
// it must neither panic nor hang, whatever the peer sends.
func FuzzMux(f *testing.F) {
	f.Add([]byte{0x01, 0x00, 0x00, 0xff, 0x02, 0x00, 0x00, 'h', 'i', 0xff, 0x03, 0x00})
	f.Add([]byte{0x01, 0x02, 0x01, 0xff, 0x02, 0x02, 0x04, 0xff, 0x05, 0x02, 0x01, 0xff, 0x04, 0x02, 0x09})
	f.Add([]byte{0x00, 0x01, 0x02, 0xff, 0x07, 0, 0, 0, 0, 0, 0, 0, 7, 0xff, 0x06, 0x01, 'x'})
	f.Add([]byte{0x01, 0x01, 0x01, 0xff, 0x02, 0x08, 0x01})
	f.Add([]byte{0x01, 0x00, 0x00, 0xff, 0x09, 0x00, 0x80, 0x01, 0xff, 0x0a, 0x80, 0x01, 0xff, 0x02, 0x00, 'x'})
	f.Fuzz(func(t *testing.T, b []byte) {
		a, c := newPipe()
		m := New(c, Config{Role: Server, KeepAlive: -1})
		go func() { // drain what the mux writes, and accept and read everything
			for {
				if _, _, err := a.Read(context.Background()); err != nil {
					return
				}
			}
		}()
		go func() {
			for {
				s, err := m.AcceptStream(context.Background())
				if err != nil {
					return
				}
				go func() { _, _ = io.Copy(s, s); _ = s.Close() }()
			}
		}()
		go func() {
			for {
				s, err := m.AcceptUniStream(context.Background())
				if err != nil {
					return
				}
				go func() { _, _ = io.Copy(io.Discard, s) }()
			}
		}()
		for _, msg := range bytes.Split(b, []byte{0xff}) {
			if err := a.Write(context.Background(), websocket.MessageBinary, msg); err != nil {
				break
			}
		}
		_ = m.CloseWithError(0, "")
		select {
		case <-m.writerDone:
		case <-time.After(5 * time.Second):
			t.Fatal("writer did not finish")
		}
	})
}

func TestBidiEcho(t *testing.T) {
	client, server := pair(t)
	cs, err := client.OpenStream()
	if err != nil {
		t.Fatal(err)
	}
	payload := bytes.Repeat([]byte("relay!"), 100_000) // 600 KB: many chunks, Write blocks on the buffer
	go func() {
		_, _ = cs.Write(payload)
		_ = cs.Close()
	}()
	ss, err := server.AcceptStream(tctx(t))
	if err != nil {
		t.Fatal(err)
	}
	if ss.ID() != 0 {
		t.Fatalf("first client stream id %d", ss.ID())
	}
	go func() { _, _ = io.Copy(ss, ss); _ = ss.Close() }()
	got, err := io.ReadAll(cs)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("echoed %d bytes, want %d", len(got), len(payload))
	}
	// Both sides finished: the stream is forgotten on both ends.
	deadline := time.Now().Add(2 * time.Second)
	for {
		client.mu.Lock()
		cn := len(client.streams)
		client.mu.Unlock()
		server.mu.Lock()
		sn, live := len(server.streams), server.peerBidi
		server.mu.Unlock()
		if cn == 0 && sn == 0 && live == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("streams left: client %d, server %d (peer bidi %d)", cn, sn, live)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestUniStreamsAndIDs(t *testing.T) {
	client, server := pair(t)
	for i := 0; i < 3; i++ {
		ss, err := server.OpenUniStream()
		if err != nil {
			t.Fatal(err)
		}
		if want := uint64(2*i + 1); ss.ID() != want {
			t.Fatalf("server uni id %d, want %d", ss.ID(), want)
		}
		if _, err := ss.Write([]byte{0x13, byte(i)}); err != nil {
			t.Fatal(err)
		}
		_ = ss.Close()
		cr, err := client.AcceptUniStream(tctx(t))
		if err != nil {
			t.Fatal(err)
		}
		b, err := io.ReadAll(cr)
		if err != nil || !bytes.Equal(b, []byte{0x13, byte(i)}) {
			t.Fatalf("uni %d: %v %v", i, b, err)
		}
	}
	if _, err := server.OpenStream(); !errors.Is(err, ErrBidiNotAllowed) {
		t.Fatalf("server OpenStream: %v", err)
	}
	cu, _ := client.OpenUniStream()
	cb, _ := client.OpenStream()
	if cu.ID() != 0 || cb.ID() != 2 {
		t.Fatalf("client ids %d %d", cu.ID(), cb.ID())
	}
}

func TestDatagrams(t *testing.T) {
	client, server := pair(t)
	if err := client.SendDatagram(bytes.Repeat([]byte{1}, MaxDatagramSize)); err != nil {
		t.Fatal(err)
	}
	if err := client.SendDatagram(make([]byte, MaxDatagramSize+1)); !errors.Is(err, ErrDatagramTooLarge) {
		t.Fatalf("oversize: %v", err)
	}
	b, err := server.ReceiveDatagram(tctx(t))
	if err != nil || len(b) != MaxDatagramSize {
		t.Fatalf("server got %d bytes, %v", len(b), err)
	}
	if err := server.SendDatagram([]byte("down")); err != nil {
		t.Fatal(err)
	}
	if b, err := client.ReceiveDatagram(tctx(t)); err != nil || string(b) != "down" {
		t.Fatalf("client got %q, %v", b, err)
	}
}

// An inbound datagram over the relay's limit is dropped (a conforming
// peer never sends one), and the session goes on.
func TestOversizeDatagramDropped(t *testing.T) {
	m, r := serverWithRaw(t, Config{KeepAlive: -1})
	r.send(Frame{Type: FrameDatagram, Payload: make([]byte, MaxDatagramSize+1)})
	r.send(Frame{Type: FrameDatagram, Payload: []byte("ok")})
	if b, err := m.ReceiveDatagram(tctx(t)); err != nil || string(b) != "ok" {
		t.Fatalf("got %d bytes %q, %v", len(b), b, err)
	}
	if m.Err() != nil {
		t.Fatal(m.Err())
	}
}

// Unread inbound datagrams beyond the queue drop the oldest.
func TestInboundDatagramsDropOldest(t *testing.T) {
	m, r := serverWithRaw(t, Config{KeepAlive: -1})
	for i := 0; i < datagramQueue+5; i++ {
		r.send(Frame{Type: FrameDatagram, Payload: []byte{byte(i)}})
	}
	r.send(Frame{Type: FramePing, Token: 1})
	if f := r.next(); f.Type != FramePong { // everything before it was handled
		t.Fatalf("got %v", f.Type)
	}
	for i := 5; i < datagramQueue+5; i++ {
		b, err := m.ReceiveDatagram(tctx(t))
		if err != nil || b[0] != byte(i) {
			t.Fatalf("datagram %v, %v; want %d", b, err, i)
		}
	}
}

// blockConn's writes block until release is closed, so the outbound queue
// backs up.
type blockConn struct {
	*pipeConn
	release chan struct{}
}

func (b *blockConn) Write(ctx context.Context, typ websocket.MessageType, p []byte) error {
	select {
	case <-b.release:
	case <-b.done:
		return net.ErrClosed
	}
	return b.pipeConn.Write(ctx, typ, p)
}

// Datagrams are dropped, never queued without bound, when the connection
// is backed up: the oldest go, so what is sent is the freshest. Once it
// drains, they overtake queued stream data.
func TestDatagramDropAndPriority(t *testing.T) {
	a, c := newPipe()
	bc := &blockConn{pipeConn: c, release: make(chan struct{})}
	m := New(bc, Config{Role: Server, KeepAlive: -1})
	t.Cleanup(func() { _ = m.CloseWithError(0, "") })
	r := raw{t, a}

	s, err := m.OpenUniStream() // the writer takes the OPEN and blocks on it
	if err != nil {
		t.Fatal(err)
	}
	go func() { _, _ = s.Write(make([]byte, 200<<10)) }()
	time.Sleep(50 * time.Millisecond)
	for i := 0; i < datagramQueue+10; i++ {
		if err := m.SendDatagram([]byte{byte(i)}); err != nil {
			t.Fatalf("datagram %d: %v", i, err)
		}
	}
	close(bc.release)
	if f := r.next(); f.Type != FrameOpen {
		t.Fatalf("first frame %v", f.Type)
	}
	for i := 10; i < datagramQueue+10; i++ {
		if f := r.next(); f.Type != FrameDatagram || f.Payload[0] != byte(i) {
			t.Fatalf("got %v %v, want datagram %d", f.Type, f.Payload, i)
		}
	}
	if f := r.next(); f.Type != FrameData {
		t.Fatalf("after the datagrams: %v", f.Type)
	}
}

// A datagram that waited longer than datagramMaxAge is dropped, not sent
// late.
func TestDatagramMaxAge(t *testing.T) {
	a, c := newPipe()
	bc := &blockConn{pipeConn: c, release: make(chan struct{})}
	m := New(bc, Config{Role: Server, KeepAlive: -1})
	t.Cleanup(func() { _ = m.CloseWithError(0, "") })
	r := raw{t, a}
	if _, err := m.OpenUniStream(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond)
	_ = m.SendDatagram([]byte("stale"))
	time.Sleep(datagramMaxAge + 50*time.Millisecond)
	_ = m.SendDatagram([]byte("fresh"))
	close(bc.release)
	if f := r.next(); f.Type != FrameOpen {
		t.Fatalf("first frame %v", f.Type)
	}
	if f := r.next(); f.Type != FrameDatagram || string(f.Payload) != "fresh" {
		t.Fatalf("got %v %q, want the fresh datagram", f.Type, f.Payload)
	}
	_ = m.SendDatagram([]byte("next"))
	if f := r.next(); f.Type != FrameDatagram || string(f.Payload) != "next" {
		t.Fatalf("got %v %q", f.Type, f.Payload)
	}
}

func TestCloseWithErrorFlushesAndReports(t *testing.T) {
	client, server := pair(t)
	ss, _ := server.OpenUniStream()
	if _, err := ss.Write([]byte("last words")); err != nil {
		t.Fatal(err)
	}
	_ = server.CloseWithError(205, "server shutting down")

	cr, err := client.AcceptUniStream(tctx(t))
	if err != nil {
		t.Fatal(err)
	}
	b := make([]byte, 64)
	n, _ := io.ReadFull(cr, b[:len("last words")])
	if string(b[:n]) != "last words" {
		t.Fatalf("read %q before the close", b[:n])
	}
	select {
	case <-client.Context().Done():
	case <-time.After(5 * time.Second):
		t.Fatal("client session still open")
	}
	var se *webtransport.SessionError
	if err := client.Err(); !errors.As(err, &se) || !se.Remote || se.ErrorCode != 205 || se.Message != "server shutting down" {
		t.Fatalf("client end error %#v", err)
	}
	if err := context.Cause(client.Context()); !errors.As(err, &se) {
		t.Fatalf("context cause %v", err)
	}
	if err := server.Err(); !errors.As(err, &se) || se.Remote || se.ErrorCode != 205 {
		t.Fatalf("server end error %#v", err)
	}
	if _, err := client.OpenStream(); !errors.As(err, &se) {
		t.Fatalf("open after close: %v", err)
	}
	if _, err := client.AcceptStream(tctx(t)); !errors.As(err, &se) {
		t.Fatalf("accept after close: %v", err)
	}
}

func TestConnectionLost(t *testing.T) {
	a, b := newPipe()
	m := New(b, Config{Role: Server})
	_ = a.CloseNow()
	select {
	case <-m.Context().Done():
	case <-time.After(5 * time.Second):
		t.Fatal("session survived its connection")
	}
	var se *webtransport.SessionError
	if err := m.Err(); !errors.Is(err, ErrConnectionLost) || errors.As(err, &se) {
		t.Fatalf("end error %v", err)
	}
}

func TestIdleTimeout(t *testing.T) {
	m, r := serverWithRaw(t, Config{IdleTimeout: 300 * time.Millisecond, KeepAlive: 100 * time.Millisecond})
	start := time.Now()
	// The peer answers nothing; PINGs go out meanwhile.
	pings := 0
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for {
		_, b, err := r.c.Read(ctx)
		if err != nil {
			break
		}
		if f, _ := ParseFrame(b); f.Type == FramePing {
			pings++
		}
	}
	var it *quic.IdleTimeoutError
	if err := m.Err(); !errors.As(err, &it) {
		t.Fatalf("end error %v", err)
	}
	if d := time.Since(start); d < 300*time.Millisecond || d > 2*time.Second {
		t.Fatalf("timed out after %v", d)
	}
	if pings < 2 {
		t.Fatalf("%d pings before the timeout", pings)
	}
}

// Traffic of any kind keeps the session alive, and PONGs give an RTT.
func TestKeepAliveAndRTT(t *testing.T) {
	client, server := pair(t, Config{IdleTimeout: 300 * time.Millisecond, KeepAlive: 50 * time.Millisecond})
	time.Sleep(time.Second)
	if client.Err() != nil || server.Err() != nil {
		t.Fatalf("idle pair ended: %v / %v", client.Err(), server.Err())
	}
	if server.RTT() <= 0 || client.RTT() <= 0 {
		t.Fatalf("rtt %v / %v", server.RTT(), client.RTT())
	}
}

func TestResetAndStop(t *testing.T) {
	client, server := pair(t)
	cs, _ := client.OpenStream()
	_, _ = cs.Write([]byte{0x01})
	ss, err := server.AcceptStream(tctx(t))
	if err != nil {
		t.Fatal(err)
	}
	b := make([]byte, 1)
	if _, err := io.ReadFull(ss, b); err != nil {
		t.Fatal(err)
	}
	// The client resets its write side: the server's read fails with the code.
	cs.CancelWrite(7)
	var se *webtransport.StreamError
	if _, err := ss.Read(b); !errors.As(err, &se) || se.ErrorCode != 7 || !se.Remote {
		t.Fatalf("read after reset: %v", err)
	}
	// The server stops reading the client's... and the client stops
	// reading the server's side: the server's writes fail with the code.
	cs.CancelRead(9)
	deadline := time.Now().Add(2 * time.Second)
	for {
		_, err := ss.Write([]byte("x"))
		if errors.As(err, &se) {
			if se.ErrorCode != 9 || !se.Remote {
				t.Fatalf("write after stop: %#v", se)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("writes still succeed after STOP")
		}
		time.Sleep(10 * time.Millisecond)
	}
	// Local cancels report local errors.
	cs.CancelWrite(1) // already reset: no-op
	if _, err := cs.Write([]byte("x")); !errors.As(err, &se) || se.Remote || se.ErrorCode != 7 {
		t.Fatalf("local write after reset: %v", err)
	}
	if _, err := cs.Read(b); !errors.As(err, &se) || se.Remote || se.ErrorCode != 9 {
		t.Fatalf("local read after stop: %v", err)
	}
}

func TestDeadlines(t *testing.T) {
	client, server := pair(t)
	cs, _ := client.OpenStream()
	_, _ = cs.Write([]byte{0})
	ss, err := server.AcceptStream(tctx(t))
	if err != nil {
		t.Fatal(err)
	}
	_ = ss.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
	b := make([]byte, 8)
	_, _ = ss.Read(b)
	if _, err := ss.Read(b); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("read past deadline: %v", err)
	}
	// Clearing the deadline lets a read wait again.
	_ = ss.SetReadDeadline(time.Time{})
	go func() { time.Sleep(50 * time.Millisecond); _, _ = cs.Write([]byte("hi")) }()
	if n, err := ss.Read(b); err != nil || string(b[:n]) != "hi" {
		t.Fatalf("read after clearing: %q %v", b[:n], err)
	}
}

// A write that cannot be buffered (the connection is backed up) times out.
func TestWriteDeadline(t *testing.T) {
	_, c := newPipe()
	bc := &blockConn{pipeConn: c, release: make(chan struct{})}
	m := New(bc, Config{Role: Server, KeepAlive: -1})
	t.Cleanup(func() { _ = m.CloseWithError(0, "") })
	s, err := m.OpenUniStream()
	if err != nil {
		t.Fatal(err)
	}
	_ = s.SetWriteDeadline(time.Now().Add(100 * time.Millisecond))
	start := time.Now()
	n, err := s.Write(make([]byte, sendBuffer+1))
	if !errors.Is(err, os.ErrDeadlineExceeded) || n != sendBuffer {
		t.Fatalf("write past deadline: %d bytes, %v", n, err)
	}
	if d := time.Since(start); d < 90*time.Millisecond {
		t.Fatalf("timed out after %v", d)
	}
}

func TestProtocolErrors(t *testing.T) {
	for name, frames := range map[string][]Frame{
		"wrong parity":         {{Type: FrameOpen, ID: 1}},
		"id gap":               {{Type: FrameOpen, ID: 0}, {Type: FrameOpen, ID: 4}},
		"first id not 0":       {{Type: FrameOpen, ID: 2}},
		"window on peer's uni": {{Type: FrameOpen, ID: 0, Uni: true}, {Type: FrameWindow, ID: 0, Increment: 1}},
		"window unopened":      {{Type: FrameWindow, ID: 3, Increment: 1}},
		"session window overflow": {
			{Type: FrameSessionWindow, Increment: MaxCredit},
		},
		"id reused":      {{Type: FrameOpen, ID: 0}, {Type: FrameOpen, ID: 0}},
		"id decreasing":  {{Type: FrameOpen, ID: 4}, {Type: FrameOpen, ID: 2}},
		"data unopened":  {{Type: FrameData, ID: 0, Payload: []byte{1}}},
		"fin unopened":   {{Type: FrameFin, ID: 6}},
		"data after fin": {{Type: FrameOpen, ID: 0}, {Type: FrameFin, ID: 0}, {Type: FrameData, ID: 0, Payload: []byte{1}}},
		"double fin":     {{Type: FrameOpen, ID: 0}, {Type: FrameFin, ID: 0}, {Type: FrameFin, ID: 0}},
		"stop on uni":    {{Type: FrameOpen, ID: 0, Uni: true}, {Type: FrameStop, ID: 0, Code: 1}},
		"data on own uni": {
			{Type: FrameData, ID: 1, Payload: []byte{1}}, // server's uni 1 (opened below)
		},
		"malformed": {{Type: FrameType(0x42)}},
	} {
		t.Run(name, func(t *testing.T) {
			m, r := serverWithRaw(t, Config{KeepAlive: -1})
			if name == "data on own uni" {
				if _, err := m.OpenUniStream(); err != nil {
					t.Fatal(err)
				}
				if f := r.next(); f.Type != FrameOpen || f.ID != 1 || !f.Uni {
					t.Fatalf("OPEN %+v", f)
				}
			}
			for _, f := range frames {
				r.send(f)
			}
			r.expectClose(wire.CloseProtocolError)
			<-m.Context().Done()
		})
	}
	t.Run("text message", func(t *testing.T) {
		_, r := serverWithRaw(t, Config{KeepAlive: -1})
		_ = r.c.Write(context.Background(), websocket.MessageText, []byte("hello"))
		r.expectClose(wire.CloseProtocolError)
	})
	t.Run("server opens bidi", func(t *testing.T) {
		a, b := newPipe()
		m := New(b, Config{Role: Client, KeepAlive: -1})
		t.Cleanup(func() { _ = m.CloseWithError(0, "") })
		r := raw{t, a}
		r.send(Frame{Type: FrameOpen, ID: 1})
		r.expectClose(wire.CloseProtocolError)
	})
	t.Run("stream credit exceeded", func(t *testing.T) {
		_, r := serverWithRaw(t, Config{KeepAlive: -1})
		r.send(Frame{Type: FrameOpen, ID: 0})
		for i := 0; i < StreamWindow/MaxData; i++ {
			r.send(Frame{Type: FrameData, ID: 0, Payload: make([]byte, MaxData)})
		}
		r.send(Frame{Type: FrameData, ID: 0, Payload: []byte{1}})
		r.expectClose(wire.CloseProtocolError)
	})
	t.Run("session credit exceeded", func(t *testing.T) {
		// Every stream within its own credit, but more in all than the
		// session's: an unread stream each can no longer pile up memory.
		_, r := serverWithRaw(t, Config{KeepAlive: -1})
		for id := uint64(0); id <= 2*SessionWindow/StreamWindow; id += 2 {
			r.send(Frame{Type: FrameOpen, ID: id, Uni: true})
			for i := 0; i < StreamWindow/MaxData; i++ {
				// The last write may race the close it causes.
				_ = r.c.Write(context.Background(), websocket.MessageBinary,
					AppendFrame(nil, Frame{Type: FrameData, ID: id, Payload: make([]byte, MaxData)}))
			}
		}
		f := r.expectClose(wire.CloseProtocolError)
		if !strings.Contains(f.Reason, "session credit") {
			t.Fatalf("reason %q", f.Reason)
		}
	})
	t.Run("stream window overflow", func(t *testing.T) {
		m, r := serverWithRaw(t, Config{KeepAlive: -1})
		if _, err := m.OpenUniStream(); err != nil {
			t.Fatal(err)
		}
		r.next() // OPEN 1
		r.send(Frame{Type: FrameWindow, ID: 1, Increment: MaxCredit})
		r.expectClose(wire.CloseProtocolError)
	})
	t.Run("too many streams", func(t *testing.T) {
		_, r := serverWithRaw(t, Config{KeepAlive: -1, MaxIncomingStreams: 3})
		for i := 0; i < 4; i++ {
			r.send(Frame{Type: FrameOpen, ID: uint64(2 * i), Uni: true})
		}
		r.expectClose(wire.CloseProtocolError)
	})
}

// Late frames for a stream both sides finished are ignored, not errors.
func TestLateFramesIgnored(t *testing.T) {
	m, r := serverWithRaw(t, Config{KeepAlive: -1})
	r.send(Frame{Type: FrameOpen, ID: 0, Uni: true})
	r.send(Frame{Type: FrameData, ID: 0, Payload: []byte{0x03}})
	s, err := m.AcceptUniStream(tctx(t))
	if err != nil {
		t.Fatal(err)
	}
	s.CancelRead(4)
	if f := r.next(); f.Type != FrameStop || f.ID != 0 || f.Code != 4 {
		t.Fatalf("got %+v, want STOP 0 4", f)
	}
	r.send(Frame{Type: FrameData, ID: 0, Payload: []byte{1, 2, 3}})
	r.send(Frame{Type: FrameFin, ID: 0})
	// A finished stream of the server's: late STOP and WINDOW are ignored.
	ss, err := m.OpenUniStream()
	if err != nil {
		t.Fatal(err)
	}
	_ = ss.Close()
	if f := r.next(); f.Type != FrameOpen || f.ID != 1 {
		t.Fatalf("got %+v, want OPEN 1", f)
	}
	if f := r.next(); f.Type != FrameFin || f.ID != 1 {
		t.Fatalf("got %+v, want FIN 1", f)
	}
	r.send(Frame{Type: FrameWindow, ID: 1, Increment: 100})
	r.send(Frame{Type: FrameStop, ID: 1, Code: 2})
	r.send(Frame{Type: FramePing, Token: 5})
	if f := r.next(); f.Type != FramePong || f.Token != 5 {
		t.Fatalf("got %+v, want PONG", f)
	}
	if m.Err() != nil {
		t.Fatalf("session ended: %v", m.Err())
	}
}

// Two streams share the connection fairly: a large write on one does not
// hold back the other until it is done.
func TestRoundRobin(t *testing.T) {
	a, c := newPipe()
	bc := &blockConn{pipeConn: c, release: make(chan struct{})}
	m := New(bc, Config{Role: Server, KeepAlive: -1})
	t.Cleanup(func() { _ = m.CloseWithError(0, "") })
	r := raw{t, a}
	sa, _ := m.OpenUniStream()
	sb, _ := m.OpenUniStream()
	go func() { _, _ = sa.Write(make([]byte, 200<<10)) }()
	time.Sleep(20 * time.Millisecond)
	go func() { _, _ = sb.Write(make([]byte, 32<<10)) }()
	time.Sleep(20 * time.Millisecond)
	close(bc.release)
	var order []uint64
	bDone := 0
	for bDone < 32<<10 {
		f := r.next()
		if f.Type != FrameData {
			continue
		}
		order = append(order, f.ID)
		if f.ID == sb.ID() {
			bDone += len(f.Payload)
		}
	}
	// b's two chunks alternate with a's instead of waiting for all 13.
	if len(order) > 4 {
		t.Fatalf("b's chunks waited behind a's: %v", order)
	}
}
