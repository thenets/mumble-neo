package state

// The actor's in-memory records and their
// acl.Tree / acl.Subject views.

import (
	"net/netip"
	"slices"
	"strings"
	"time"

	"github.com/thenets/mumble-neo/server/internal/acl"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/voice"
)

// channel is one channel as the actor holds it.
type channel struct {
	model.Channel
	// acl holds the channel's own entries and groups (acl.InheritACL mirrors
	// Channel.InheritACL).
	acl      model.ChannelACL
	children []model.ChannelID
	links    map[model.ChannelID]struct{}
}

// linkList returns the channel's links sorted.
func (ch *channel) linkList() []uint32 {
	out := make([]uint32, 0, len(ch.links))
	for l := range ch.links {
		out = append(out, uint32(l))
	}
	slices.Sort(out)
	return out
}

// channels is the channel tree; it implements acl.Tree.
type channels map[model.ChannelID]*channel

var _ acl.Tree = channels(nil)

// Channel implements acl.Tree.
func (cs channels) Channel(id model.ChannelID) (model.Channel, bool) {
	c, ok := cs[id]
	if !ok {
		return model.Channel{}, false
	}
	return c.Channel, true
}

// Parent implements acl.Tree.
func (cs channels) Parent(id model.ChannelID) (model.ChannelID, bool) {
	c, ok := cs[id]
	if !ok || id == model.RootChannel {
		return 0, false
	}
	return c.Parent, true
}

// ACL implements acl.Tree.
func (cs channels) ACL(id model.ChannelID) model.ChannelACL {
	if c, ok := cs[id]; ok {
		return c.acl
	}
	return model.ChannelACL{}
}

// client is the actor's record of one admitted session. It implements
// acl.Subject.
type client struct {
	session     model.SessionID
	conn        Conn
	name        string
	fingerprint model.Fingerprint
	publicKey   []byte
	e2eeKey     *pb.E2EeKey // agreement key, verified at the handshake (docs/e2ee.md)
	userID      model.UserID
	channel     model.ChannelID
	tokens      []string
	superUser   bool
	joined      time.Time
	slow        bool
	addr        netip.Addr
	hello       *pb.Hello
	bridged     bool                // a classic Mumble client behind the server's bridge (Join.Bridged)
	transport   pb.SessionTransport // Join.Transport

	// lastActive is when the last control message arrived (idle timeout).
	lastActive time.Time

	mute, deaf, suppress bool
	selfMute, selfDeaf   bool
	prioritySpeaker      bool
	recording            bool
	comment              string
	commentHash          model.Hash // blob holding comment when it is long
	avatarHash           model.Hash
	pluginContext        string
	pluginIdentity       string
	listening            map[model.ChannelID]float32 // channel -> volume (1 = unchanged)
	targets              map[uint8]voice.VoiceTarget
	canEnter             map[model.ChannelID]bool // what this client was last told
	lastPing             *pb.Ping                 // stats: most recent Ping
	screenShareV2        bool                     // Hello.capabilities has screen-share-v2
	share                *liveVideo               // live screen share, nil when not sharing
	cameraV1             bool                     // Hello.capabilities has camera-v1
	camera               *liveVideo               // live camera, nil when not sending one
	extra                map[string]any           // feature handlers' per-session scratch
}

var _ acl.Subject = (*client)(nil)

// Session implements acl.Subject.
func (c *client) Session() model.SessionID { return c.session }

// UserID implements acl.Subject.
func (c *client) UserID() model.UserID { return c.userID }

// Channel implements acl.Subject.
func (c *client) Channel() model.ChannelID { return c.channel }

// Tokens implements acl.Subject.
func (c *client) Tokens() []string { return c.tokens }

// Fingerprint implements acl.Subject.
func (c *client) Fingerprint() model.Fingerprint { return c.fingerprint }

// SuperUser implements acl.Subject.
func (c *client) SuperUser() bool { return c.superUser }

// listenList returns the listened channels sorted.
func (c *client) listenList() []uint32 {
	out := make([]uint32, 0, len(c.listening))
	for l := range c.listening {
		out = append(out, uint32(l))
	}
	slices.Sort(out)
	return out
}

// sameName compares display names the way uniqueness is enforced
// (case-insensitive, like store.FoldName).
func sameName(a, b string) bool {
	return strings.EqualFold(strings.TrimSpace(a), strings.TrimSpace(b))
}
