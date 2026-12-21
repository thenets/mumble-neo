package org.thenets.mumbleneo.nativeclient

import android.content.Context
import android.content.Intent
import java.io.File

@Suppress("UNUSED_PARAMETER")
internal class Launch(intent: Intent, context: Context? = null) {
    val fake = ""
    val ephemeral = false
    val transport = 0
    val acceptTestCert = false
    val tone: Double? = null
    val silent = false
    val recording: File? = null
    val synthetic = false
    fun initial(s: AppState): AppState = s
    fun fakeJoin(s: AppState, accepted: Boolean = false): AppState = s
}
