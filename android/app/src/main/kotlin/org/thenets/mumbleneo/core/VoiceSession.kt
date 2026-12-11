package org.thenets.mumbleneo.core

/** What the ongoing notification shows. */
data class VoiceNotice(val title: String, val text: String, val badge: Int)

object NoticeText {
    const val RECONNECTING = "Reconnecting…"

    /** The notification line for a status (the tray's words in desktop-tauri/src/tray.rs, in a line). */
    fun text(s: Status, reconnecting: Boolean = false): String = when {
        reconnecting -> RECONNECTING
        !s.connected -> "Not connected"
        s.deafened -> "Connected · Deafened"
        s.muted -> "Connected · Muted"
        s.talking -> "Connected · Talking"
        else -> "Connected"
    }

    fun title(server: String?): String = if (server.isNullOrEmpty()) "mumble-neo" else "mumble-neo · $server"
}

/**
 * When the foreground service (VoiceService) runs, and what its notification
 * says, from what the page reports through window.neoDesktop. Plain Kotlin so
 * the timing is testable without a device; MainActivity wires it to the
 * service and a Handler.
 *
 *   connected: true             start the service (or update it)
 *   connected: false            keep it for GRACE_MS, saying "Reconnecting…":
 *                               the page reports false while it reconnects
 *                               after a network drop, on pagehide and before
 *                               the first status of a load; true within the
 *                               grace cancels it. After it: stop.
 *   end()                       stop at once (Switch server, the app closing)
 *
 * Repeated identical statuses (StrictMode doubles them in development) change
 * nothing.
 */
class VoiceSession(
    private val scheduler: Scheduler,
    private val effects: Effects,
    private val graceMs: Long = GRACE_MS,
) {
    fun interface Cancel {
        fun cancel()
    }

    fun interface Scheduler {
        fun schedule(delayMs: Long, run: () -> Unit): Cancel
    }

    interface Effects {
        /** Start the foreground service with this notification. */
        fun start(notice: VoiceNotice)

        /** The service runs: show this instead. */
        fun update(notice: VoiceNotice)

        fun stop()
    }

    private var server: String? = null
    private var status = Status()
    private var badge = 0
    private var running = false
    private var grace: Cancel? = null

    val isRunning: Boolean get() = running
    val isReconnecting: Boolean get() = grace != null

    /** The server whose page reports; a different one ends the session first. */
    fun setServer(address: String?) {
        if (address == server) return
        end()
        server = address
        status = Status()
        badge = 0
    }

    fun onStatus(s: Status) {
        val before = status
        status = s
        if (s.connected) {
            val wasGrace = grace != null
            grace?.cancel()
            grace = null
            if (!running) {
                running = true
                effects.start(notice())
            } else if (wasGrace || s != before) {
                effects.update(notice())
            }
            return
        }
        if (!running || grace != null) return
        grace = scheduler.schedule(graceMs) {
            grace = null
            if (running && !status.connected) stopNow()
        }
        effects.update(notice())
    }

    fun onBadge(count: Int) {
        val n = count.coerceIn(0, Bridge.MAX_BADGE)
        if (n == badge) return
        badge = n
        if (running) effects.update(notice())
    }

    /** Stop at once: Switch server, the activity finishing. */
    fun end() {
        grace?.cancel()
        grace = null
        if (running) stopNow()
        status = Status()
    }

    fun notice(): VoiceNotice = VoiceNotice(NoticeText.title(server), NoticeText.text(status, grace != null), badge)

    private fun stopNow() {
        running = false
        effects.stop()
    }

    companion object {
        const val GRACE_MS = 30_000L
    }
}
