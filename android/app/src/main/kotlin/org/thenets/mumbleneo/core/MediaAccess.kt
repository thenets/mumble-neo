package org.thenets.mumbleneo.core

/**
 * The page's getUserMedia asks (WebChromeClient.onPermissionRequest): which
 * of them the app grants, after which Android permission. Plain Kotlin, so
 * the JVM tests cover it; MainActivity feeds it WebView's PermissionRequest
 * and Android's permission answers.
 *
 * - Only the chosen server's origin, and only the microphone and the camera
 *   (RESOURCE_AUDIO_CAPTURE -> RECORD_AUDIO, RESOURCE_VIDEO_CAPTURE ->
 *   CAMERA). A request for anything else (MIDI, protected media), or mixing
 *   anything else in, is refused whole.
 * - A request is granted whole or not at all. WebView itself works that way
 *   (a grant of fewer resources than were asked denies the request), so
 *   audio + video with the microphone allowed and the camera refused is a
 *   denial; the web client asks for each on its own (audio for voice, video
 *   for the camera), so in practice a refused camera never costs the voice.
 * - Android is asked only for what is missing, and once per request: the
 *   answer settles it (a refusal, including Android's own "don't ask again"
 *   that answers without a dialog, denies it).
 * - One Android dialog at a time: a request that needs a question while one
 *   is up waits for it, and is then decided again with the permissions as
 *   they are by then (a camera refused a moment ago is not asked again for a
 *   request that came in during that dialog).
 */
class MediaAccess<R : Any>(
    private val effects: Effects<R>,
) {
    interface Effects<R> {
        /** The resources the request asks for (PermissionRequest.getResources). */
        fun resources(r: R): List<String>

        /** Whether the request comes from the chosen server's origin (checked again at answer time). */
        fun ours(r: R): Boolean

        /** Whether the app holds this Android permission now. */
        fun held(permission: String): Boolean

        /** Ask Android for these permissions; answered() follows. */
        fun ask(permissions: List<String>)
        fun grant(r: R, resources: List<String>)
        fun deny(r: R)
    }

    sealed interface Decision {
        data object Deny : Decision
        data class Grant(val resources: List<String>) : Decision
        data class Ask(val permissions: List<String>) : Decision
    }

    private var asked: List<String>? = null
    private var current: R? = null
    private val waiting = ArrayDeque<R>()

    /** A new request from the page. */
    fun request(r: R) {
        val d = decide(effects.ours(r), effects.resources(r), effects::held)
        when (d) {
            Decision.Deny -> effects.deny(r)
            is Decision.Grant -> effects.grant(r, d.resources)
            is Decision.Ask -> if (asked != null) waiting.addLast(r) else startAsking(r, d.permissions)
        }
    }

    /** Android answered the question (whatever it said: held() has the result). */
    fun answered() {
        val justAsked = asked ?: return
        asked = null
        // The request this question was for: asked once, the answer settles it.
        current?.let {
            current = null
            when (val d = decide(effects.ours(it), effects.resources(it), effects::held)) {
                is Decision.Grant -> effects.grant(it, d.resources)
                else -> effects.deny(it)
            }
        }
        // Requests that came in meanwhile: decided again; what was just
        // refused is not asked again, and at most the next question goes up.
        val refused = justAsked.filterNot(effects::held).toSet()
        while (asked == null) {
            val next = waiting.removeFirstOrNull() ?: break
            when (val d = decide(effects.ours(next), effects.resources(next), effects::held)) {
                Decision.Deny -> effects.deny(next)
                is Decision.Grant -> effects.grant(next, d.resources)
                is Decision.Ask -> if (d.permissions.any { it in refused }) effects.deny(next) else startAsking(next, d.permissions)
            }
        }
    }

    /** WebView withdrew the request (the page went away). Its question, if up, still runs to its answer. */
    fun canceled(r: R) {
        if (current === r) current = null
        waiting.remove(r)
    }

    /** Leaving the server: every request still open is refused. */
    fun clear() {
        current?.let(effects::deny)
        current = null
        while (true) effects.deny(waiting.removeFirstOrNull() ?: break)
    }

    private fun startAsking(r: R, permissions: List<String>) {
        current = r
        asked = permissions
        effects.ask(permissions)
    }

    companion object {
        /** PermissionRequest.RESOURCE_AUDIO_CAPTURE / RESOURCE_VIDEO_CAPTURE. */
        const val AUDIO = "android.webkit.resource.AUDIO_CAPTURE"
        const val VIDEO = "android.webkit.resource.VIDEO_CAPTURE"

        /** Manifest.permission.RECORD_AUDIO / CAMERA. */
        const val RECORD_AUDIO = "android.permission.RECORD_AUDIO"
        const val CAMERA = "android.permission.CAMERA"

        /** The Android permission behind each resource the app grants. */
        val PERMISSION: Map<String, String> = mapOf(AUDIO to RECORD_AUDIO, VIDEO to CAMERA)

        /** What to answer a request now (see the class comment). */
        fun decide(ours: Boolean, resources: List<String>, held: (String) -> Boolean): Decision {
            if (!ours || resources.isEmpty()) return Decision.Deny
            val wanted = resources.distinct()
            val needs = wanted.map { PERMISSION[it] ?: return Decision.Deny }
            val missing = needs.filterNot(held).distinct()
            return if (missing.isEmpty()) Decision.Grant(wanted) else Decision.Ask(missing)
        }
    }
}
