package libneo

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"errors"
	"math/big"
	"net"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/quic-go/webtransport-go"

	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// --- the dial race (web/src/net/dial.test.ts's cases) -------------------------

type fakeConn struct {
	conn
	name   string
	closed chan struct{}
}

func newFake(name string) *fakeConn { return &fakeConn{name: name, closed: make(chan struct{})} }

func (f *fakeConn) CloseWithError(webtransport.SessionErrorCode, string) error {
	select {
	case <-f.closed:
	default:
		close(f.closed)
	}
	return nil
}

func after(d time.Duration, c *fakeConn, err error) pathDialer {
	return func(ctx context.Context) (conn, error) {
		select {
		case <-time.After(d):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		if err != nil {
			return nil, err
		}
		return c, nil
	}
}

func TestRaceQUICWins(t *testing.T) {
	q, r := newFake("quic"), newFake("relay")
	d, err := race(context.Background(), after(10*time.Millisecond, q, nil), after(0, r, nil), "https://x/neo/v1", time.Second, false)
	if err != nil || d.c != q || d.fallback != "" {
		t.Fatalf("got %v %+v", err, d)
	}
}

func TestRaceRelayAfterDelay(t *testing.T) {
	q, r := newFake("quic"), newFake("relay")
	start := time.Now()
	d, err := race(context.Background(), after(time.Second, q, nil), after(0, r, nil), "https://x/neo/v1", 50*time.Millisecond, false)
	if err != nil || d.c != r {
		t.Fatalf("got %v %+v", err, d)
	}
	if el := time.Since(start); el < 50*time.Millisecond || el > 500*time.Millisecond {
		t.Fatalf("relay won after %s", el)
	}
	if !strings.Contains(d.fallback, "was not ready after") {
		t.Fatalf("fallback reason %q", d.fallback)
	}
}

func TestRaceRelayAtOnceWhenQUICFails(t *testing.T) {
	r := newFake("relay")
	start := time.Now()
	d, err := race(context.Background(), after(0, nil, errors.New("udp blocked")), after(0, r, nil), "https://x/neo/v1", time.Hour, false)
	if err != nil || d.c != r || time.Since(start) > time.Second {
		t.Fatalf("got %v %+v after %s", err, d, time.Since(start))
	}
	if !strings.Contains(d.fallback, "udp blocked") {
		t.Fatalf("fallback reason %q", d.fallback)
	}
}

func TestRaceBothFail(t *testing.T) {
	_, err := race(context.Background(), after(0, nil, errors.New("q")), after(0, nil, errors.New("r")), "https://x/neo/v1", time.Hour, false)
	var de *dialError
	if !errors.As(err, &de) || de.quic == nil || de.relay == nil {
		t.Fatalf("err %v", err)
	}
	if f := classify(err); f.code != "unreachable" || f.fatal {
		t.Fatalf("classified %+v", f)
	}
}

func TestRaceLateLoserIsClosed(t *testing.T) {
	q, r := newFake("quic"), newFake("relay")
	// The relay wins; QUIC connects later anyway (it ignores the cancel).
	slowQUIC := func(ctx context.Context) (conn, error) {
		time.Sleep(100 * time.Millisecond)
		return q, nil
	}
	d, err := race(context.Background(), slowQUIC, after(0, r, nil), "https://x/neo/v1", 10*time.Millisecond, false)
	if err != nil || d.c != r {
		t.Fatalf("got %v %+v", err, d)
	}
	select {
	case <-q.closed:
	case <-time.After(2 * time.Second):
		t.Fatal("the late QUIC session was left open")
	}
}

func TestRaceSinglePath(t *testing.T) {
	r := newFake("relay")
	d, err := race(context.Background(), nil, after(0, r, nil), "", time.Hour, true)
	if err != nil || d.c != r || !strings.Contains(d.fallback, "forced") {
		t.Fatalf("forced relay: %v %+v", err, d)
	}
	q := newFake("quic")
	d, err = race(context.Background(), after(0, q, nil), nil, "", time.Hour, false)
	if err != nil || d.c != q || d.fallback != "" {
		t.Fatalf("quic only: %v %+v", err, d)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := race(ctx, after(time.Hour, q, nil), after(time.Hour, r, nil), "", time.Hour, false); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled race: %v", err)
	}
}

// --- info ---------------------------------------------------------------------

func TestBaseURL(t *testing.T) {
	for in, want := range map[string]string{
		"example.org":              "https://example.org:443",
		"example.org:9000":         "https://example.org:9000",
		" 10.0.0.1:443/ ":          "https://10.0.0.1:443",
		"[::1]:8443":               "https://[::1]:8443",
		"::1":                      "https://[::1]:443",
		"[::1]":                    "https://[::1]:443",
		"https://example.org":      "https://example.org",
		"https://example.org:1/x/": "https://example.org:1",
		"http://example.org":       "",
		"":                         "",
	} {
		u, err := baseURL(in)
		got := ""
		if err == nil {
			got = u.String()
		}
		if got != want {
			t.Errorf("baseURL(%q) = %q (%v), want %q", in, got, err, want)
		}
	}
}

func TestParseInfo(t *testing.T) {
	h := sha256.Sum256([]byte("cert"))
	good := `{"name":"n","version":"v","protocol":1,"webtransport":{"url":"https://h:1/neo/v1","certHashes":["` +
		b64(h[:]) + `"],"certNotAfter":"2026-01-02T03:04:05Z"},"relay":{"url":"/neo/v1/ws"},"passwordRequired":true,"maxUsers":5}`
	i, err := parseInfo([]byte(good), "https://h:1/api/v1/info")
	if err != nil {
		t.Fatal(err)
	}
	if i.name != "n" || i.url != "https://h:1/neo/v1" || len(i.certHashes) != 1 || i.certHashes[0] != h ||
		i.relayURL != "wss://h:1/neo/v1/ws" || !i.passwordRequired || i.maxUsers != 5 {
		t.Fatalf("parsed %+v", i)
	}
	p := i.proto()
	if !p.HasRelay || p.WebtransportUrl != i.url || p.InfoProtocol != 1 || len(p.CertHashes) != 1 ||
		!bytes.Equal(p.CertHashes[0], h[:]) || p.CertNotAfterUnix != time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC).Unix() {
		t.Fatalf("proto %+v", p)
	}
	for name, body := range map[string]string{
		"not json": `{`,
		"no proto": `{"name":"n","version":"v","webtransport":{"url":"https://h/neo/v1"}}`,
		"http url": `{"name":"n","version":"v","protocol":1,"webtransport":{"url":"http://h/neo/v1"}}`,
		"bad hash": `{"name":"n","version":"v","protocol":1,"webtransport":{"url":"https://h/neo/v1","certHashes":["AAAA"]}}`,
		"no name":  `{"version":"v","protocol":1,"webtransport":{"url":"https://h/neo/v1"}}`,
	} {
		if _, err := parseInfo([]byte(body), "https://h/api/v1/info"); err == nil {
			t.Errorf("%s: accepted", name)
		} else if f := classify(err); f.fatal || f.code != "protocol-error" {
			t.Errorf("%s: classified %+v", name, f)
		}
	}
	_, err = parseInfo([]byte(`{"name":"n","version":"v","protocol":2,"webtransport":{"url":"https://h/neo/v1"}}`), "https://h/api/v1/info")
	if f := classify(err); !f.fatal || f.code != "protocol-mismatch" {
		t.Fatalf("protocol 2: %+v", f)
	}
	// A relay URL that is not TLS is ignored (QUIC alone).
	i, err = parseInfo([]byte(`{"name":"n","version":"v","protocol":1,"webtransport":{"url":"https://h/neo/v1"},"relay":{"url":"ws://h/x"}}`), "https://h/api/v1/info")
	if err != nil || i.relayURL != "" {
		t.Fatalf("ws relay: %v %q", err, i.relayURL)
	}
}

// --- trust --------------------------------------------------------------------

func selfSigned(t *testing.T, host string, notBefore, notAfter time.Time) *x509.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: host},
		NotBefore: notBefore, NotAfter: notAfter, IPAddresses: []net.IP{net.ParseIP(host)},
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	c, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestVerifyHTTPS(t *testing.T) {
	now := time.Now()
	cert := selfSigned(t, "127.0.0.1", now.Add(-time.Hour), now.Add(time.Hour))
	sum := sha256.Sum256(cert.Raw)
	empty := x509.NewCertPool()
	chain := []*x509.Certificate{cert}

	var uc *UntrustedCertError
	err := verifyHTTPS(chain, "127.0.0.1", empty, nil, now)
	if !errors.As(err, &uc) || uc.SHA256 != sum || uc.PinMismatch || uc.Reason != "self-signed" {
		t.Fatalf("no pin: %v", err)
	}
	p := uc.Proto()
	if string(p.Sha256) != string(sum[:]) || len(p.Der) == 0 || p.Subject != "127.0.0.1" || !slices.Contains(p.IpAddresses, "127.0.0.1") {
		t.Fatalf("proto %+v", p)
	}
	if f := classify(err); !f.fatal || f.code != "untrusted-cert" || f.untrusted == nil {
		t.Fatalf("classified %+v", f)
	}
	other := sha256.Sum256([]byte("other"))
	if err := verifyHTTPS(chain, "127.0.0.1", empty, [][]byte{other[:]}, now); !errors.As(err, &uc) || !uc.PinMismatch {
		t.Fatalf("wrong pin: %v", err)
	}
	if err := verifyHTTPS(chain, "127.0.0.1", empty, [][]byte{other[:], sum[:]}, now); err != nil {
		t.Fatalf("pinned: %v", err)
	}
	// Trusted by the roots: no pin needed.
	roots := x509.NewCertPool()
	roots.AddCert(cert)
	if err := verifyHTTPS(chain, "127.0.0.1", roots, nil, now); err != nil {
		t.Fatalf("trusted: %v", err)
	}
	old := selfSigned(t, "127.0.0.1", now.Add(-2*time.Hour), now.Add(-time.Hour))
	if err := verifyHTTPS([]*x509.Certificate{old}, "127.0.0.1", empty, nil, now); !errors.As(err, &uc) || uc.Reason != "expired" {
		t.Fatalf("expired: %v", err)
	}
}

func TestVerifyCertHash(t *testing.T) {
	now := time.Now()
	short := selfSigned(t, "127.0.0.1", now.Add(-time.Hour), now.Add(24*time.Hour))
	long := selfSigned(t, "127.0.0.1", now.Add(-time.Hour), now.Add(30*24*time.Hour))
	hs, hl := sha256.Sum256(short.Raw), sha256.Sum256(long.Raw)
	if err := verifyCertHash([][]byte{short.Raw}, [][32]byte{hs}, now); err != nil {
		t.Fatal(err)
	}
	if err := verifyCertHash([][]byte{short.Raw}, [][32]byte{hl}, now); err == nil {
		t.Fatal("unlisted hash accepted")
	}
	if err := verifyCertHash([][]byte{long.Raw}, [][32]byte{hl}, now); err == nil {
		t.Fatal("a 30-day certificate accepted (browser rule: 14 days)")
	}
}

// --- the rest -----------------------------------------------------------------

func TestBackoffDelay(t *testing.T) {
	for n, base := range map[int]float64{0: 500, 1: 1000, 3: 4000, 5: 15000, 40: 15000} {
		for i := 0; i < 50; i++ {
			d := float64(backoffDelay(n) / time.Millisecond)
			if d < base*0.8-1 || d > base*1.2+1 {
				t.Fatalf("backoff(%d) = %v ms, want %v ±20%%", n, d, base)
			}
		}
	}
}

func TestCapabilities(t *testing.T) {
	got := capabilities(&lnpb.ClientConfig{Capabilities: []string{"x", capScreenShare, "x"}}, false)
	if !slices.Equal(got, []string{"x", wire.CapE2eeAudio}) {
		t.Fatalf("capabilities %v", got)
	}
	if got := capabilities(&lnpb.ClientConfig{}, false); !slices.Equal(got, []string{wire.CapE2eeAudio}) {
		t.Fatalf("default capabilities %v", got)
	}
	// camera-v1 only when the core carries camera video for this client;
	// the app's own camera-v1 is dropped otherwise. screen-share-v2 never.
	cfg := &lnpb.ClientConfig{Capabilities: []string{wire.CapCamera, capScreenShare}}
	if got := capabilities(cfg, false); !slices.Equal(got, []string{wire.CapE2eeAudio}) {
		t.Fatalf("camera-v1 announced without the opt-in: %v", got)
	}
	if got := capabilities(cfg, true); !slices.Equal(got, []string{wire.CapE2eeAudio, wire.CapCamera}) {
		t.Fatalf("camera capabilities %v", got)
	}
}

func TestClassify(t *testing.T) {
	for name, tc := range map[string]struct {
		err   error
		code  string
		fatal bool
		close uint32
	}{
		"wrong password": {&rejectError{reason: pb.RejectReason_REJECT_REASON_WRONG_SERVER_PASSWORD}, "wrong-password", true, 103},
		"server full":    {&rejectError{reason: pb.RejectReason_REJECT_REASON_SERVER_FULL}, "server-full", false, 105},
		"kicked":         {&closeError{code: wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_KICKED), remote: true}, "kicked", true, 201},
		"replaced":       {&closeError{code: 204, remote: true}, "session-replaced", true, 204},
		"shutdown":       {&closeError{code: 205, remote: true}, "closed", false, 205},
		"reject close":   {&closeError{code: 106, remote: true}, "banned", true, 106},
		"unimplemented":  {&closeError{code: 4, remote: true}, "unimplemented", true, 4},
		"local":          {&closeError{err: errors.New("idle")}, "closed", false, 0},
		"no pong":        {errNoResponse, "closed", false, 0},
		"sign":           {&signError{err: errors.New("locked")}, "sign-failed", true, 0},
		"mismatch":       {&mismatchError{server: 3}, "protocol-mismatch", true, 0},
		"other":          {errors.New("boom"), "closed", false, 0},
	} {
		f := classify(tc.err)
		if f.code != tc.code || f.fatal != tc.fatal || f.closeCode != tc.close || f.msg == "" {
			t.Errorf("%s: %+v", name, f)
		}
	}
	f := classify(&rejectError{reason: pb.RejectReason_REJECT_REASON_BANNED, message: "spam", banExpires: 99})
	if f.banUntil != 99 || !strings.Contains(f.msg, "spam") {
		t.Fatalf("ban %+v", f)
	}
}

func TestMonoNowAdvances(t *testing.T) {
	a := MonoNow()
	time.Sleep(2 * time.Millisecond)
	if b := MonoNow(); b <= a || b-a < uint64(time.Millisecond) {
		t.Fatalf("MonoNow %d then %d", a, b)
	}
}

func b64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }
