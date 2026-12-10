package session_test

import (
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/session"
	"google.golang.org/protobuf/proto"
)

// TestACLOverQUIC: an administrator edits a channel ACL over a real
// session; another connected user is told to flush, loses can_enter, is
// suppressed, and regains entry with an access token.
func TestACLOverQUIC(t *testing.T) {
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
	bobSession := bob.Session() // predicates run under the client lock

	res, err := neoclient.Call[*pb.Result](ctx, alice, &pb.ChannelCreate{Parent: 0, Name: "Club"})
	if err != nil {
		t.Fatal(err)
	}
	club := res.ChannelId
	if _, err := bob.Request(ctx, &pb.UserStateChange{ChannelId: proto.Uint32(club)}); err != nil {
		t.Fatal(err)
	}

	// bob may not read or change ACLs.
	if _, err := bob.Request(ctx, &pb.AclGet{ChannelId: club}); neoclient.CodeOf(err) != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("bob AclGet: %v", err)
	}
	if _, err := bob.Request(ctx, &pb.AclSet{ChannelId: club, InheritAcls: true}); neoclient.CodeOf(err) != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("bob AclSet: %v", err)
	}

	mark := bob.Mark()
	_, err = alice.Request(ctx, &pb.AclSet{ChannelId: club, InheritAcls: true, Acls: []*pb.AclEntry{
		{ApplyHere: true, Group: proto.String("all"), Deny: uint64(model.PermEnter | model.PermSpeak)},
		{ApplyHere: true, Group: proto.String("#vip"), Grant: uint64(model.PermEnter)},
	}})
	if err != nil {
		t.Fatal(err)
	}
	neoclient.AwaitSince(t, bob, mark, 5*time.Second, func(p *pb.PermissionInfo) bool { return p.Flush })
	neoclient.AwaitSince(t, bob, mark, 5*time.Second, func(cs *pb.ChannelState) bool {
		return cs.ChannelId == club && cs.CanEnter != nil && !*cs.CanEnter
	})
	neoclient.AwaitSince(t, bob, mark, 5*time.Second, func(us *pb.UserState) bool {
		return us.Session == bobSession && us.GetSuppress()
	})
	neoclient.Await(t, alice, 5*time.Second, func(us *pb.UserState) bool {
		return us.Session == bobSession && us.GetSuppress()
	})

	st, err := neoclient.Call[*pb.AclState](ctx, alice, &pb.AclGet{ChannelId: club})
	if err != nil {
		t.Fatal(err)
	}
	var own int
	for _, e := range st.Acls {
		if !e.Inherited {
			own++
		}
	}
	if own != 2 || !st.InheritAcls {
		t.Fatalf("AclState: %v", st)
	}

	// Leave, then the lock keeps bob out until he presents the token.
	if _, err := bob.Request(ctx, &pb.UserStateChange{ChannelId: proto.Uint32(0)}); err != nil {
		t.Fatal(err)
	}
	if _, err := bob.Request(ctx, &pb.UserStateChange{ChannelId: proto.Uint32(club)}); neoclient.CodeOf(err) != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("enter locked: %v", err)
	}
	mark = bob.Mark()
	if _, err := bob.Request(ctx, &pb.TokensSet{Tokens: []string{"VIP"}}); err != nil {
		t.Fatal(err)
	}
	neoclient.AwaitSince(t, bob, mark, 5*time.Second, func(p *pb.PermissionInfo) bool { return p.Flush })
	neoclient.AwaitSince(t, bob, mark, 5*time.Second, func(cs *pb.ChannelState) bool {
		return cs.ChannelId == club && cs.GetCanEnter()
	})
	if _, err := bob.Request(ctx, &pb.UserStateChange{ChannelId: proto.Uint32(club)}); err != nil {
		t.Fatalf("enter with token: %v", err)
	}

	q, err := neoclient.Call[*pb.QueryUsersResult](ctx, bob, &pb.QueryUsers{Ids: []uint32{42}, Names: []string{"nobody"}})
	if err != nil || len(q.Ids) != 0 {
		t.Fatalf("QueryUsers: %v %v", q, err)
	}
	if v := bob.Violations(); len(v) != 0 {
		t.Fatalf("protocol violations: %v", v)
	}
}
