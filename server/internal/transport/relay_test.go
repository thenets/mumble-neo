package transport_test

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/quic-go/webtransport-go"

	"github.com/thenets/mumble-neo/server/internal/certs"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/transport"
	"github.com/thenets/mumble-neo/server/internal/transport/relaymux"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// relayFront serves the harness's relay endpoint over HTTPS (HTTP/1.1), as
// the TCP listener does in production.
type relayFront struct {
	hs *harness
	ts *httptest.Server
}

func (hs *harness) relay() *relayFront {
	hs.t.Helper()
	mux := http.NewServeMux()
	mux.Handle(transport.RelayPath, hs.srv.RelayHandler())
	ts := httptest.NewTLSServer(mux)
	hs.t.Cleanup(ts.Close)
	return &relayFront{hs: hs, ts: ts}
}

func (f *relayFront) url() string {
	return "wss" + strings.TrimPrefix(f.ts.URL, "https") + transport.RelayPath
}

type relayOpts struct {
	origin       string
	subprotocols []string
	header       http.Header
}

func (f *relayFront) dial(o relayOpts) (*http.Response, *relaymux.Mux, error) {
	t := f.hs.t
	t.Helper()
	if o.origin == "" {
		o.origin = f.ts.URL
	}
	if o.subprotocols == nil {
		o.subprotocols = []string{transport.RelaySubprotocol}
	}
	hdr := http.Header{}
	for k, v := range o.header {
		hdr[k] = v
	}
	hdr.Set("Origin", o.origin)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ws, rsp, err := websocket.Dial(ctx, f.url(), &websocket.DialOptions{
		HTTPClient: f.ts.Client(), HTTPHeader: hdr, Subprotocols: o.subprotocols,
	})
	if err != nil {
		return rsp, nil, err
	}
	ws.SetReadLimit(relaymux.MaxMessage)
	m := relaymux.New(ws, relaymux.Config{Role: relaymux.Client})
	t.Cleanup(func() { _ = m.CloseWithError(0, "") })
	return rsp, m, nil
}

func (f *relayFront) mustDial() *relaymux.Mux {
	f.hs.t.Helper()
	_, m, err := f.dial(relayOpts{})
	if err != nil {
		f.hs.t.Fatalf("relay dial: %v", err)
	}
	return m
}

func relayStream(t *testing.T, m *relaymux.Mux, kind wire.StreamKind) *relaymux.Stream {
	t.Helper()
	s, err := m.OpenStream()
	if err != nil {
		t.Fatal(err)
	}
	if err := wire.WriteStreamKind(s, kind); err != nil {
		t.Fatal(err)
	}
	return s
}

func relayCloseCode(t *testing.T, m *relaymux.Mux) wire.CloseCode {
	t.Helper()
	select {
	case <-m.Context().Done():
	case <-time.After(5 * time.Second):
		t.Fatal("relay session was not closed")
	}
	var se *webtransport.SessionError
	if err := m.Err(); !errors.As(err, &se) || !se.Remote {
		t.Fatalf("relay session ended with %v, want a remote SessionError", err)
	}
	return wire.CloseCode(se.ErrorCode)
}

// The relay serves the same Session as WebTransport: control echo, the
// kind of a blob stream, datagrams and the voice fallback streams.
func TestRelayEcho(t *testing.T) {
	h := newEchoHandler()
	hs := startServer(t, h, nil)
	m := hs.relay().mustDial()

	ctrl := relayStream(t, m, wire.StreamControl)
	msg := []byte("hello relay")
	if _, err := ctrl.Write(msg); err != nil {
		t.Fatal(err)
	}
	got := make([]byte, len(msg))
	_ = ctrl.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.ReadFull(ctrl, got); err != nil || !bytes.Equal(got, msg) {
		t.Fatalf("control echo %q, %v", got, err)
	}
	sess := <-h.sessions
	if !sess.RemoteAddr().Addr().IsLoopback() || !strings.HasPrefix(sess.Authority(), "127.0.0.1:") {
		t.Fatalf("remote %v authority %q", sess.RemoteAddr(), sess.Authority())
	}
	if hs.srv.Sessions() != 1 || hs.srv.Unauthenticated() != 1 {
		t.Fatalf("sessions %d, unauthenticated %d", hs.srv.Sessions(), hs.srv.Unauthenticated())
	}
	hs.srv.Authenticated(sess)
	if hs.srv.Unauthenticated() != 0 {
		t.Fatalf("unauthenticated %d after Authenticated", hs.srv.Unauthenticated())
	}

	blob := relayStream(t, m, wire.StreamBlobGet)
	_ = blob.Close()
	if b, err := io.ReadAll(blob); err != nil || !bytes.Equal(b, []byte{byte(wire.StreamBlobGet)}) {
		t.Fatalf("blob stream answered %v, %v", b, err)
	}

	if err := m.SendDatagram([]byte("voice")); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if b, err := m.ReceiveDatagram(ctx); err != nil || string(b) != "voice" {
		t.Fatalf("datagram echo %q, %v", b, err)
	}

	up, err := m.OpenUniStream()
	if err != nil {
		t.Fatal(err)
	}
	_, _ = up.Write([]byte{byte(wire.StreamVoiceUp), 'v', 'f'})
	_ = up.Close()
	down, err := m.AcceptUniStream(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if b, err := io.ReadAll(down); err != nil || !bytes.Equal(b, []byte{byte(wire.StreamVoiceDown), 'v', 'f'}) {
		t.Fatalf("fallback echo %v, %v", b, err)
	}
	if sess.RTT() < 0 {
		t.Fatal("negative RTT")
	}
}

func TestRelayFirstStreamMustBeControl(t *testing.T) {
	hs := startServer(t, newEchoHandler(), nil)
	m := hs.relay().mustDial()
	relayStream(t, m, wire.StreamBlobGet)
	if code := relayCloseCode(t, m); code != wire.CloseProtocolError {
		t.Fatalf("close code %d", code)
	}
}

func TestRelayHandlerCloseCode(t *testing.T) {
	hs := startServer(t, transport.HandlerFunc(func(s transport.Session) {
		_, _, _ = s.AcceptStream(s.Context())
		_ = s.CloseWithError(wire.CloseUnimplemented, "not yet")
	}), nil)
	m := hs.relay().mustDial()
	relayStream(t, m, wire.StreamControl)
	if code := relayCloseCode(t, m); code != wire.CloseUnimplemented {
		t.Fatalf("close code %d", code)
	}
}

// Shutdown closes relay sessions with the shutdown code, like QUIC ones.
func TestRelayShutdownCloseCode(t *testing.T) {
	h := newEchoHandler()
	hs := startServer(t, h, nil)
	f := hs.relay()
	m := f.mustDial()
	relayStream(t, m, wire.StreamControl)
	<-h.sessions
	go func() { _ = hs.srv.Close() }()
	if code := relayCloseCode(t, m); code != wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_SHUTDOWN) {
		t.Fatalf("close code %d", code)
	}
	// And nobody new gets in.
	if rsp, _, err := f.dial(relayOpts{}); err == nil || rsp == nil || rsp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("dial after shutdown: %v (%v), want 503", rsp, err)
	}
}

func TestRelayRefusals(t *testing.T) {
	t.Run("not a websocket", func(t *testing.T) {
		hs := startServer(t, newEchoHandler(), nil)
		f := hs.relay()
		rsp, err := f.ts.Client().Get(f.ts.URL + transport.RelayPath)
		if err != nil {
			t.Fatal(err)
		}
		rsp.Body.Close()
		if rsp.StatusCode != http.StatusBadRequest {
			t.Fatalf("plain GET: %d", rsp.StatusCode)
		}
	})
	t.Run("wrong subprotocol", func(t *testing.T) {
		hs := startServer(t, newEchoHandler(), nil)
		for _, protos := range [][]string{{}, {"neo.v2"}} {
			rsp, _, err := hs.relay().dial(relayOpts{subprotocols: protos})
			if err == nil || rsp == nil || rsp.StatusCode != http.StatusBadRequest {
				t.Fatalf("subprotocols %v: %v (%v), want 400", protos, rsp, err)
			}
		}
	})
	t.Run("origin", func(t *testing.T) {
		hs := startServer(t, newEchoHandler(), nil)
		rsp, _, err := hs.relay().dial(relayOpts{origin: "https://evil.example"})
		if err == nil || rsp == nil || rsp.StatusCode != http.StatusForbidden {
			t.Fatalf("foreign origin: %v (%v), want 403", rsp, err)
		}
	})
	t.Run("rate limit shared with QUIC", func(t *testing.T) {
		hs := startServer(t, newEchoHandler(), func(o *transport.Options) {
			o.ConnectRate, o.ConnectBurst = 0.001, 2
		})
		if _, _, err := hs.dial(dialOpts{}); err != nil {
			t.Fatal(err)
		}
		f := hs.relay()
		if _, _, err := f.dial(relayOpts{}); err != nil {
			t.Fatal(err)
		}
		rsp, _, err := f.dial(relayOpts{})
		if err == nil || rsp == nil || rsp.StatusCode != http.StatusTooManyRequests {
			t.Fatalf("third attempt: %v (%v), want 429", rsp, err)
		}
	})
	t.Run("unauthenticated cap shared with QUIC", func(t *testing.T) {
		h := newEchoHandler()
		hs := startServer(t, h, func(o *transport.Options) { o.MaxUnauthenticated = 1 })
		controlEcho(t, hs.mustDial())
		f := hs.relay()
		rsp, _, err := f.dial(relayOpts{})
		if err == nil || rsp == nil || rsp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("relay over the cap: %v (%v), want 503", rsp, err)
		}
		hs.srv.Authenticated(<-h.sessions)
		if _, _, err := f.dial(relayOpts{}); err != nil {
			t.Fatalf("after Authenticated: %v", err)
		}
	})
}

// A relay client that sends nothing at all is timed out, like a QUIC one.
func TestRelayIdleTimeout(t *testing.T) {
	h := newEchoHandler()
	hs := startServer(t, h, func(o *transport.Options) {
		o.IdleTimeout, o.KeepAlive = 300*time.Millisecond, 100*time.Millisecond
	})
	f := hs.relay()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, f.url(), &websocket.DialOptions{
		HTTPClient: f.ts.Client(), Subprotocols: []string{transport.RelaySubprotocol},
		HTTPHeader: http.Header{"Origin": {f.ts.URL}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer ws.CloseNow()
	start := time.Now()
	pings := 0
	for {
		_, b, err := ws.Read(ctx) // never answered
		if err != nil {
			break
		}
		if fr, _ := relaymux.ParseFrame(b); fr.Type == relaymux.FramePing {
			pings++
		}
	}
	if d := time.Since(start); d < 250*time.Millisecond || d > 3*time.Second {
		t.Fatalf("closed after %v", d)
	}
	if pings == 0 {
		t.Fatal("no PING before the timeout")
	}
	select {
	case <-h.sessions:
	case <-time.After(time.Second):
		t.Fatal("handler never saw the session")
	}
	select {
	case <-h.ended:
	case <-time.After(5 * time.Second):
		t.Fatal("handler still running")
	}
}

func TestClientAddr(t *testing.T) {
	trusted, err := transport.ParseTrustedProxies([]string{"10.0.0.0/8", "192.168.1.20", "::1"})
	if err != nil {
		t.Fatal(err)
	}
	rot, err := certs.NewRotating(certs.RotatingOptions{})
	if err != nil {
		t.Fatal(err)
	}
	// Not serving: ClientAddr is pure.
	srv, err := transport.NewServer(transport.Options{
		TLSConfig: &tls.Config{GetCertificate: rot.GetCertificate}, Handler: newEchoHandler(), TrustedProxies: trusted,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		peer string
		xff  []string
		want string
	}{
		{"203.0.113.9:4000", nil, "203.0.113.9:4000"},
		{"203.0.113.9:4000", []string{"198.51.100.1"}, "203.0.113.9:4000"}, // untrusted peer: XFF ignored
		{"192.168.1.20:4000", nil, "192.168.1.20:4000"},
		{"192.168.1.20:4000", []string{"198.51.100.1"}, "198.51.100.1:0"},
		{"192.168.1.20:4000", []string{"6.6.6.6, 198.51.100.1, 10.1.2.3"}, "198.51.100.1:0"},
		{"192.168.1.20:4000", []string{"6.6.6.6", "198.51.100.1,10.1.2.3"}, "198.51.100.1:0"},
		{"192.168.1.20:4000", []string{"10.9.9.9, 10.1.2.3"}, "10.9.9.9:0"}, // all trusted: left-most
		{"192.168.1.20:4000", []string{"6.6.6.6, garbage, 10.1.2.3"}, "10.1.2.3:0"},
		{"192.168.1.20:4000", []string{"198.51.100.1:5555"}, "198.51.100.1:0"},
		{"192.168.1.20:4000", []string{"[2001:db8::1]:5555"}, "[2001:db8::1]:0"},
		{"[::1]:4000", []string{"::ffff:198.51.100.7"}, "198.51.100.7:0"},
		{"[::ffff:192.168.1.20]:4000", []string{"198.51.100.1"}, "198.51.100.1:0"},
	} {
		r := httptest.NewRequest(http.MethodGet, "/", nil)
		r.RemoteAddr = c.peer
		for _, v := range c.xff {
			r.Header.Add("X-Forwarded-For", v)
		}
		if got := srv.ClientAddr(r); got != netip.MustParseAddrPort(c.want) {
			t.Errorf("peer %s xff %q: %v, want %s", c.peer, c.xff, got, c.want)
		}
	}
	if _, err := transport.ParseTrustedProxies([]string{"10.0.0.0/33"}); err == nil {
		t.Error("bad CIDR accepted")
	}
	if _, err := transport.ParseTrustedProxies([]string{"proxy.local"}); err == nil {
		t.Error("host name accepted")
	}
}
