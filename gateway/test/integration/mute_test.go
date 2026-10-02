package integration

import (
	"testing"
	"time"
)

// TestUnmutingRestoresAudio is the regression test for a bug this suite found.
//
// The mute message carries the mute *state*, so `enabled:false` means "you are
// now unmuted". The gateway gated outbound audio on that state rather than its
// inverse, which is invisible until it bites: audio flowed on a fresh session,
// and the first time a user pressed unmute their voice was silenced for the rest
// of the call, because nothing else ever switched it back on.
//
// This is the failure a real user hits in the first thirty seconds of using the
// app, and no packet-counting test can see it: after the inversion the counters
// are perfectly correct and the audio is not.
func TestUnmutingRestoresAudio(t *testing.T) {
	w := newWorld(t)

	speaker := w.join(t, idBob, "speaker")
	listener := w.join(t, idAlice, "listener")
	obs := w.talk(t, idErin, "observer", "", nil)
	speaker.WaitUser("listener", settle)
	speaker.WaitUser("observer", settle)

	// Audio works on a fresh session, which is what makes the next steps real
	// transitions rather than no-ops.
	waitForSpeaker(t, listener, idBob, audio)

	// Mute.
	speaker.Mute(true)
	obs.AwaitMuted(t, "speaker", true, settle)

	// Unmute. This is the step that used to end the session's audio for good.
	speaker.Mute(false)
	obs.AwaitMuted(t, "speaker", false, settle)

	// Audio must come back, and keep coming rather than arriving once.
	deadline := time.Now().Add(audio)
	for time.Now().Before(deadline) {
		if listener.CountAudioFrom(listener.SlotOf(idBob), idBob) >= 30 {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Errorf("the speaker was never heard again after unmuting; audio did not come back")
}

// TestMutedSpeakerGoesSilent covers the other half: muting has to actually stop
// audio, not just set a flag the roster displays.
func TestMutedSpeakerGoesSilent(t *testing.T) {
	w := newWorld(t)

	speaker := w.join(t, idBob, "speaker")
	listener := w.join(t, idAlice, "listener")
	obs := w.talk(t, idErin, "observer", "", nil)
	speaker.WaitUser("listener", settle)
	speaker.WaitUser("observer", settle)

	waitForSpeaker(t, listener, idBob, audio)
	slot := listener.SlotOf(idBob)

	speaker.Mute(true)
	obs.AwaitMuted(t, "speaker", true, settle)

	// Count what is already buffered, then confirm nothing new arrives. Audio
	// takes a moment to drain, so the baseline is taken after a settle rather
	// than immediately, or the assertion measures the drain.
	time.Sleep(500 * time.Millisecond)
	before := listener.CountAudioFrom(slot, idBob)
	time.Sleep(quiet)
	after := listener.CountAudioFrom(slot, idBob)

	if after > before {
		t.Errorf("%d frames arrived after the speaker muted; the roster says muted but audio is still flowing",
			after-before)
	}
	t.Logf("frames from the muted speaker: before=%d after=%d", before, after)
}

// TestDeafeningStopsTransmission covers deaf, which implies mute in Mumble and
// therefore also has to stop sending.
//
// Deafening only suppresses playback in a real client, but sending stops too: a
// deafened user is by definition not talking to anyone, and Mumble relays their
// audio to nobody anyway.
func TestDeafeningStopsTransmission(t *testing.T) {
	w := newWorld(t)

	speaker := w.join(t, idBob, "speaker")
	listener := w.join(t, idAlice, "listener")
	obs := w.talk(t, idErin, "observer", "", nil)
	speaker.WaitUser("listener", settle)
	speaker.WaitUser("observer", settle)

	waitForSpeaker(t, listener, idBob, audio)
	session := speaker.Session()

	speaker.Deaf(true)
	obs.AwaitDeaf(t, "speaker", true, settle)
	obs.AwaitMuted(t, "speaker", true, settle)

	// An independent Mumble client is the honest observer: a deafened peer's
	// frames must stop reaching the server at all, which is a stronger claim
	// than checking the gateway's own counter.
	//
	// The baseline is taken after a settle rather than at the moment of deafening,
	// because frames already in flight and already queued at the observer are not
	// evidence that transmission continued -- asserting against a snapshot from
	// before the change measures the drain, not the leak.
	time.Sleep(500 * time.Millisecond)
	before := obs.Recorder().Count(session)
	time.Sleep(quiet)
	if after := obs.Recorder().Count(session); after > before {
		t.Errorf("an independent client received %d frames from a deafened speaker; deafening did not stop transmission",
			after-before)
	}

	// Un-deafening has to bring the voice back. This is the same inverted gate as
	// the mute case, in the other direction.
	speaker.Deaf(false)
	obs.AwaitDeaf(t, "speaker", false, settle)
	obs.AwaitMuted(t, "speaker", false, settle)

	if got := obs.Recorder().WaitFor(t, session, 20, audio); len(got) < 20 {
		t.Errorf("only %d frames arrived after un-deafening, wanted 20", len(got))
	}
}

// TestMuteAndDeafAreVisibleToAnIndependentClient is the interoperability claim.
//
// Mute and deaf are Mumble-level state, so a stock client has to see them, and it
// has to see them go away again. The observer is a separate connection to the
// same server, which makes it the closest thing here to a desktop client.
func TestMuteAndDeafAreVisibleToAnIndependentClient(t *testing.T) {
	w := newWorld(t)

	speaker := w.join(t, idBob, "speaker")
	obs := w.talk(t, idCarol, "observer", "", nil)
	speaker.WaitUser("observer", settle)

	// Let the roster settle before sampling, so a slow UserState is not read as
	// one that never arrived.
	waitFor(t, "the observer to see the speaker unmuted", settle, func() bool {
		return !isMuted(obs, "speaker")
	})

	speaker.Mute(true)
	obs.AwaitMuted(t, "speaker", true, settle)

	speaker.Deaf(true)
	obs.AwaitDeaf(t, "speaker", true, settle)

	speaker.Mute(false)
	speaker.Deaf(false)
	obs.AwaitDeaf(t, "speaker", false, settle)
	obs.AwaitMuted(t, "speaker", false, settle)
}

// TestPushToTalkReleasesBackToMute covers the browser's space-bar behaviour, which
// is the interaction a user reaches for first: hold to talk, release to stop.
//
// It is the same inverted gate as TestUnmutingRestoresAudio, exercised through
// the sequence the UI actually produces. Holding is a mute-off; releasing is a
// mute-on.
func TestPushToTalkReleasesBackToMute(t *testing.T) {
	w := newWorld(t)

	speaker := w.join(t, idBob, "speaker")
	listener := w.join(t, idAlice, "listener")
	obs := w.talk(t, idErin, "observer", "", nil)
	speaker.WaitUser("listener", settle)
	speaker.WaitUser("observer", settle)

	// Start muted, the way the app does: push to talk begins from silence.
	speaker.Mute(true)
	obs.AwaitMuted(t, "speaker", true, settle)

	// Hold space: the UI sends mute-off, which must start transmission.
	speaker.Mute(false)
	obs.AwaitMuted(t, "speaker", false, settle)
	waitForSpeaker(t, listener, idBob, audio)

	// Release space: the UI sends mute-on, which must stop it again.
	speaker.Mute(true)
	obs.AwaitMuted(t, "speaker", true, settle)

	slot := listener.SlotOf(idBob)
	time.Sleep(500 * time.Millisecond)
	before := listener.CountAudioFrom(slot, idBob)
	time.Sleep(quiet)
	if after := listener.CountAudioFrom(slot, idBob); after > before {
		t.Errorf("%d frames arrived after push-to-talk was released", after-before)
	}
}

// isMuted reads the mute flag from an independent client's view of the roster.
//
// An outside observer is used rather than the browser itself because the gateway
// applies its own UserState locally as well as sending it: a peer reading its own
// flag is reading a value the gateway wrote for itself, which would pass even if
// the message never reached the server.
func isMuted(obs *talker, name string) bool {
	u, ok := obs.UserByName(name)
	return ok && u.SelfMute
}

func isDeaf(obs *talker, name string) bool {
	u, ok := obs.UserByName(name)
	return ok && u.SelfDeaf
}
