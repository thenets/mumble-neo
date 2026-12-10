package session_test

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/session"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

func newKey(t *testing.T) *ecdsa.PrivateKey {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

// TestRegistrationOverQUIC: self-registration survives a reconnect (and
// skips the server password), a link code admits a second device as the
// same account (replacing the first session), and the bootstrap token makes
// an admin exactly once.
func TestRegistrationOverQUIC(t *testing.T) {
	t.Parallel()
	s := startServer(t, func(c *config.Config, _ *session.Options) { c.ServerPassword = "pw" })
	ctx := ctxT(t)

	laptop := newKey(t)
	o := s.opts("alice", 1)
	o.Key, o.Password = laptop, "pw"
	alice := neoclient.Join(t, s.url, o)
	res, err := neoclient.Call[*pb.Result](ctx, alice, &pb.RegisterUser{})
	if err != nil || res.Session != alice.Session() {
		t.Fatalf("register: %v %v", res, err)
	}
	alice.AwaitState(t, 5*time.Second, "own user_id", func(st *neoclient.State) bool {
		u := st.UserNamed("alice")
		return u != nil && u.GetUserId() != 0
	})
	uid := alice.UserNamed("alice").GetUserId()
	alice.Close()

	// Reconnect with the same key, no password, another requested name.
	o = s.opts("someone-else", 1)
	o.Key = laptop
	alice = neoclient.Join(t, s.url, o)
	if me := alice.UserNamed("alice"); me == nil || me.Session != alice.Session() || me.GetUserId() != uid {
		t.Fatalf("rejoined as %v", me)
	}

	// Link a phone.
	kc, err := neoclient.Call[*pb.KeyLinkCode](ctx, alice, &pb.KeyLinkCreate{})
	if err != nil || kc.Code == "" {
		t.Fatalf("link code: %v %v", kc, err)
	}
	o = s.opts("phone", 2)
	o.LinkCode = kc.Code
	phone := neoclient.Join(t, s.url, o)
	if me := phone.UserNamed("alice"); me == nil || me.Session != phone.Session() || me.GetUserId() != uid {
		t.Fatalf("phone admitted as %v", me)
	}
	select {
	case <-alice.Closed():
		if ce := alice.CloseErr(); ce == nil || ce.Code != wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_REPLACED) {
			t.Fatalf("laptop closed with %v", ce)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("laptop session not replaced")
	}
	keys, err := neoclient.Call[*pb.KeyListResult](ctx, phone, &pb.KeyList{})
	if err != nil || len(keys.Fingerprints) != 2 {
		t.Fatalf("keys: %v %v", keys, err)
	}
	// The code is single use.
	o = s.opts("tablet", 3)
	o.LinkCode, o.Password = kc.Code, "pw"
	if rj := neoclient.JoinRejected(t, s.url, o); rj.Reason != pb.RejectReason_REJECT_REASON_INVALID_LINK_CODE {
		t.Fatalf("code reuse: %v", rj)
	}

	// Bootstrap admin (startServer arms "tok").
	o = s.opts("boss", 4)
	o.AdminToken = "tok"
	boss := neoclient.Join(t, s.url, o)
	if _, err := neoclient.Call[*pb.Result](ctx, phone, &pb.ChannelCreate{Name: "Denied"}); neoclient.CodeOf(err) != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("plain user creates a channel: %v", err)
	}
	cr, err := neoclient.Call[*pb.Result](ctx, boss, &pb.ChannelCreate{Name: "Lobby"})
	if err != nil || cr.ChannelId == 0 {
		t.Fatalf("admin creates a channel: %v %v", cr, err)
	}
	list, err := neoclient.Call[*pb.UserList](ctx, boss, &pb.UserListGet{})
	if err != nil || len(list.Users) != 2 {
		t.Fatalf("user list: %v %v", list, err)
	}
	o = s.opts("eve", 5)
	o.AdminToken, o.Password = "tok", "pw"
	if rj := neoclient.JoinRejected(t, s.url, o); rj.Reason != pb.RejectReason_REJECT_REASON_INVALID_LINK_CODE {
		t.Fatalf("token reuse: %v", rj)
	}
}
