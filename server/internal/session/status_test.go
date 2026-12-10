package session_test

import (
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/session"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// TestServerStatusOverQUIC: an admin gets live numbers (its own control
// and voice traffic counted, its session listed by name), a plain user
// gets PERMISSION_DENIED, and the request is rate limited.
func TestServerStatusOverQUIC(t *testing.T) {
	t.Parallel()
	key, err := identity.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	spki, err := identity.MarshalPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	s := startServer(t, func(c *config.Config, _ *session.Options) {
		c.AdminFingerprints = []string{string(identity.Fingerprint(spki))}
	})
	aopts := s.opts("alice", 1)
	aopts.Key = key
	alice := neoclient.Join(t, s.url, aopts)
	bob := neoclient.Join(t, s.url, s.opts("bob", 2))
	ctx := ctxT(t)

	if _, err := bob.Request(ctx, &pb.ServerStatusGet{}); neoclient.CodeOf(err) != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("bob: %v", err)
	}

	for range 5 {
		if err := alice.SendProbe(wire.TargetLoopback); err != nil {
			t.Fatal(err)
		}
	}
	alice.AwaitProbe(t, alice.Session(), 1, 5*time.Second)

	// The sampler runs once a second: wait for one that saw the voice.
	var st *pb.ServerStatus
	deadline := time.Now().Add(8 * time.Second)
	for {
		st, err = neoclient.Call[*pb.ServerStatus](ctx, alice, &pb.ServerStatusGet{})
		if err != nil {
			t.Fatal(err)
		}
		if st.Network.GetTotal().GetInTotal() > 0 && kindTotal(st, "voice") > 0 && len(st.Network.Sessions) == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("no traffic counted: %v", st.Network)
		}
		time.Sleep(600 * time.Millisecond)
	}
	if st.Overview.Users != 2 || st.Overview.SessionsQuic != 2 || st.Load.Goroutines == 0 || st.Load.Cores == 0 || st.UptimeSecs > 60 {
		t.Fatalf("overview %v load %v", st.Overview, st.Load)
	}
	names := map[string]bool{}
	for _, ss := range st.Network.Sessions {
		names[ss.Name] = true
		if ss.Transport != pb.SessionTransport_SESSION_TRANSPORT_QUIC || ss.InTotal == 0 {
			t.Fatalf("session %v", ss)
		}
	}
	if !names["alice"] || !names["bob"] {
		t.Fatalf("names %v", names)
	}

	// 2/s, burst 5: a burst of 10 gets some RATE_LIMITED.
	limited := 0
	for range 10 {
		if _, err := alice.Request(ctx, &pb.ServerStatusGet{}); neoclient.CodeOf(err) == pb.Code_CODE_RATE_LIMITED {
			limited++
		}
	}
	if limited == 0 {
		t.Fatal("no request was rate limited")
	}
	if s.m.Monitor().Events.RateLimited.Load() == 0 {
		t.Fatal("rate limit not counted")
	}
}

func kindTotal(st *pb.ServerStatus, name string) uint64 {
	for _, k := range st.Network.GetKinds() {
		if k.Name == name {
			return k.InTotal + k.OutTotal
		}
	}
	return 0
}
