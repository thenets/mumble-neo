package org.thenets.mumbleneo.nativeclient

import android.content.Context
import android.content.Intent
import java.io.File

/** The live harness is enabled only by a command file created in the app's private data. */
internal class Launch(intent: Intent, context: Context? = null) {
    private val fakeExtra = intent.getStringExtra("neo.fake") ?: intent.getStringExtra("NEO_FAKE")
    val fake = fakeExtra.orEmpty().take(64)
    private val screen = intent.getStringExtra("neo.screen") ?: intent.getStringExtra("NEO_SCREEN").orEmpty()
    private val expanded = intent.getBooleanExtra("neo.expanded", false) ||
        intent.getStringExtra("NEO_EXPANDED") == "1"
    val directory = intent.getStringExtra("NEO_TEST_RUN")
        ?.takeIf { fake.isEmpty() && it.matches(Regex("[a-f0-9-]{36}")) }
        ?.let { id -> context?.filesDir?.resolve("neo-test/$id") }
        ?.takeIf { File(it, "commands").isFile || File(it, "observe-only").isFile }
    val observeOnly = directory?.resolve("observe-only")?.isFile == true
    private val automation = directory != null && !observeOnly
    val ephemeral = fake.isNotEmpty() || automation

    private fun test(extra: String): String = intentValue[extra].orEmpty()
    private val intentValue = if (automation) testExtras.associateWith { intent.getStringExtra(it) } else emptyMap()
    val address = test("NEO_TEST_JOIN")
    val name = test("NEO_TEST_NAME")
    val adminToken = test("NEO_TEST_ADMIN_TOKEN")
    val linkCode = test("NEO_TEST_LINK_CODE")
    val transport = when (test("NEO_TEST_TRANSPORT")) {
        "quic" -> 1
        "relay" -> 2
        else -> 0
    }
    val acceptTestCert = test("NEO_TEST_TOFU") == "accept"
    val tone = test("NEO_TEST_TONE_HZ").toDoubleOrNull()?.takeIf { it in 20.0..20000.0 }
    val silent = automation
    val recording = directory?.takeIf { automation }?.resolve("record.wav")
    val synthetic = test("NEO_TEST_CAMERA") == "synthetic"

    fun initial(s: AppState): AppState {
        if (fake.isNotEmpty()) return fakeInitial(s, fake, screen, expanded)
        if (!automation) return s
        val appearance = test("NEO_APPEARANCE")
        return s.copy(
            address = address,
            name = name,
            settings = s.settings.copy(theme = if (appearance == "dark") "dark" else "light", outputDenoise = false),
        )
    }

    fun fakeJoin(s: AppState, accepted: Boolean = false): AppState =
        if (fake.isEmpty()) s else fakeJoinResult(s, fake, accepted)

    companion object {
        private val testExtras = listOf(
            "NEO_TEST_JOIN", "NEO_TEST_NAME", "NEO_TEST_ADMIN_TOKEN", "NEO_TEST_LINK_CODE",
            "NEO_TEST_TRANSPORT", "NEO_TEST_TOFU", "NEO_TEST_TONE_HZ", "NEO_TEST_CAMERA",
            "NEO_APPEARANCE",
        )
    }
}
