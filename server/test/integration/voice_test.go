package integration

import (
	"testing"

	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/voiceprobe"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Every test here sends voiceprobe frames: synthetic stand-ins for encrypted bodies
// that carry the sender's probe id and a counter, so a receiver can prove
// that *these bytes from this peer* arrived unaltered (byte-exact routing),
// and in which context.

const burst = 25 // 0.5 s of 20 ms frames

// heard asserts rx received tx's probe frames intact, every one in context
// want, and returns how many.
func heard(t *testing.T, rx, tx *neoclient.Client, probeID byte, want uint8) int {
	t.Helper()
	from := tx.Session()
	rx.AwaitProbe(t, from, probeID, wait)
	n := 0
	for _, f := range rx.Frames(from) {
		if f.Context != want {
			t.Fatalf("%s heard %s in context %s, want %s", rx.Self().GetName(), tx.Self().GetName(),
				f.ContextName(), neoclient.ContextName(want))
		}
		if f.Terminator { // a terminator stand-in, not a probe
			continue
		}
		if !voiceprobe.Verify(probeID, f.Body) {
			t.Fatalf("%s got a corrupted frame from %s: %s", rx.Self().GetName(), tx.Self().GetName(), voiceprobe.Describe(f.Body))
		}
		n++
	}
	return n
}

// baselines snapshots how much each receiver has heard from tx.
func baselines(tx *neoclient.Client, rxs ...*neoclient.Client) []int {
	out := make([]int, len(rxs))
	for i, rx := range rxs {
		out[i] = rx.AudioCount(tx.Session())
	}
	return out
}

// deaf asserts none of rxs heard anything from tx beyond its baseline.
// Call it after a positive assertion, so the audio had time to arrive.
func deaf(t *testing.T, tx *neoclient.Client, base []int, rxs ...*neoclient.Client) {
	t.Helper()
	for i, rx := range rxs {
		rx.ExpectNoNewAudioFrom(t, tx.Session(), base[i], quiet)
	}
}

// TestVoiceNormal: target 0 reaches everyone in the sender's channel, byte
// for byte, and not the sender itself or other channels.
func TestVoiceNormal(t *testing.T) {
	w := newWorld(t)
	root := w.admin(t, "root")
	other := mkChannel(t, root, 0, "Other")
	a := w.probe(t, "alice", 1)
	b := w.probe(t, "bob", 2)
	c := w.probe(t, "carol", 3)
	move(t, c, other, a, b)

	base := baselines(a, a, c)
	talk(t, a, wire.TargetNormal, burst)
	if n := heard(t, b, a, 1, wire.ContextNormal); n < burst*9/10 {
		t.Fatalf("bob heard %d/%d frames over loopback", n, burst)
	}
	deaf(t, a, base, a, c)

	// Closing the gate: two terminators with the same seq reach bob.
	before := b.AudioCount(a.Session())
	a.StartAudio(wire.TargetNormal)
	b.AwaitProbe(t, a.Session(), 1, wait)
	a.StopAudio()
	if b.SettledFrom(a.Session(), wait) <= before {
		t.Fatal("no audio from the second spurt")
	}
	fs := b.Frames(a.Session())
	if len(fs) < 2 || !fs[len(fs)-1].Terminator || !fs[len(fs)-2].Terminator {
		t.Fatalf("spurt did not end with two terminators: last frames %+v", fs[max(0, len(fs)-3):])
	}
}

// TestVoiceLinkedChannel: speech in a channel also reaches linked channels
// (context normal), not unlinked ones.
func TestVoiceLinkedChannel(t *testing.T) {
	w := newWorld(t)
	root := w.admin(t, "root")
	x := mkChannel(t, root, 0, "X")
	y := mkChannel(t, root, 0, "Y")
	z := mkChannel(t, root, 0, "Z")
	link(t, root, x, y)
	a := w.probe(t, "alice", 1)
	b := w.probe(t, "bob", 2)
	c := w.probe(t, "carol", 3)
	move(t, a, x, b, c)
	move(t, b, y, a, c)
	move(t, c, z, a, b)

	base := baselines(a, c)
	talk(t, a, wire.TargetNormal, burst)
	heard(t, b, a, 1, wire.ContextNormal)
	deaf(t, a, base, c)

	// Unlinking stops it.
	if _, err := root.Request(ctx(t), &pb.ChannelUpdate{ChannelId: x, LinksRemove: []uint32{y}}); err != nil {
		t.Fatal(err)
	}
	b.AwaitState(t, wait, "unlinked", func(s *neoclient.State) bool { return len(s.Channels[x].GetLinks()) == 0 })
	base = baselines(a, b)
	talk(t, a, wire.TargetNormal, burst)
	deaf(t, a, base, b)
}

// TestVoiceListen: a listener hears a channel it is not in (context listen);
// a user next to the listener does not.
func TestVoiceListen(t *testing.T) {
	w := newWorld(t)
	root := w.admin(t, "root")
	x := mkChannel(t, root, 0, "X")
	a := w.probe(t, "alice", 1)
	b := w.probe(t, "bob", 2)
	c := w.probe(t, "carol", 3)
	move(t, a, x, b, c)

	change(t, b, &pb.UserStateChange{ListeningAdd: []uint32{x}})
	bs := b.Session()
	c.AwaitState(t, wait, "bob listening", func(s *neoclient.State) bool { return contains(s.Users[bs].GetListening(), x) })

	base := baselines(a, c)
	talk(t, a, wire.TargetNormal, burst)
	heard(t, b, a, 1, wire.ContextListen)
	deaf(t, a, base, c)

	// Stopping the listen stops the audio.
	change(t, b, &pb.UserStateChange{ListeningRemove: []uint32{x}})
	base = baselines(a, b)
	talk(t, a, wire.TargetNormal, burst)
	deaf(t, a, base, b)
}

// TestVoiceWhisperToUser: a voice target naming a session reaches only that
// session (context whisper), even with others in the same channel.
func TestVoiceWhisperToUser(t *testing.T) {
	w := newWorld(t)
	a := w.probe(t, "alice", 1)
	b := w.probe(t, "bob", 2)
	c := w.probe(t, "carol", 3)

	setTarget(t, a, 1, &pb.VoiceTargetSet_Target{Sessions: []uint32{b.Session()}})
	base := baselines(a, a, c)
	talk(t, a, 1, burst)
	heard(t, b, a, 1, wire.ContextWhisper)
	deaf(t, a, base, a, c)

	// An undefined target goes nowhere.
	base = baselines(a, b, c)
	talk(t, a, 7, burst)
	deaf(t, a, base, b, c)
}

// TestVoiceShout: a voice target naming a channel reaches its occupants
// (context shout), its subchannels when Children is set, and nobody else.
func TestVoiceShout(t *testing.T) {
	w := newWorld(t)
	root := w.admin(t, "root")
	x := mkChannel(t, root, 0, "X")
	xc := mkChannel(t, root, x, "X child")
	y := mkChannel(t, root, 0, "Y")
	a := w.probe(t, "alice", 1)
	b := w.probe(t, "bob", 2)
	c := w.probe(t, "carol", 3)
	d := w.probe(t, "dave", 4)
	e := w.probe(t, "erin", 5) // stays in root with alice
	move(t, b, x, a)
	move(t, c, xc, a)
	move(t, d, y, a)

	setTarget(t, a, 2, &pb.VoiceTargetSet_Target{ChannelId: u32(x), Children: true})
	setTarget(t, a, 3, &pb.VoiceTargetSet_Target{ChannelId: u32(x)})

	base := baselines(a, d, e)
	talk(t, a, 2, burst)
	heard(t, b, a, 1, wire.ContextShout)
	heard(t, c, a, 1, wire.ContextShout)
	deaf(t, a, base, d, e)

	base = baselines(a, c, d, e)
	before := b.AudioCount(a.Session())
	talk(t, a, 3, burst)
	if _, err := b.WaitNewAudio(a.Session(), before, wait); err != nil {
		t.Fatal(err)
	}
	deaf(t, a, base, c, d, e)
}

// TestVoiceLoopback: target 31 echoes to the sender only.
func TestVoiceLoopback(t *testing.T) {
	w := newWorld(t)
	a := w.probe(t, "alice", 1)
	b := w.probe(t, "bob", 2)
	base := baselines(a, b)
	talk(t, a, wire.TargetLoopback, burst)
	heard(t, a, a, 1, wire.ContextLoopback)
	deaf(t, a, base, b)
}

// TestVoiceDeafenedRecipient: a self-deafened user receives nothing while
// others in the channel do, yet is not self-muted and still talks;
// undeafening restores what it hears.
func TestVoiceDeafenedRecipient(t *testing.T) {
	w := newWorld(t)
	a := w.probe(t, "alice", 1)
	b := w.probe(t, "bob", 2)
	c := w.probe(t, "carol", 3)

	change(t, b, &pb.UserStateChange{SelfDeaf: yes})
	bs := b.Session()
	a.AwaitState(t, wait, "bob deafened", func(s *neoclient.State) bool { return s.Users[bs].GetSelfDeaf() })
	if a.User(bs).GetSelfMute() {
		t.Fatal("self-deafen self-muted bob")
	}
	base := baselines(a, b)
	talk(t, a, wire.TargetNormal, burst)
	heard(t, c, a, 1, wire.ContextNormal)
	deaf(t, a, base, b)

	// A whisper does not bypass deafness either.
	setTarget(t, a, 1, &pb.VoiceTargetSet_Target{Sessions: []uint32{bs}})
	talk(t, a, 1, burst)
	deaf(t, a, base, b)

	// Deafened bob still talks: alice and carol hear him.
	talk(t, b, wire.TargetNormal, burst)
	heard(t, a, b, 2, wire.ContextNormal)
	heard(t, c, b, 2, wire.ContextNormal)

	change(t, b, &pb.UserStateChange{SelfDeaf: no})
	talk(t, a, wire.TargetNormal, burst)
	if _, err := b.WaitNewAudio(a.Session(), base[0], wait); err != nil {
		t.Fatalf("undeafened bob hears nothing: %v", err)
	}
}

// TestVoiceSelfMutedSender: a self-muted sender's frames go nowhere, on any
// target; unmuting restores them.
func TestVoiceSelfMutedSender(t *testing.T) {
	w := newWorld(t)
	a := w.probe(t, "alice", 1)
	b := w.probe(t, "bob", 2)
	setTarget(t, a, 1, &pb.VoiceTargetSet_Target{Sessions: []uint32{b.Session()}})

	change(t, a, &pb.UserStateChange{SelfMute: yes})
	as := a.Session()
	b.AwaitState(t, wait, "alice muted", func(s *neoclient.State) bool { return s.Users[as].GetSelfMute() })
	base := baselines(a, b)
	talk(t, a, wire.TargetNormal, burst)
	talk(t, a, 1, burst)
	// Prove the server is processing alice's datagrams: her pings echo.
	if _, err := a.DatagramPing(ctx(t)); err != nil {
		t.Fatal(err)
	}
	deaf(t, a, base, b)

	change(t, a, &pb.UserStateChange{SelfMute: no})
	talk(t, a, wire.TargetNormal, burst)
	heard(t, b, a, 1, wire.ContextNormal)
}

// TestVoiceFallbackStream: a client without datagram support sends on the
// 0x03 stream and receives on the server's 0x13 stream; a datagram-capable
// peer still gets datagrams. Payloads stay byte-exact either way.
func TestVoiceFallbackStream(t *testing.T) {
	w := newWorld(t)
	a := w.probe(t, "alice", 1, neoclient.Options{NoDatagrams: true})
	b := w.probe(t, "bob", 2)
	c := w.probe(t, "carol", 3, neoclient.Options{NoDatagrams: true})

	talk(t, a, wire.TargetNormal, burst)
	heard(t, b, a, 1, wire.ContextNormal)
	heard(t, c, a, 1, wire.ContextNormal)
	if st := a.VoiceStats(); st.DatagramsSent != 0 || st.StreamSent < burst {
		t.Fatalf("alice (no datagrams) sent %+v", st)
	}
	for _, f := range b.Frames(a.Session()) {
		if f.Stream {
			t.Fatal("bob supports datagrams but got voice on the fallback stream")
		}
	}
	for _, f := range c.Frames(a.Session()) {
		if !f.Stream {
			t.Fatal("carol has no datagram support but got a voice datagram")
		}
	}

	// And the other way: bob's datagrams reach carol on her stream.
	talk(t, b, wire.TargetNormal, burst)
	heard(t, c, b, 2, wire.ContextNormal)
	if st := c.VoiceStats(); st.DatagramsRecv != 0 || st.StreamRecv < 2*burst*9/10 {
		t.Fatalf("carol's voice stats %+v", st)
	}

	// An oversize frame from a datagram-capable client takes the stream too
	// and arrives intact.
	big := make([]byte, wire.MaxVoiceDatagram+200)
	for i := range big {
		big[i] = byte(i)
	}
	big[0] = 0x08 // TOC: config 1 (SILK NB, 20 ms), one frame; the server takes 20 ms only
	baseline := b.AudioCount(b.Session())
	if err := b.SendVoice(wire.TargetLoopback, 9000, big, neoclient.VoiceFlags{}); err != nil {
		t.Fatal(err)
	}
	f, err := b.WaitNewAudio(b.Session(), baseline, wait)
	if err != nil {
		t.Fatalf("oversize loopback frame: %v", err)
	}
	if string(f.Body) != string(big) || f.Context != wire.ContextLoopback || f.Seq != 9000 || !f.Stream {
		t.Fatalf("oversize frame came back as %d bytes in context %s", len(f.Body), f.ContextName())
	}
}
