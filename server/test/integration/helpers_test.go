package integration

import (
	"context"
	"crypto/ecdsa"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/neotest"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

// wait bounds every "this should happen" assertion; quiet is how long an
// "this must not happen" assertion watches.
const (
	wait  = 10 * time.Second
	quiet = 600 * time.Millisecond
)

func ctx(t testing.TB) context.Context {
	c, cancel := context.WithTimeout(context.Background(), wait)
	t.Cleanup(cancel)
	return c
}

// world is a server plus an identity configured as superuser
// (-admin-fingerprints), so tests can build channel trees without depending
// on registration or ACL handlers.
type world struct {
	*neotest.Server
	adminKey *ecdsa.PrivateKey
}

func newWorld(t *testing.T, opts ...neotest.Options) *world {
	t.Helper()
	key, err := identity.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	spki, err := identity.MarshalPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	var o neotest.Options
	if len(opts) > 0 {
		o = opts[0]
	}
	user := o.Configure
	o.Configure = func(c *config.Config) {
		c.AdminFingerprints = []string{string(identity.Fingerprint(spki))}
		if user != nil {
			user(c)
		}
	}
	return &world{Server: neotest.Start(t, o), adminKey: key}
}

// admin joins with the superuser identity.
func (w *world) admin(t *testing.T, name string, opts ...neoclient.Options) *neoclient.Client {
	t.Helper()
	var o neoclient.Options
	if len(opts) > 0 {
		o = opts[0]
	}
	o.Key = w.adminKey
	return w.Client(t, name, o)
}

// probe joins a voice peer whose frames carry probe id.
func (w *world) probe(t *testing.T, name string, id byte, opts ...neoclient.Options) *neoclient.Client {
	t.Helper()
	var o neoclient.Options
	if len(opts) > 0 {
		o = opts[0]
	}
	o.ProbeID = id
	return w.Client(t, name, o)
}

// mkChannel creates a permanent channel and returns its id.
func mkChannel(t *testing.T, c *neoclient.Client, parent uint32, name string) uint32 {
	t.Helper()
	r, err := neoclient.Call[*pb.Result](ctx(t), c, &pb.ChannelCreate{Parent: parent, Name: name})
	if err != nil {
		t.Fatalf("create channel %q: %v", name, err)
	}
	if r.ChannelId == 0 {
		t.Fatalf("create channel %q: no channel id in %v", name, r)
	}
	return r.ChannelId
}

func link(t *testing.T, c *neoclient.Client, a, b uint32) {
	t.Helper()
	if _, err := c.Request(ctx(t), &pb.ChannelUpdate{ChannelId: a, LinksAdd: []uint32{b}}); err != nil {
		t.Fatalf("link %d-%d: %v", a, b, err)
	}
}

// move puts c into channel ch and waits until every observer sees it there.
func move(t *testing.T, c *neoclient.Client, ch uint32, observers ...*neoclient.Client) {
	t.Helper()
	if err := c.JoinChannel(ctx(t), ch); err != nil {
		t.Fatalf("move %s to %d: %v", c.Self().GetName(), ch, err)
	}
	sess := c.Session()
	for _, o := range append(observers, c) {
		o.AwaitState(t, wait, "user in channel", func(s *neoclient.State) bool {
			u := s.Users[sess]
			return u != nil && u.GetChannelId() == ch
		})
	}
}

// change sends a UserStateChange about the caller and waits for its Result.
func change(t *testing.T, c *neoclient.Client, m *pb.UserStateChange) {
	t.Helper()
	m.Session = c.Session()
	if _, err := c.Request(ctx(t), m); err != nil {
		t.Fatalf("%s: UserStateChange %v: %v", c.Self().GetName(), m, err)
	}
}

func setTarget(t *testing.T, c *neoclient.Client, id uint32, targets ...*pb.VoiceTargetSet_Target) {
	t.Helper()
	if _, err := c.Request(ctx(t), &pb.VoiceTargetSet{Id: id, Targets: targets}); err != nil {
		t.Fatalf("VoiceTargetSet %d: %v", id, err)
	}
}

// talk sends n probe frames to target, 20 ms apart, like a real encoder.
func talk(t *testing.T, c *neoclient.Client, target uint8, n int) {
	t.Helper()
	tick := time.NewTicker(20 * time.Millisecond)
	defer tick.Stop()
	for i := 0; i < n; i++ {
		if err := c.SendProbe(target); err != nil {
			t.Fatalf("send voice: %v", err)
		}
		<-tick.C
	}
}

var (
	u32 = proto.Uint32
	yes = proto.Bool(true)
	no  = proto.Bool(false)
)
