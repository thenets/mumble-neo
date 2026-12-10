package client

import (
	"bytes"

	"github.com/thenets/mumble-neo/server/internal/e2ee"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

// roster is the client's own view of channels, links, users and listens,
// kept from the snapshot and the deltas, and the audience of each stream
// computed from it (docs/e2ee.md section 4). An audience is a superset of
// everyone the server's router (internal/voice/build.go) could deliver that
// stream to: the router also needs Speak in linked channels, Whisper, group
// membership and a hearing recipient, which only ever shrink its set.
//
// A port of web/src/e2ee/roster.ts; the two must compute the same sets.
type roster struct {
	self uint32
	// version is bumped on every change: audiences are cached against it.
	version  uint64
	users    map[uint32]*rosterUser
	channels map[uint32]*rosterChannel
}

type rosterUser struct {
	channel     uint32
	listening   map[uint32]struct{}
	fingerprint string
	// key is the agreement key the snapshot or join published; never
	// replaced (a pointer to the roster's own copy, so a peer can tell it
	// was verified against this one).
	key *pb.E2EeKey
	// tainted: the server later announced another fingerprint or agreement
	// key for this session, so what the UI shows may no longer be what was
	// verified; the session is never trusted again (section 2.1, R1).
	tainted bool
}

type rosterChannel struct {
	parent    uint32
	hasParent bool
	links     map[uint32]struct{}
}

func newRoster() *roster {
	return &roster{users: map[uint32]*rosterUser{}, channels: map[uint32]*rosterChannel{}}
}

func (r *roster) reset(self uint32) {
	r.version++
	r.self = self
	r.users = map[uint32]*rosterUser{}
	r.channels = map[uint32]*rosterChannel{}
}

// channel applies a ChannelState (snapshot or delta).
func (r *roster) channel(c *pb.ChannelState) {
	r.version++
	ch := r.channels[c.ChannelId]
	if ch == nil {
		ch = &rosterChannel{links: map[uint32]struct{}{}}
		r.channels[c.ChannelId] = ch
	}
	if c.Parent != nil {
		// The root has no parent, whatever a message says.
		ch.parent, ch.hasParent = c.GetParent(), c.ChannelId != 0
	}
	// A full list (snapshot, or a channel's first appearance) replaces; the
	// deltas add and remove.
	if len(c.Links) > 0 {
		ch.links = setOf(c.Links)
	}
	for _, l := range c.LinksAdd {
		ch.links[l] = struct{}{}
	}
	for _, l := range c.LinksRemove {
		delete(ch.links, l)
	}
}

func (r *roster) removeChannel(id uint32) {
	r.version++
	delete(r.channels, id)
}

// user applies a UserState (snapshot or delta). It returns false when the
// message changes the session's fingerprint or agreement key after the
// first: neither ever changes for a session, so the session is tainted.
func (r *roster) user(u *pb.UserState) bool {
	r.version++
	cur := r.users[u.Session]
	if cur == nil {
		cur = &rosterUser{listening: map[uint32]struct{}{}}
		r.users[u.Session] = cur
	}
	if u.ChannelId != nil {
		cur.channel = u.GetChannelId()
	}
	ok := true
	if fp := u.GetFingerprint(); fp != "" {
		if cur.fingerprint == "" {
			cur.fingerprint = fp
		} else if cur.fingerprint != fp {
			ok = false
		}
	}
	if len(u.Listening) > 0 {
		cur.listening = setOf(u.Listening)
	}
	for _, l := range u.ListeningAdd {
		cur.listening[l] = struct{}{}
	}
	for _, l := range u.ListeningRemove {
		delete(cur.listening, l)
	}
	if k := u.E2EeKey; k != nil {
		if cur.key == nil {
			cur.key = &pb.E2EeKey{
				DhPublic:     bytes.Clone(k.DhPublic),
				Signature:    bytes.Clone(k.Signature),
				IdentitySpki: bytes.Clone(k.IdentitySpki),
			}
		} else if !sameKey(cur.key, k) {
			ok = false
		}
	}
	if !ok {
		cur.tainted = true
	}
	return ok
}

func (r *roster) removeUser(s uint32) {
	r.version++
	delete(r.users, s)
}

// closure is the transitive link closure of a channel, itself included.
// Links are undirected: a link listed only on the other end counts too.
func (r *roster) closure(start uint32) map[uint32]struct{} {
	out := map[uint32]struct{}{start: {}}
	queue := []uint32{start}
	for len(queue) > 0 {
		c := queue[0]
		queue = queue[1:]
		for l := range r.neighbours(c) {
			if _, seen := out[l]; !seen {
				out[l] = struct{}{}
				queue = append(queue, l)
			}
		}
	}
	return out
}

func (r *roster) neighbours(c uint32) map[uint32]struct{} {
	out := map[uint32]struct{}{}
	if ch := r.channels[c]; ch != nil {
		for l := range ch.links {
			out[l] = struct{}{}
		}
	}
	for id, ch := range r.channels {
		if _, ok := ch.links[c]; ok {
			out[id] = struct{}{}
		}
	}
	delete(out, c)
	return out
}

// descendants lists every channel below c (not c).
func (r *roster) descendants(c uint32) []uint32 {
	var out []uint32
	queue := []uint32{c}
	for len(queue) > 0 {
		p := queue[0]
		queue = queue[1:]
		for id, ch := range r.channels {
			if ch.hasParent && ch.parent == p && id != p {
				out = append(out, id)
				queue = append(queue, id)
			}
		}
	}
	return out
}

// inOrListening adds the sessions in, or listening to, any of chans
// (yourself excluded).
func (r *roster) inOrListening(chans map[uint32]struct{}, out map[uint32]struct{}) {
	for s, u := range r.users {
		if s == r.self {
			continue
		}
		if _, ok := chans[u.channel]; ok {
			out[s] = struct{}{}
			continue
		}
		for l := range u.listening {
			if _, ok := chans[l]; ok {
				out[s] = struct{}{}
				break
			}
		}
	}
}

// audience of a stream: 0 target 0 (section 4.1), 1..30 a voice target given
// its definition (4.2), 32 share audio (4.3). Loopback and anything else:
// nobody. Recipients are always other sessions.
func (r *roster) audience(stream uint8, target []*pb.VoiceTargetSet_Target) map[uint32]struct{} {
	out := map[uint32]struct{}{}
	me := r.users[r.self]
	switch {
	case stream == e2ee.StreamNormal:
		if me != nil {
			r.inOrListening(r.closure(me.channel), out)
		}
	case stream == e2ee.StreamShareAudio:
		if me != nil {
			for s, u := range r.users {
				if s != r.self && u.channel == me.channel {
					out[s] = struct{}{}
				}
			}
		}
	case stream >= 1 && stream <= 30:
		for _, e := range target {
			for _, s := range e.Sessions {
				if _, online := r.users[s]; online && s != r.self {
					out[s] = struct{}{}
				}
			}
			if e.ChannelId == nil {
				continue
			}
			ch := e.GetChannelId()
			if _, ok := r.channels[ch]; !ok {
				continue
			}
			chans := map[uint32]struct{}{ch: {}}
			if e.Links {
				chans = r.closure(ch)
			}
			// The shouted channel's own descendants, not those of the
			// channels linked to it (as in the router).
			if e.Children {
				for _, d := range r.descendants(ch) {
					chans[d] = struct{}{}
				}
			}
			r.inOrListening(chans, out)
		}
	}
	return out
}

func sameKey(a, b *pb.E2EeKey) bool {
	return bytes.Equal(a.DhPublic, b.DhPublic) && bytes.Equal(a.Signature, b.Signature) && bytes.Equal(a.IdentitySpki, b.IdentitySpki)
}

func setOf(xs []uint32) map[uint32]struct{} {
	out := make(map[uint32]struct{}, len(xs))
	for _, x := range xs {
		out[x] = struct{}{}
	}
	return out
}
