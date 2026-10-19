package netimpair

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"errors"
	"io"
	"math/big"
	"net"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	"github.com/quic-go/webtransport-go"
)

// echoServer is a bare WebTransport server that echoes datagrams and bidi
// streams: enough to prove QUIC survives the relay without dragging the real
// server in.
func echoServer(t *testing.T) string {
	t.Helper()
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1), NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour),
		IPAddresses: []net.IP{net.IPv4(127, 0, 0, 1)},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	udp, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	h3 := &http3.Server{
		TLSConfig: &tls.Config{
			Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}},
			NextProtos:   []string{http3.NextProtoH3},
		},
		QUICConfig: &quic.Config{EnableDatagrams: true, EnableStreamResetPartialDelivery: true, MaxIdleTimeout: 30 * time.Second},
		Handler:    mux,
	}
	webtransport.ConfigureHTTP3Server(h3)
	wt := &webtransport.Server{H3: h3, CheckOrigin: func(*http.Request) bool { return true }}
	mux.HandleFunc("/echo", func(w http.ResponseWriter, r *http.Request) {
		sess, err := wt.Upgrade(w, r)
		if err != nil {
			w.WriteHeader(400)
			return
		}
		go func() {
			for {
				b, err := sess.ReceiveDatagram(context.Background())
				if err != nil {
					return
				}
				_ = sess.SendDatagram(b)
			}
		}()
		go func() {
			for {
				s, err := sess.AcceptStream(context.Background())
				if err != nil {
					return
				}
				go func() {
					_, _ = io.Copy(s, s)
					_ = s.Close()
				}()
			}
		}()
	})
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = wt.Serve(udp)
	}()
	t.Cleanup(func() {
		_ = wt.Close()
		_ = udp.Close()
		<-done
	})
	return udp.LocalAddr().String()
}

func dial(t *testing.T, addr string, idle time.Duration) *webtransport.Session {
	t.Helper()
	d := &webtransport.Dialer{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
		QUICConfig: &quic.Config{
			EnableDatagrams: true, EnableStreamResetPartialDelivery: true,
			MaxIdleTimeout: idle, KeepAlivePeriod: idle / 3,
		},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_, sess, err := d.Dial(ctx, "https://"+addr+"/echo", nil)
	if err != nil {
		t.Fatalf("dial through proxy: %v", err)
	}
	t.Cleanup(func() {
		_ = sess.CloseWithError(0, "")
		_ = d.Close()
	})
	return sess
}

// datagramEchoer sends numbered datagrams and counts which come back.
type datagramEchoer struct {
	sess *webtransport.Session
	mu   sync.Mutex
	got  map[uint64]bool
	last uint64
	// inversions counts echoes that arrived after a higher-numbered one.
	inversions int
}

func newEchoer(sess *webtransport.Session) *datagramEchoer {
	e := &datagramEchoer{sess: sess, got: map[uint64]bool{}}
	go func() {
		for {
			b, err := sess.ReceiveDatagram(context.Background())
			if err != nil {
				return
			}
			if len(b) < 8 {
				continue
			}
			n := binary.BigEndian.Uint64(b)
			e.mu.Lock()
			e.got[n] = true
			if n < e.last {
				e.inversions++
			} else {
				e.last = n
			}
			e.mu.Unlock()
		}
	}()
	return e
}

func (e *datagramEchoer) send(n uint64) {
	b := make([]byte, 100)
	binary.BigEndian.PutUint64(b, n)
	_ = e.sess.SendDatagram(b)
}

func (e *datagramEchoer) has(n uint64) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.got[n]
}

func (e *datagramEchoer) count(from, to uint64) int {
	e.mu.Lock()
	defer e.mu.Unlock()
	c := 0
	for n := from; n < to; n++ {
		if e.got[n] {
			c++
		}
	}
	return c
}

// streamEcho writes payload on a fresh bidi stream and checks it comes back
// intact.
func streamEcho(t *testing.T, sess *webtransport.Session, payload []byte, within time.Duration) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), within)
	defer cancel()
	s, err := sess.OpenStreamSync(ctx)
	if err != nil {
		t.Fatal(err)
	}
	_ = s.SetDeadline(time.Now().Add(within))
	errc := make(chan error, 1)
	go func() {
		_, err := s.Write(payload)
		if err == nil {
			err = s.Close()
		}
		errc <- err
	}()
	got, err := io.ReadAll(s)
	if err != nil {
		t.Fatalf("stream echo: %v", err)
	}
	if err := <-errc; err != nil {
		t.Fatalf("stream write: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("stream echo changed: %d bytes back, %d sent", len(got), len(payload))
	}
}

func TestQUICSurvivesLossAndReordering(t *testing.T) {
	target := echoServer(t)
	p := Start(t, target, Config{Loss: 0.10, Latency: 10 * time.Millisecond, Jitter: 10 * time.Millisecond})
	sess := dial(t, p.Addr, 30*time.Second)

	// Streams are reliable over a lossy link: QUIC retransmits.
	payload := make([]byte, 256<<10)
	_, _ = rand.Read(payload)
	streamEcho(t, sess, payload, 20*time.Second)

	// Datagrams are not: each crossing loses ~10%, an echo crosses twice.
	e := newEchoer(sess)
	const n = 400
	for i := uint64(1); i <= n; i++ {
		e.send(i)
		time.Sleep(time.Millisecond) // faster than the jitter spread, so packets overtake
	}
	time.Sleep(300 * time.Millisecond)
	got := e.count(1, n+1)
	t.Logf("%s: %d/%d datagram echoes, %d inversions, stats %+v", p.Describe(), got, n, e.inversions, p.Stats())
	if got < n*60/100 || got > n*97/100 {
		t.Fatalf("%d/%d echoes: expected roughly 81%% through two 10%% crossings", got, n)
	}
	st := p.Stats()
	if st.UDPDropped == 0 || st.UDPReordered == 0 || st.UDPPassed == 0 {
		t.Fatalf("impairment did not apply: %+v", st)
	}
	if e.inversions == 0 {
		t.Fatal("jitter produced no reordering at the endpoint")
	}
}

func TestPlainRelayIsTransparent(t *testing.T) {
	target := echoServer(t)
	p := Start(t, target, Config{})
	sess := dial(t, p.Addr, 30*time.Second)
	streamEcho(t, sess, bytes.Repeat([]byte("x"), 64<<10), 10*time.Second)
	e := newEchoer(sess)
	for i := uint64(1); i <= 100; i++ {
		e.send(i)
		time.Sleep(time.Millisecond)
	}
	deadline := time.Now().Add(3 * time.Second)
	for e.count(1, 101) < 100 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := e.count(1, 101); got != 100 {
		t.Fatalf("%d/100 echoes through a zero-impairment relay", got)
	}
	if st := p.Stats(); st.UDPDropped != 0 || st.QueueDropped != 0 {
		t.Fatalf("plain relay dropped: %+v", st)
	}
}

func TestCutAndRestore(t *testing.T) {
	target := echoServer(t)
	p := Start(t, target, Config{})
	sess := dial(t, p.Addr, 5*time.Second)
	e := newEchoer(sess)

	waitEcho := func(n uint64, within time.Duration) bool {
		deadline := time.Now().Add(within)
		for time.Now().Before(deadline) {
			e.send(n)
			time.Sleep(20 * time.Millisecond)
			if e.has(n) {
				return true
			}
		}
		return false
	}
	if !waitEcho(1, 3*time.Second) {
		t.Fatal("no echo before the cut")
	}

	p.Cut()
	if !p.Stats().Severed {
		t.Fatal("Severed not reported")
	}
	for i := uint64(100); i < 120; i++ {
		e.send(i)
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(200 * time.Millisecond)
	if got := e.count(100, 120); got != 0 {
		t.Fatalf("%d datagrams crossed a cut link", got)
	}
	select {
	case <-sess.Context().Done():
		t.Fatal("session died during a short cut")
	default:
	}

	p.Restore()
	if p.Stats().Severed {
		t.Fatal("still severed after Restore")
	}
	if !waitEcho(200, 3*time.Second) {
		t.Fatal("no echo after Restore")
	}
	streamEcho(t, sess, []byte("still here"), 5*time.Second)
}

func TestCutTimesOutIdleSession(t *testing.T) {
	target := echoServer(t)
	p := Start(t, target, Config{})
	sess := dial(t, p.Addr, time.Second)
	streamEcho(t, sess, []byte("hi"), 5*time.Second)

	p.Cut()
	start := time.Now()
	select {
	case <-sess.Context().Done():
	case <-time.After(10 * time.Second):
		t.Fatal("session survived a permanent cut past its idle timeout")
	}
	if el := time.Since(start); el < 500*time.Millisecond {
		t.Fatalf("session ended after %s, before the 1s idle timeout could have fired", el)
	}
	if _, err := sess.AcceptStream(context.Background()); err == nil {
		t.Fatal("no close error")
	} else {
		var it *quic.IdleTimeoutError
		if !errors.As(err, &it) {
			t.Fatalf("closed with %T %v, want an idle timeout", err, err)
		}
	}
}

func TestTCPRelay(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				_, _ = io.Copy(c, c)
				c.Close()
			}()
		}
	}()
	p := Start(t, ln.Addr().String(), Config{Latency: 5 * time.Millisecond})
	c, err := net.Dial("tcp", p.Addr)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	msg := bytes.Repeat([]byte("hello"), 1000)
	if _, err := c.Write(msg); err != nil {
		t.Fatal(err)
	}
	got := make([]byte, len(msg))
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.ReadFull(c, got); err != nil || !bytes.Equal(got, msg) {
		t.Fatalf("tcp echo: %v", err)
	}
	if st := p.Stats(); st.TCPToServer != uint64(len(msg)) || st.TCPToClient != uint64(len(msg)) {
		t.Fatalf("tcp stats %+v", st)
	}
}
