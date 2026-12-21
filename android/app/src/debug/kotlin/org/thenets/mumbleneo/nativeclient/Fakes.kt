package org.thenets.mumbleneo.nativeclient

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.LinearGradient
import android.graphics.Shader

private const val FakeServer = "fake.neo.local:8443"
private const val FakeName = "alex"
private const val FakePin = "5e:4c:9a:1b:77:20:d3:0f:8e:aa:61:42:c7:19:fe:03:b2:6d:58:94:e1:3a:0c:7f:28:b5:d6:49:91:ee:12:3c"
private const val FakeTime = 1763125200000L
private const val DefaultPermissions = 0x3f0eL

internal fun fakeInitial(s: AppState, scenario: String, screen: String, expanded: Boolean): AppState {
    val base = s.copy(
        address = FakeServer,
        defaultAddress = FakeServer,
        name = FakeName,
        initialScreen = screen,
        expanded = expanded,
        recent = listOf(FakeServer),
        recentNames = mapOf(FakeServer to FakeName),
        fingerprint = fingerprint(1),
    )
    return when (scenario) {
        "1", "default", "quiet", "reconnecting", "classic", "cameras" -> joined(base, scenario)
        else -> base
    }
}

internal fun fakeJoinResult(s: AppState, scenario: String, accepted: Boolean): AppState = when {
    scenario == "name-taken" -> s.copy(joining = false, joined = false, errorField = "name",
        error = "That name is already in use.")
    scenario == "tofu" && !accepted -> s.copy(phase = "Checking certificate…", joining = true,
        trust = TrustPrompt(s.address, FakePin, "The server uses a self-signed certificate."))
    else -> joined(s, scenario)
}

private fun fingerprint(session: Int) = session.toString(16).padStart(64, 'a')

private fun joined(s: AppState, scenario: String): AppState {
    val cameras = scenario == "cameras"
    val classic = scenario == "classic"
    val name = s.name.ifBlank { FakeName }
    val roster = buildList {
        add(Member(1, name, if (classic) 2 else 1, fingerprint(1)))
        add(Member(2, "Alice", 1, fingerprint(2), userId = 1, talking = scenario == "quiet",
            camera = true, screenSharing = true, comment = "Usually around in the evening."))
        add(Member(3, "Bob", 1, fingerprint(3), selfMute = true))
        add(Member(4, "Carol", 2, fingerprint(4), userId = 2, priority = true, camera = true, screenSharing = true))
        add(Member(5, "Dave", 3, fingerprint(5), selfMute = true, selfDeaf = true))
        add(Member(6, "Frank", 2, fingerprint(6), classic = true, talking = classic))
        if (cameras) listOf("Grace", "Heidi", "Ivan", "Judy", "Mallory", "Niaj", "Olivia").forEachIndexed { index, person ->
            val session = 40 + index
            add(Member(session, person, 1, fingerprint(session), camera = true))
        }
    }
    val welcome = ChatLine("Fake Neo", "**Welcome** to the fake server. Nothing here is real.", FakeTime, system = true)
    val demo = s.initialScreen == "chat" || s.initialScreen == "dm"
    return s.copy(
        joined = true, joining = false, phase = "Connected", trust = null, error = "", errorField = "",
        serverName = "Fake Neo", session = 1,
        channels = listOf(
            Channel(0, "Root", description = "Welcome to the fake server.", permissions = DefaultPermissions or 0x80000),
            Channel(1, "Lobby", 0, description = "Say hi.", permissions = DefaultPermissions),
            Channel(2, "Gaming", 0, 1, permissions = DefaultPermissions, links = setOf(4)),
            Channel(3, "AFK", 2, permissions = DefaultPermissions, enterRestricted = true),
            Channel(4, "Music", 0, 2, permissions = DefaultPermissions, maxUsers = 5, links = setOf(2)),
            Channel(5, "Admins", 0, 3, canEnter = false, permissions = DefaultPermissions and 4L.inv(),
                enterRestricted = true),
        ),
        members = roster,
        messages = listOf(welcome) + if (demo) sampleChat(name) else emptyList(),
        unread = if (demo) mapOf("" to 4, fingerprint(2) to 1) else emptyMap(),
        retryAt = if (scenario == "reconnecting") System.currentTimeMillis() + 6_000 else 0,
        transport = "QUIC", rtt = 18, micAllowed = true, speaker = true, route = "Speaker",
        inputs = listOf("Built-in microphone", "USB microphone"),
        outputs = listOf("Speaker", "Earpiece"),
        level = 0.43f,
        frames = roster.filter { it.camera }.associate { it.session to preview(it.session) } + (0 to preview(0)),
        diagnostics = "Voice round trip  18 ms\nDatagrams sent / received  114 / 106\nFrames encoded  82",
        serverInfo = "Max users: 100\nBandwidth: 72 kbit/s\nCameras are enabled.",
        userInfo = "Client: Mumble Neo\nTransport: QUIC\nRound trip: 18 ms",
        userStats = (0..59).map { index ->
            UserSample(2, 17f + (index * 13 % 17) / 3f, index / 24, 120 + index * 12, 31_200 + (index * 1837 % 8200))
        },
        versions = s.versions.ifEmpty { mapOf("Mumble Neo" to "0.0.0", "libneo" to "0.1.0") },
    )
}

private fun sampleChat(name: String) = listOf(
    ChatLine("Alice", "Morning! Is everyone on for the **Friday** session?", FakeTime + 10_000),
    ChatLine("Bob", "Yes, but I might be a few minutes late.", FakeTime + 25_000),
    ChatLine("Bob", "Starting the server now: `make dev` then join on port *8443*.", FakeTime + 33_000),
    ChatLine("Alice", "@$name can you share the notes from last week?", FakeTime + 51_000),
    ChatLine("Dave", "Here is the plan for tonight, in order:\n- warm up in the Lobby\n- split into two teams in Gaming\n- regroup here at nine\n\nIf the voice cuts out, check that your microphone is not muted in the dock and that the transport says QUIC; a relay connection works too, only with a little more delay. Ask in the chat if anything looks off.", FakeTime + 79_000),
    ChatLine(name, "Sure, sending them in a minute.", FakeTime + 95_000, mine = true),
    ChatLine("Alice", "Thanks for joining tonight. Ping me if you need the *new* password.", FakeTime + 130_000,
        peer = fingerprint(2), peerName = "Alice"),
)

private fun preview(session: Int): Bitmap {
    val image = Bitmap.createBitmap(320, 180, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(image)
    val hue = (session * 47 % 360).toFloat()
    val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    paint.shader = LinearGradient(0f, 0f, 320f, 180f,
        Color.HSVToColor(floatArrayOf(hue, 0.63f, 0.81f)),
        Color.HSVToColor(floatArrayOf((hue + 70f) % 360, 0.83f, 0.42f)), Shader.TileMode.CLAMP)
    canvas.drawRect(0f, 0f, 320f, 180f, paint)
    paint.shader = null
    paint.color = Color.argb(78, 255, 255, 255)
    canvas.drawCircle(111f + (session % 7) * 16f, 90f, 55f, paint)
    paint.color = Color.argb(58, 255, 255, 255)
    repeat(8) {
        val x = it * 40f
        canvas.drawRect(x, 0f, x + 1f, 180f, paint)
    }
    return image
}
