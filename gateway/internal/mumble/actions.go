package mumble

import (
	"context"
	"fmt"
	"sort"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/mumble-neo/gateway/internal/mumble/MumbleProto"
)

// Self returns this client's own user record, including what the server has
// said about it since connecting (a registration, for instance).
func (c *Client) Self() User {
	c.stateMu.RLock()
	defer c.stateMu.RUnlock()
	if u, ok := c.users[c.self.Session]; ok && c.self.Session != 0 {
		return u
	}
	return c.self
}

// Channels returns every known channel, sorted the way a client should display
// it: by position, then by name.
func (c *Client) Channels() []Channel {
	c.stateMu.RLock()
	out := make([]Channel, 0, len(c.channels))
	for _, ch := range c.channels {
		out = append(out, ch)
	}
	c.stateMu.RUnlock()

	sort.Slice(out, func(i, j int) bool {
		if out[i].Position != out[j].Position {
			return out[i].Position < out[j].Position
		}
		return out[i].Name < out[j].Name
	})
	return out
}

// Users returns every known user, ordered by name.
func (c *Client) Users() []User {
	c.stateMu.RLock()
	out := make([]User, 0, len(c.users))
	for _, u := range c.users {
		out = append(out, u)
	}
	c.stateMu.RUnlock()

	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// UserBySession looks a user up by Mumble session id.
func (c *Client) UserBySession(session uint32) (User, bool) {
	c.stateMu.RLock()
	defer c.stateMu.RUnlock()
	u, ok := c.users[session]
	return u, ok
}

// UserByName looks a user up by name.
func (c *Client) UserByName(name string) (User, bool) {
	c.stateMu.RLock()
	defer c.stateMu.RUnlock()
	session, ok := c.byName[name]
	if !ok {
		return User{}, false
	}
	u, ok := c.users[session]
	return u, ok
}

// UsersInChannel returns the users currently occupying a channel.
func (c *Client) UsersInChannel(channelID uint32) []User {
	c.stateMu.RLock()
	defer c.stateMu.RUnlock()

	out := make([]User, 0, 8)
	for _, u := range c.users {
		if u.ChannelID == channelID {
			out = append(out, u)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// ChildChannels returns the direct children of a channel.
func (c *Client) ChildChannels(parent uint32) []Channel {
	c.stateMu.RLock()
	defer c.stateMu.RUnlock()

	out := make([]Channel, 0, 4)
	for _, ch := range c.channels {
		if ch.Parent == parent {
			out = append(out, ch)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Position != out[j].Position {
			return out[i].Position < out[j].Position
		}
		return out[i].Name < out[j].Name
	})
	return out
}

// JoinChannel asks the server to move this client into a channel.
//
// Unlike mute and deafen, the move is not applied locally: murmur can refuse it
// (an ACL denying Enter, a full channel), and then it answers with a
// PermissionDenied and nothing else, so a move applied here would stay applied
// and the roster would show the user in a channel murmur never put them in. An
// accepted move is echoed as a UserState, which updates the roster.
func (c *Client) JoinChannel(ctx context.Context, channelID uint32) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-c.done:
		return fmt.Errorf("mumble: connection closed")
	default:
	}
	return c.cc.send(TypeUserState, &MumbleProto.UserState{
		Session:   proto.Uint32(c.Self().Session),
		ChannelId: proto.Uint32(channelID),
	})
}

// LeaveChannel moves this client back to the root channel, which is how Mumble
// expresses "not in a channel".
func (c *Client) LeaveChannel(ctx context.Context) error {
	return c.JoinChannel(ctx, 0)
}

// CreateChannel makes a new channel under parent and returns its id.
//
// A channel is created by sending ChannelState with no channel_id: the server
// allocates the id and echoes the channel back on the channel tree, which is the
// only way a client learns it. The id therefore cannot be returned synchronously,
// so this waits for the tree to catch up.
//
// The gateway itself never calls this. It presents the server's channel tree as
// it finds it and has no create-channel control, which is a deliberate choice:
// creating a channel is a server-wide action, and a browser should not be able to
// do one behind a user's back. It exists for tools that need to arrange a server
// before connecting, such as the integration tests.
func (c *Client) CreateChannel(ctx context.Context, name string, parent uint32) (uint32, error) {
	if name == "" {
		return 0, fmt.Errorf("mumble: channel name is empty")
	}
	if err := c.cc.send(TypeChannelState, &MumbleProto.ChannelState{
		Parent: proto.Uint32(parent),
		Name:   proto.String(name),
	}); err != nil {
		return 0, err
	}
	return c.awaitChannel(ctx, name)
}

// awaitChannel blocks until a channel with the given name appears on the tree.
func (c *Client) awaitChannel(ctx context.Context, name string) (uint32, error) {
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	for {
		for _, ch := range c.Channels() {
			if ch.Name == name {
				return ch.ID, nil
			}
		}
		select {
		case <-ctx.Done():
			return 0, fmt.Errorf("mumble: channel %q did not appear: %w", name, ctx.Err())
		case <-c.done:
			return 0, fmt.Errorf("mumble: connection closed before channel %q appeared", name)
		case <-ticker.C:
		}
	}
}

// ChannelByName finds a channel on the tree.
func (c *Client) ChannelByName(name string) (Channel, bool) {
	for _, ch := range c.Channels() {
		if ch.Name == name {
			return ch, true
		}
	}
	return Channel{}, false
}

// SetSelfMute mutes or unmutes this client's microphone.
func (c *Client) SetSelfMute(ctx context.Context, muted bool) error {
	return c.sendState(ctx, &MumbleProto.UserState{
		Session:  proto.Uint32(c.Self().Session),
		SelfMute: proto.Bool(muted),
	})
}

// SetSelfDeaf deafens or undeafens this client. Mumble treats deafening as
// also muting, so the two are always sent together.
func (c *Client) SetSelfDeaf(ctx context.Context, deafened bool) error {
	return c.sendState(ctx, &MumbleProto.UserState{
		Session:  proto.Uint32(c.Self().Session),
		SelfMute: proto.Bool(deafened),
		SelfDeaf: proto.Bool(deafened),
	})
}

// SetComment sets this client's status comment.
func (c *Client) SetComment(ctx context.Context, comment string) error {
	return c.sendState(ctx, &MumbleProto.UserState{
		Session: proto.Uint32(c.Self().Session),
		Comment: proto.String(comment),
	})
}

func (c *Client) sendState(ctx context.Context, m *MumbleProto.UserState) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-c.done:
		return fmt.Errorf("mumble: connection closed")
	default:
	}
	if err := c.cc.send(TypeUserState, m); err != nil {
		return err
	}
	// Apply locally too. The server echoes our state back, but the round trip
	// is long enough that a UI would visibly lag its own button press.
	c.applyOwnState(m)
	return nil
}

func (c *Client) applyOwnState(m *MumbleProto.UserState) {
	c.stateMu.Lock()
	defer c.stateMu.Unlock()
	u, ok := c.users[c.self.Session]
	if !ok {
		u = c.self
	}
	if m.ChannelId != nil {
		u.ChannelID = m.GetChannelId()
	}
	if m.SelfMute != nil {
		u.SelfMute = m.GetSelfMute()
	}
	if m.SelfDeaf != nil {
		u.SelfDeaf = m.GetSelfDeaf()
	}
	if m.Comment != nil {
		u.Comment = m.GetComment()
	}
	c.users[u.Session] = u
	c.self = u
}

// SendChannelMessage posts a text message to one channel. Passing channelID 0
// targets the root channel.
func (c *Client) SendChannelMessage(ctx context.Context, channelID uint32, message string) error {
	return c.sendText(ctx, &MumbleProto.TextMessage{
		Actor:     proto.Uint32(c.Self().Session),
		ChannelId: []uint32{channelID},
		Message:   proto.String(message),
	})
}

// SendDirectMessage whispers to one user by session id.
func (c *Client) SendDirectMessage(ctx context.Context, session uint32, message string) error {
	return c.sendText(ctx, &MumbleProto.TextMessage{
		Actor:   proto.Uint32(c.Self().Session),
		Session: []uint32{session},
		Message: proto.String(message),
	})
}

func (c *Client) sendText(ctx context.Context, m *MumbleProto.TextMessage) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-c.done:
		return fmt.Errorf("mumble: connection closed")
	default:
	}
	return c.cc.send(TypeTextMessage, m)
}

// ACL permission bits, from ChanACL::Perm in murmur's ACL.h.
//
// An earlier version of this list was shifted by two bits from Enter onwards,
// so CanEnter tested MuteDeafen and reported every guest as unable to enter
// anything. The values are now pinned by the integration suite, which reads a
// stock guest's root mask (0x8080b0e: Traverse, Enter, Speak, Whisper,
// TextMessage, Listen, SelfRegister, plus murmur's internal Cached bit) and
// writes ACLs with them that murmur enforces.
const (
	PermNone         uint64 = 0x0
	PermWrite        uint64 = 0x1
	PermTraverse     uint64 = 0x2
	PermEnter        uint64 = 0x4
	PermSpeak        uint64 = 0x8
	PermMuteDeafen   uint64 = 0x10
	PermMove         uint64 = 0x20
	PermMakeChannel  uint64 = 0x40
	PermLinkChannel  uint64 = 0x80
	PermWhisper      uint64 = 0x100
	PermTextMessage  uint64 = 0x200
	PermMakeTempChan uint64 = 0x400
	PermListen       uint64 = 0x800
	PermKick         uint64 = 0x10000
	PermBan          uint64 = 0x20000
	PermRegisterUser uint64 = 0x40000
	PermSelfRegister uint64 = 0x80000
	PermResetContent uint64 = 0x100000
)

// Permissions returns the permission mask the server granted at the root channel
// in ServerSync.
//
// Caveat worth knowing: this is the *root* mask only. Per-channel ACLs arrive in
// ACL messages, which this client does not parse, so CanEnter reports the root
// grant for every channel. On the development server, and on any server that
// grants guests access at root, that is the right answer; on a server with
// per-channel restrictions the UI could show a channel as enterable when it is
// not, and the move would come back as a PermissionDenied.
func (c *Client) Permissions() uint64 {
	c.stateMu.RLock()
	defer c.stateMu.RUnlock()
	return c.rootPerms
}

// CanEnter reports whether the server granted Enter at the root channel.
func (c *Client) CanEnter(_ uint32) bool {
	return c.Permissions()&PermEnter != 0
}

// CanSpeak reports whether the server granted Speak at the root channel.
func (c *Client) CanSpeak() bool {
	return c.Permissions()&PermSpeak != 0
}

// CanText reports whether the server granted TextMessage at the root channel.
func (c *Client) CanText() bool {
	return c.Permissions()&PermTextMessage != 0
}
