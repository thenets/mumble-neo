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

data class Status(
    val connected: Boolean = false,
    val muted: Boolean = false,
    val deafened: Boolean = false,
    val talking: Boolean = false,
)
