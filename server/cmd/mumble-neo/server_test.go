package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/mumble-neo/server/internal/certs"
	"github.com/mumble-neo/server/internal/config"
	"github.com/mumble-neo/server/internal/web"
	"github.com/mumble-neo/server/internal/wire"
	"github.com/quic-go/webtransport-go"
)

func startRun(t *testing.T) (Listening, func() error) {
	t.Helper()
	c := config.Default()
	c.Listen = "127.0.0.1:0"
	c.DataDir = t.TempDir()
	c.ServerName = "run test"
	c.ServerPassword = "secret"
	ctx, cancel := context.WithCancel(context.Background())
	ready := make(chan Listening, 1)
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, c, newBackend, RunOptions{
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

	if err := probeHealth(base + "/healthz"); err != nil {
		t.Fatalf("probeHealth: %v", err)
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
	d := &webtransport.Dialer{TLSClientConfig: &tls.Config{
		InsecureSkipVerify: true, //nolint:gosec // verified by hash
		VerifyPeerCertificate: func(raw [][]byte, _ [][]*x509.Certificate) error {
			if !slices.Contains(pinned, certs.Hash(raw[0])) {
				return errors.New("not pinned")
			}
			return nil
		},
	}}
	defer d.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, sess, err := d.Dial(ctx, info.WebTransport.URL, http.Header{"Origin": {base}})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	str, err := sess.OpenStream()
	if err != nil {
		t.Fatal(err)
	}
	_ = wire.WriteStreamKind(str, wire.StreamControl)
	select {
	case <-sess.Context().Done():
	case <-time.After(5 * time.Second):
		t.Fatal("the placeholder backend did not close the session")
	}
	_, err = sess.AcceptStream(context.Background())
	var se *webtransport.SessionError
	if !errors.As(err, &se) || se.ErrorCode != webtransport.SessionErrorCode(wire.CloseUnimplemented) {
		t.Fatalf("session ended with %v, want close code %d", err, wire.CloseUnimplemented)
	}

	if err := stop(); err != nil {
		t.Fatalf("Run returned %v after cancel", err)
	}
	if _, err := client.Get(base + "/healthz"); err == nil {
		t.Error("server still answering after shutdown")
	}
}

func TestRunRejectsBadConfig(t *testing.T) {
	c := config.Default()
	c.Listen = "nonsense"
	if err := Run(context.Background(), c, newBackend, RunOptions{}); err == nil {
		t.Fatal("invalid -listen accepted")
	}
}
