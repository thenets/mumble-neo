package neoclient

import (
	"fmt"
	"slices"
	"sort"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/pb"
)

// State is the client's mirror of the server: the snapshot, with every delta
// applied the way the web client's reducer applies them. Values handed out
// by Client.State are deep copies; the ones a WaitState predicate sees are
// the live mirror and must not be kept or modified.
type State struct {
	// Synced is true once ServerSync arrived.
	Synced bool
	// Version is the highest state_version seen.
	Version uint64
	// Session is ours (ServerSync.session).
	Session  uint32
	Hello    *pb.ServerHello
	Config   *pb.ServerConfig
	Sync     *pb.ServerSync
	Channels map[uint32]*pb.ChannelState
	Users    map[uint32]*pb.UserState
	// Permissions caches PermissionInfo by channel; flushed by flush=true.
	Permissions map[uint32]uint64
}

func newState() *State {
	return &State{
		Channels:    map[uint32]*pb.ChannelState{},
		Users:       map[uint32]*pb.UserState{},
		Permissions: map[uint32]uint64{},
	}
}

func (s *State) clone() *State {
	c := &State{
		Synced:      s.Synced,
		Version:     s.Version,
		Session:     s.Session,
		Channels:    make(map[uint32]*pb.ChannelState, len(s.Channels)),
		Users:       make(map[uint32]*pb.UserState, len(s.Users)),
		Permissions: make(map[uint32]uint64, len(s.Permissions)),
	}
	if s.Hello != nil {
		c.Hello = proto.Clone(s.Hello).(*pb.ServerHello)
	}
	if s.Config != nil {
		c.Config = proto.Clone(s.Config).(*pb.ServerConfig)
	}
	if s.Sync != nil {
		c.Sync = proto.Clone(s.Sync).(*pb.ServerSync)
	}
	for k, v := range s.Channels {
		c.Channels[k] = proto.Clone(v).(*pb.ChannelState)
	}
	for k, v := range s.Users {
		c.Users[k] = proto.Clone(v).(*pb.UserState)
	}
	for k, v := range s.Permissions {
		c.Permissions[k] = v
	}
	return c
}

// Self is our own UserState (nil before sync).
func (s *State) Self() *pb.UserState { return s.Users[s.Session] }

// UserNamed finds a user by display name.
func (s *State) UserNamed(name string) *pb.UserState {
	for _, u := range s.Users {
		if u.GetName() == name {
			return u
		}
	}
	return nil
}

// ChannelNamed finds a channel by name (the first by id when names repeat).
func (s *State) ChannelNamed(name string) *pb.ChannelState {
	var best *pb.ChannelState
	for _, ch := range s.Channels {
		if ch.GetName() == name && (best == nil || ch.ChannelId < best.ChannelId) {
			best = ch
		}
	}
	return best
}

// SortedUsers returns the users ordered by session.
func (s *State) SortedUsers() []*pb.UserState {
	out := make([]*pb.UserState, 0, len(s.Users))
	for _, u := range s.Users {
		out = append(out, u)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Session < out[j].Session })
	return out
}

// InChannel returns the sessions in a channel, sorted.
func (s *State) InChannel(channel uint32) []uint32 {
	var out []uint32
	for _, u := range s.Users {
		if u.GetChannelId() == channel {
			out = append(out, u.Session)
		}
	}
	slices.Sort(out)
	return out
}

// isDelta reports whether a message changes the mirrored state (and so must
// carry a state_version after sync).
func isDelta(sm *pb.ServerMessage) bool {
	switch sm.Msg.(type) {
	case *pb.ServerMessage_ChannelState, *pb.ServerMessage_ChannelRemoved,
		*pb.ServerMessage_UserState, *pb.ServerMessage_UserRemoved:
		return true
	}
	return false
}

// apply folds one server message into the mirror and returns any contract
// violation it shows (an empty string when there is none).
func (s *State) apply(sm *pb.ServerMessage) (violation string) {
	// Only deltas after sync are held to "strictly increasing"; the snapshot
	// may carry 0 or V, and replies are free to repeat the current version.
	v := sm.StateVersion
	if s.Synced && isDelta(sm) {
		switch {
		case v == 0:
			violation = fmt.Sprintf("%s delta after sync without state_version", TypeName(sm))
		case v <= s.Version:
			violation = fmt.Sprintf("state_version %d after %d on %s (must strictly increase)", v, s.Version, TypeName(sm))
		}
	}
	if v > s.Version {
		s.Version = v
	}

	switch m := sm.Msg.(type) {
	case *pb.ServerMessage_ServerHello:
		s.Hello = m.ServerHello
	case *pb.ServerMessage_ServerConfig:
		s.Config = m.ServerConfig
		// Re-sent after ServerConfigSet: a new welcome text replaces the
		// one ServerSync carried.
		if w := m.ServerConfig.WelcomeText; w != nil && s.Sync != nil {
			sync := proto.Clone(s.Sync).(*pb.ServerSync)
			sync.WelcomeText = *w
			s.Sync = sync
		}
	case *pb.ServerMessage_ServerSync:
		if s.Synced {
			return join(violation, "second ServerSync")
		}
		s.Synced = true
		s.Sync = m.ServerSync
		s.Session = m.ServerSync.Session
		if s.Users[s.Session] == nil {
			violation = join(violation, fmt.Sprintf("ServerSync session %d has no UserState in the snapshot", s.Session))
		}
	case *pb.ServerMessage_ChannelState:
		violation = join(violation, s.applyChannel(m.ChannelState))
	case *pb.ServerMessage_ChannelRemoved:
		id := m.ChannelRemoved.ChannelId
		if _, ok := s.Channels[id]; !ok {
			violation = join(violation, fmt.Sprintf("ChannelRemoved for unknown channel %d", id))
		}
		for _, ch := range s.Channels {
			if ch.Parent != nil && *ch.Parent == id {
				violation = join(violation, fmt.Sprintf("ChannelRemoved %d before its child %d", id, ch.ChannelId))
			}
		}
		delete(s.Channels, id)
		delete(s.Permissions, id)
	case *pb.ServerMessage_UserState:
		violation = join(violation, s.applyUser(m.UserState))
	case *pb.ServerMessage_UserRemoved:
		if _, ok := s.Users[m.UserRemoved.Session]; !ok {
			violation = join(violation, fmt.Sprintf("UserRemoved for unknown session %d", m.UserRemoved.Session))
		}
		delete(s.Users, m.UserRemoved.Session)
	case *pb.ServerMessage_Permission:
		if m.Permission.Flush {
			clear(s.Permissions)
		}
		s.Permissions[m.Permission.ChannelId] = m.Permission.Permissions
	}
	return violation
}

func join(a, b string) string {
	switch {
	case a == "":
		return b
	case b == "":
		return a
	}
	return a + "; " + b
}

func (s *State) applyChannel(d *pb.ChannelState) string {
	cur, ok := s.Channels[d.ChannelId]
	var violation string
	if !ok {
		if d.ChannelId != 0 && d.Parent == nil {
			violation = fmt.Sprintf("new channel %d without a parent", d.ChannelId)
		}
		if d.Parent != nil {
			if _, ok := s.Channels[*d.Parent]; !ok {
				violation = join(violation, fmt.Sprintf("channel %d arrived before its parent %d", d.ChannelId, *d.Parent))
			}
		}
		cur = &pb.ChannelState{ChannelId: d.ChannelId}
		s.Channels[d.ChannelId] = cur
	}
	links := cur.Links
	if len(d.Links) > 0 {
		links = slices.Clone(d.Links)
	}
	links = applySet(links, d.LinksAdd, d.LinksRemove)

	delta := proto.Clone(d).(*pb.ChannelState)
	delta.Links, delta.LinksAdd, delta.LinksRemove = nil, nil, nil
	proto.Merge(cur, delta)
	cur.Links = links
	return violation
}

func (s *State) applyUser(d *pb.UserState) string {
	cur, ok := s.Users[d.Session]
	var violation string
	if !ok {
		if d.Name == nil || d.ChannelId == nil {
			violation = fmt.Sprintf("new user %d without name or channel", d.Session)
		}
		cur = &pb.UserState{Session: d.Session}
		s.Users[d.Session] = cur
	}
	if d.ChannelId != nil {
		if _, ok := s.Channels[*d.ChannelId]; !ok {
			violation = join(violation, fmt.Sprintf("user %d in unknown channel %d", d.Session, *d.ChannelId))
		}
	}
	listening := cur.Listening
	if len(d.Listening) > 0 {
		listening = slices.Clone(d.Listening)
	}
	listening = applySet(listening, d.ListeningAdd, d.ListeningRemove)

	delta := proto.Clone(d).(*pb.UserState)
	delta.Listening, delta.ListeningAdd, delta.ListeningRemove = nil, nil, nil
	// screen_share is replaced whole; share_id 0 means the share ended.
	if ss := delta.ScreenShare; ss != nil {
		delta.ScreenShare = nil
		if ss.ShareId == 0 {
			cur.ScreenShare = nil
		} else {
			cur.ScreenShare = ss
		}
	}
	// camera likewise.
	if cam := delta.Camera; cam != nil {
		delta.Camera = nil
		if cam.ShareId == 0 {
			cur.Camera = nil
		} else {
			cur.Camera = cam
		}
	}
	proto.Merge(cur, delta)
	cur.Listening = listening
	for _, ch := range d.ListeningRemove {
		delete(cur.ListeningVolume, ch)
	}
	return violation
}

// applySet adds and removes ids, keeping the result sorted and unique.
func applySet(cur, add, remove []uint32) []uint32 {
	if len(add) == 0 && len(remove) == 0 {
		return cur
	}
	out := slices.Clone(cur)
	for _, a := range add {
		if !slices.Contains(out, a) {
			out = append(out, a)
		}
	}
	out = slices.DeleteFunc(out, func(v uint32) bool { return slices.Contains(remove, v) })
	slices.Sort(out)
	return out
}
