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

    @Test
    fun anAnswerWithNoQuestionIsIgnored() {
        val h = Harness()
        h.access.answered()
        assertEquals(emptyList<String>(), h.log)
    }
}
