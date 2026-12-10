package neotest_test

import (
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/neotest"
	"github.com/thenets/mumble-neo/server/internal/web"
)

func getInfo(t *testing.T, s *neotest.Server) web.Info {
	t.Helper()
	c := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, //nolint:gosec // self-signed dev cert
	}}
	rsp, err := c.Get(s.InfoURL)
	if err != nil {
		t.Fatal(err)
	}
	defer rsp.Body.Close()
	var info web.Info
	if err := json.NewDecoder(rsp.Body).Decode(&info); err != nil {
		t.Fatal(err)
	}
	return info
}

func TestStartRestart(t *testing.T) {
	s := neotest.Start(t, neotest.Options{Configure: func(c *config.Config) { c.ServerName = "harness" }})
	if s.AdminToken == "" || s.BootstrapToken() != s.AdminToken {
		t.Fatalf("bootstrap token: field %q, accessor %q", s.AdminToken, s.BootstrapToken())
	}
	info := getInfo(t, s)
	if info.Name != "harness" || info.WebTransport.URL != s.URL || len(info.WebTransport.CertHashes) != len(s.CertHashes) {
		t.Fatalf("info %+v vs server %+v", info, s)
	}
	if got := base64.StdEncoding.EncodeToString(s.CertHashes[0][:]); got != info.WebTransport.CertHashes[0] {
		t.Fatalf("cert hash %s, info says %s", got, info.WebTransport.CertHashes[0])
	}

	a := s.Client(t, "alice")
	if a.Session() == 0 {
		t.Fatal("no session")
	}
	addr, hashes := s.Addr, s.CertHashes
	s.Restart(t)
	if s.Addr != addr {
		t.Fatalf("restart moved the server from %s to %s", addr, s.Addr)
	}
	if s.CertHashes[0] == hashes[0] {
		t.Error("QUIC certificate not regenerated on restart")
	}
	if ce, err := a.AwaitClose(10 * time.Second); err != nil || ce == nil {
		t.Fatalf("old session not closed by the restart: %v %v", ce, err)
	}
	b := s.Client(t, "bob")
	if b.Session() == 0 {
		t.Fatal("no session after restart")
	}
	// The token was not spent, so it is still armed after the restart (the
	// database is no longer fresh, but the hash is persisted).
	if s.Manager() == nil {
		t.Fatal("no manager while running")
	}
	s.Kill()
	if s.Manager() != nil {
		t.Fatal("manager after Kill")
	}
}

func TestMemory(t *testing.T) {
	s := neotest.Start(t, neotest.Options{Memory: true})
	s.Client(t, "alice")
	s.Restart(t)
	s.Client(t, "alice")
}
