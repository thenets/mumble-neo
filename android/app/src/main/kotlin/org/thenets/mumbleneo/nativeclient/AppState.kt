package org.thenets.mumbleneo.nativeclient

import android.graphics.Bitmap
import android.net.Uri
import kotlinx.coroutines.flow.StateFlow

data class Channel(val id: Int, val name: String, val parent: Int? = null, val position: Int = 0,
    val description: String = "", val canEnter: Boolean = true, val permissions: Long = 0,
    val maxUsers: Int = 0, val enterRestricted: Boolean = false, val links: Set<Int> = emptySet())
data class Member(val session: Int, val name: String, val channel: Int, val fingerprint: String = "",
    val userId: Int? = null, val selfMute: Boolean = false, val selfDeaf: Boolean = false,
    val mute: Boolean = false, val deaf: Boolean = false, val suppress: Boolean = false,
    val priority: Boolean = false, val talking: Boolean = false, val classic: Boolean = false,
    val camera: Boolean = false, val comment: String = "", val avatar: Bitmap? = null,
    val volume: Float = 1f, val localMute: Boolean = false, val listening: Set<Int> = emptySet(),
    val recording: Boolean = false, val screenSharing: Boolean = false, val talkContext: String = "")
data class ChatLine(val sender: String, val text: String, val time: Long, val mine: Boolean = false,
    val system: Boolean = false, val peer: String = "", val peerName: String = "")
data class TrustPrompt(val address: String, val fingerprint: String, val reason: String, val previous: String? = null)
@kotlinx.serialization.Serializable
data class VoiceTarget(val id: Int, val label: String, val fingerprint: String = "", val channel: Int? = null)
@kotlinx.serialization.Serializable
data class Settings(val micMode: String = "vad", val threshold: Float = -45f, val releaseMs: Int = 500,
    val gainDb: Float = 0f, val echo: Boolean = true, val noise: Boolean = true, val autoGain: Boolean = true,
    val outputVolume: Float = 1f, val jitterMinMs: Int = 40, val jitterMaxMs: Int = 300,
    val sendOnEnter: Boolean = true, val mentions: Boolean = true, val groupMessages: Boolean = true,
    val theme: String = "system", val textScale: Int = 0, val reduceMotion: Boolean = false,
    val front: Boolean = true, val quality: String = "auto", val viewQuality: String = "auto",
    val autoShow: Boolean = true, val targets: List<VoiceTarget> = emptyList(),
    val audioAuto: Boolean = true, val outputAuto: Boolean = false, val outputDenoise: Boolean = true,
    val outputLevel: Boolean = true, val notifySound: Boolean = true, val presenceSound: Boolean = true,
    val inputDevice: String = "", val outputDevice: String = "")
data class UserSample(val session: Int, val rttMs: Float, val lost: Int, val received: Int, val bandwidth: Int)
data class AppState(
    val recovered: Set<String> = emptySet(),
    val loopback: Boolean = false,
    val liveFrames: StateFlow<Map<Int, Bitmap>>? = null,
    val userStats: List<UserSample> = emptyList(),
    val address: String = "", val name: String = "", val defaultAddress: String = address, val recent: List<String> = emptyList(),
    val remember: Boolean = true, val hasLegacy: Boolean = false, val joining: Boolean = false,
    val joined: Boolean = false, val phase: String = "", val error: String = "", val errorField: String = "",
    val trust: TrustPrompt? = null, val notice: String = "", val serverName: String = "",
    val session: Int = 0, val channels: List<Channel> = emptyList(), val members: List<Member> = emptyList(),
    val messages: List<ChatLine> = emptyList(), val unread: Map<String, Int> = emptyMap(),
    val settings: Settings = Settings(), val retryAt: Long = 0, val transport: String = "", val rtt: Int = 0,
    val fingerprint: String = "", val keys: List<String> = emptyList(), val linkCode: String = "",
    val tokens: List<String> = emptyList(), val diagnostics: String = "", val serverInfo: String = "",
    val userInfo: String = "", val micAllowed: Boolean = false, val interrupted: Boolean = false,
    val speaker: Boolean = true, val route: String = "", val inputs: List<String> = emptyList(),
    val outputs: List<String> = emptyList(), val level: Float = 0f, val talking: Boolean = false,
    val cameraOn: Boolean = false, val frames: Map<Int, Bitmap> = emptyMap(), val updateAvailable: Boolean = false,
    val versions: Map<String, String> = emptyMap(), val recentNames: Map<String, String> = emptyMap(),
    val cameraBlocker: String = "",
    val initialScreen: String = "", val expanded: Boolean = false,
) {
    val me get() = members.find { it.session == session }
    val reconnecting get() = joined && retryAt > 0
}

// Chat peer is the stable fingerprint (empty for the room), null when chat is hidden.
// Hold target 0 is PTT, 1..30 are whisper/shout, null releases. Frame 0 is local.
interface PhoneActions {
    fun join(address: String, name: String, password: String, remember: Boolean, code: String)
    fun password(address: String): String
    fun forget(address: String)
    fun recover(address: String, password: String)
    fun trust(accept: Boolean)
    fun disconnect()
    fun retry()
    fun dismissNotice()
    fun removeChannel(channel: Int)
    fun move(channel: Int)
    fun listen(channel: Int)
    fun mute()
    fun deafen()
    fun hold(target: Int?)
    fun local(session: Int, volume: Float, muted: Boolean)
    fun message(text: String, peer: String = "", tree: Boolean = false)
    fun reading(peer: String?)
    fun settings(value: Settings)
    fun profile(name: String, address: String, remember: Boolean)
    fun comment(text: String)
    fun avatar(uri: Uri?)
    fun register()
    fun listKeys()
    fun createLink()
    fun removeKey(fingerprint: String)
    fun tokens(values: List<String>)
    fun userInfo(session: Int)
    fun moderate(session: Int, action: String)
    fun speaker()
    fun resumeAudio()
    fun permissions()
    fun camera()
    fun tileSize(session: Int, width: Int, height: Int)
    fun watch(focus: Int?)
    fun updates()
    fun notices()
}
