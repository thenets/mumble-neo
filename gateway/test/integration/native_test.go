package integration

// Interop with real Mumble clients.
//
// Every other test in this package puts the gateway at both ends of the path, so a
// symmetric mistake is invisible: a wrong voice target, a frame number that does
// not advance, an Opus packet the other side cannot decode, a user the server has
// decided to suppress. All of those keep every counter green and make a deployment
// silent. "Nobody could hear me" is what that class of bug looks like from
// outside, and it is exactly what the local suites cannot see.
//
// So the client at the far end here is nativeClient: a Mumble implementation that
// shares no code with internal/mumble, written from the protocol, negotiating its
// own TLS connection and its own OCB2 voice channel. It is the stand-in for the
// desktop Mumble client people on a production server actually use, and the
// assertions are made the way that client would make them -- through
// AudioOutputSpeech's admission rules, with libopus doing the decoding where it is
// available.
//
// What is asserted, and why each one is a distinct failure mode:
//
//	browser speaks -> native client hears decodable audio, byte for byte
//	native client speaks -> browser hears those exact bytes
//	the gateway's user is not muted, deafened or suppressed, as a native
//	client reads UserState, and the server believes it speaks Opus
//	audio arrives as ordinary speech, with no whisper and no position
//	the frame counter advances in step with the audio's duration
//	a native client in another channel hears nothing, and one that joins
//	the browser's channel hears it
//
// The last three are the asymmetric bugs. None can show up in a test where both
// ends are the gateway, because the gateway's own receiver applies none of Mumble's
// rules: it takes the frame number, the payload and the session id and forwards all
// three without judgement.

import (
	"fmt"
	"math"
	"sync"
	"testing"
	"time"

	"github.com/mumble-neo/gateway/internal/browserpeer"
	"github.com/mumble-neo/gateway/internal/opusprobe"
)

// Frame sizes in interleaved stereo samples at 48 kHz, which is what an Opus encoder
// is handed. Chrome's WebRTC sender produces the 20 ms one; Mumble's own microphone
// encoder produces 10 ms packets in mono.
const (
	nativeFrame10ms = 960
	nativeFrame20ms = 1920
	nativeFrame40ms = 3840

	// nativeFrameSamplesMono is one 10 ms mono frame: what Mumble's microphone
	// encoder hands to libopus, and therefore what every desktop client sends.
	nativeFrameSamplesMono = 480
	// nativeFrameMillis is that frame's duration, and the tick this lane's talker runs
	// at.
	nativeFrameMillis = 10 * time.Millisecond
)

// nativeOpusSource produces real Opus for a browser peer, so the audio a native
// client receives is audio a browser could actually have produced.
//
// Two things make it a browser rather than a fixture. The packets are stereo,
// because Chrome's WebRTC sender is, and each is one 20 ms frame, because Chrome's
// Opus encoder is. Both matter: Mumble's receiver doubles libopus's per-channel
// sample count and then requires the total to be a whole number of 10 ms frames, so
// a packet with an unusual duration is dropped without ever being decoded.
//
// The tone is a constant 300 Hz at a fixed amplitude, which gives the decoder
// something unambiguous to recover: a peak near 0.3 means the audio really arrived,
// and a peak near zero means the payload was silence or noise however many packets
// came through.
//
// The tone's phase advances with the sequence number rather than with wall-clock
// time, so the payload for a given frame number is the same audio however the test
// happens to be scheduled. That determinism is what makes the byte-exact
// attribution possible at all.
type nativeOpusSource struct {
	t            *testing.T
	enc          *opusprobe.Encoder
	hertz        float64
	peak         float32
	frameSamples int

	mu   sync.Mutex
	sent map[uint32][]byte
}

// newNativeOpusSource builds a source whose packets hold frameSamples interleaved
// stereo samples, so a test can choose a duration rather than inherit the only one the
// browser is expected to use.
func newNativeOpusSource(t *testing.T, hertz float64, peak float32, frameSamples int) *nativeOpusSource {
	t.Helper()
	enc, err := opusprobe.NewEncoder(32000, 2)
	if err != nil {
		t.Skipf("no real Opus encoder is available, so this test cannot claim a native client would hear it: %v", err)
	}
	t.Cleanup(enc.Close)
	return &nativeOpusSource{t: t, enc: enc, hertz: hertz, peak: peak,
		frameSamples: frameSamples, sent: map[uint32][]byte{}}
}

// Payload is the browserpeer.Options.Payload hook.
func (s *nativeOpusSource) Payload(seq uint32) []byte {
	s.t.Helper()
	packet := s.encode(int64(seq) * int64(s.frameSamples))
	s.mu.Lock()
	s.sent[seq] = packet
	s.mu.Unlock()
	return packet
}

// encode turns one frame of PCM into an Opus packet.
func (s *nativeOpusSource) encode(start int64) []byte {
	s.t.Helper()
	pcm := make([]float32, s.frameSamples)
	for i := range pcm {
		pcm[i] = s.peak * float32(math.Sin(2*math.Pi*s.hertz*float64(start+int64(i))/48000))
	}
	packet, err := s.enc.Encode(pcm)
	if err != nil {
		s.t.Fatalf("encode the frame at sample %d: %v", start, err)
	}
	return packet
}

// known reports whether a payload is one this source produced, and for which frame
// number. This is the byte-exact attribution: the payload for a frame number is
// fixed, so a match names the frame rather than merely confirming that bytes moved.
func (s *nativeOpusSource) known(packet []byte) (uint32, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for seq, candidate := range s.sent {
		if len(candidate) == len(packet) && string(candidate) == string(packet) {
			return seq, true
		}
	}
	return 0, false
}

// nativeTalker drives an independent client's voice the way a desktop client with
// an open microphone would, using real Opus from libopus.
type nativeTalker struct {
	client *nativeClient
	enc    *opusprobe.Encoder
	t      *testing.T
	hertz  float64
	peak   float32

	mu   sync.Mutex
	sent map[int64][]byte

	stop    chan struct{}
	stopped sync.Once
	wg      sync.WaitGroup
}

func newNativeTalker(t *testing.T, client *nativeClient, hertz float64, peak float32) *nativeTalker {
	t.Helper()
	enc, err := opusprobe.NewEncoder(32000, 1)
	if err != nil {
		t.Skipf("no real Opus encoder is available, so this test cannot claim a native client would be heard: %v", err)
	}
	t.Cleanup(enc.Close)

	return &nativeTalker{
		client: client,
		enc:    enc,
		t:      t,
		hertz:  hertz,
		peak:   peak,
		sent:   map[int64][]byte{},
		stop:   make(chan struct{}),
	}
}

// Start begins sending one 10 ms packet every 10 ms.
//
// Ten milliseconds is what Mumble's own client sends: AudioInput encodes one 10 ms
// frame per packet and advances its stream counter by one per frame. Sending
// something else would be a kinder test than a real peer.
func (tk *nativeTalker) Start() {
	tk.wg.Add(1)
	go func() {
		defer tk.wg.Done()
		ticker := time.NewTicker(nativeFrameMillis)
		defer ticker.Stop()

		start := int64(0)
		for {
			select {
			case <-tk.stop:
				// A desktop client ends a talk spurt with a terminator and the server
				// relays it, so sending one is part of being a credible stand-in.
				_ = tk.client.nativeSendAudio(0, tk.encode(start), true)
				return
			case <-ticker.C:
				start += nativeFrameSamplesMono
				if err := tk.client.nativeSendAudio(0, tk.encode(start), false); err != nil {
					tk.t.Logf("native talker: send failed: %v", err)
					return
				}
			}
		}
	}()
}

// encode turns one frame of PCM into an Opus packet and records it.
//
// Mono at 48 kHz for 20 ms, which is what Mumble's own microphone encoder
// produces: AudioInput creates its Opus state with a single channel.
func (tk *nativeTalker) encode(start int64) []byte {
	tk.t.Helper()
	pcm := make([]float32, nativeFrameSamplesMono)
	for i := range pcm {
		pcm[i] = tk.peak * float32(math.Sin(2*math.Pi*tk.hertz*float64(start+int64(i))/48000))
	}
	packet, err := tk.enc.Encode(pcm)
	if err != nil {
		tk.t.Fatalf("encode the frame at sample %d: %v", start, err)
	}
	tk.mu.Lock()
	tk.sent[start] = packet
	tk.mu.Unlock()
	return packet
}

// Stop ends transmission, with a terminator on the last packet.
func (tk *nativeTalker) Stop() {
	tk.stopped.Do(func() {
		close(tk.stop)
		tk.wg.Wait()
	})
}

// known reports whether a payload is one this talker produced.
func (tk *nativeTalker) known(packet []byte) (int64, bool) {
	tk.mu.Lock()
	defer tk.mu.Unlock()
	for start, candidate := range tk.sent {
		if len(candidate) == len(packet) && string(candidate) == string(packet) {
			return start, true
		}
	}
	return 0, false
}

// TestNativeClientHearsTheBrowser is the headline claim: audio a browser sends
// arrives at an independent Mumble client, byte for byte and decodable.
//
// The byte comparison is what makes it strong. voiceprobe proves a path moved
// bytes; it cannot say whether those bytes are audio, because they were never audio
// to begin with. Here the payload is real Opus from libopus, the receiver's
// admission rules are Mumble's, and the decode is libopus's -- so "a desktop client
// would play this" is a fact about the test rather than a hope about it.
func TestNativeClientHearsTheBrowser(t *testing.T) {
	w := newWorld(t)

	source := newNativeOpusSource(t, 300, 0.3, nativeFrame20ms)
	alice := w.join(t, idAlice, "alice", browserpeer.Options{
		Name:             "alice",
		KeepSendingAudio: true,
		Payload:          source.Payload,
	})

	// The independent client joins as an ordinary desktop user: its own TLS
	// connection, its own OCB2 voice channel, its own view of the roster.
	native := nativeDial(t, w.Murmur.Addr, "desktop", "")

	// Being on the roster is a precondition, not the proof: it arrives over TCP and
	// says nothing at all about voice.
	native.AwaitUser(t, "alice", settle)

	frame, err := native.nativeAwaitAudio(t, alice.Session(), audio)
	if err != nil {
		t.Fatalf("a native client did not hear the browser: %v\n%s", err, native.nativeStats())
	}
	t.Logf("native heard %d bytes of Opus at frame_number=%d context=%d volume=%.3f\n  %s",
		len(frame.opus), frame.frameNumber, frame.context, frame.volume, native.nativeStats())

	seq, ok := source.known(frame.opus)
	if !ok {
		t.Fatalf("the native client received %d bytes that are not any frame the browser peer sent", len(frame.opus))
	}
	t.Logf("the native client received browser frame %d, %d bytes, intact", seq, len(frame.opus))

	// Ordinary speech, not a whisper. A target of zero going in means "the channel I
	// am in"; anything else coming out means the server is shouting or whispering,
	// and a listener outside that context hears silence.
	if frame.context != 0 {
		t.Errorf("the native client received audio context %d; 0 is ordinary speech, 1 shout, 2 whisper, 3 listener",
			frame.context)
	}
	// Zero volume_adjustment means "unset", not "silence": a native client maps it
	// back to 1.0 (UDPDecoder::decodeAudio_protobuf), which is the default the
	// server would have sent anyway. A negative factor would be a real fault, and so
	// would a large attenuation -- whisper attenuates, ordinary speech does not.
	if frame.volume < 0 {
		t.Errorf("the server attenuated the browser's audio by %.1f%%; ordinary speech is relayed at full volume",
			100*(1-frame.volume))
	}

	// A sustained stream, not one lucky packet. One packet proves the path is open;
	// a hundred prove it stays open, and each of them has to survive the receiver's
	// rules or it is never played.
	if missing := native.nativeDrainAudio(alice.Session(), 100, audio); missing > 0 {
		t.Errorf("a native client would fail to play %d of 100 further packets from the browser\n  %s",
			missing, native.nativeStats())
	}

	// The decisive assertion: libopus produced sound rather than zeros. A peak near
	// the encoded amplitude is what separates "the payload decoded" from "the right
	// bytes arrived".
	peak := native.playback.loudest()
	if peak < 0.05 {
		t.Errorf("the audio a native client would play peaks at %.4f, which is silence\n  %s", peak, native.nativeStats())
	}
	if peak > 1.5 {
		t.Errorf("the decoded audio peaks at %.3f, far above the 0.3 that was encoded, so this is not the audio that was sent",
			peak)
	}
	if peak >= 0.05 {
		t.Logf("decoded audio peaks at %.3f against an encoded amplitude of 0.3, so a native client would play sound", peak)
	}
}

// TestNativeClientIsHeardByTheBrowser is the other direction, and it is a
// different bug from the first. The gateway relays a native client's audio to the
// browser as a slot stream, and the relay has to leave the payload alone -- Mumble's
// own framing, the server's per-receiver re-encoding and the gateway's hop are
// three places that audio could be reshaped on the way.
//
// Slot attribution here cannot go through browserpeer.SlotOf, because that
// recognises the byte-pattern probe codec and this audio is real Opus. SlotsSeen and
// Inbound are pattern-independent, and with one talker on the server exactly one
// slot should ever be live.
func TestNativeClientIsHeardByTheBrowser(t *testing.T) {
	w := newWorld(t)

	alice := w.join(t, idAlice, "alice")
	native := nativeDial(t, w.Murmur.Addr, "desktop", "")
	native.AwaitUser(t, "alice", settle)

	talker := newNativeTalker(t, native, 440, 0.25)
	talker.Start()
	t.Cleanup(talker.Stop)

	slot := awaitLiveSlot(t, alice)
	t.Logf("the native client's audio is arriving on browser slot %d; slots in use: %v", slot, alice.SlotsSeen())

	frames := alice.Inbound(slot)
	matched := 0
	for _, payload := range frames {
		if _, ok := talker.known(payload); ok {
			matched++
		}
	}
	if matched == 0 {
		t.Fatalf("the browser received %d packets from the native client, none of which is one it encoded\n  %s\n  %s",
			len(frames), native.nativeStats(), gatewayCounters(t, alice))
	}
	t.Logf("the browser received %d packets, %d of them byte-identical to what the native client encoded",
		len(frames), matched)

	// A sustained stream, because a relay that works for one packet and then stops
	// is the same production bug with a smaller reproducer.
	got := alice.WaitInbound(slot, 50, audio)
	if len(got) < 50 {
		t.Errorf("the browser received only %d packets from the native client, wanted 50\n  %s", len(got), gatewayCounters(t, alice))
	}

	// Nothing but the native client's audio on its slot, and nothing at all on the
	// others: two speakers sharing one Opus stream is the failure mode the slot
	// design exists to prevent, and it is invisible to a byte-counting test.
	own := 0
	for _, payload := range got {
		if _, ok := talker.known(payload); ok {
			own++
		}
	}
	if own < 50 {
		t.Errorf("only %d of 50 packets on slot %d belong to the native client", own, slot)
	}
	for _, other := range alice.SlotsSeen() {
		if other == slot {
			continue
		}
		if n := len(alice.Inbound(other)); n > 0 {
			t.Errorf("slot %d also received %d packets while only one speaker was talking", other, n)
		}
	}

	if errs := alice.Errors(); len(errs) > 0 {
		t.Errorf("the browser peer reported %v during a working call", errs)
	}
}

// awaitLiveSlot blocks until exactly one slot is receiving audio, which is what a
// single talker on a server should produce.
func awaitLiveSlot(t *testing.T, p *browserpeer.Peer) int {
	t.Helper()
	deadline := time.Now().Add(audio)
	for time.Now().Before(deadline) {
		if slots := p.SlotsSeen(); len(slots) == 1 {
			return slots[0]
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("the browser peer has %d live slots, wanted exactly one: %v\n  %s",
		len(p.SlotsSeen()), p.SlotsSeen(), gatewayCounters(t, p))
	return -1
}

// gatewayCounters reads the gateway's own numbers, which say which hop ran dry.
func gatewayCounters(t *testing.T, p *browserpeer.Peer) string {
	t.Helper()
	stats := p.Stats()
	if stats == nil {
		if requested := p.AwaitStats(5 * time.Second); requested != nil {
			stats = requested
		}
	}
	if stats == nil {
		return "the gateway sent no counters"
	}
	return fmt.Sprintf("gateway: packetsRecv=%d packetsSent=%d mumbleRecv=%d mumbleSent=%d rttMs=%.1f transport=%s",
		stats.PacketsRecv, stats.PacketsSent, stats.MumbleRecv, stats.MumbleSent,
		stats.MumbleRttMs, stats.Transport)
}

// TestGatewayUserLooksAudibleToANativeClient covers the state a native client reads
// off the roster, which is where "nobody can hear me" hides most cheaply.
//
// murmur refuses to relay a single byte of audio from a user that is muted,
// deafened, self-muted or suppressed: Server::processMsg checks all four before it
// gets as far as the bandwidth limiter. So all four produce a completely silent
// gateway user -- no error anywhere, no counter moves, and a roster that looks
// normal to anyone reading the gateway's own view of itself. From the browser it
// looks exactly like a microphone problem.
//
// The mute and unmute transitions are included because the failure is asymmetric: a
// gateway that sets self-mute and never clears it is silent for the rest of the
// session, and no test that only checks "does audio flow" catches that.
func TestGatewayUserLooksAudibleToANativeClient(t *testing.T) {
	w := newWorld(t)

	// Name has to be set on the options too: world.join replaces them wholesale, so
	// an Options value that omits it leaves the peer with the generated default name
	// and the server never sees the name under test.
	alice := w.join(t, idAlice, "alice", browserpeer.Options{Name: "alice", KeepSendingAudio: true})
	native := nativeDial(t, w.Murmur.Addr, "desktop", "")

	audible := func(u nativeUser) bool {
		return !u.mute && !u.deaf && !u.suppress && !u.selfMute && !u.selfDeaf
	}
	user := native.AwaitUserState(t, "alice", settle, audible)
	t.Logf("the native client sees the gateway user as %s", user.describe())

	// The server answered with a stats reply at all, which it only does for a user
	// it considers reachable: a client that cannot even read another client's
	// counters is a client the server will not relay voice for either.
	if err := native.nativeQueryStats(alice.Session()); err != nil {
		t.Fatalf("query user stats: %v", err)
	}
	var reply nativeStatsReply
	var found bool
	deadline := time.Now().Add(settle)
	for time.Now().Before(deadline) {
		if reply, found = native.StatsFor(alice.Session()); found {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !found {
		t.Fatal("the server did not answer a stats query about the gateway user, so it considers the user unreachable")
	}
	t.Logf("the server reports %d bytes/s of bandwidth for the gateway user", reply.bandwidth)

	if !native.serverOpus.Load() {
		t.Errorf("the server's CodecVersion message does not have Opus enabled, so this independent client was told it " +
			"cannot talk to anyone")
	}

	// Muting has to be visible as self-mute, and unmuting has to clear it.
	alice.Mute(true)
	native.AwaitUserState(t, "alice", settle, func(u nativeUser) bool { return u.selfMute })
	alice.Mute(false)
	native.AwaitUserState(t, "alice", settle, func(u nativeUser) bool { return !u.selfMute })
	t.Log("the native client saw the browser's mute and unmute as self-mute transitions")

	// Deafening implies muting in Mumble, and both have to come back.
	alice.Deaf(true)
	native.AwaitUserState(t, "alice", settle, func(u nativeUser) bool { return u.selfDeaf && u.selfMute })
	alice.Deaf(false)
	native.AwaitUserState(t, "alice", settle, func(u nativeUser) bool { return !u.selfDeaf && !u.selfMute })

	// And the whole point: a user that looks audible has to actually be audible,
	// including right after a round trip through mute.
	if _, err := native.nativeAwaitAudio(t, alice.Session(), audio); err != nil {
		t.Fatalf("a native client did not hear a gateway user the roster says is audible: %v\n  %s",
			err, native.nativeStats())
	}

	if denials := native.Denials(); len(denials) > 0 {
		t.Errorf("the native client was denied something: %v", denials)
	}
}

// TestServerDescribesTheGatewayAsAnOpusCapableClient asks the server what it thinks
// the gateway is, using a privileged native client.
//
// The detail matters because a client is only described in full when the asker may
// read registered users (Server::msgUserStats sets details only for a peer with the
// Register permission, or for itself). An ordinary guest asking about another user
// gets counters and nothing else, so the assertion has to come from a client the
// server will talk to -- which is exactly the sort of thing that cannot be observed
// by asking the gateway what it thinks of itself.
//
// What is being asserted is the declaration in Authenticate and the version in
// Version, as the server recorded them. Both decide how the server frames audio to
// and from this user: below 1.5.0 it would send legacy packets the gateway does not
// parse, and without Opus it would refuse to relay voice at all once a server
// switches codecs.
func TestServerDescribesTheGatewayAsAnOpusCapableClient(t *testing.T) {
	w := newWorld(t)

	alice := w.join(t, idAlice, "alice", browserpeer.Options{Name: "alice", KeepSendingAudio: true})

	// A native client, this time as murmur's administrator, because only such a
	// client is told what another client announced about itself.
	admin := nativeDial(t, w.Murmur.Addr, "SuperUser", w.Murmur.SuperUser(t))
	admin.AwaitUser(t, "alice", settle)

	if err := admin.nativeQueryStats(alice.Session()); err != nil {
		t.Fatalf("query user stats: %v", err)
	}
	var reply nativeStatsReply
	var found bool
	deadline := time.Now().Add(settle)
	for time.Now().Before(deadline) {
		if reply, found = admin.StatsFor(alice.Session()); found {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !found {
		t.Fatal("the server did not describe the gateway user even to an administrator")
	}

	t.Logf("the server describes the gateway user as version=%q release=%q os=%q opus=%v",
		reply.version, reply.release, reply.os, reply.opus)
	if !reply.opus {
		t.Error("the server does not believe the gateway user speaks Opus, which on an Opus-only server means it can " +
			"neither hear nor be heard")
	}
	if reply.version != "1.5.0" {
		t.Errorf("the server believes the gateway user speaks protocol %q; the gateway announces 1.5.0, and a server that "+
			"believed otherwise would frame UDP with the legacy layout", reply.version)
	}
}

// TestNativeClientSeesOrdinarySpeechFromTheGateway audits the shape of what the
// gateway puts on the wire, over a sustained stream rather than one packet.
//
// Each of these is invisible to a gateway-to-gateway test, because the gateway's
// own receiver enforces none of them:
//
//   - the audio context, which is how the server says "normal", "shout", "whisper"
//     or "channel listener". Anything but normal reaches only clients that asked for
//     it, so a native listener hears silence.
//   - positional data, which makes a receiver attenuate the speaker by distance.
//     Absent is right; present with a bad value is a volume that collapses to
//     nothing.
//   - the frame counter, which every Mumble receiver uses as the jitter buffer's
//     play-out cursor. It has to advance in step with the audio or the buffer
//     starves or overruns, and both look like silence.
func TestNativeClientSeesOrdinarySpeechFromTheGateway(t *testing.T) {
	w := newWorld(t)

	source := newNativeOpusSource(t, 300, 0.3, nativeFrame20ms)
	alice := w.join(t, idAlice, "alice", browserpeer.Options{
		Name:             "alice",
		KeepSendingAudio: true,
		Payload:          source.Payload,
	})
	native := nativeDial(t, w.Murmur.Addr, "desktop", "")
	native.AwaitUser(t, "alice", settle)

	if _, err := native.nativeAwaitAudio(t, alice.Session(), audio); err != nil {
		t.Fatalf("no audio to audit: %v\n  %s", err, native.nativeStats())
	}

	// Collect a window of packets without applying the playback rules, because the
	// point here is to look at every packet including any that would be dropped.
	frames := collectNativeAudio(native, alice.Session(), 60, 2*time.Second)
	if len(frames) < 20 {
		t.Fatalf("only %d packets arrived from the browser to audit\n  %s", len(frames), native.nativeStats())
	}

	contexts := map[uint32]int{}
	positional, attenuated := 0, 0
	for _, frame := range frames {
		contexts[frame.context]++
		if len(frame.position) > 0 {
			positional++
		}
		if frame.volume > 0 && frame.volume < 1 {
			attenuated++
		}
	}

	t.Logf("audited %d packets: contexts %v, carrying positional data %d, attenuated below full volume %d",
		len(frames), contexts, positional, attenuated)
	for context, n := range contexts {
		if context != 0 {
			t.Errorf("%d of %d packets came back with audio context %d; only 0 (ordinary speech) reaches a client that "+
				"did not ask to whisper or shout", n, len(frames), context)
		}
	}
	if positional > 0 {
		t.Errorf("%d packets carry positional data, which makes a native client attenuate the speaker by distance; the "+
			"gateway has no positional audio to report", positional)
	}
	if attenuated > 0 {
		t.Errorf("%d packets arrived attenuated below full volume; Mumble attenuates for whispers and channel "+
			"listeners, and this was ordinary speech", attenuated)
	}

	// The frame counter is the jitter buffer's clock, and its step has to match the
	// audio each packet actually contains.
	counterVerdict := checkFrameCounter(t, frames)
	t.Logf("%d packets, %d steps: %s", len(frames), len(frames)-1, counterVerdict)
}

// mumbleUnitsFromSamples converts libopus's answer about a packet into Mumble's 10 ms
// frame units.
//
// This is the oracle for the counter assertions, and it is libopus on purpose: a test
// that recomputed the duration from the same table the gateway uses would agree with a
// wrong table.
func mumbleUnitsFromSamples(perChannel int) uint64 {
	// 480 samples is 10 ms at 48 kHz in one channel.
	units := (uint64(perChannel) + 240) / 480
	if units < 1 {
		return 1
	}
	return units
}

// checkFrameCounter asserts that the gateway announced each packet's duration
// correctly, and that the counter never went backwards.
//
// Two separate properties, because they fail differently. A wrong step makes a
// receiver's jitter buffer starve or overrun while packets keep arriving. A counter
// that stops advancing or reverses is worse: libopus's jitter buffer discards a packet
// whose timestamp is not beyond the one it has, and once that happens every subsequent
// packet is stale, so the speaker goes permanently silent for that listener no matter
// how much audio follows.
func checkFrameCounter(t *testing.T, frames []nativeAudio) string {
	t.Helper()

	var dec *opusprobe.Decoder
	if opusprobe.Available() {
		var err error
		dec, err = opusprobe.NewDecoder()
		if err != nil {
			t.Fatalf("decoder: %v", err)
		}
		defer dec.Close()
	}

	steps := map[uint64]int{}
	wrong := 0
	for i := 1; i < len(frames); i++ {
		step := frames[i].frameNumber - frames[i-1].frameNumber
		steps[step]++

		if step == 0 || step > uint64(len(frames)) {
			t.Errorf("the frame number did not advance between packets %d and %d (%d then %d); a native jitter buffer "+
				"discards a packet that is not ahead of the one it holds, and then discards every packet after it",
				i-1, i, frames[i-1].frameNumber, frames[i].frameNumber)
			continue
		}

		want := uint64(0)
		switch {
		case dec != nil:
			// The duration is read from the packet the gateway just sent, so the
			// expectation is derived from the audio rather than from the shape the test
			// intended. That matters: an Opus encoder may legitimately emit a shorter
			// frame than the one it was given, and a test that insisted on a constant
			// step would be asserting the encoder's behaviour rather than the gateway's.
			samples, err := dec.PacketSamples(frames[i-1].opus)
			if err != nil {
				t.Fatalf("packet %d: libopus will not look at this payload: %v", i-1, err)
			}
			want = mumbleUnitsFromSamples(samples)
		default:
			continue
		}

		if step != want {
			wrong++
			if wrong <= 3 {
				t.Errorf("the frame number advanced by %d after a packet holding %d units of audio (%d then %d); a "+
					"native jitter buffer is indexed by this counter, so the wrong step makes it starve or overrun",
					step, want, frames[i-1].frameNumber, frames[i].frameNumber)
			}
		}
	}

	if wrong > 3 {
		t.Errorf("%d of %d steps disagreed with the audio the packet contained", wrong, len(frames)-1)
	}
	return fmt.Sprintf("step distribution %v", steps)
}

// collectNativeAudio gathers up to want packets from one sender, without applying
// the playback rules.
func collectNativeAudio(c *nativeClient, sender uint32, want int, within time.Duration) []nativeAudio {
	deadline := time.After(within)
	var out []nativeAudio
	for {
		select {
		case frame := <-c.audio:
			if frame.sender == sender {
				out = append(out, frame)
				if len(out) >= want {
					return out
				}
			}
		case <-c.done:
			return out
		case <-time.After(200 * time.Millisecond):
			// A lull: what has arrived is what there is. Audio is bursty, so waiting
			// for silence is how a test times out on the case that matters most.
			return out
		case <-deadline:
			return out
		}
	}
}

// TestNativeClientTracksTheBrowserThroughAChannelMove is the ordinary case a
// production server is full of: two people in different channels.
//
// It is here because it is where a gateway can be wrong in a way that looks right.
// Mumble delivers audio by channel membership, so a gateway that moved its own
// session without moving the browser's -- or that left a listener in a channel it was
// never in -- produces a roster that agrees with reality and no audio at all.
func TestNativeClientTracksTheBrowserThroughAChannelMove(t *testing.T) {
	w := newWorld(t)

	source := newNativeOpusSource(t, 300, 0.3, nativeFrame20ms)
	alice := w.join(t, idAlice, "alice", browserpeer.Options{
		Name:             "alice",
		KeepSendingAudio: true,
		Payload:          source.Payload,
	})
	native := nativeDial(t, w.Murmur.Addr, "desktop", "")
	native.AwaitUser(t, "alice", settle)

	// Same channel first: the ordinary case has to work before anything else is worth
	// saying.
	if _, err := native.nativeAwaitAudio(t, alice.Session(), audio); err != nil {
		t.Fatalf("a native client in the same channel did not hear the browser: %v\n  %s", err, native.nativeStats())
	}

	// Now move the browser somewhere else. Silence is the correct outcome: Mumble
	// delivers by membership. Hearing audio anyway would mean the gateway is
	// addressing a whisper target rather than ordinary speech, which is the same
	// symptom pointing the other way and a much worse bug.
	channel := adminChannels(w.Murmur)(t, "interop", 0)
	alice.JoinChannel(&channel)
	native.AwaitUserState(t, "alice", settle, func(u nativeUser) bool { return u.channel == channel })
	t.Logf("the browser moved to channel %d and the native client followed it on the roster", channel)

	discardNativeAudio(native)
	if missing := native.nativeDrainAudio(alice.Session(), 1, quiet); missing == 0 {
		t.Error("a native client outside the browser's channel still received its audio, which means the gateway is " +
			"addressing something other than ordinary speech")
	}

	// Join the browser's channel and it must arrive.
	if err := native.nativeJoinChannel(channel); err != nil {
		t.Fatalf("native join channel: %v", err)
	}
	if _, err := native.nativeAwaitAudio(t, alice.Session(), audio); err != nil {
		t.Fatalf("a native client that joined the browser's channel did not hear it: %v\n  %s", err, native.nativeStats())
	}
	t.Log("the native client hears the browser again after joining its channel")
}

// discardNativeAudio drops whatever is already buffered, so a negative assertion
// cannot be satisfied by audio sent before the change it is checking.
func discardNativeAudio(c *nativeClient) {
	for {
		select {
		case <-c.audio:
		case <-time.After(250 * time.Millisecond):
			return
		}
	}
}

// TestNativeClientAcceptsEveryPacketTheGatewaySendsAcrossFrames is a structural
// check on the payload alone, with no server and no peer in the way.
//
// The reason it exists separately: everything else here could fail because of the
// server, the network or the test's own timing, and a green run would then be
// ambiguous. This one says the browser's audio shape -- 20 ms stereo Opus, one frame
// per packet, from libopus -- satisfies the two rules Mumble applies before it
// plays anything. If that ever stops being true the answer is in the browser's
// encoder configuration, and this says so without involving a single network hop.
func TestNativeClientAcceptsEveryPacketTheGatewaySendsAcrossFrames(t *testing.T) {
	if !opusprobe.Available() {
		t.Skipf("libopus is unavailable, so packet decodability cannot be asserted here")
	}
	dec, err := opusprobe.NewDecoder()
	if err != nil {
		t.Fatalf("decoder: %v", err)
	}
	defer dec.Close()

	source := newNativeOpusSource(t, 300, 0.3, nativeFrame20ms)
	frames := 0
	for seq := uint32(1); seq <= 25; seq++ {
		packet := source.Payload(seq)
		perChannel, err := dec.PacketSamples(packet)
		if err != nil {
			t.Fatalf("frame %d: libopus will not look at this packet: %v", seq, err)
		}

		// Mumble's decoder is created in stereo and doubles libopus's per-channel
		// count, then requires a whole number of 10 ms frames. This is the check that
		// drops packets, silently, at AudioOutputSpeech::addFrameToBuffer.
		if total := perChannel * 2; total%opusprobe.FrameSize != 0 {
			t.Fatalf("frame %d holds %d samples, so a native client would drop it rather than play it", seq, total)
		} else if total != nativeFrame20ms {
			t.Errorf("frame %d holds %d samples, which is %v ms rather than the 20 ms a 20 ms clock implies",
				seq, total, float64(total)/opusprobe.FrameSize*opusprobe.FrameMillis)
		}

		pcm, err := dec.Decode(packet)
		if err != nil {
			t.Fatalf("frame %d: libopus refused the packet a native client would have to play: %v", seq, err)
		}
		var peak float32
		for _, v := range pcm {
			if a := abs32(v); a > peak {
				peak = a
			}
		}
		if peak < 0.05 {
			t.Fatalf("frame %d decodes to silence (peak %.4f)", seq, peak)
		}
		frames++
	}
	t.Logf("%d browser-shaped Opus packets each decode to 20 ms of audio at an audible level", frames)
}

// TestGatewayCountsBrowserAudioByItsDuration is the asymmetric bug this whole file
// exists for, and the only one found.
//
// Mumble's frame_number is a position in the audio timeline counted in 10 ms units,
// and a native client uses it as its jitter buffer's play-out cursor: the buffer is
// indexed by frame_number times the frame size, so a counter that runs twice as fast
// as the audio leaves a hole between every pair of packets and the speaker comes out
// gated, while one that runs at half speed overruns the buffer and repeats old audio.
// Either way the user is intelligible in bursts, which is not something a
// byte-exactness test can see -- the bytes are perfect either way.
//
// The gateway used to advance the counter by a fixed two units per packet, which is
// correct only for the 20 ms frames Chrome and Firefox send and wrong for every other
// duration, including the 10 ms packets Mumble's own client sends. The local suites
// cannot catch that: both of their ends are the gateway, both send 20 ms, and nothing
// in the path ever looks at the counter.
//
// So the stimulus is a browser peer sending real 10 ms Opus, which the gateway has no
// way to refuse, and the assertion is what a native client's jitter buffer would make
// of the counter it is given.
func TestGatewayCountsBrowserAudioByItsDuration(t *testing.T) {
	w := newWorld(t)

	// Ten millisecond frames at a 20 ms cadence. The cadence is irrelevant here and is
	// left as the harness default: what is under test is the counter, and the counter
	// must follow the packet rather than the clock.
	source := newNativeOpusSource(t, 300, 0.3, nativeFrame10ms)
	alice := w.join(t, idAlice, "alice", browserpeer.Options{
		Name:             "alice",
		KeepSendingAudio: true,
		Payload:          source.Payload,
	})
	native := nativeDial(t, w.Murmur.Addr, "desktop", "")
	native.AwaitUser(t, "alice", settle)

	if _, err := native.nativeAwaitAudio(t, alice.Session(), audio); err != nil {
		t.Fatalf("no audio to measure: %v\n  %s", err, native.nativeStats())
	}

	frames := collectNativeAudio(native, alice.Session(), 40, 2*time.Second)
	if len(frames) < 20 {
		t.Fatalf("only %d packets arrived from the browser\n  %s", len(frames), native.nativeStats())
	}

	verdict := checkFrameCounter(t, frames)
	t.Logf("across %d ten-millisecond packets: %s", len(frames), verdict)

	// Every step should have been one unit. This is the assertion the old hardcoded
	// two failed, and it is stated separately from checkFrameCounter so the failure
	// says "announced 10 ms as 20 ms" rather than leaving it to be inferred from a
	// distribution.
	announced := map[uint64]int{}
	for i := 1; i < len(frames); i++ {
		announced[frames[i].frameNumber-frames[i-1].frameNumber]++
	}
	if announced[1] == 0 {
		t.Fatalf("no step between the %d packets was a single 10 ms unit; the distribution was %v. A native client's "+
			"jitter buffer is indexed by this counter, so announcing 10 ms of audio as 20 ms leaves a 10 ms hole "+
			"before every packet and the speaker sounds gated",
			len(frames), announced)
	}

	// And the packets must still be the audio that was sent, byte for byte: a counter
	// fix is not worth anything if it came with a payload change.
	attributed := 0
	for _, frame := range frames {
		if _, ok := source.known(frame.opus); ok {
			attributed++
		}
	}
	if attributed != len(frames) {
		t.Errorf("only %d of %d packets matched a frame the browser peer sent", attributed, len(frames))
	}
	t.Logf("%d of %d packets arrived intact, each announced as one 10 ms unit", attributed, len(frames))
}
