package mumble

import (
	"context"
	"fmt"

	"google.golang.org/protobuf/proto"

	"github.com/mumble-neo/gateway/internal/mumble/MumbleProto"
)

// This file holds the server-administration actions: registering a user and
// writing a channel's ACL.
//
// Like CreateChannel, the gateway itself never calls these. A browser should not
// be able to rearrange a server's permissions behind its user's back, and the
// gateway presents the server as it finds it. They exist for tools that arrange a
// server before connecting, such as the integration tests that check murmur
// honours a per-user certificate and the access tokens derived from SSO groups.

// RegisterUser asks the server to register the user in session under their
// current name, binding the name to the certificate that session presented.
//
// Registering yourself needs the SelfRegister permission at the root, which the
// stock ACL grants to everyone; registering someone else needs Register, which
// it grants only to admins. Either way murmur refuses a session that presented
// no client certificate, because the certificate hash is the only thing it can
// bind the registration to: there is no password in this flow. The outcome is
// asynchronous. On success murmur broadcasts a UserState carrying the new
// user_id, which UserBySession then reports; on failure it sends a
// PermissionDenied.
//
// The registration request is a UserState naming the session with user_id 0,
// which is how Mumble's own client spells it (MainWindow::on_qaUserRegister).
func (c *Client) RegisterUser(ctx context.Context, session uint32) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-c.done:
		return fmt.Errorf("mumble: connection closed")
	default:
	}
	// Not sendState: that also applies the message locally, and a user_id of 0
	// recorded before the server agrees would read as "registered as id 0".
	return c.cc.send(TypeUserState, &MumbleProto.UserState{
		Session: proto.Uint32(session),
		UserId:  proto.Uint32(0),
	})
}

// ACLEntry is one rule in a channel's access control list. Later entries
// override earlier ones, exactly as in Mumble's ACL editor.
type ACLEntry struct {
	// Group names who the rule applies to: a built-in group such as "all" or
	// "auth", a channel group, or "#token" for every session that presented
	// that access token.
	Group string
	// ApplyHere and ApplySubs say whether the rule applies to this channel and
	// to its sub-channels respectively.
	ApplyHere bool
	ApplySubs bool
	// Grant and Deny are permission masks built from the Perm constants.
	Grant uint64
	Deny  uint64
}

// SetACL replaces a channel's ACL. It needs the Write permission on the
// channel, which in practice means an administrator.
//
// It replaces rather than appends because that is what the protocol does: an
// ACL message carries the channel's complete list of rules and groups, and
// murmur discards whatever was there before. Groups defined on the channel are
// therefore cleared too. inherit says whether the parent's rules still apply,
// which is Mumble's "Inherit ACLs" checkbox.
//
// Murmur does not acknowledge an ACL write. A caller that needs to know it took
// effect has to observe its consequences.
func (c *Client) SetACL(ctx context.Context, channelID uint32, inherit bool, entries []ACLEntry) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-c.done:
		return fmt.Errorf("mumble: connection closed")
	default:
	}
	acls := make([]*MumbleProto.ACL_ChanACL, 0, len(entries))
	for _, e := range entries {
		if e.Group == "" {
			return fmt.Errorf("mumble: ACL entry has no group")
		}
		if e.Grant > 0xFFFFFFFF || e.Deny > 0xFFFFFFFF {
			return fmt.Errorf("mumble: ACL entry for %q has a permission outside the protocol's 32 bits", e.Group)
		}
		acls = append(acls, &MumbleProto.ACL_ChanACL{
			ApplyHere: proto.Bool(e.ApplyHere),
			ApplySubs: proto.Bool(e.ApplySubs),
			Inherited: proto.Bool(false),
			Group:     proto.String(e.Group),
			Grant:     proto.Uint32(uint32(e.Grant)),
			Deny:      proto.Uint32(uint32(e.Deny)),
		})
	}
	return c.cc.send(TypeACL, &MumbleProto.ACL{
		ChannelId:   proto.Uint32(channelID),
		InheritAcls: proto.Bool(inherit),
		Acls:        acls,
		Query:       proto.Bool(false),
	})
}
