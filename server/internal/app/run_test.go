package app

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/certs"
	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/mumble/classictest"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/transport"
	"github.com/thenets/mumble-neo/server/internal/web"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

func startRun(t *testing.T, configure ...func(*config.Config)) (Listening, func() error) {
	t.Helper()
	c := config.Default()
	c.Listen = "127.0.0.1:0"
	c.DataDir = t.TempDir()
	c.ServerName = "run test"
	c.ServerPassword = "secret"
	// The classic Mumble gateway on a free port, never the shared 64738.
	c.ClassicListen = "127.0.0.1:0"
	for _, f := range configure {
		f(&c)
	}
	ctx, cancel := context.WithCancel(context.Background())
	ready := make(chan Listening, 1)
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, c, NewSessionBackend, RunOptions{
			Version: "v-test", Commit: "c0ffee",
			Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
			Ready:  func(l Listening) { ready <- l },
		})
	}()
	select {
	case l := <-ready:
		stop := sync.OnceValue(func() error {
			cancel()
			select {
			case err := <-done:
				return err
			case <-time.After(10 * time.Second):
				return errors.New("Run did not return after cancel")
			}
		})
		t.Cleanup(func() { _ = stop() })
		return l, stop
	case err := <-done:
		cancel()
		t.Fatalf("Run: %v", err)
	case <-time.After(10 * time.Second):
		cancel()
		t.Fatal("server never became ready")
	}
	return Listening{}, nil
}

func insecureClient() *http.Client {
	return &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, //nolint:gosec // test against a self-signed cert
	}}
}

func TestRunServesInfoHealthAndWebTransport(t *testing.T) {
	l, stop := startRun(t)
	port := l.TCP.String()
	if l.UDP.String() != port {
		t.Fatalf("TCP %s and UDP %s are not the same address", l.TCP, l.UDP)
	}
	base := "https://" + port
	client := insecureClient()

	rsp, err := client.Get(base + "/api/v1/info")
	if err != nil {
		t.Fatal(err)
	}
	var info web.Info
	if err := json.NewDecoder(rsp.Body).Decode(&info); err != nil {
		t.Fatal(err)
	}
	rsp.Body.Close()
	_, p, _ := net.SplitHostPort(port)
	if got, want := rsp.Header.Get("Alt-Svc"), `h3=":`+p+`"; ma=86400`; got != want {
		t.Errorf("Alt-Svc = %q, want %q", got, want)
	}
	if info.Name != "run test" || info.Version != "v-test" || !info.PasswordRequired || info.Protocol != 1 ||
		info.WebTransport.URL != base+"/neo/v1" || len(info.WebTransport.CertHashes) != 2 || info.WebTransport.CertNotAfter == "" {
		t.Fatalf("info = %+v", info)
	}

	if rsp, err := client.Get(base + "/healthz"); err != nil {
		t.Fatalf("healthz: %v", err)
	} else if rsp.Body.Close(); rsp.StatusCode != http.StatusOK {
		t.Fatalf("healthz: %s", rsp.Status)
	}

	// Dial WebTransport trusting only the advertised hashes, as a browser does.
	var pinned [][32]byte
	for _, h := range info.WebTransport.CertHashes {
		b, err := base64.StdEncoding.DecodeString(h)
		if err != nil || len(b) != 32 {
			t.Fatalf("bad hash %q", h)
		}
		pinned = append(pinned, [32]byte(b))
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cl, err := neoclient.Dial(ctx, info.WebTransport.URL, neoclient.Options{
		Name: "runner", Password: "secret", CertHashes: pinned, Origin: base,
	})
	if err != nil {
		t.Fatalf("join: %v", err)
	}
	if cl.Session() == 0 {
		t.Fatal("no session after sync")
	}
	_, err = neoclient.Dial(ctx, info.WebTransport.URL, neoclient.Options{
		Name: "nopw", CertHashes: pinned, Origin: base,
	})
	var rj *neoclient.RejectError
	if !errors.As(err, &rj) || rj.Reason != pb.RejectReason_REJECT_REASON_WRONG_SERVER_PASSWORD ||
		rj.Code != wire.RejectCode(pb.RejectReason_REJECT_REASON_WRONG_SERVER_PASSWORD) {
		t.Fatalf("join without password: %v", err)
	}
	cl.Close()

	if err := stop(); err != nil {
		t.Fatalf("Run returned %v after cancel", err)
	}
	if _, err := client.Get(base + "/healthz"); err == nil {
		t.Error("server still answering after shutdown")
	}
}

// The server as Run builds it limits connection attempts per client IP
// (docs/protocol.md): past the default burst, the relay endpoint answers 429.
// The requests carry no Sec-WebSocket-Key, so the ones the limiter lets
// through fail the upgrade (400) without opening a session.
func TestRunLimitsConnectsPerIP(t *testing.T) {
	l, _ := startRun(t)
	base := "https://" + l.TCP.String()
	client := insecureClient()
	statuses := map[int]int{}
	for range transport.DefaultConnectBurst + 1 {
		req, err := http.NewRequest(http.MethodGet, base+web.RelayPath, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Connection", "Upgrade")
		req.Header.Set("Upgrade", "websocket")
		req.Header.Set("Sec-WebSocket-Protocol", transport.RelaySubprotocol)
		req.Header.Set("Origin", base)
		rsp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		rsp.Body.Close()
		statuses[rsp.StatusCode]++
	}
	if statuses[http.StatusBadRequest] != transport.DefaultConnectBurst || statuses[http.StatusTooManyRequests] != 1 {
		t.Fatalf("statuses = %v, want %d x 400 then 1 x 429", statuses, transport.DefaultConnectBurst)
	}
}

// The classic Mumble gateway runs with the server: it serves the HTTPS
// listener's certificate (the long-lived one, not the rotating QUIC one)
// and admits a classic client through to the session backend.
func TestRunServesClassicMumble(t *testing.T) {
	l, _ := startRun(t)
	if l.Classic == nil {
		t.Fatal("no classic gateway address")
	}
	conn, err := tls.Dial("tcp", l.Classic.String(), &tls.Config{InsecureSkipVerify: true}) //nolint:gosec // self-signed
	if err != nil {
		t.Fatal(err)
	}
	got := conn.ConnectionState().PeerCertificates[0].Raw
	conn.Close()
	want, err := l.TCPCerts.GetCertificate(&tls.ClientHelloInfo{})
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want.Certificate[0]) {
		t.Fatal("the classic gateway does not serve the HTTPS certificate")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c, err := classictest.Dial(ctx, classictest.Config{Addr: l.Classic.String(), Username: "classic", Password: "secret"})
	if err != nil {
		t.Fatalf("classic join: %v", err)
	}
	defer c.Close()
	if c.Session() == 0 {
		t.Fatal("no session")
	}
}

// -mumble-classic-tls-cert puts a certificate of its own (a migrated
// murmur's) on the classic port, and leaves HTTPS alone.
func TestRunClassicCertificate(t *testing.T) {
	dir := t.TempDir()
	certPath, keyPath := filepath.Join(dir, "murmur.pem"), filepath.Join(dir, "murmur.key")
	if err := certs.Ensure(certPath, keyPath); err != nil {
		t.Fatal(err)
	}
	l, _ := startRun(t, func(c *config.Config) { c.ClassicTLSCert, c.ClassicTLSKey = certPath, keyPath })
	conn, err := tls.Dial("tcp", l.Classic.String(), &tls.Config{InsecureSkipVerify: true}) //nolint:gosec // self-signed
	if err != nil {
		t.Fatal(err)
	}
	got := conn.ConnectionState().PeerCertificates[0].Raw
	conn.Close()
	want, err := tls.LoadX509KeyPair(certPath, keyPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want.Certificate[0]) {
		t.Fatal("the classic port does not serve -mumble-classic-tls-cert")
	}
	https, err := l.TCPCerts.GetCertificate(&tls.ClientHelloInfo{})
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(https.Certificate[0], got) {
		t.Fatal("HTTPS took the classic certificate too")
	}
}

// -http-listen serves the same site in plain HTTP for a reverse proxy on the
// same machine that terminated TLS (an HTTP tunnel or export), the relay
// included: a session through such a proxy is admitted.
func TestRunPlainHTTPBehindProxy(t *testing.T) {
	l, _ := startRun(t, func(c *config.Config) {
		c.HTTPListen = "127.0.0.1:0"
		c.TrustedProxies = []string{"127.0.0.1"}
	})
	if l.HTTP == nil {
		t.Fatal("no -http-listen address")
	}
	resp, err := http.Get("http://" + l.HTTP.String() + "/api/v1/info")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("info over plain HTTP: %s", resp.Status)
	}

	upstream := &url.URL{Scheme: "http", Host: l.HTTP.String()}
	proxy := httptest.NewTLSServer(&httputil.ReverseProxy{Rewrite: func(r *httputil.ProxyRequest) {
		r.SetURL(upstream)
		r.SetXForwarded()
	}})
	t.Cleanup(proxy.Close)
	addr := strings.TrimPrefix(proxy.URL, "https://")
	c, err := neoclient.Dial(context.Background(), "wss://"+addr+"/neo/v1/ws", neoclient.Options{
		Name: "proxied", Password: "secret", Origin: proxy.URL, InsecureSkipVerify: true,
	})
	if err != nil {
		t.Fatalf("relay through the plain HTTP listener: %v", err)
	}
	c.Close()
}

func TestRunRejectsBadConfig(t *testing.T) {
	c := config.Default()
	c.Listen = "nonsense"
	if err := Run(context.Background(), c, NewSessionBackend, RunOptions{}); err == nil {
		t.Fatal("invalid -listen accepted")
	}
}
