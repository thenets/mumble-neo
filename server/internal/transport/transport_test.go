package transport_test

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	"github.com/quic-go/webtransport-go"
	"github.com/thenets/mumble-neo/server/internal/certs"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/transport"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// echoHandler is a stand-in session layer: it echoes the control stream,
// answers each blob stream with its kind byte, echoes datagrams and copies
// the client's voice fallback stream onto a server-opened 0x13 stream.
type echoHandler struct {
	sessions chan transport.Session
	ended    chan time.Time
}

func newEchoHandler() *echoHandler {
	return &echoHandler{sessions: make(chan transport.Session, 16), ended: make(chan time.Time, 16)}
}

func (h *echoHandler) ServeSession(s transport.Session) {
	h.sessions <- s
	defer func() { h.ended <- time.Now() }()
	ctx := s.Context()
	go func() {
		for {
			b, err := s.ReceiveDatagram(ctx)
			if err != nil {
				return
			}
			_ = s.SendDatagram(b)
		}
	}()
	go func() {
		for {
			_, rs, err := s.AcceptUniStream(ctx)
			if err != nil {
				return
			}
			go func() {
				data, _ := io.ReadAll(rs)
				out, err := s.OpenUniStream(wire.StreamVoiceDown)
				if err != nil {
					return
				}
				_, _ = out.Write(data)
				_ = out.Close()
			}()
		}
	}()
	for {
		kind, str, err := s.AcceptStream(ctx)
		if err != nil {
			return
		}
		go func() {
			if kind == wire.StreamControl {
				_, _ = io.Copy(str, str)
				_ = str.Close()
				return
			}
			_, _ = str.Write([]byte{byte(kind)})
			_ = str.Close()
		}()
	}
}

type harness struct {
	t    *testing.T
	srv  *transport.Server
	rot  *certs.Rotating
	h    transport.Handler
	port int
	addr string // host:port the server listens on
}

func startServer(t *testing.T, h transport.Handler, tweak func(*transport.Options)) *harness {
	t.Helper()
	rot, err := certs.NewRotating(certs.RotatingOptions{Hosts: []string{"localhost", "127.0.0.1"}})
	if err != nil {
		t.Fatal(err)
	}
	opts := transport.Options{
		TLSConfig: &tls.Config{GetCertificate: rot.GetCertificate},
		Handler:   h,
		HTTP: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			fmt.Fprintf(w, "plain %s %s", r.Proto, r.URL.Path)
		}),
	}
	if tweak != nil {
		tweak(&opts)
	}
	srv, err := transport.NewServer(opts)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- srv.Serve(conn) }()
	t.Cleanup(func() {
		_ = srv.Close()
		if err := <-done; err != nil && !errors.Is(err, transport.ErrServerClosed) {
			t.Errorf("Serve: %v", err)
		}
		conn.Close()
	})
	port := conn.LocalAddr().(*net.UDPAddr).Port
	return &harness{t: t, srv: srv, rot: rot, h: h, port: port, addr: net.JoinHostPort("127.0.0.1", strconv.Itoa(port))}
}

// pinnedTLS trusts exactly the certificates whose hashes the server
// publishes, like a browser given serverCertificateHashes.
func (hs *harness) pinnedTLS() *tls.Config {
	return &tls.Config{
		InsecureSkipVerify: true, //nolint:gosec // verified by hash below
		VerifyPeerCertificate: func(raw [][]byte, _ [][]*x509.Certificate) error {
			if len(raw) == 0 || !slices.Contains(hs.rot.Hashes(), certs.Hash(raw[0])) {
				return errors.New("certificate hash not pinned")
			}
			return nil
		},
	}
}

type dialOpts struct {
	origin   string
	dialAddr string // UDP address to actually dial (a relay), default the server
}

func (hs *harness) dial(o dialOpts) (*http.Response, *webtransport.Session, error) {
	hs.t.Helper()
	if o.origin == "" {
		o.origin = "https://" + hs.addr
	}
	d := &webtransport.Dialer{TLSClientConfig: hs.pinnedTLS()}
	if o.dialAddr != "" {
		d.DialAddr = func(ctx context.Context, _ string, tlsCfg *tls.Config, cfg *quic.Config) (*quic.Conn, error) {
			return quic.DialAddrEarly(ctx, o.dialAddr, tlsCfg, cfg)
		}
	}
	hs.t.Cleanup(func() { d.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	hdr := http.Header{}
	hdr.Set("Origin", o.origin)
	rsp, sess, err := d.Dial(ctx, "https://"+hs.addr+transport.SessionPath, hdr)
	if sess != nil {
		hs.t.Cleanup(func() { _ = sess.CloseWithError(0, "") })
	}
	return rsp, sess, err
}

func (hs *harness) mustDial() *webtransport.Session {
	hs.t.Helper()
	_, sess, err := hs.dial(dialOpts{})
	if err != nil {
		hs.t.Fatalf("dial: %v", err)
	}
	return sess
}

func openStream(t *testing.T, sess *webtransport.Session, kind wire.StreamKind) *webtransport.Stream {
	t.Helper()
	str, err := sess.OpenStream()
	if err != nil {
		t.Fatal(err)
	}
	if err := wire.WriteStreamKind(str, kind); err != nil {
		t.Fatal(err)
	}
	return str
}

// controlEcho opens the control stream and checks one echo round trip.
func controlEcho(t *testing.T, sess *webtransport.Session) *webtransport.Stream {
	t.Helper()
	str := openStream(t, sess, wire.StreamControl)
	_ = str.SetDeadline(time.Now().Add(5 * time.Second))
	msg := []byte("hello control")
	if _, err := str.Write(msg); err != nil {
		t.Fatal(err)
	}
	got := make([]byte, len(msg))
	if _, err := io.ReadFull(str, got); err != nil {
		t.Fatalf("read echo: %v", err)
	}
	if !bytes.Equal(got, msg) {
		t.Fatalf("echo = %q, want %q", got, msg)
	}
	_ = str.SetDeadline(time.Time{})
	return str
}

// closeCode waits for the session to end and returns the peer's close code.
func closeCode(t *testing.T, sess *webtransport.Session) webtransport.SessionErrorCode {
	t.Helper()
	select {
	case <-sess.Context().Done():
	case <-time.After(5 * time.Second):
		t.Fatal("session was not closed")
	}
	_, err := sess.AcceptStream(context.Background())
	var se *webtransport.SessionError
	if !errors.As(err, &se) {
		t.Fatalf("session ended with %v, want a SessionError", err)
	}
	return se.ErrorCode
}

func TestControlStreamEcho(t *testing.T) {
	h := newEchoHandler()
	hs := startServer(t, h, nil)
	sess := hs.mustDial()
	controlEcho(t, sess)

	s := <-h.sessions
	if s.Authority() != hs.addr {
		t.Errorf("Authority = %q, want %q", s.Authority(), hs.addr)
	}
	if s.Origin() != "https://"+hs.addr {
		t.Errorf("Origin = %q", s.Origin())
	}
	if ra := s.RemoteAddr(); !ra.Addr().IsLoopback() || !ra.Addr().Is4() || ra.Port() == 0 {
		t.Errorf("RemoteAddr = %v, want an unmapped IPv4 loopback address", ra)
	}
	if hs.srv.Sessions() != 1 || hs.srv.Unauthenticated() != 1 {
		t.Errorf("Sessions/Unauthenticated = %d/%d, want 1/1", hs.srv.Sessions(), hs.srv.Unauthenticated())
	}
	hs.srv.Authenticated(s)
	hs.srv.Authenticated(s) // idempotent
	if hs.srv.Unauthenticated() != 0 {
		t.Errorf("Unauthenticated after Authenticated = %d", hs.srv.Unauthenticated())
	}
}

func TestDatagramRoundTrip(t *testing.T) {
	hs := startServer(t, newEchoHandler(), nil)
	sess := hs.mustDial()
	controlEcho(t, sess)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	want := []byte{0x00, 0x00, 0x00, 0x02, 0xde, 0xad, 0xbe, 0xef}
	// Datagrams are unreliable even on loopback in principle; resend until
	// one comes back.
	go func() {
		for ctx.Err() == nil {
			_ = sess.SendDatagram(want)
			time.Sleep(50 * time.Millisecond)
		}
	}()
	got, err := sess.ReceiveDatagram(ctx)
	if err != nil {
		t.Fatalf("ReceiveDatagram: %v", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("datagram = %x, want %x", got, want)
	}
}

func TestStreamKindDemux(t *testing.T) {
	hs := startServer(t, newEchoHandler(), nil)
	sess := hs.mustDial()
	controlEcho(t, sess)

	for _, kind := range []wire.StreamKind{wire.StreamBlobGet, wire.StreamBlobPut} {
		str := openStream(t, sess, kind)
		_ = str.Close()
		_ = str.SetDeadline(time.Now().Add(5 * time.Second))
		got, err := io.ReadAll(str)
		if err != nil {
			t.Fatalf("%v: %v", kind, err)
		}
		if !bytes.Equal(got, []byte{byte(kind)}) {
			t.Errorf("%v stream answered %x, want its kind", kind, got)
		}
	}

	// A kind not valid on a bidi stream is reset, and the session survives.
	for _, kind := range []wire.StreamKind{wire.StreamVoiceUp, 0x7f} {
		str := openStream(t, sess, kind)
		_ = str.SetDeadline(time.Now().Add(5 * time.Second))
		_, err := io.ReadAll(str)
		var se *webtransport.StreamError
		if !errors.As(err, &se) || se.ErrorCode != webtransport.StreamErrorCode(transport.StreamCodeBadKind) {
			t.Errorf("bidi %v: got %v, want a reset with StreamCodeBadKind", kind, err)
		}
	}
	controlEcho2 := openStream(t, sess, wire.StreamBlobGet)
	_ = controlEcho2.Close()
	if _, err := io.ReadAll(controlEcho2); err != nil {
		t.Errorf("session unusable after a bad stream: %v", err)
	}
}

func TestVoiceFallbackStreams(t *testing.T) {
	hs := startServer(t, newEchoHandler(), nil)
	sess := hs.mustDial()
	controlEcho(t, sess)

	up, err := sess.OpenUniStream()
	if err != nil {
		t.Fatal(err)
	}
	payload := []byte("\x05voice")
	_, _ = up.Write(append([]byte{byte(wire.StreamVoiceUp)}, payload...))
	_ = up.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	down, err := sess.AcceptUniStream(ctx)
	if err != nil {
		t.Fatalf("AcceptUniStream: %v", err)
	}
	got, err := io.ReadAll(down)
	if err != nil {
		t.Fatal(err)
	}
	want := append([]byte{byte(wire.StreamVoiceDown)}, payload...)
	if !bytes.Equal(got, want) {
		t.Fatalf("server stream = %x, want %x", got, want)
	}
}

func TestOriginRejected(t *testing.T) {
	hs := startServer(t, newEchoHandler(), nil)
	rsp, _, err := hs.dial(dialOpts{origin: "https://evil.example"})
	if err == nil {
		t.Fatal("dial with a foreign Origin succeeded")
	}
	if rsp == nil || rsp.StatusCode != http.StatusForbidden {
		t.Fatalf("response = %v (%v), want 403", rsp, err)
	}
	// Same host on another port is another origin.
	rsp, _, _ = hs.dial(dialOpts{origin: "https://127.0.0.1:1"})
	if rsp == nil || rsp.StatusCode != http.StatusForbidden {
		t.Fatalf("other-port origin: response %v, want 403", rsp)
	}
}

func TestAllowedOrigins(t *testing.T) {
	hs := startServer(t, newEchoHandler(), func(o *transport.Options) {
		o.CheckOrigin = transport.OriginPolicy([]string{"https://app.example:5173"}, false, nil)
	})
	if _, _, err := hs.dial(dialOpts{origin: "HTTPS://APP.example:5173"}); err != nil {
		t.Fatalf("allowed origin refused: %v", err)
	}
	if rsp, _, _ := hs.dial(dialOpts{origin: "https://app.example"}); rsp == nil || rsp.StatusCode != http.StatusForbidden {
		t.Fatalf("unlisted origin: %v, want 403", rsp)
	}
}

func TestSecondControlStreamClosesSession(t *testing.T) {
	hs := startServer(t, newEchoHandler(), nil)
	sess := hs.mustDial()
	controlEcho(t, sess)
	openStream(t, sess, wire.StreamControl)
	if code := closeCode(t, sess); code != webtransport.SessionErrorCode(wire.CloseProtocolError) {
		t.Fatalf("close code %d, want %d", code, wire.CloseProtocolError)
	}
}

func TestFirstStreamMustBeControl(t *testing.T) {
	hs := startServer(t, newEchoHandler(), nil)
	sess := hs.mustDial()
	openStream(t, sess, wire.StreamBlobGet)
	if code := closeCode(t, sess); code != webtransport.SessionErrorCode(wire.CloseProtocolError) {
		t.Fatalf("close code %d, want %d", code, wire.CloseProtocolError)
	}
}

func TestHandlerCloseCode(t *testing.T) {
	hs := startServer(t, transport.HandlerFunc(func(s transport.Session) {
		_, _, _ = s.AcceptStream(s.Context())
		_ = s.CloseWithError(wire.CloseUnimplemented, "not yet")
	}), nil)
	sess := hs.mustDial()
	openStream(t, sess, wire.StreamControl)
	if code := closeCode(t, sess); code != webtransport.SessionErrorCode(wire.CloseUnimplemented) {
		t.Fatalf("close code %d, want %d", code, wire.CloseUnimplemented)
	}
}

func TestShutdownCloseCode(t *testing.T) {
	hs := startServer(t, newEchoHandler(), nil)
	sess := hs.mustDial()
	controlEcho(t, sess)
	go func() { _ = hs.srv.Close() }()
	want := webtransport.SessionErrorCode(wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_SHUTDOWN))
	if code := closeCode(t, sess); code != want {
		t.Fatalf("close code %d, want %d", code, want)
	}
}

// Shutdown may run while Serve is still starting (a server stopped right
// after it started, as every short test does): Serve returns
// ErrServerClosed, and the two do not race (go test -race).
func TestShutdownWhileServeStarts(t *testing.T) {
	rot, err := certs.NewRotating(certs.RotatingOptions{Hosts: []string{"127.0.0.1"}})
	if err != nil {
		t.Fatal(err)
	}
	for range 50 {
		srv, err := transport.NewServer(transport.Options{
			TLSConfig: &tls.Config{GetCertificate: rot.GetCertificate},
			Handler:   newEchoHandler(),
		})
		if err != nil {
			t.Fatal(err)
		}
		conn, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() { done <- srv.Serve(conn) }()
		if err := srv.Close(); err != nil {
			t.Fatal(err)
		}
		select {
		case err := <-done:
			if !errors.Is(err, transport.ErrServerClosed) {
				t.Fatalf("Serve: %v, want ErrServerClosed", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("Serve did not return after Close")
		}
		conn.Close()
	}
}

func TestUnauthenticatedCap(t *testing.T) {
	h := newEchoHandler()
	hs := startServer(t, h, func(o *transport.Options) { o.MaxUnauthenticated = 1 })
	first := hs.mustDial()
	controlEcho(t, first)
	rsp, _, err := hs.dial(dialOpts{})
	if err == nil || rsp == nil || rsp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("second session: %v (%v), want 503", rsp, err)
	}
	hs.srv.Authenticated(<-h.sessions)
	if _, _, err := hs.dial(dialOpts{}); err != nil {
		t.Fatalf("after Authenticated: %v", err)
	}
}

func TestConnectRateLimit(t *testing.T) {
	hs := startServer(t, newEchoHandler(), func(o *transport.Options) {
		o.ConnectRate, o.ConnectBurst = 0.001, 2
	})
	for i := range 2 {
		if _, _, err := hs.dial(dialOpts{}); err != nil {
			t.Fatalf("dial %d: %v", i, err)
		}
	}
	rsp, _, err := hs.dial(dialOpts{})
	if err == nil || rsp == nil || rsp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("third dial: %v (%v), want 429", rsp, err)
	}
}

// The per-IP CONNECT limit is on with zero-value options: the default burst
// passes, the next attempt from the same address gets 429, on WebTransport
// and on the relay alike (they share the bucket).
func TestConnectRateLimitOnByDefault(t *testing.T) {
	t.Run("webtransport", func(t *testing.T) {
		hs := startServer(t, newEchoHandler(), nil)
		for i := range transport.DefaultConnectBurst {
			if _, _, err := hs.dial(dialOpts{}); err != nil {
				t.Fatalf("dial %d: %v", i, err)
			}
		}
		rsp, _, err := hs.dial(dialOpts{})
		if err == nil || rsp == nil || rsp.StatusCode != http.StatusTooManyRequests {
			t.Fatalf("dial %d: %v (%v), want 429", transport.DefaultConnectBurst, rsp, err)
		}
	})
	t.Run("relay", func(t *testing.T) {
		hs := startServer(t, newEchoHandler(), nil)
		f := hs.relay()
		for i := range transport.DefaultConnectBurst {
			if _, _, err := f.dial(relayOpts{}); err != nil {
				t.Fatalf("relay dial %d: %v", i, err)
			}
		}
		rsp, _, err := f.dial(relayOpts{})
		if err == nil || rsp == nil || rsp.StatusCode != http.StatusTooManyRequests {
			t.Fatalf("relay dial %d: %v (%v), want 429", transport.DefaultConnectBurst, rsp, err)
		}
	})
}

// A very high rate and burst is the documented way to get the limit out of
// the way (neotest does it: every test client dials from 127.0.0.1).
func TestConnectRateLimitOutOfTheWay(t *testing.T) {
	hs := startServer(t, newEchoHandler(), func(o *transport.Options) { o.ConnectRate, o.ConnectBurst = 1e6, 1e6 })
	for i := range transport.DefaultConnectBurst + 5 {
		if _, _, err := hs.dial(dialOpts{}); err != nil {
			t.Fatalf("dial %d: %v", i, err)
		}
	}
}

func TestPlainHTTP3Routes(t *testing.T) {
	hs := startServer(t, newEchoHandler(), nil)
	tr := &http3.Transport{TLSClientConfig: hs.pinnedTLS()}
	defer tr.Close()
	client := &http.Client{Transport: tr, Timeout: 5 * time.Second}
	rsp, err := client.Get("https://" + hs.addr + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(rsp.Body)
	rsp.Body.Close()
	if string(body) != "plain HTTP/3.0 /healthz" {
		t.Fatalf("body = %q", body)
	}
	rsp, err = client.Get("https://" + hs.addr + transport.SessionPath)
	if err != nil {
		t.Fatal(err)
	}
	rsp.Body.Close()
	if rsp.StatusCode != http.StatusBadRequest {
		t.Fatalf("GET %s = %d, want 400", transport.SessionPath, rsp.StatusCode)
	}
	if got, want := hs.srv.AltSvc(), fmt.Sprintf(`h3=":%d"; ma=86400`, hs.port); got != want {
		t.Errorf("AltSvc = %q, want %q", got, want)
	}
}

func TestIdleTimeout(t *testing.T) {
	h := newEchoHandler()
	const idle = time.Second
	hs := startServer(t, h, func(o *transport.Options) {
		o.IdleTimeout, o.KeepAlive = idle, 200*time.Millisecond
	})
	relay := newRelay(t, hs.addr)
	_, sess, err := hs.dial(dialOpts{dialAddr: relay.addr()})
	if err != nil {
		t.Fatal(err)
	}
	controlEcho(t, sess)
	<-h.sessions

	cut := time.Now()
	relay.cut.Store(true)
	select {
	case ended := <-h.ended:
		if d := ended.Sub(cut); d < idle/2 || d > 4*idle {
			t.Errorf("session ended %v after the cut, want about %v", d, idle)
		}
	case <-time.After(10 * idle):
		t.Fatal("server never noticed the dead client")
	}
}

// relay forwards UDP between one client and the server until cut, after
// which it silently drops everything (a vanished network path).
type udpRelay struct {
	front *net.UDPConn
	back  *net.UDPConn
	cut   atomic.Bool
	mu    sync.Mutex
	peer  *net.UDPAddr
}

func newRelay(t *testing.T, server string) *udpRelay {
	t.Helper()
	front, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	sa, _ := net.ResolveUDPAddr("udp", server)
	back, err := net.DialUDP("udp", nil, sa)
	if err != nil {
		t.Fatal(err)
	}
	r := &udpRelay{front: front, back: back}
	t.Cleanup(func() { front.Close(); back.Close() })
	go func() {
		buf := make([]byte, 65536)
		for {
			n, from, err := front.ReadFromUDP(buf)
			if err != nil {
				return
			}
			r.mu.Lock()
			r.peer = from
			r.mu.Unlock()
			if !r.cut.Load() {
				_, _ = back.Write(buf[:n])
			}
		}
	}()
	go func() {
		buf := make([]byte, 65536)
		for {
			n, err := back.Read(buf)
			if err != nil {
				return
			}
			r.mu.Lock()
			peer := r.peer
			r.mu.Unlock()
			if peer != nil && !r.cut.Load() {
				_, _ = front.WriteToUDP(buf[:n], peer)
			}
		}
	}()
	return r
}

func (r *udpRelay) addr() string { return r.front.LocalAddr().String() }
