package client

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/e2ee"
	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"google.golang.org/protobuf/proto"
)

// docs/e2ee.md end to end, with real Clients behind a fake server: the
// scenarios of web/src/e2ee/e2ee.test.ts, plus the rules the TypeScript
// tests cover only by construction. Contexts: 0 normal, 1 shout, 2 whisper,
// 3 listen, 31 loopback.

func mustOpen(t *testing.T, o Opened, st Status, want []byte) {
	t.Helper()
	if st != StatusOpened {
		t.Fatalf("status %d, want opened", st)
	}
	if !bytes.Equal(o.Opus, want) {
		t.Fatalf("opus %x, want %x", o.Opus, want)
	}
}

func mustNot(t *testing.T, st Status) {
	t.Helper()
	if st == StatusOpened {
		t.Fatal("the frame opened")
	}
}

// expire lets every held frame time out.
func expire(s *fakeServer, ps ...*fakePeer) {
	s.clock.advance(3 * time.Second)
	for _, p := range ps {
		p.c.Tick()
	}
}

// ─── one channel ────────────────────────────────────────────────────────

func TestTalkAndHear(t *testing.T) {
	s, ps := world(t, 3, Options{})
	alice, bob, carol := ps[0], ps[1], ps[2]
	sl := s.talk(alice, 0, 10)
	if len(sl.Body) != 8+4+16 {
		t.Fatalf("body %d bytes", len(sl.Body))
	}
	if bytes.Contains(sl.Body, opusOf(10)) {
		t.Fatal("the body contains the plaintext")
	}
	o, st := recv(bob, alice, sl, 10)
	mustOpen(t, o, st, opusOf(10))
	o, st = recv(carol, alice, sl, 10)
	mustOpen(t, o, st, opusOf(10))
	if o.Stream != 0 || o.Sender != alice.session {
		t.Fatalf("opened %+v", o)
	}
	// Exactly one wrapped copy per recipient, never to the sender.
	var to []uint32
	for _, d := range s.log {
		if d.m.GetSenderKey() != nil {
			to = append(to, d.to)
		}
	}
	slices.Sort(to)
	if !slices.Equal(to, []uint32{2, 3}) {
		t.Fatalf("keys went to %v", to)
	}
	if got := alice.c.Stats().Streams[0]; got.Audience != 2 || got.KeyID != 1 {
		t.Fatalf("stream stats %+v", got)
	}
}

func TestStatsAreCountersOnly(t *testing.T) {
	// No field of Stats can carry bytes (section 9).
	var walk func(reflect.Type)
	walk = func(ty reflect.Type) {
		switch ty.Kind() {
		case reflect.Slice, reflect.Array, reflect.String, reflect.Pointer, reflect.Interface:
			t.Fatalf("Stats carries a %s", ty)
		case reflect.Struct:
			for i := range ty.NumField() {
				walk(ty.Field(i).Type)
			}
		case reflect.Map:
			walk(ty.Key())
			walk(ty.Elem())
		}
	}
	walk(reflect.TypeOf(Stats{}))
}

func TestDropsReplayTamperingRelabelling(t *testing.T) {
	s, ps := world(t, 3, Options{})
	alice, bob, carol := ps[0], ps[1], ps[2]
	sl := s.talk(alice, 0, 20)
	if _, st := recv(bob, alice, sl, 20); st != StatusOpened {
		t.Fatal("first copy")
	}
	mustNot(t, func() Status { _, st := recv(bob, alice, sl, 20); return st }())
	if bob.c.Stats().Replayed != 1 {
		t.Fatal("replay not counted")
	}
	s2 := s.talk(alice, 0, 22)
	bad := bytes.Clone(s2.Body)
	bad[len(bad)-1] ^= 1
	for _, o := range [][]func(*Received){
		{bodyOf(bad)},
		{func(r *Received) { r.Seq = 24 }}, // seq changed by the server
		{termRx()},
		{typeOf(2)},               // presented as share audio
		{senderOf(carol.session)}, // relabelled as carol's
	} {
		_, st := recv(bob, alice, s2, 22, o...)
		mustNot(t, st)
	}
	// Tag, seq and terminator fail authentication; the type does not fit
	// the key's stream; under carol's name the key id is unknown (held).
	if bs := bob.c.Stats(); bs.AuthFailed != 3 || bs.WrongContext != 1 || bs.Held != 1 {
		t.Fatalf("drops not counted: %+v", bs)
	}
	// The genuine frame still opens after all that.
	o, st := recv(bob, alice, s2, 22)
	mustOpen(t, o, st, opusOf(22))
}

func TestContextFitsKey(t *testing.T) {
	s, ps := world(t, 2, Options{})
	alice, bob := ps[0], ps[1]
	sl := s.talk(alice, 0, 30)
	_, st := recv(bob, alice, sl, 30, ctxOf(2))
	mustNot(t, st)
	if bob.c.Stats().WrongContext != 1 {
		t.Fatal("wrong context not counted")
	}
	o, st := recv(bob, alice, sl, 30, ctxOf(3)) // listen is fine
	mustOpen(t, o, st, opusOf(30))
}

func TestTerminatorsAndPacketRule(t *testing.T) {
	s, ps := world(t, 2, Options{})
	alice, bob := ps[0], ps[1]
	t1 := s.talk(alice, 0, 40, termTx(nil))
	t2 := s.talk(alice, 0, 40, termTx(nil))
	if bytes.Equal(t1.Body, t2.Body) {
		t.Fatal("two terminator copies share a counter")
	}
	for _, x := range []Sealed{t1, t2} {
		o, st := recv(bob, alice, x, 40, termRx())
		mustOpen(t, o, st, nil)
	}
	sixty := s.talk(alice, 0, 42, opusTx([]byte{11 << 3, 1}))
	_, st := recv(bob, alice, sixty, 42)
	mustNot(t, st)
	full := s.talk(alice, 0, 44, termTx(opusOf(1)))
	_, st = recv(bob, alice, full, 44, termRx())
	mustNot(t, st)
	if bob.c.Stats().BadPacket != 2 {
		t.Fatalf("bad packets %d", bob.c.Stats().BadPacket)
	}
}

func TestPositions(t *testing.T) {
	s, ps := world(t, 2, Options{})
	alice, bob := ps[0], ps[1]
	sl := s.talk(alice, 0, 50, posTx([3]float32{1, -2, 3.5}))
	if len(sl.Pos) != 28 {
		t.Fatalf("sealed position %d bytes", len(sl.Pos))
	}
	o, st := recv(bob, alice, sl, 50)
	mustOpen(t, o, st, opusOf(50))
	if o.Pos == nil || *o.Pos != [3]float32{1, -2, 3.5} {
		t.Fatalf("position %v", o.Pos)
	}
	// Stripped by the server (another plugin context): the frame still opens.
	s2 := s.talk(alice, 0, 52, posTx([3]float32{1, 2, 3}))
	o, st = recv(bob, alice, s2, 52, noPos())
	mustOpen(t, o, st, opusOf(52))
	if o.Pos != nil {
		t.Fatal("a position appeared")
	}
	// A position moved onto another frame does not open.
	s3 := s.talk(alice, 0, 54, posTx([3]float32{9, 9, 9}))
	_, st = recv(bob, alice, Sealed{Body: s3.Body, Pos: s2.Pos}, 54)
	mustNot(t, st)
}

func TestLoopback(t *testing.T) {
	s, ps := world(t, 2, Options{})
	alice, bob := ps[0], ps[1]
	sl := s.talk(alice, 31, 60)
	o, st := recv(alice, alice, sl, 60, ctxOf(31))
	mustOpen(t, o, st, opusOf(60))
	s2 := s.talk(alice, 31, 62)
	_, st = recv(alice, alice, s2, 62, ctxOf(0))
	mustNot(t, st)
	// Nobody else ever has the key: it was never distributed.
	_, st = recv(bob, alice, s2, 62, ctxOf(31))
	mustNot(t, st)
	if n := len(s.sentKeys(bob.session)); n != 0 {
		t.Fatalf("a loopback key was distributed (%d)", n)
	}
}

// ─── audience changes ───────────────────────────────────────────────────

func TestLeaverGetsNoNewKey(t *testing.T) {
	s, ps := world(t, 3, Options{})
	alice, bob, carol := ps[0], ps[1], ps[2]
	s1 := s.talk(alice, 0, 100)
	if _, st := recv(bob, alice, s1, 100); st != StatusOpened {
		t.Fatal("bob before")
	}
	k1 := alice.c.Stats().Streams[0].KeyID
	s.clock.advance(time.Second)
	s.delta(&pb.UserState{Session: bob.session, ChannelId: proto.Uint32(2)}) // bob moves away
	s2 := s.talk(alice, 0, 102)
	k2 := alice.c.Stats().Streams[0]
	if k2.KeyID <= k1 || keyIDOf(s2) != k2.KeyID {
		t.Fatalf("the old key was not retired at once: %d then %+v", k1, k2)
	}
	if k2.Audience != 1 {
		t.Fatalf("audience %d", k2.Audience)
	}
	o, st := recv(carol, alice, s2, 102)
	mustOpen(t, o, st, opusOf(102))
	if _, st := recv(bob, alice, s2, 102); st != StatusHeld {
		t.Fatalf("bob: status %d, want held (no key)", st)
	}
	expire(s, bob)
	if bob.c.Stats().Held != 0 || bob.c.Stats().NoKey != 1 || len(bob.released) != 0 {
		t.Fatalf("bob's held frame: %+v", bob.c.Stats())
	}
	for _, k := range s.sentKeys(bob.session) {
		if k.KeyId == k2.KeyID {
			t.Fatal("bob was sent the key made after he left")
		}
	}
}

func TestJoinerMakeBeforeBreak(t *testing.T) {
	s, ps := world(t, 2, Options{})
	alice, bob := ps[0], ps[1]
	before := s.talk(alice, 0, 200)
	if _, st := recv(bob, alice, before, 200); st != StatusOpened {
		t.Fatal("bob before")
	}
	s.clock.advance(time.Second)
	dave := s.join(4, "dave", 1)
	// The first frame after the join still uses the old key (the new one
	// is being distributed); bob opens it at once.
	during, err := alice.c.Seal(0, Outgoing{Seq: 202, Opus: opusOf(202)})
	if err != nil {
		t.Fatal(err)
	}
	if keyIDOf(during) != keyIDOf(before) {
		t.Fatal("switched before the distribution's Result")
	}
	o, st := recv(bob, alice, during, 202)
	mustOpen(t, o, st, opusOf(202))
	// Still no Result: still the old key.
	again, _ := alice.c.Seal(0, Outgoing{Seq: 203, Opus: opusOf(203)})
	if keyIDOf(again) != keyIDOf(before) {
		t.Fatal("switched before the distribution's Result")
	}
	s.pump() // fan-out, then alice's Result
	after := s.talk(alice, 0, 204)
	if keyIDOf(after) == keyIDOf(before) {
		t.Fatal("never switched to the new key")
	}
	if alice.c.Stats().Streams[0].Audience != 2 {
		t.Fatal("audience")
	}
	o, st = recv(dave, alice, after, 204)
	mustOpen(t, o, st, opusOf(204))
	o, st = recv(bob, alice, after, 204)
	mustOpen(t, o, st, opusOf(204))
	// dave never had the key of what was said before he joined.
	_, st = recv(dave, alice, before, 200)
	mustNot(t, st)
	expire(s, dave)
	if len(dave.released) != 0 {
		t.Fatal("dave opened a frame from before he joined")
	}
}

func TestListeners(t *testing.T) {
	s, ps := world(t, 3, Options{})
	alice, bob, carol := ps[0], ps[1], ps[2]
	s.delta(&pb.UserState{Session: carol.session, ChannelId: proto.Uint32(3)})
	s.delta(&pb.UserState{Session: bob.session, ChannelId: proto.Uint32(2), ListeningAdd: []uint32{1}})
	sl := s.talk(alice, 0, 300)
	o, st := recv(bob, alice, sl, 300, ctxOf(3))
	mustOpen(t, o, st, opusOf(300))
	_, st = recv(carol, alice, sl, 300)
	mustNot(t, st)
	// Bob stops listening: he is a leaver.
	s.clock.advance(time.Second)
	s.delta(&pb.UserState{Session: bob.session, ListeningRemove: []uint32{1}})
	s2 := s.talk(alice, 0, 302)
	if alice.c.Stats().Streams[0].Audience != 0 {
		t.Fatal("bob still in the audience")
	}
	_, st = recv(bob, alice, s2, 302, ctxOf(3))
	mustNot(t, st)
}

func TestWhisperFollowsLatestSentAndRevertsOnRefusal(t *testing.T) {
	s, ps := world(t, 3, Options{})
	alice, bob, carol := ps[0], ps[1], ps[2]
	settle := alice.c.ProposeTarget(1, []*pb.VoiceTargetSet_Target{{Sessions: []uint32{carol.session}}})
	sl := s.talk(alice, 1, 400)
	o, st := recv(carol, alice, sl, 400, ctxOf(2))
	mustOpen(t, o, st, opusOf(400))
	_, st = recv(bob, alice, sl, 400, ctxOf(2))
	mustNot(t, st)
	settle(true)
	// A widening the server refuses: the audience goes back to carol alone.
	s.clock.advance(time.Second)
	settle2 := alice.c.ProposeTarget(1, []*pb.VoiceTargetSet_Target{{Sessions: []uint32{carol.session, bob.session}}})
	s.talk(alice, 1, 402)
	s.talk(alice, 1, 404)
	if alice.c.Stats().Streams[1].Audience != 2 {
		t.Fatal("the widening was not followed at once")
	}
	settle2(false)
	s.clock.advance(time.Second)
	s3 := s.talk(alice, 1, 406)
	if alice.c.Stats().Streams[1].Audience != 1 {
		t.Fatal("the refusal did not revert")
	}
	_, st = recv(bob, alice, s3, 406, ctxOf(2))
	mustNot(t, st)
}

func TestSetVoiceTargetSendsAndSettlesOnResult(t *testing.T) {
	s, ps := world(t, 3, Options{})
	alice, bob, carol := ps[0], ps[1], ps[2]
	alice.c.SetVoiceTarget(3, []*pb.VoiceTargetSet_Target{{Sessions: []uint32{bob.session}}})
	s.pump()
	var vt *pb.VoiceTargetSet
	for _, x := range s.sentLog {
		if v := x.m.GetVoiceTarget(); v != nil {
			vt = v
		}
	}
	if vt == nil || vt.Id != 3 || !slices.Equal(vt.Targets[0].Sessions, []uint32{bob.session}) {
		t.Fatalf("VoiceTargetSet not sent: %v", vt)
	}
	// Refused by the server: back to bob.
	s.refuse = func(_ uint32, m *pb.ClientMessage) bool { return m.GetVoiceTarget() != nil }
	alice.c.SetVoiceTarget(3, []*pb.VoiceTargetSet_Target{{Sessions: []uint32{carol.session}}})
	sl, err := alice.c.Seal(3, Outgoing{Seq: 1, Opus: opusOf(1)})
	if err != nil {
		t.Fatal(err)
	}
	s.pump()
	if _, st := recv(carol, alice, sl, 1, ctxOf(2)); st != StatusOpened {
		t.Fatal("the latest sent definition was not followed before the Result")
	}
	s.clock.advance(time.Second)
	sl = s.talk(alice, 3, 3)
	if _, st := recv(bob, alice, sl, 3, ctxOf(2)); st != StatusOpened {
		t.Fatal("bob (the accepted definition) cannot open after the refusal")
	}
	if _, st := recv(carol, alice, sl, 3, ctxOf(2)); st == StatusOpened {
		t.Fatal("carol opened after the refusal reverted the definition")
	}
}

func TestShoutChannelChildrenListeners(t *testing.T) {
	s, ps := world(t, 4, Options{})
	alice, bob, carol, dave := ps[0], ps[1], ps[2], ps[3]
	s.delta(&pb.UserState{Session: bob.session, ChannelId: proto.Uint32(2)})
	s.delta(&pb.UserState{Session: carol.session, ChannelId: proto.Uint32(3), ListeningAdd: []uint32{2}})
	s.delta(&pb.UserState{Session: dave.session, ChannelId: proto.Uint32(3)})
	alice.c.ProposeTarget(2, []*pb.VoiceTargetSet_Target{{ChannelId: proto.Uint32(2)}})
	sl := s.talk(alice, 2, 500)
	o, st := recv(bob, alice, sl, 500, ctxOf(1))
	mustOpen(t, o, st, opusOf(500))
	o, st = recv(carol, alice, sl, 500, ctxOf(3))
	mustOpen(t, o, st, opusOf(500))
	_, st = recv(dave, alice, sl, 500, ctxOf(1))
	mustNot(t, st)
}

func TestShareAudio(t *testing.T) {
	s, ps := world(t, 3, Options{})
	alice, bob, carol := ps[0], ps[1], ps[2]
	s.delta(&pb.UserState{Session: carol.session, ChannelId: proto.Uint32(2), ListeningAdd: []uint32{1}}) // listeners cannot watch
	sl := s.talk(alice, 32, 600, shareTx())
	o, st := recv(bob, alice, sl, 600, typeOf(2))
	mustOpen(t, o, st, opusOf(600))
	_, st = recv(carol, alice, sl, 600, typeOf(2))
	mustNot(t, st)
	v := s.talk(alice, 32, 602, shareTx())
	_, st = recv(bob, alice, v, 602, typeOf(0))
	mustNot(t, st)
}

// ─── a malicious server ─────────────────────────────────────────────────

func TestServerCannotSubstituteRelabelReplayKeys(t *testing.T) {
	s, ps := world(t, 3, Options{})
	alice, bob, carol := ps[0], ps[1], ps[2]
	// Every key sent to bob is tampered with on the way.
	s.relay = func(to uint32, m *pb.ServerMessage) *pb.ServerMessage {
		k := m.GetSenderKey()
		if to != bob.session || k == nil {
			return m
		}
		k = proto.Clone(k).(*pb.E2EeSenderKey)
		k.Wrapped[20] ^= 1
		return &pb.ServerMessage{Msg: &pb.ServerMessage_SenderKey{SenderKey: k}}
	}
	sl := s.talk(alice, 0, 700)
	_, st := recv(bob, alice, sl, 700)
	mustNot(t, st)
	if bob.c.Stats().KeysRejected == 0 {
		t.Fatal("the tampered key was not rejected")
	}
	o, st := recv(carol, alice, sl, 700)
	mustOpen(t, o, st, opusOf(700))

	// carol's key given to bob, as is and relabelled to another stream.
	s.relay = nil
	carolKey := s.sentKeys(carol.session)[0]
	rejected := bob.c.Stats().KeysRejected
	s.deliver(bob.session, &pb.ServerMessage{Msg: &pb.ServerMessage_SenderKey{SenderKey: carolKey}})
	k := proto.Clone(carolKey).(*pb.E2EeSenderKey)
	k.Stream = 5
	s.deliver(bob.session, &pb.ServerMessage{Msg: &pb.ServerMessage_SenderKey{SenderKey: k}})
	// A key presented as from carol (another sender).
	k = proto.Clone(carolKey).(*pb.E2EeSenderKey)
	k.Sender = carol.session
	s.deliver(bob.session, &pb.ServerMessage{Msg: &pb.ServerMessage_SenderKey{SenderKey: k}})
	if got := bob.c.Stats().KeysRejected; got != rejected+3 {
		t.Fatalf("rejected %d, want %d", got, rejected+3)
	}
}

func TestBadKeyMessagesRejected(t *testing.T) {
	s, ps := world(t, 2, Options{})
	alice, bob := ps[0], ps[1]
	s.talk(alice, 0, 1)
	good := s.sentKeys(bob.session)[0]
	for _, mut := range []func(*pb.E2EeSenderKey){
		func(k *pb.E2EeSenderKey) { k.KeyId = 0 },
		func(k *pb.E2EeSenderKey) { k.Stream = 31 }, // loopback keys never travel
		func(k *pb.E2EeSenderKey) { k.Stream = 33 },
		func(k *pb.E2EeSenderKey) { k.Sender = bob.session }, // from yourself
		func(k *pb.E2EeSenderKey) { k.Sender = 99 },          // not in the roster
		func(k *pb.E2EeSenderKey) { k.Wrapped = k.Wrapped[:59] },
	} {
		k := proto.Clone(good).(*pb.E2EeSenderKey)
		mut(k)
		before := bob.c.Stats().KeysRejected
		s.deliver(bob.session, &pb.ServerMessage{Msg: &pb.ServerMessage_SenderKey{SenderKey: k}})
		if bob.c.Stats().KeysRejected != before+1 {
			t.Fatalf("accepted %v", k)
		}
	}
}

func TestOldKeyReplayIgnored(t *testing.T) {
	s, ps := world(t, 3, Options{})
	alice, bob := ps[0], ps[1]
	recv(bob, alice, s.talk(alice, 0, 800), 800)
	old := s.sentKeys(bob.session)[0]
	s.clock.advance(time.Second)
	s.delta(&pb.UserState{Session: 3, ChannelId: proto.Uint32(2)}) // carol leaves: a new key
	recv(bob, alice, s.talk(alice, 0, 802), 802)
	rejected := bob.c.Stats().KeysRejected
	s.deliver(bob.session, &pb.ServerMessage{Msg: &pb.ServerMessage_SenderKey{SenderKey: old}})
	// And the newest once more: a duplicate.
	keys := s.sentKeys(bob.session)
	s.deliver(bob.session, &pb.ServerMessage{Msg: &pb.ServerMessage_SenderKey{SenderKey: keys[len(keys)-2]}})
	if bob.c.Stats().KeysRejected != rejected+2 {
		t.Fatal("an old or duplicate key was accepted")
	}
}

func TestFingerprintMismatchNotBelieved(t *testing.T) {
	s := newFakeServer(t, Options{})
	alice := s.add(1, "alice", 1)
	bob := s.add(2, "bob", 1)
	mallory := s.add(3, "mallory", 1)
	// The server shows mallory's agreement key under bob's fingerprint.
	s.users[3].Fingerprint = proto.String(bob.fp)
	s.syncAll()
	sl := s.talk(alice, 0, 900)
	if a := alice.c.Stats().Streams[0].Audience; a != 1 {
		t.Fatalf("audience %d, want bob only", a)
	}
	_, st := recv(mallory, alice, sl, 900)
	mustNot(t, st)
	if alice.c.Stats().PeersFailed != 1 {
		t.Fatalf("peers failed %d", alice.c.Stats().PeersFailed)
	}
	// And what mallory sends is not believed either.
	m := s.talk(mallory, 0, 902)
	_, st = recv(alice, mallory, m, 902)
	mustNot(t, st)
	expire(s, alice)
	if len(alice.released) != 0 {
		t.Fatal("alice opened mallory's frame")
	}
}

func TestReplayedAnnouncementUnderGhost(t *testing.T) {
	s := newFakeServer(t, Options{})
	alice := s.add(1, "alice", 1)
	s.add(2, "bob", 1)
	s.add(3, "ghost", 1)
	// The ghost session shows bob's identity and agreement key.
	s.users[3].Fingerprint = s.users[2].Fingerprint
	s.users[3].E2EeKey = s.users[2].E2EeKey
	s.syncAll()
	s.talk(alice, 0, 950)
	if a := alice.c.Stats().Streams[0].Audience; a != 0 {
		t.Fatalf("audience %d", a)
	}
	if alice.c.Stats().PeersFailed != 2 {
		t.Fatalf("peers failed %d", alice.c.Stats().PeersFailed)
	}
}

func TestOwnAgreementKeyRefused(t *testing.T) {
	s := newFakeServer(t, Options{})
	alice := s.add(1, "alice", 1)
	s.add(2, "bob", 1)
	// The server shows alice's own announcement for bob.
	s.users[2].Fingerprint = s.users[1].Fingerprint
	s.users[2].E2EeKey = s.users[1].E2EeKey
	s.sync(alice)
	s.talk(alice, 0, 1)
	if a := alice.c.Stats().Streams[0].Audience; a != 0 || alice.c.Stats().PeersFailed != 1 {
		t.Fatalf("own key accepted for a peer: %+v", alice.c.Stats())
	}
}

func TestAnnouncementChecks(t *testing.T) {
	// Each forgery of bob's announcement makes alice refuse him.
	other, _ := identity.GenerateKey()
	otherSPKI, _ := identity.MarshalPublicKey(&other.PublicKey)
	for name, forge := range map[string]func(u *pb.UserState, bob *fakePeer){
		"wrong server id": func(u *pb.UserState, bob *fakePeer) {
			sig, _ := identity.SignP1363(bob.key, e2ee.KeyTranscript(bytes.Repeat([]byte{1}, 16), bob.spki, u.E2EeKey.DhPublic))
			u.E2EeKey.Signature = sig
		},
		"bad signature": func(u *pb.UserState, _ *fakePeer) { u.E2EeKey.Signature[3] ^= 1 },
		"signed by another identity": func(u *pb.UserState, _ *fakePeer) {
			sig, _ := identity.SignP1363(other, e2ee.KeyTranscript(serverID, otherSPKI, u.E2EeKey.DhPublic))
			u.E2EeKey.Signature, u.E2EeKey.IdentitySpki = sig, otherSPKI
		},
		"compressed point": func(u *pb.UserState, bob *fakePeer) {
			pub := u.E2EeKey.DhPublic
			comp := append([]byte{2 | pub[64]&1}, pub[1:33]...)
			sig, _ := identity.SignP1363(bob.key, e2ee.KeyTranscript(serverID, bob.spki, comp))
			u.E2EeKey.DhPublic, u.E2EeKey.Signature = comp, sig
		},
		"off-curve point": func(u *pb.UserState, bob *fakePeer) {
			pt := bytes.Clone(u.E2EeKey.DhPublic)
			pt[64] ^= 1
			sig, _ := identity.SignP1363(bob.key, e2ee.KeyTranscript(serverID, bob.spki, pt))
			u.E2EeKey.DhPublic, u.E2EeKey.Signature = pt, sig
		},
		"short spki":     func(u *pb.UserState, _ *fakePeer) { u.E2EeKey.IdentitySpki = u.E2EeKey.IdentitySpki[:90] },
		"no fingerprint": func(u *pb.UserState, _ *fakePeer) { u.Fingerprint = nil },
	} {
		t.Run(name, func(t *testing.T) {
			s := newFakeServer(t, Options{})
			alice := s.add(1, "alice", 1)
			bob := s.add(2, "bob", 1)
			forge(s.users[2], bob)
			s.sync(alice)
			s.talk(alice, 0, 1)
			if alice.c.Stats().PeersFailed != 1 || alice.c.Stats().Streams[0].Audience != 0 {
				t.Fatalf("accepted: %+v", alice.c.Stats())
			}
		})
	}
}

// ─── implementation review regressions ──────────────────────────────────

func TestChangedFingerprintTaints(t *testing.T) {
	// R1: verified against one fingerprint, then shown under another.
	s, ps := world(t, 3, Options{})
	alice, bob, carol := ps[0], ps[1], ps[2]
	recv(carol, alice, s.talk(alice, 0, 1500), 1500)
	if alice.c.Stats().Streams[0].Audience != 2 {
		t.Fatal("audience")
	}
	s.clock.advance(time.Second)
	s.delta(&pb.UserState{Session: carol.session, Fingerprint: proto.String(bob.fp)})
	sl := s.talk(alice, 0, 1502)
	if alice.c.Stats().Streams[0].Audience != 1 {
		t.Fatal("carol still gets keys")
	}
	_, st := recv(carol, alice, sl, 1502)
	mustNot(t, st)
	// And her keys are no longer believed.
	cs := s.talk(carol, 0, 1504)
	_, st = recv(alice, carol, cs, 1504)
	mustNot(t, st)
}

func TestChangedAgreementKeyTaints(t *testing.T) {
	s, ps := world(t, 3, Options{})
	alice, carol := ps[0], ps[2]
	recv(carol, alice, s.talk(alice, 0, 1), 1)
	// A later UserState with another agreement key for carol.
	dh, _ := ecdh.P256().GenerateKey(rand.Reader)
	sig, _ := identity.SignP1363(carol.key, e2ee.KeyTranscript(serverID, carol.spki, dh.PublicKey().Bytes()))
	s.clock.advance(time.Second)
	s.delta(&pb.UserState{Session: carol.session, E2EeKey: &pb.E2EeKey{DhPublic: dh.PublicKey().Bytes(), Signature: sig, IdentitySpki: carol.spki}})
	sl := s.talk(alice, 0, 3)
	if alice.c.Stats().Streams[0].Audience != 1 {
		t.Fatal("a replaced agreement key was trusted")
	}
	_, st := recv(carol, alice, sl, 3)
	mustNot(t, st)
	// The same announcement again is no change.
	s.delta(&pb.UserState{Session: 2, E2EeKey: proto.Clone(s.users[2].E2EeKey).(*pb.E2EeKey)})
	if alice.c.Stats().PeersFailed != 0 {
		t.Fatal("a repeated announcement tainted bob")
	}
}

func TestOlderKeyAfterNewerKeepsNewer(t *testing.T) {
	// R2's outcome: a newer key stays current whatever order keys arrive in.
	s, ps := world(t, 3, Options{})
	alice, bob := ps[0], ps[1]
	var heldKeys []*pb.ServerMessage
	s.relay = func(to uint32, m *pb.ServerMessage) *pb.ServerMessage {
		if to == bob.session && m.GetSenderKey() != nil {
			heldKeys = append(heldKeys, m)
			return nil
		}
		return m
	}
	s1 := s.talk(alice, 0, 1600)
	s.clock.advance(time.Second)
	s.delta(&pb.UserState{Session: 3, ChannelId: proto.Uint32(2)})
	s2 := s.talk(alice, 0, 1602)
	s.relay = nil
	// Delivered newest first.
	s.deliver(bob.session, heldKeys[1])
	s.deliver(bob.session, heldKeys[0])
	o, st := recv(bob, alice, s2, 1602)
	mustOpen(t, o, st, opusOf(1602))
	late := s.talk(alice, 0, 1604)
	o, st = recv(bob, alice, late, 1604)
	mustOpen(t, o, st, opusOf(1604))
	// The older key was refused: its frame does not open.
	_, st = recv(bob, alice, s1, 1600)
	mustNot(t, st)
}

func TestHeldFramesOfLeaverDropped(t *testing.T) {
	// R8: held frames of a sender who leaves are dropped and counted.
	s, ps := world(t, 2, Options{})
	alice, bob := ps[0], ps[1]
	body := withKeyID(s.talk(alice, 0, 1800).Body, 777) // a key that never comes
	if _, st := recv(bob, alice, Sealed{Body: body}, 1802); st != StatusHeld {
		t.Fatal("not held")
	}
	if bob.c.Stats().Held != 1 {
		t.Fatal("held count")
	}
	s.remove(alice.session)
	if st := bob.c.Stats(); st.Held != 0 || st.NoKey != 1 {
		t.Fatalf("after leave: %+v", st)
	}
}

func TestRemovalRetiresAtOnceAndCoalesces(t *testing.T) {
	// R3 and section 5.2: after a removal no frame is ever sealed under the
	// old key; inside the 100 ms interval, frames wait (ErrWait).
	s, ps := world(t, 3, Options{})
	alice, bob, carol := ps[0], ps[1], ps[2]
	first := s.talk(alice, 0, 1700)
	s.delta(&pb.UserState{Session: carol.session, ChannelId: proto.Uint32(2)})
	s.clock.advance(40 * time.Millisecond)
	if _, err := alice.c.Seal(0, Outgoing{Seq: 1702, Opus: opusOf(1702)}); err != ErrWait {
		t.Fatalf("seal inside the interval after a removal: %v, want ErrWait", err)
	}
	s.delta(&pb.UserState{Session: bob.session, ChannelId: proto.Uint32(2)}) // bob leaves too
	s.clock.advance(60 * time.Millisecond)
	sl := s.talk(alice, 0, 1704)
	if keyIDOf(sl) == keyIDOf(first) {
		t.Fatal("sealed under the retired key")
	}
	// One key for both changes, given to nobody.
	if r := alice.c.Stats().Rekeys; r != 2 {
		t.Fatalf("rekeys %d, want 2 (coalesced)", r)
	}
	for _, p := range []*fakePeer{bob, carol} {
		_, st := recv(p, alice, sl, 1704)
		mustNot(t, st)
	}
}

func TestAdditionsCoalesce(t *testing.T) {
	s, ps := world(t, 2, Options{})
	alice := ps[0]
	s.talk(alice, 0, 1)
	s.clock.advance(time.Second)
	s.join(3, "carol", 1)
	s.talk(alice, 0, 3) // makes key 2 for carol (and bob)
	s.clock.advance(30 * time.Millisecond)
	dave := s.join(4, "dave", 1)
	s.talk(alice, 0, 5) // inside 100 ms: no key yet, still the current one
	s.talk(alice, 0, 7)
	if r := alice.c.Stats().Rekeys; r != 2 {
		t.Fatalf("rekeys %d inside the interval", r)
	}
	s.clock.advance(80 * time.Millisecond)
	s.talk(alice, 0, 9) // the folded key, made and distributed
	sl := s.talk(alice, 0, 11)
	if r := alice.c.Stats().Rekeys; r != 3 {
		t.Fatalf("rekeys %d", r)
	}
	o, st := recv(dave, alice, sl, 11)
	mustOpen(t, o, st, opusOf(11))
}

func TestRawKeysZeroedOnRetire(t *testing.T) {
	// R6: the raw sender key of a retired key is zeroed.
	s, ps := world(t, 3, Options{})
	alice := ps[0]
	s.talk(alice, 0, 1)
	k := alice.c.streams[0].cur
	raw, fk := k.raw, k.fk
	s.clock.advance(time.Second)
	s.delta(&pb.UserState{Session: 3, ChannelId: proto.Uint32(2)})
	s.talk(alice, 0, 3)
	if !k.retired || k.raw != nil || !bytes.Equal(raw, make([]byte, 32)) || !bytes.Equal(fk, make([]byte, 32)) {
		t.Fatal("the retired key's bytes were not zeroed")
	}
	cur := alice.c.streams[0].cur
	alice.c.Reset()
	if cur.raw != nil {
		t.Fatal("reset kept the raw key")
	}
}

// ─── loss and recovery ──────────────────────────────────────────────────

func TestLostKeyRequestedAndResent(t *testing.T) {
	s, ps := world(t, 3, Options{})
	alice, bob := ps[0], ps[1]
	dropped := 0
	s.relay = func(to uint32, m *pb.ServerMessage) *pb.ServerMessage {
		if to == bob.session && m.GetSenderKey() != nil && dropped == 0 {
			dropped++
			return nil
		}
		return m
	}
	for i := range 6 {
		seq := uint16(1000 + 2*i)
		if _, st := recv(bob, alice, s.talk(alice, 0, seq), seq); st != StatusHeld {
			t.Fatalf("frame %d: status %d, want held", i, st)
		}
		s.pump() // a key request goes out once frames kept coming 500 ms
		if len(bob.released) > 0 {
			break
		}
		s.clock.advance(150 * time.Millisecond)
	}
	if dropped != 1 || bob.c.Stats().KeyRequestsSent != 1 || alice.c.Stats().KeyRequestsAnswered != 1 {
		t.Fatalf("dropped %d, requests %d, answers %d", dropped, bob.c.Stats().KeyRequestsSent, alice.c.Stats().KeyRequestsAnswered)
	}
	if len(bob.released) != 5 || bob.c.Stats().Held != 0 {
		t.Fatalf("released %d held frames (held now %d)", len(bob.released), bob.c.Stats().Held)
	}
	for i, o := range bob.released {
		if !bytes.Equal(o.Opus, opusOf(1000+2*i)) {
			t.Fatalf("released frame %d out of order or wrong", i)
		}
	}
	// Only bob was re-sent the key.
	n := 0
	for _, x := range s.sentLog {
		if sk := x.m.GetSenderKeys(); sk != nil && x.from == alice.session && len(sk.Entries) == 1 && sk.Entries[0].Session == bob.session {
			n++
		}
	}
	if n != 1 {
		t.Fatalf("%d single-entry answers", n)
	}
}

func TestKeyRequestsAtMostOncePer2s(t *testing.T) {
	s, ps := world(t, 2, Options{})
	alice, bob := ps[0], ps[1]
	sl := s.talk(alice, 0, 1)
	body := withKeyID(sl.Body, 4242)
	for i := range 30 {
		recv(bob, alice, Sealed{Body: body}, uint16(i))
		s.clock.advance(100 * time.Millisecond)
	}
	// 3 s of unknown frames: asked at 500 ms and 2.5 s.
	if n := bob.c.Stats().KeyRequestsSent; n != 2 {
		t.Fatalf("%d key requests", n)
	}
}

func TestKeyRequestAnswerLimits(t *testing.T) {
	// R4 and R7: once per requester per second, ten in all per second, and
	// only requesters in the current audience.
	s := newFakeServer(t, Options{})
	alice := s.add(1, "alice", 1)
	var others []*fakePeer
	for i := range 12 {
		others = append(others, s.add(uint32(10+i), "p", 1))
	}
	outsider := s.add(50, "outsider", 2)
	s.syncAll()
	s.talk(alice, 0, 1)
	ask := func(from uint32) {
		s.deliver(alice.session, &pb.ServerMessage{Msg: &pb.ServerMessage_KeyRequest{KeyRequest: &pb.E2EeKeyRequest{Session: from}}})
	}
	answers := func() int {
		n := 0
		for _, x := range s.queue {
			if x.m.GetSenderKeys() != nil {
				n++
			}
		}
		return n
	}
	ask(others[0].session)
	ask(others[0].session)
	if a := answers(); a != 1 {
		t.Fatalf("%d answers to one requester within a second", a)
	}
	for _, p := range others[1:] {
		ask(p.session)
	}
	if a := answers(); a != AnswersPerSecond {
		t.Fatalf("%d answers in one second, want %d", a, AnswersPerSecond)
	}
	s.pump()
	s.clock.advance(1100 * time.Millisecond)
	// Not in the audience: nothing is disclosed.
	ask(outsider.session)
	if a := answers(); a != 0 {
		t.Fatal("answered a requester outside the audience")
	}
	// Unknown sessions are not even counted.
	ask(999)
	if _, ok := alice.c.answered[999]; ok {
		t.Fatal("an unknown requester was remembered")
	}
}

func TestRefusedDistributionRetried(t *testing.T) {
	s, ps := world(t, 2, Options{})
	alice, bob := ps[0], ps[1]
	refusals := 1
	s.refuse = func(_ uint32, m *pb.ClientMessage) bool {
		if m.GetSenderKeys() != nil && refusals > 0 {
			refusals--
			return true
		}
		return false
	}
	sl := s.talk(alice, 0, 1100)
	if _, st := recv(bob, alice, sl, 1100); st != StatusHeld {
		t.Fatal("bob had the key despite the refusal")
	}
	if alice.c.Stats().KeysRefused != 1 {
		t.Fatal("refusal not counted")
	}
	s.clock.advance(500 * time.Millisecond)
	alice.c.Tick()
	s.pump()
	if len(bob.released) != 0 {
		t.Fatal("retried before Options.Retry")
	}
	s.clock.advance(600 * time.Millisecond)
	alice.c.Tick()
	s.pump()
	if len(bob.released) != 1 || !bytes.Equal(bob.released[0].Opus, opusOf(1100)) {
		t.Fatal("the retry did not deliver the key")
	}
}

func TestUnansweredDistributionTimesOut(t *testing.T) {
	s, ps := world(t, 2, Options{RequestTimeout: time.Second})
	alice, bob := ps[0], ps[1]
	s.noResults = true
	s.talk(alice, 0, 1)
	s.clock.advance(1100 * time.Millisecond)
	alice.c.Tick() // timed out: refused, retry due after Retry
	if alice.c.Stats().KeysRefused != 1 {
		t.Fatal("a missing Result did not count as refused")
	}
	s.noResults = false
	n := len(s.sentKeys(bob.session))
	s.clock.advance(1100 * time.Millisecond)
	alice.c.Tick()
	s.pump()
	if len(s.sentKeys(bob.session)) != n+1 {
		t.Fatal("not retried")
	}
}

func TestHeldFramesBoundedAndExpire(t *testing.T) {
	s, ps := world(t, 2, Options{})
	alice, bob := ps[0], ps[1]
	body := withKeyID(s.talk(alice, 0, 1200).Body, 999) // never comes
	for i := range 70 {
		recv(bob, alice, Sealed{Body: body}, uint16(1300+2*i))
	}
	if st := bob.c.Stats(); st.Held != HoldFrames || st.NoKey != 70-HoldFrames {
		t.Fatalf("held %d, noKey %d", st.Held, st.NoKey)
	}
	s.clock.advance(1900 * time.Millisecond)
	bob.c.Tick()
	if bob.c.Stats().Held != HoldFrames {
		t.Fatal("expired before Options.Hold")
	}
	s.clock.advance(200 * time.Millisecond)
	bob.c.Tick()
	if st := bob.c.Stats(); st.Held != 0 || st.NoKey != 70 {
		t.Fatalf("after expiry: held %d, noKey %d", st.Held, st.NoKey)
	}
}

func TestKeysPerStreamAndGrace(t *testing.T) {
	// Four keys kept per (sender, stream); a replaced key opens for 2 s;
	// frames under a forgotten key id are dropped, not held.
	s := newFakeServer(t, Options{})
	alice := s.add(1, "alice", 1)
	bob := s.add(2, "bob", 1)
	for i := range 6 {
		s.add(uint32(10+i), "x", 1)
	}
	s.syncAll()
	var frames []Sealed
	frames = append(frames, s.talk(alice, 0, 0))
	for i := range 6 {
		s.clock.advance(150 * time.Millisecond)
		s.delta(&pb.UserState{Session: uint32(10 + i), ChannelId: proto.Uint32(2)})
		frames = append(frames, s.talk(alice, 0, uint16(2*(i+1))))
	}
	// Keys 1..7 made; bob keeps 4..7. Key 1..3: forgotten, dropped not held.
	if _, st := recv(bob, alice, frames[0], 0); st != StatusDropped {
		t.Fatalf("frame under a forgotten key: status %d", st)
	}
	// Key 4, replaced 450 ms ago: still opens.
	o, st := recv(bob, alice, frames[3], 6)
	mustOpen(t, o, st, opusOf(6))
	s.clock.advance(2 * time.Second)
	if _, st := recv(bob, alice, frames[4], 8); st != StatusDropped {
		t.Fatal("a key replaced more than 2 s ago still opens")
	}
	o, st = recv(bob, alice, frames[6], 12)
	mustOpen(t, o, st, opusOf(12))
}

func TestKeyIDsIncreaseAcrossStreams(t *testing.T) {
	s, ps := world(t, 3, Options{})
	alice, carol := ps[0], ps[2]
	alice.c.ProposeTarget(1, []*pb.VoiceTargetSet_Target{{Sessions: []uint32{carol.session}}})
	a := keyIDOf(s.talk(alice, 0, 1))
	b := keyIDOf(s.talk(alice, 1, 1))
	c := keyIDOf(s.talk(alice, 32, 1, shareTx()))
	d := keyIDOf(s.talk(alice, 31, 1))
	if a != 1 || b != 2 || c != 3 || d != 4 {
		t.Fatalf("key ids %d %d %d %d", a, b, c, d)
	}
}

func TestChunking(t *testing.T) {
	// An audience above 1024 goes in several messages with one key id.
	s := newFakeServer(t, Options{})
	alice := s.add(1, "alice", 1)
	s.sync(alice)
	const n = MaxEntries + 30
	for i := range n {
		sess := uint32(100 + i)
		key, _ := identity.GenerateKey()
		spki, _ := identity.MarshalPublicKey(&key.PublicKey)
		dh, _ := ecdh.P256().GenerateKey(rand.Reader)
		sig, _ := identity.SignP1363(key, e2ee.KeyTranscript(serverID, spki, dh.PublicKey().Bytes()))
		alice.c.Apply(&pb.ServerMessage{Msg: &pb.ServerMessage_UserState{UserState: &pb.UserState{
			Session: sess, ChannelId: proto.Uint32(1), Fingerprint: proto.String(string(identity.Fingerprint(spki))),
			E2EeKey: &pb.E2EeKey{DhPublic: dh.PublicKey().Bytes(), Signature: sig, IdentitySpki: spki},
		}}})
	}
	if _, err := alice.c.Seal(0, Outgoing{Seq: 1, Opus: opusOf(1)}); err != nil {
		t.Fatal(err)
	}
	var sizes []int
	seen := map[uint32]bool{}
	for _, x := range s.queue {
		if sk := x.m.GetSenderKeys(); sk != nil {
			if sk.KeyId != 1 || sk.Stream != 0 {
				t.Fatal("chunks of different keys")
			}
			sizes = append(sizes, len(sk.Entries))
			for _, e := range sk.Entries {
				if seen[e.Session] || e.Session == alice.session || len(e.Wrapped) != e2ee.WrappedSize {
					t.Fatal("bad entry")
				}
				seen[e.Session] = true
			}
		}
	}
	if !slices.Equal(sizes, []int{MaxEntries, 30}) {
		t.Fatalf("chunks %v", sizes)
	}
	// Acked only once both chunks are answered.
	s.queue = s.queue[:1]
	s.pump()
	if alice.c.streams[0].cur.acked {
		t.Fatal("acked after one chunk of two")
	}
}

func TestReconnectDropsEverything(t *testing.T) {
	s, ps := world(t, 2, Options{})
	alice, bob := ps[0], ps[1]
	sl := s.talk(alice, 0, 1400)
	if _, st := recv(bob, alice, sl, 1400); st != StatusOpened {
		t.Fatal("before")
	}
	if _, err := bob.c.Announce(bob.key, bob.spki, serverID); err != nil {
		t.Fatal(err)
	}
	if _, st := recv(bob, alice, sl, 1400); st != StatusDropped {
		t.Fatal("opened on a new connection before sync")
	}
	if _, err := bob.c.Seal(0, Outgoing{Seq: 1, Opus: opusOf(1)}); err != ErrNotSynced {
		t.Fatalf("seal before sync: %v", err)
	}
	if _, err := alice.c.Seal(0, Outgoing{Seq: 1, Opus: opusOf(1)}); err != nil {
		t.Fatal(err)
	}
}

func TestAudienceCached(t *testing.T) {
	// R9: the audience is recomputed only when the roster or a voice
	// target changed, not on every frame.
	s, ps := world(t, 3, Options{})
	alice := ps[0]
	a1 := alice.c.audience(0)
	s.talk(alice, 0, 1)
	s.talk(alice, 0, 3)
	if a2 := alice.c.audience(0); reflect.ValueOf(a1).Pointer() != reflect.ValueOf(a2).Pointer() {
		t.Fatal("recomputed without a change")
	}
	s.delta(&pb.UserState{Session: 3, ChannelId: proto.Uint32(2)})
	if a3 := alice.c.audience(0); reflect.ValueOf(a1).Pointer() == reflect.ValueOf(a3).Pointer() || len(a3) != 1 {
		t.Fatal("a stale audience after a roster change")
	}
	t1 := alice.c.audience(1)
	alice.c.ProposeTarget(1, []*pb.VoiceTargetSet_Target{{Sessions: []uint32{2}}})
	if t2 := alice.c.audience(1); len(t1) != 0 || len(t2) != 1 {
		t.Fatal("a stale audience after a voice target change")
	}
}
