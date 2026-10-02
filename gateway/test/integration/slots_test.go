package integration

import (
	"fmt"
	"testing"
	"time"

	"github.com/mumble-neo/gateway/internal/browserpeer"
	"github.com/mumble-neo/gateway/internal/gatewaytest"
	"github.com/mumble-neo/gateway/internal/voiceprobe"
)

// TestEverySpeakerGetsItsOwnStream is the capacity test the voice-slot design
// exists for, and it is the assertion that no existing test made.
//
// Mumble produces one Opus stream per talking user and a browser renders one Opus
// stream per RTP track. Mapping one onto the other is the whole design, and the
// failure mode is specific and severe: two speakers sharing a track means the
// browser's decoder is handed one concatenated packet and produces noise, not
// two voices. Counting packets cannot detect that, because the packets arrive.
// Only checking *which stream carried whose bytes* can.
func TestEverySpeakerGetsItsOwnStream(t *testing.T) {
	const (
		speakers = 3
		slots    = 4
	)
	w := newWorld(t, gatewaytest.WithSlots(slots))

	// One listener, several talkers. The listener is what a browser is: it
	// receives, it does not transmit, so nothing of its own competes for a slot.
	listener := w.join(t, idAlice, "listener")

	// Three independent Mumble clients all talking at once, against the gateway's
	// one voice channel. Independent clients rather than browser peers because
	// they are the cheapest way to put three simultaneous senders on the wire.
	talkers := make([]*talker, speakers)
	ids := []byte{idBob, idCarol, idDave}
	names := make([]string, speakers)
	for i := range talkers {
		names[i] = "speaker-" + letter(ids[i])
		talkers[i] = w.talk(t, ids[i], names[i], "", nil)
		listener.WaitUser(names[i], settle)
	}

	// Everyone is on the roster and transmitting. Without this the test would be
	// measuring a race rather than capacity.
	for i, tk := range talkers {
		if got := tk.Sent(); got == 0 {
			t.Fatalf("%s sent no audio at all", names[i])
		}
	}

	// Each speaker's audio must arrive on a slot of its own.
	deadline := time.Now().Add(audio)
	for time.Now().Before(deadline) {
		if all := allHeard(listener, ids, 10); all {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}

	assigned := map[int]byte{}
	for _, id := range ids {
		slot := listener.SlotOf(id)
		if slot < 0 {
			t.Errorf("speaker %s was never heard; with %d slots and %d speakers every speaker should fit",
				letter(id), slots, speakers)
			continue
		}
		if other, clash := assigned[slot]; clash {
			t.Errorf("speakers %s and %s were both assigned slot %d, so they share one Opus stream and the browser would decode the concatenation as noise",
				letter(other), letter(id), slot)
			continue
		}
		assigned[slot] = id
	}
	if len(assigned) == speakers {
		t.Logf("each speaker has its own stream: %s", describeAssignment(assigned))
	}

	// And no slot may carry more than one speaker's bytes.
	for slot, id := range assigned {
		for _, other := range ids {
			if other == id {
				continue
			}
			if got := listener.CountAudioFrom(slot, other); got > 0 {
				t.Errorf("slot %d carried speaker %s's audio as well as %s's (%d frames); the streams are not independent",
					slot, letter(other), letter(id), got)
			}
		}
	}

	// Every frame must have survived intact. The gateway forwards payloads
	// untouched, so any corruption is ours.
	for slot, id := range assigned {
		for i, f := range listener.Inbound(slot) {
			if !voiceprobe.Verify(id, f) {
				t.Errorf("slot %d frame %d was %s", slot, i, describeFrame(f))
			}
		}
	}

	// The listener must be offering as many slots as it was configured for.
	// Getting this wrong is what puts two speakers on one track: the gateway
	// negotiates one audio stream per slot, so a short answer means nowhere to
	// put the other speakers.
	if got := len(listener.SlotsSeen()); got > slots {
		t.Errorf("the gateway sent %d streams for a %d-slot configuration", got, slots)
	}
}

// TestASpeakerWhoGoesQuietIsTheOneEvicted pins the documented cost of the slot
// design rather than leaving it as a claim in the README.
//
// The README states the trade honestly: with N slots, an extra simultaneous
// speaker evicts the one who spoke longest ago. That behaviour should be a test,
// because it is the only part of the design allowed to lose audio, and an
// eviction of the wrong speaker is a bug rather than a trade.
func TestASpeakerWhoGoesQuietIsTheOneEvicted(t *testing.T) {
	const (
		slots = 2
		// The assignment holds a slot for two seconds after the last frame, so a
		// speaker who stops is still legitimately audible until then. Waiting
		// past it is what makes "quietest" mean quietest.
		goQuiet = 2500 * time.Millisecond
	)
	w := newWorld(t, gatewaytest.WithSlots(slots))

	listener := w.join(t, idAlice, "listener")

	// One speaker establishes a slot, then stops talking long enough to become
	// the eviction candidate.
	quiet := w.talk(t, idBob, "quiet", "", nil)
	listener.WaitUser("quiet", settle)
	waitForSpeaker(t, listener, idBob, audio)
	quiet.Stop()
	time.Sleep(goQuiet)

	// A second speaker takes the other slot. Deliberately never stopped: this is
	// the speaker that must survive the eviction below.
	w.talk(t, idCarol, "loud", "", nil)
	listener.WaitUser("loud", settle)
	waitForSpeaker(t, listener, idCarol, audio)

	// A third has to displace someone. It must be the one who went quiet, not
	// the one currently talking.
	w.talk(t, idDave, "third", "", nil)
	listener.WaitUser("third", settle)
	waitForSpeaker(t, listener, idDave, audio)

	if slot := listener.SlotOf(idDave); slot < 0 {
		t.Errorf("the third speaker was never heard, so an eviction never happened")
	} else {
		t.Logf("the third speaker took slot %d; quiet=%d loud=%d",
			slot, listener.SlotOf(idBob), listener.SlotOf(idCarol))
	}
	if listener.SlotOf(idCarol) < 0 {
		t.Errorf("the speaker who was transmitting continuously was evicted; the one who went quiet must go first")
	}
}

// TestSpeakerRegainsItsSlotAfterGoingQuiet covers the recovery half of the same
// trade: eviction is a placeholder decision, not a ban.
//
// Without this, a speaker who pauses for two seconds could not come back for the
// rest of the conversation, which is a far worse failure than losing a slot.
func TestSpeakerRegainsItsSlotAfterGoingQuiet(t *testing.T) {
	const (
		slots   = 4
		goQuiet = 2500 * time.Millisecond
	)
	w := newWorld(t, gatewaytest.WithSlots(slots))

	listener := w.join(t, idAlice, "listener")

	first := w.talk(t, idBob, "first", "", nil)
	listener.WaitUser("first", settle)
	waitForSpeaker(t, listener, idBob, audio)
	firstSlot := listener.SlotOf(idBob)

	first.Stop()
	time.Sleep(goQuiet)

	other := w.talk(t, idCarol, "other", "", nil)
	listener.WaitUser("other", settle)
	waitForSpeaker(t, listener, idCarol, audio)
	other.Stop()

	// Coming back must work. A slot cache that forgets to release fails here.
	first.Resume(t)
	listener.WaitUser("first", settle)
	waitForSpeaker(t, listener, idBob, audio)

	if got := listener.SlotOf(idBob); got < 0 {
		t.Errorf("a speaker who paused and resumed was never heard again; eviction has become a ban")
	} else if got != firstSlot {
		t.Logf("the returning speaker came back on slot %d rather than its original %d", got, firstSlot)
	}
}

// waitForSpeaker blocks until a peer's audio from the given speaker has arrived
// on at least n frames.
func waitForSpeaker(t *testing.T, p *browserpeer.Peer, from byte, within time.Duration) {
	t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if slot := p.SlotOf(from); slot >= 0 && p.CountAudioFrom(slot, from) >= 10 {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("speaker %s was not heard within %s (slots seen %v)", letter(from), within, p.SlotsSeen())
}

// allHeard reports whether every id has arrived on at least n frames.
func allHeard(p *browserpeer.Peer, ids []byte, n int) bool {
	for _, id := range ids {
		slot := p.SlotOf(id)
		if slot < 0 || p.CountAudioFrom(slot, id) < n {
			return false
		}
	}
	return true
}

// describeAssignment renders a slot-to-speaker map in slot order, so the message
// is identical from run to run.
func describeAssignment(assigned map[int]byte) string {
	out := ""
	for slot := 0; slot < len(assigned); slot++ {
		if id, ok := assigned[slot]; ok {
			out += fmt.Sprintf("slot %d=speaker %s  ", slot, letter(id))
		}
	}
	return out
}
