package org.thenets.mumbleneo.core

import org.junit.Assert.assertEquals
import org.junit.Test
import org.thenets.mumbleneo.core.MediaAccess.Companion.AUDIO
import org.thenets.mumbleneo.core.MediaAccess.Companion.CAMERA
import org.thenets.mumbleneo.core.MediaAccess.Companion.RECORD_AUDIO
import org.thenets.mumbleneo.core.MediaAccess.Companion.VIDEO
import org.thenets.mumbleneo.core.MediaAccess.Decision

class MediaAccessTest {
    private val none: (String) -> Boolean = { false }
    private val all: (String) -> Boolean = { true }

    @Test
    fun constantsAreTheAndroidOnes() {
        // Compile-time constants: inlined from android.jar, no stub is called.
        assertEquals(android.webkit.PermissionRequest.RESOURCE_AUDIO_CAPTURE, AUDIO)
        assertEquals(android.webkit.PermissionRequest.RESOURCE_VIDEO_CAPTURE, VIDEO)
        assertEquals(android.Manifest.permission.RECORD_AUDIO, RECORD_AUDIO)
        assertEquals(android.Manifest.permission.CAMERA, CAMERA)
    }

    @Test
    fun decideOnlyOurOriginAndOnlyMicAndCamera() {
        assertEquals(Decision.Deny, MediaAccess.decide(false, listOf(AUDIO), all))
        assertEquals(Decision.Deny, MediaAccess.decide(false, listOf(VIDEO), all))
        assertEquals(Decision.Deny, MediaAccess.decide(true, emptyList(), all))
        assertEquals(Decision.Deny, MediaAccess.decide(true, listOf("android.webkit.resource.MIDI_SYSEX"), all))
        assertEquals(Decision.Deny, MediaAccess.decide(true, listOf("android.webkit.resource.PROTECTED_MEDIA_ID"), all))
        // Something else mixed in refuses the whole request.
        assertEquals(Decision.Deny, MediaAccess.decide(true, listOf(VIDEO, "android.webkit.resource.MIDI_SYSEX"), all))
    }

    @Test
    fun decideGrantsWhatIsHeldAndAsksForWhatIsMissing() {
        assertEquals(Decision.Grant(listOf(AUDIO)), MediaAccess.decide(true, listOf(AUDIO), all))
        assertEquals(Decision.Grant(listOf(VIDEO)), MediaAccess.decide(true, listOf(VIDEO), all))
        assertEquals(Decision.Grant(listOf(AUDIO, VIDEO)), MediaAccess.decide(true, listOf(AUDIO, VIDEO), all))
        assertEquals(Decision.Grant(listOf(VIDEO)), MediaAccess.decide(true, listOf(VIDEO, VIDEO), all))

        assertEquals(Decision.Ask(listOf(CAMERA)), MediaAccess.decide(true, listOf(VIDEO), none))
        assertEquals(Decision.Ask(listOf(RECORD_AUDIO, CAMERA)), MediaAccess.decide(true, listOf(AUDIO, VIDEO), none))
        // Only what is missing is asked for.
        assertEquals(Decision.Ask(listOf(CAMERA)), MediaAccess.decide(true, listOf(AUDIO, VIDEO)) { it == RECORD_AUDIO })
        assertEquals(Decision.Ask(listOf(RECORD_AUDIO)), MediaAccess.decide(true, listOf(AUDIO, VIDEO)) { it == CAMERA })
    }

    /** A request: its resources and origin; the log records what the app did. */
    private data class Req(val name: String, val resources: List<String>, var ours: Boolean = true)

    private class Harness {
        val held = mutableSetOf<String>()
        val log = mutableListOf<String>()
        val access = MediaAccess(
            object : MediaAccess.Effects<Req> {
                override fun resources(r: Req) = r.resources
                override fun ours(r: Req) = r.ours
                override fun held(permission: String) = permission in held
                override fun ask(permissions: List<String>) {
                    log += "ask ${permissions.joinToString(",") { it.substringAfterLast('.') }}"
                }

                override fun grant(r: Req, resources: List<String>) {
                    log += "grant ${r.name} ${resources.joinToString(",") { it.substringAfterLast('.') }}"
                }

                override fun deny(r: Req) {
                    log += "deny ${r.name}"
                }
            },
        )

        /** Android's answer: these permissions are now held. */
        fun answer(vararg allowed: String) {
            held += allowed
            access.answered()
        }
    }

    private val mic = listOf(AUDIO)
    private val cam = listOf(VIDEO)
    private val both = listOf(AUDIO, VIDEO)

    @Test
    fun heldPermissionGrantsAtOnce() {
        val h = Harness()
        h.held += CAMERA
        h.access.request(Req("c", cam))
        assertEquals(listOf("grant c VIDEO_CAPTURE"), h.log)
    }

    @Test
    fun cameraAskedThenAllowedOrRefused() {
        val h = Harness()
        h.access.request(Req("c", cam))
        h.answer(CAMERA)
        assertEquals(listOf("ask CAMERA", "grant c VIDEO_CAPTURE"), h.log)

        val r = Harness()
        r.access.request(Req("c", cam))
        r.answer()
        assertEquals(listOf("ask CAMERA", "deny c"), r.log)
    }

    @Test
    fun audioAndVideoPartialGrantIsADenial() {
        // Mic allowed, camera refused: WebView takes no partial grant, so the request is refused.
        val h = Harness()
        h.access.request(Req("av", both))
        h.answer(RECORD_AUDIO)
        assertEquals(listOf("ask RECORD_AUDIO,CAMERA", "deny av"), h.log)
        // The microphone stays allowed for the page's own audio-only ask.
        h.access.request(Req("a", mic))
        assertEquals("grant a AUDIO_CAPTURE", h.log.last())

        val ok = Harness()
        ok.access.request(Req("av", both))
        ok.answer(RECORD_AUDIO, CAMERA)
        assertEquals(listOf("ask RECORD_AUDIO,CAMERA", "grant av AUDIO_CAPTURE,VIDEO_CAPTURE"), ok.log)
    }

    @Test
    fun micHeldVideoAsksOnlyForTheCamera() {
        val h = Harness()
        h.held += RECORD_AUDIO
        h.access.request(Req("av", both))
        h.answer(CAMERA)
        assertEquals(listOf("ask CAMERA", "grant av AUDIO_CAPTURE,VIDEO_CAPTURE"), h.log)
    }

    @Test
    fun originCheckedAgainAtAnswerTime() {
        // The user switched server while Android's dialog was up.
        val h = Harness()
        val c = Req("c", cam)
        h.access.request(c)
        c.ours = false
        h.answer(CAMERA)
        assertEquals(listOf("ask CAMERA", "deny c"), h.log)
    }

    @Test
    fun oneDialogAtATimeTheOthersWait() {
        val h = Harness()
        h.access.request(Req("a", mic))
        h.access.request(Req("c", cam))
        assertEquals(listOf("ask RECORD_AUDIO"), h.log)
        h.answer(RECORD_AUDIO)
        assertEquals(listOf("ask RECORD_AUDIO", "grant a AUDIO_CAPTURE", "ask CAMERA"), h.log)
        h.answer()
        assertEquals("deny c", h.log.last())
    }

    @Test
    fun aWaitingRequestIsNotAskedAgainForWhatWasJustRefused() {
        val h = Harness()
        h.access.request(Req("c1", cam))
        h.access.request(Req("c2", cam))
        h.access.request(Req("a", mic))
        h.answer()
        assertEquals(listOf("ask CAMERA", "deny c1", "deny c2", "ask RECORD_AUDIO"), h.log)
    }

    @Test
    fun aWaitingRequestGrantedByTheAnswerItWaitedOn() {
        val h = Harness()
        h.access.request(Req("c1", cam))
        h.access.request(Req("c2", cam))
        h.answer(CAMERA)
        assertEquals(listOf("ask CAMERA", "grant c1 VIDEO_CAPTURE", "grant c2 VIDEO_CAPTURE"), h.log)
    }

    @Test
    fun canceledRequestsAreNotAnswered() {
        val h = Harness()
        val c = Req("c", cam)
        val w = Req("w", cam)
        h.access.request(c)
        h.access.request(w)
        h.access.canceled(c)
        h.access.canceled(w)
        h.answer(CAMERA)
        assertEquals(listOf("ask CAMERA"), h.log)
    }

    @Test
    fun canceledWhileAskingTheNextStillWaitsForTheDialog() {
        val h = Harness()
        val c = Req("c", cam)
        h.access.request(c)
        h.access.canceled(c)
        // Android's dialog is still up: no second one.
        h.access.request(Req("a", mic))
        assertEquals(listOf("ask CAMERA"), h.log)
        h.answer()
        assertEquals(listOf("ask CAMERA", "ask RECORD_AUDIO"), h.log)
    }

    @Test
    fun clearRefusesEverythingOpen() {
        val h = Harness()
        h.access.request(Req("c", cam))
        h.access.request(Req("a", mic))
        h.access.clear()
        assertEquals(listOf("ask CAMERA", "deny c", "deny a"), h.log)
        // The dialog's late answer changes nothing.
        h.answer(CAMERA)
        assertEquals(3, h.log.size)
    }

    // --- switching the microphone during a call ---------------------------------------
    //
    // The app has no audio routing of its own (no AudioManager, audio mode, focus or
    // Bluetooth code: WebView's Chromium does all of it). What it does own on the path
    // of a device switch is this class: changing the input device in the web client
    // stops the old track and calls getUserMedia again, and every call lands here as a
    // new PermissionRequest. These tests switch many times, back and forth and
    // back-to-back, and check that every request is answered exactly once, that no
    // second Android dialog goes up, and that nothing is left open afterwards.

    /** Every request answered at most once, and the ones named exactly once. */
    private fun Harness.answeredOnce(vararg names: String) {
        val answers = log.filterNot { it.startsWith("ask ") }.map { it.split(' ')[1] }
        assertEquals("a request answered twice: $log", answers.distinct(), answers)
        for (n in names) assertEquals("$n answered ${answers.count { it == n }} times: $log", 1, answers.count { it == n })
    }

    @Test
    fun switchingTheMicrophoneManyTimesGrantsEveryReopenOnce() {
        val h = Harness()
        h.held += RECORD_AUDIO
        // Two inputs and Default, round and round: each switch is a new getUserMedia.
        val names = (1..300).map { "mic$it" }
        for (n in names) h.access.request(Req(n, mic))
        assertEquals(names.map { "grant $it AUDIO_CAPTURE" }, h.log)
        h.answeredOnce(*names.toTypedArray())
        // Nothing waits: leaving the server refuses nothing, and a stray answer does nothing.
        h.access.clear()
        h.access.answered()
        assertEquals(names.size, h.log.size)
    }

    @Test
    fun switchingWhileAndroidAsksForTheMicrophoneOneDialogThenEveryLiveRequestAnswered() {
        val h = Harness()
        // The first join: Android's dialog goes up, and the user keeps switching under it.
        val first = Req("mic0", mic)
        h.access.request(first)
        val switches = (1..20).map { Req("mic$it", mic) }
        for (r in switches) h.access.request(r)
        // A device unplugged while selected: the page abandons that getUserMedia and
        // WebView withdraws its request (onPermissionRequestCanceled), here every third.
        val gone = switches.filterIndexed { i, _ -> i % 3 == 0 }
        for (r in gone) h.access.canceled(r)
        assertEquals("one Android dialog, however many switches", listOf("ask RECORD_AUDIO"), h.log)

        h.answer(RECORD_AUDIO)
        val live = listOf(first) + (switches - gone.toSet())
        assertEquals(listOf("ask RECORD_AUDIO") + live.map { "grant ${it.name} AUDIO_CAPTURE" }, h.log)
        h.answeredOnce(*live.map { it.name }.toTypedArray())
        assertEquals("a withdrawn request is never answered", emptyList<String>(), h.log.filter { l -> gone.any { l.endsWith(" ${it.name}") } })

        // The permission held now: later switches are granted at once, still no dialog.
        val after = (21..60).map { Req("mic$it", mic) }
        for (r in after) h.access.request(r)
        assertEquals(1, h.log.count { it.startsWith("ask ") })
        h.answeredOnce(*(live + after).map { it.name }.toTypedArray())
        // Nothing left behind: a late answer and leaving the server change nothing.
        val size = h.log.size
        h.access.answered()
        h.access.clear()
        assertEquals(size, h.log.size)
    }

    @Test
    fun switchingWhileAndroidAsksAndTheUserRefusesEveryWaitingSwitchIsRefusedOnce() {
        val h = Harness()
        val names = (0..15).map { "mic$it" }
        for (n in names) h.access.request(Req(n, mic))
        h.answer()
        // Refused once: no dialog per switch, every one of them denied.
        assertEquals(listOf("ask RECORD_AUDIO") + names.map { "deny $it" }, h.log)
        h.answeredOnce(*names.toTypedArray())
    }

    @Test
    fun leavingTheServerMidSwitchRefusesWhatIsOpenOnceAndLeavesNothing() {
        val h = Harness()
        val names = (0..10).map { "mic$it" }
        for (n in names) h.access.request(Req(n, mic))
        h.access.clear()
        assertEquals(listOf("ask RECORD_AUDIO") + names.map { "deny $it" }, h.log)
        // The dialog's answer comes after: nothing is answered twice, nothing is asked.
        h.answer(RECORD_AUDIO)
        h.access.clear()
        h.answeredOnce(*names.toTypedArray())
        assertEquals(1 + names.size, h.log.size)
        // The next server's page starts clean: its microphone is granted at once.
        h.access.request(Req("next", mic))
        assertEquals("grant next AUDIO_CAPTURE", h.log.last())
    }

    @Test
    fun anAnswerWithNoQuestionIsIgnored() {
        val h = Harness()
        h.access.answered()
        assertEquals(emptyList<String>(), h.log)
    }
}
