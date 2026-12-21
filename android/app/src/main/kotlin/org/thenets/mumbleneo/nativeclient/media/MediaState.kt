package org.thenets.mumbleneo.nativeclient.media

data class MediaDevice(val id: String, val name: String)

data class VoiceSettings(
    val mode: String = "vad",
    val audioAuto: Boolean = true,
    val thresholdDb: Float = -45f,
    val releaseMs: Int = 500,
    val gainDb: Float = 0f,
    val echoCancellation: Boolean = true,
    val noiseSuppression: Boolean = true,
    val autoGain: Boolean = true,
    val outputVolume: Float = 1f,
    val outputAuto: Boolean = false,
    val outputDenoise: Boolean = true,
    val outputLevel: Boolean = true,
    val jitterMinMs: Int = 40,
    val jitterMaxMs: Int = 300,
    val inputDevice: String = "",
    val outputDevice: String = "",
    val muted: Boolean = false,
    val deafened: Boolean = false,
    val heldTarget: Int? = null,
    val volumes: Map<Int, Float> = emptyMap(),
    val mutedSpeakers: Set<Int> = emptySet(),
    val prioritySpeakers: Set<Int> = emptySet(),
    val connected: Boolean = false,
    val bitrate: Int = 40_000,
)

data class VoiceStatus(
    val micAllowed: Boolean = false,
    val interrupted: Boolean = false,
    val speaker: Boolean = true,
    val route: String = "",
    val inputs: List<MediaDevice> = emptyList(),
    val outputs: List<MediaDevice> = emptyList(),
    val inputDb: Float = -70f,
    val thresholdDb: Float = -45f,
    val gainDb: Float = 0f,
    val level: Float = 0f,
    val talking: Boolean = false,
    val speakers: Map<Int, Int> = emptyMap(),
    val clipping: Boolean = false,
    val aecAvailable: Boolean = false,
    val nsAvailable: Boolean = false,
    val error: String = "",
)

data class CameraStatus(
    val devices: List<MediaDevice> = emptyList(),
    val frontDeviceId: String? = null,
    val backDeviceId: String? = null,
    val deviceId: String = "",
    val starting: Boolean = false,
    val active: Boolean = false,
    val error: String = "",
)
