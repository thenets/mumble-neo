package mumble

import (
	"strings"
	"testing"

	"github.com/mumble-neo/gateway/internal/mumble/MumbleProto"
)

// TestPermissionDeniedMessage: murmur refuses a channel move with a
// PermissionDenied that carries no reason at all -- only the type, the
// permission and the channel -- so a client that showed Reason showed nothing.
// The real Pocket ID end-to-end test found this: a user without the group
// clicked a "#mods" channel and the UI said nothing. Message must always have
// something to say, and say what was refused where.
func TestPermissionDeniedMessage(t *testing.T) {
	cases := []struct {
		name string
		d    PermissionDenied
		want []string
	}{
		{"enter", PermissionDenied{Kind: DenyType(MumbleProto.PermissionDenied_Permission), Permission: PermEnter, ChannelName: "mods-only"},
			[]string{"permission", "enter", "mods-only"}},
		{"speak, unknown channel", PermissionDenied{Kind: DenyType(MumbleProto.PermissionDenied_Permission), Permission: PermSpeak},
			[]string{"permission", "speak", "this channel"}},
		{"server reason wins", PermissionDenied{Kind: DenyType(MumbleProto.PermissionDenied_Text), Reason: "No such thing"},
			[]string{"No such thing"}},
		{"channel full", PermissionDenied{Kind: DenyType(MumbleProto.PermissionDenied_ChannelFull), ChannelName: "Lobby"},
			[]string{"Lobby", "full"}},
		{"anything else", PermissionDenied{Kind: DenyType(MumbleProto.PermissionDenied_NestingLimit)},
			[]string{"refused"}},
	}
	for _, c := range cases {
		got := c.d.Message()
		for _, w := range c.want {
			if !strings.Contains(got, w) {
				t.Errorf("%s: Message() = %q; want it to mention %q", c.name, got, w)
			}
		}
	}
}
