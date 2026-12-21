package org.thenets.mumbleneo.nativeclient

import android.content.Context
import libneo.v1.Libneo
import neo.v1.Neo

@Suppress("UNUSED_PARAMETER")
internal class TestMode(session: CallSession, launch: Launch, context: Context) {
    fun start() {}
    fun close() {}
    fun status(status: Libneo.Status) {}
    fun server(message: Neo.ServerMessage) {}
    fun stats(stats: Libneo.Stats) {}
    fun blob(event: Libneo.BlobEvent) {}
    fun camera(event: Libneo.CameraEvent) {}
    fun say(word: String, vararg fields: Pair<String, Any>) {}
}
