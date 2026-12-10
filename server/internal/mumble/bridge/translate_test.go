package bridge

import (
	"testing"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/mumble/mumblepb"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// The bandwidth told to Mumble clients makes their bitrate fit what the
// router charges the bridge for the same audio.
func TestClassicBandwidth(t *testing.T) {
	const neo = 82000 // config.Default().MaxBandwidth
	b := classicBandwidth(neo)
	mumbleBitrate := int(b) - classicFrameOverhead*8*framesPerSecond // what a 20 ms client then picks
	routerCharge := mumbleBitrate + routerFrameOverhead*8*framesPerSecond
	if routerCharge != neo {
		t.Fatalf("classic %d: a client at %d bit/s is charged %d, limit %d", b, mumbleBitrate, routerCharge, neo)
	}
	if got := opusBitrateCap(neo); got != mumbleBitrate {
		t.Fatalf("re-encoding cap %d, want %d", got, mumbleBitrate)
	}
	if classicBandwidth(0) != 0 || classicBandwidth(9000) != 8000 {
		t.Fatal("edge cases")
	}
}

func TestRejectToMumble(t *testing.T) {
	for _, tc := range []struct {
		neo     pb.RejectReason
		hasCert bool
		want    mumblepb.Reject_RejectType
	}{
		{pb.RejectReason_REJECT_REASON_WRONG_SERVER_PASSWORD, true, mumblepb.Reject_WrongServerPW},
		{pb.RejectReason_REJECT_REASON_USERNAME_IN_USE, true, mumblepb.Reject_UsernameInUse},
		{pb.RejectReason_REJECT_REASON_INVALID_USERNAME, true, mumblepb.Reject_InvalidUsername},
		{pb.RejectReason_REJECT_REASON_SERVER_FULL, true, mumblepb.Reject_ServerFull},
		{pb.RejectReason_REJECT_REASON_WRONG_VERSION, true, mumblepb.Reject_WrongVersion},
		{pb.RejectReason_REJECT_REASON_BANNED, true, mumblepb.Reject_None},
		{pb.RejectReason_REJECT_REASON_REGISTERED_ONLY, false, mumblepb.Reject_NoCertificate},
		{pb.RejectReason_REJECT_REASON_REGISTERED_ONLY, true, mumblepb.Reject_None},
		{pb.RejectReason_REJECT_REASON_RATE_LIMITED, true, mumblepb.Reject_None},
	} {
		m := rejectToMumble(&pb.Reject{Reason: tc.neo}, tc.hasCert)
		if m.GetType() != tc.want || m.GetReason() == "" {
			t.Errorf("%s (cert %v): %s %q, want %s", tc.neo, tc.hasCert, m.GetType(), m.GetReason(), tc.want)
		}
	}
	if m := rejectToMumble(&pb.Reject{Reason: pb.RejectReason_REJECT_REASON_BANNED}, true); m.GetReason() != "You are banned from this server." {
		t.Errorf("ban reason %q", m.GetReason())
	}
}

func TestResultToDenied(t *testing.T) {
	m := resultToDenied(&pb.Result{Code: pb.Code_CODE_PERMISSION_DENIED, Permission: 0x4, ChannelId: 7}, "")
	if m.GetType() != mumblepb.PermissionDenied_Permission || m.GetPermission() != 0x4 || m.GetChannelId() != 7 {
		t.Fatalf("permission denied: %v", m)
	}
	m = resultToDenied(&pb.Result{Code: pb.Code_CODE_INVALID_CHANNEL_NAME}, "bad/name")
	if m.GetType() != mumblepb.PermissionDenied_ChannelName || m.GetName() != "bad/name" {
		t.Fatalf("channel name: %v", m)
	}
	for code, want := range map[pb.Code]mumblepb.PermissionDenied_DenyType{
		pb.Code_CODE_TEXT_TOO_LONG:          mumblepb.PermissionDenied_TextTooLong,
		pb.Code_CODE_CHANNEL_FULL:           mumblepb.PermissionDenied_ChannelFull,
		pb.Code_CODE_NESTING_LIMIT:          mumblepb.PermissionDenied_NestingLimit,
		pb.Code_CODE_ADMIN_PROTECTED:        mumblepb.PermissionDenied_SuperUser,
		pb.Code_CODE_TEMPORARY_CHANNEL:      mumblepb.PermissionDenied_TemporaryChannel,
		pb.Code_CODE_USER_LISTENER_LIMIT:    mumblepb.PermissionDenied_UserListenerLimit,
		pb.Code_CODE_CHANNEL_LISTENER_LIMIT: mumblepb.PermissionDenied_ChannelListenerLimit,
		pb.Code_CODE_CHANNEL_COUNT_LIMIT:    mumblepb.PermissionDenied_ChannelCountLimit,
	} {
		if got := resultToDenied(&pb.Result{Code: code}, "").GetType(); got != want {
			t.Errorf("%s: %s, want %s", code, got, want)
		}
	}
	if m := resultToDenied(&pb.Result{Code: pb.Code_CODE_RATE_LIMITED, Message: "slow down"}, ""); m.GetType() != mumblepb.PermissionDenied_Text || m.GetReason() != "slow down" {
		t.Fatalf("text: %v", m)
	}
}

func TestUserToMumble(t *testing.T) {
	u := userToMumble(&pb.UserState{
		Session: 5, Name: proto.String("nina"), ChannelId: proto.Uint32(0), UserId: proto.Uint32(0),
		SelfMute: proto.Bool(true), Fingerprint: proto.String("ab12"), Comment: proto.String("**hi**"),
		Listening: []uint32{3}, ListeningAdd: []uint32{4}, Actor: 2,
	})
	if u.GetSession() != 5 || u.GetName() != "nina" || u.ChannelId == nil || u.GetChannelId() != 0 ||
		u.GetUserId() != mumbleNoUser || !u.GetSelfMute() || u.GetHash() != "ab12" ||
		u.GetComment() != "<b>hi</b>" || len(u.ListeningChannelAdd) != 2 || u.GetActor() != 2 {
		t.Fatalf("%v", u)
	}
	if u := userToMumble(&pb.UserState{Session: 5, UserId: proto.Uint32(9)}); u.GetUserId() != 9 || u.Name != nil {
		t.Fatalf("registered delta: %v", u)
	}
	if u := userToMumble(&pb.UserState{Session: 5, SelfDeaf: proto.Bool(false)}); u.UserId != nil || u.SelfDeaf == nil {
		t.Fatalf("delta presence: %v", u)
	}
}

func TestChannelToMumble(t *testing.T) {
	c := channelToMumble(&pb.ChannelState{ChannelId: 0, Name: proto.String("Root"), Links: []uint32{2}}, false)
	if c.Parent != nil || c.Links != nil || c.GetName() != "Root" {
		t.Fatalf("root: %v", c)
	}
	c = channelToMumble(&pb.ChannelState{ChannelId: 3, Parent: proto.Uint32(0), Links: []uint32{2}, Description: proto.String("*x*")}, true)
	if c.Parent == nil || c.GetParent() != 0 || len(c.Links) != 1 || c.GetDescription() != "<i>x</i>" {
		t.Fatalf("child: %v", c)
	}
}

func TestUserStateFromMumble(t *testing.T) {
	c, reg, _ := userStateFromMumble(&mumblepb.UserState{Session: proto.Uint32(4), SelfMute: proto.Bool(true), ChannelId: proto.Uint32(2)}, 4)
	if reg || c == nil || c.Session != 0 || !c.GetSelfMute() || c.GetChannelId() != 2 {
		t.Fatalf("self: %v %v", c, reg)
	}
	// Self-only fields are ignored for another user.
	c, _, _ = userStateFromMumble(&mumblepb.UserState{Session: proto.Uint32(9), SelfMute: proto.Bool(true), Mute: proto.Bool(true)}, 4)
	if c.Session != 9 || c.SelfMute != nil || !c.GetMute() {
		t.Fatalf("other: %v", c)
	}
	c, reg, _ = userStateFromMumble(&mumblepb.UserState{Session: proto.Uint32(4), UserId: proto.Uint32(0)}, 4)
	if !reg || c != nil {
		t.Fatalf("register: %v %v", c, reg)
	}
	if c, reg, _ := userStateFromMumble(&mumblepb.UserState{}, 4); c != nil || reg {
		t.Fatalf("empty: %v %v", c, reg)
	}
	c, _, _ = userStateFromMumble(&mumblepb.UserState{Comment: proto.String("<b>x</b>")}, 4)
	if c.GetComment() != "**x**" {
		t.Fatalf("comment: %v", c)
	}
}

func TestVoiceTargetFromMumble(t *testing.T) {
	ts := voiceTargetFromMumble(&mumblepb.VoiceTarget{Id: proto.Uint32(3), Targets: []*mumblepb.VoiceTarget_Target{
		{Session: []uint32{5, 6}},
		{ChannelId: proto.Uint32(2), Links: proto.Bool(true), Children: proto.Bool(true), Group: proto.String("admin")},
	}})
	if len(ts) != 2 || len(ts[0].Sessions) != 2 || ts[0].ChannelId != nil ||
		ts[1].GetChannelId() != 2 || !ts[1].Links || !ts[1].Children || ts[1].Group != "admin" {
		t.Fatalf("%v", ts)
	}
}

func TestContextToMumble(t *testing.T) {
	for neo, want := range map[uint8]uint32{
		wire.ContextNormal: 0, wire.ContextShout: 1, wire.ContextWhisper: 2, wire.ContextListen: 3, wire.ContextLoopback: 0,
	} {
		if got := contextToMumble(neo); got != want {
			t.Errorf("context %d -> %d, want %d", neo, got, want)
		}
	}
}

// Mumble frame numbers never go backwards for a speaker, across neo seq
// wraps and spurts that restart anywhere.
func TestRxSenderAdvance(t *testing.T) {
	var s rxSender
	var last uint64
	step := func(seq uint16) {
		t.Helper()
		f := s.advance(seq)
		if s.init && f < last {
			t.Fatalf("seq %d: frame %d after %d", seq, f, last)
		}
		last = f
	}
	for seq := uint16(65530); seq != 10; seq += 2 { // wraps
		step(seq)
	}
	if last != 14 {
		t.Fatalf("frame %d after 8 frames from 0", last)
	}
	step(8) // a duplicate (the terminator's copy) does not advance
	if last != 14 {
		t.Fatalf("duplicate advanced to %d", last)
	}
	step(30000) // a new spurt far away
	step(100)   // and one "behind"
	if last != 18 {
		t.Fatalf("new spurts: frame %d", last)
	}
}
