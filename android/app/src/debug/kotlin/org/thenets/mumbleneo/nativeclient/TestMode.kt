package org.thenets.mumbleneo.nativeclient

import android.content.Context
import android.graphics.Bitmap
import android.net.Uri
import android.os.Process
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel as EventQueue
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import libneo.v1.Libneo
import neo.v1.Neo
import java.io.RandomAccessFile
import java.util.Base64
import java.util.Locale

/** Only the app-private debug launch can enter this command loop. */
internal class TestMode(
    private val session: CallSession,
    private val launch: Launch,
    @Suppress("UNUSED_PARAMETER") context: Context,
) {
    private val directory = launch.directory
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val output = EventQueue<String>(EventQueue.UNLIMITED)
    private var started = false
    private var previous: AppState? = null
    private var latestStats = Libneo.Stats.getDefaultInstance()
    private var serverInfo: Libneo.ServerInfo? = null
    private var activeDialog: String? = null
    private var userInfoProbe: UserInfoProbe? = null
    private var focus: Int? = null
    private val decoded = mutableMapOf<Int, Long>()
    private var previousFrames = emptyMap<Int, Bitmap>()
    private val viewing = mutableSetOf<Int>()
    private val avatarHashes = mutableMapOf<Int, String>()
    private val avatarSizes = mutableMapOf<String, Int>()
    private var previousAvatar: String? = null
    private var commentWrite = false

    private data class UserInfoProbe(val member: Member, var samples: Int = 0)

    fun start() {
        val dir = directory ?: return
        if (started) return
        started = true
        scope.launch(Dispatchers.IO) {
            dir.resolve("lines").bufferedWriter().use { writer ->
                for (line in output) {
                    writer.appendLine(line)
                    writer.flush()
                }
            }
        }
        say("started", "pid" to Process.myPid())
        say("window", "id" to "main")
        scope.launch { session.state.collect(::stateChanged) }
        if (launch.observeOnly) return
        scope.launch { session.frames.collect(::framesChanged) }
        scope.launch(Dispatchers.IO) {
            RandomAccessFile(dir.resolve("commands"), "r").use { input ->
                while (isActive) {
                    val encoded = input.readLine()
                    if (encoded == null) {
                        delay(60)
                        continue
                    }
                    val command = runCatching { Base64.getDecoder().decode(encoded).decodeToString() }.getOrNull()
                    if (command == null || command.length > 8192) continue
                    withContext(Dispatchers.Main.immediate) {
                        runCatching { command(command) }.onFailure { say("error", "command" to command.substringBefore(' ')) }
                    }
                }
            }
        }
        if (launch.address.isNotBlank() && launch.name.isNotBlank()) {
            session.join(launch.address, launch.name, "", false, launch.linkCode.ifBlank { launch.adminToken })
        }
    }

    fun close() {
        scope.cancel()
        output.close()
    }

    fun say(word: String, vararg fields: Pair<String, Any>) {
        if (!started) return
        if (launch.observeOnly && word !in listOf("started", "status", "connected", "self")) return
        output.trySend(buildString {
            append("neotest ").append(word)
            for ((key, value) in fields) {
                val normalized = value.toString().replace(Regex("\\s"), "_").ifEmpty { "-" }
                append(' ').append(key).append('=').append(normalized)
            }
        })
    }

    fun status(value: Libneo.Status) {
        if (!started) return
        val phase = value.phase.name.removePrefix("PHASE_").lowercase()
        say("status", "phase" to phase, "error" to value.errorCode)
        if (value.hasUntrustedCert()) {
            say("untrusted", "fingerprint" to value.untrustedCert.sha256.toByteArray().hex(),
                "changed" to flag(value.untrustedCert.pinMismatch))
        }
        if (value.phase in listOf(Libneo.Phase.PHASE_IDLE, Libneo.Phase.PHASE_RECONNECTING, Libneo.Phase.PHASE_FAILED)) {
            serverInfo = null
            userInfoProbe = null
            viewing.clear()
            decoded.clear()
        }
        if (value.phase == Libneo.Phase.PHASE_CONNECTED) {
            serverInfo = value.server.takeIf { value.hasServer() }
            say("connected", "session" to value.session, "transport" to transportName(value.transport),
                "fallback" to value.fallbackReason)
        }
    }

    fun server(message: Neo.ServerMessage) {
        if (!started) return
        val state = session.state.value
        when (message.msgCase) {
            Neo.ServerMessage.MsgCase.USER_STATE -> {
                val user = message.userState
                if (user.hasAvatarHash()) {
                    val hash = user.avatarHash.toByteArray().hex()
                    avatarHashes[user.session] = hash
                    if (user.session == state.session) reportUpload(state)
                }
                if (commentWrite && user.session == state.session && (user.hasComment() || user.hasCommentHash())) {
                    commentWrite = false
                    val hash = user.commentHash.toByteArray().hex()
                    say("comment-saved", "via" to (if (hash.isEmpty()) "inline" else "blob"), "hash" to hash)
                }
            }
            Neo.ServerMessage.MsgCase.USER_REMOVED -> {
                val id = message.userRemoved.session
                avatarHashes.remove(id)
                decoded.remove(id)
            }
            Neo.ServerMessage.MsgCase.KEYS -> {
                val keys = message.keys.fingerprintsList
                say("keys", "count" to keys.size, "this" to flag(state.fingerprint in keys))
            }
            Neo.ServerMessage.MsgCase.KEY_LINK_CODE -> say(
                "linkcode", "code" to message.keyLinkCode.code,
                "expires_in" to (message.keyLinkCode.expiresUnix - System.currentTimeMillis() / 1000),
            )
            Neo.ServerMessage.MsgCase.USER_STATS -> reportUserInfo(message.userStats)
            else -> Unit
        }
    }

    private fun reportServerInfo() {
        val info = serverInfo ?: return say("error", "command" to "serverinfo", "reason" to "not connected")
        val state = session.state.value
        say("serverinfo", "name" to info.name, "version" to info.version, "protocol" to info.sessionProtocol,
            "hashes" to info.certHashesCount, "relay" to flag(info.hasRelay),
            "online" to "${state.members.size}/${info.maxUsers}", "title" to state.serverName)
    }

    private fun reportUserInfo(stats: Neo.UserStats) {
        val probe = userInfoProbe ?: return
        if (stats.session != probe.member.session || ++probe.samples < 3) return
        userInfoProbe = null
        say("userinfo", "name" to probe.member.name, "session" to stats.session, "samples" to probe.samples,
            "ping_ms" to stats.fromClient.rttMs, "server_ping_ms" to stats.fromServer.quicRttUs / 1_000.0,
            "kbps" to stats.bandwidth / 1_000.0, "transport" to transportName(stats.transport),
            "registered" to flag(stats.registered), "fingerprint" to stats.fingerprint)
    }

    fun stats(value: Libneo.Stats) {
        if (!started) return
        latestStats = value
        say("stats", "received" to value.voiceReceived, "sent" to value.voiceSent,
            "unopenable" to value.voiceUndecryptable, "rtt" to value.rttMs)
    }

    fun blob(event: Libneo.BlobEvent) {
        if (started && event.hasDone() && !event.hash.isEmpty) {
            avatarSizes[event.hash.toByteArray().hex()] = if (event.done.data.isEmpty) event.size.toInt() else event.done.data.size()
            reportUpload(session.state.value)
        }
    }

    private fun reportUpload(state: AppState) {
        val before = previousAvatar ?: return
        val hash = avatarHashes[state.session]?.takeIf { it.isNotEmpty() && it != before } ?: return
        val bytes = avatarSizes[hash]?.takeIf { it > 0 } ?: return
        val image = state.me?.avatar ?: return
        previousAvatar = null
        say("avatar-uploaded", "hash" to hash, "mime" to "image/png", "bytes" to bytes,
            "px" to maxOf(image.width, image.height))
    }

    fun camera(event: Libneo.CameraEvent) {
        if (!started) return
        when {
            event.hasStarted() -> say("camera", "phase" to "live", "width" to event.started.width,
                "height" to event.started.height, "fps" to event.started.fps, "quality" to session.state.value.settings.quality)
            event.hasStopped() -> {
                decoded.remove(0)
                say("camera", "phase" to "idle", "error" to event.stopped.message)
            }
            event.hasViewer() -> {
                val viewer = event.viewer
                if (viewer.ended) {
                    viewing.remove(viewer.session)
                    decoded.remove(viewer.session)
                } else {
                    viewing.add(viewer.session)
                }
            }
        }
    }

    private fun stateChanged(value: AppState) {
        val old = previous
        previous = value
        val rejoined = value.joined && (old?.joined != true || old.session != value.session || old.reconnecting && !value.reconnecting)
        val me = value.me
        if (me != null && (rejoined || me.userId != old?.me?.userId)) {
            say("self", "session" to me.session, "registered" to flag(me.userId != null),
                "user_id" to (me.userId ?: 0), "fingerprint" to value.fingerprint, "name" to me.name)
        }
        if (launch.observeOnly) return
        if (me != null && (rejoined || me.channel != old?.me?.channel)) {
            say("channel", "id" to me.channel, "name" to value.channels.find { it.id == me.channel }?.name.orEmpty())
        }
        if (me != null && (rejoined || me.listening != old?.me?.listening)) {
            val channels = value.channels.filter { it.id in me.listening }.joinToString(",") { it.name }
            say("listening", "channels" to channels)
        }
        val former = old?.members.orEmpty().associateBy { it.session }
        for (member in value.members) {
            val before = former[member.session]
            if (rejoined || before?.name != member.name) say("user", "name" to member.name, "session" to member.session)
            if ((before?.talking != member.talking || before.talkContext != member.talkContext) &&
                (member.talking || before != null)
            ) {
                val context = member.talkContext.ifBlank { "normal" }
                say("talking", "name" to member.name, "session" to member.session, "on" to flag(member.talking),
                    "context" to context)
            }
            if (member.avatar != null && member.avatar !== before?.avatar) {
                val hash = avatarHashes[member.session].orEmpty()
                if (hash.isNotEmpty()) say("avatar", "name" to member.name, "hash" to hash,
                    "bytes" to (avatarSizes[hash] ?: 0), "decoded" to 1)
            }
        }
        if (value.unread != old?.unread) {
            val room = value.unread[""] ?: 0
            val direct = value.unread.filterKeys { it.isNotEmpty() }.values.sum()
            say("unread", "room" to room, "direct" to direct)
            say("badge", "count" to room + direct)
        }
        val lastMessage = old?.messages?.lastOrNull()
        val position = if (lastMessage == null) -1 else value.messages.indexOfLast { it === lastMessage }
        for (line in value.messages.drop(position + 1).filterNot { it.system }) {
            say(if (line.mine) "sent" else "chat", "scope" to (if (line.peer.isEmpty()) "channel" else "direct"),
                "from" to line.sender, "text" to line.text)
        }
        reportUpload(value)
    }

    private fun framesChanged(frames: Map<Int, Bitmap>) {
        for ((id, frame) in frames) {
            if (frame !== previousFrames[id]) decoded[id] = (decoded[id] ?: 0) + 1
        }
        previousFrames = frames
    }

    private fun command(command: String) {
        val word = command.substringBefore(' ')
        val args = command.substringAfter(' ', "")
        val first = args.substringBefore(' ')
        val rest = args.substringAfter(' ', "")
        val state = session.state.value
        fun member(name: String) = state.members.find { it.name == name }
        fun channel(name: String) = state.channels.find { it.name == name }
        when (word) {
            "health" -> say("health", "phase" to state.phase, "joined" to flag(state.joined))
            "quit" -> {
                session.disconnect()
                say("quit")
            }
            "focus" -> {
                if (first == "on") session.testScreen("chat")
                session.reading("".takeIf { first == "on" })
                say("focus", "focused" to flag(first == "on"))
            }
            "say" -> session.message(args)
            "dm" -> member(first)?.let {
                session.testScreen("dm:${it.session}")
                session.reading(it.peerKey)
                session.message(rest, it.peerKey)
            }
            "channel" -> channel(args)?.let { session.move(it.id) }
            "listen", "unlisten" -> channel(args)?.let {
                val already = state.me?.listening?.contains(it.id) == true
                if (already != (word == "listen")) session.listen(it.id)
            }
            "mute" -> if (state.me?.selfMute != (first == "on")) session.mute()
            "deaf" -> if (state.me?.selfDeaf != (first == "on")) session.deafen()
            "volume" -> member(first)?.let { user ->
                val gain = rest.toFloatOrNull()?.coerceIn(0f, 2f) ?: return
                session.local(user.session, gain, user.localMute)
                say("volume", "session" to user.session, "volume" to String.format(Locale.ROOT, "%.2f", gain))
            }
            "whisper", "shout" -> {
                if (args == "off") {
                    session.hold(null)
                } else {
                    val target = if (word == "whisper") member(args)?.let { VoiceTarget(1, it.name, it.peerKey) }
                    else channel(args)?.let { VoiceTarget(2, it.name, channel = it.id) }
                    if (target != null) {
                        session.settings(state.settings.copy(targets = state.settings.targets.filter { it.id != target.id } + target))
                        session.hold(target.id)
                        say("target", "id" to target.id, "channel" to (target.channel ?: "-"),
                            "sessions" to (member(args)?.session ?: "-"))
                    }
                }
            }
            "hold", "release" -> {
                val target = first.toIntOrNull()
                session.hold(target)
                say("transmit", "target" to (target ?: 0))
            }
            "mode" -> if (first in listOf("vad", "ptt")) {
                session.settings(state.settings.copy(micMode = first))
                say("mode", "mode" to first)
            }
            "ptt" -> {
                session.hold(0.takeIf { first == "down" })
                say("ptt", "down" to flag(first == "down"))
            }
            "register" -> session.register()
            "keys" -> session.listKeys()
            "linkcode" -> session.createLink()
            "dialog" -> openDialog(first, member(rest))
            "serverinfo" -> reportServerInfo()
            "userinfo" -> {
                val target = member(args) ?: return say("error", "command" to "userinfo", "reason" to "user not found")
                userInfoProbe = UserInfoProbe(target)
                openDialog("userInfo", target)
            }
            "press" -> {
                if (activeDialog == "dialog:identity" && args.equals("Create Link Code", ignoreCase = true)) {
                    session.createLink()
                    say("pressed", "label" to args)
                } else say("error", "command" to "press", "reason" to "button not found")
            }
            "admin" -> {
                val permissions = state.channels.find { it.id == 0 }?.permissions ?: 0L
                val query = Neo.ClientMessage.newBuilder().setUserListGet(Neo.UserListGet.getDefaultInstance()).build()
                session.testRequest(query) {
                    say("admin", "register" to flag((permissions and 0x40000) != 0L),
                        "ban" to flag((permissions and 0x20000) != 0L), "userlist" to if (it.hasUserList()) "ok" else "refused")
                }
            }
            "avatar" -> {
                if (args != "avatar.png") return
                val file = directory?.resolve(args)?.takeIf { it.isFile } ?: return
                previousAvatar = avatarHashes[state.session].orEmpty()
                session.avatar(Uri.fromFile(file))
            }
            "comment" -> {
                commentWrite = true
                session.comment(args)
            }
            "inspect" -> member(args)?.let {
                activeDialog = null
                session.testScreen("member:${it.session}")
                say("inspect", "session" to it.session)
            }
            "avatar-dialog", "comment-dialog" -> openDialog(word.substringBefore('-'))
            "close-dialog" -> openDialog("off")
            "camera" -> when (first) {
                "on" -> {
                    session.testScreen("cameras")
                    if (!state.cameraOn) session.camera()
                }
                "off" -> if (state.cameraOn) session.camera()
                "focus" -> member(rest)?.let {
                    focus = it.session
                    session.testScreen("cameras:${it.session}")
                    session.watch(it.session)
                }
                "frames" -> {
                    val frames = session.frames.value
                    for ((id, image) in frames) say(
                        "camera-frames", "session" to id, "frames" to (decoded[id] ?: 1), "width" to image.width,
                        "height" to image.height, "luma" to luma(image), "mirrored" to flag(id == 0),
                    )
                    say("camera-frames", "total" to frames.size)
                }
                "stats" -> say(
                    "camera-stats", "send_fps" to latestStats.cameraSend.fps,
                    "layers" to latestStats.cameraSend.layersList.joinToString(",") { "${it.width}x${it.height}" },
                    "view" to latestStats.cameraViewList.joinToString(",") { "${it.session}:${it.frames}" },
                )
            }
            "cameras" -> {
                session.testScreen("cameras".let { screen -> focus?.let { "$screen:$it" } ?: screen })
                val roster = state.members.filter { it.camera && it.channel == state.me?.channel }
                val grid = roster.filter { it.session != state.session }.map { it.session } + listOfNotNull(0.takeIf { state.cameraOn })
                say("cameras", "grid" to grid.joinToString(","), "wanted" to viewing.sorted().joinToString(","),
                    "focus" to (focus ?: "-"), "blocker" to state.cameraBlocker)
            }
            else -> say("error", "command" to word)
        }
    }

    private fun openDialog(kind: String, member: Member? = null) {
        val route = when (kind.lowercase()) {
            "identity", "encryption", "avatar", "comment", "targets" -> kind.lowercase()
            "serverinfo", "server-info" -> "server-info"
            "classicwarning", "classic" -> "classic"
            "userinfo", "user-info" -> member?.let { "user-info:${it.session}" }
            "off" -> "off"
            else -> null
        } ?: return say("error", "command" to "dialog", "reason" to "dialog not found")
        if (route == "off") userInfoProbe = null
        val screen = "dialog:$route"
        activeDialog = screen.takeUnless { route == "off" }
        session.testScreen(screen)
        say("dialog", "kind" to kind, "window" to if (route == "off") "-" else "main")
    }

    private fun flag(value: Boolean) = if (value) 1 else 0
    private fun transportName(transport: Neo.SessionTransport) = transport.name.removePrefix("SESSION_TRANSPORT_").lowercase()
    private fun ByteArray.hex() = joinToString("") { (it.toInt() and 255).toString(16).padStart(2, '0') }
    private fun luma(bitmap: Bitmap): Int = runCatching {
        listOf(1, 2, 3).sumOf { x ->
            listOf(1, 2, 3).sumOf { y ->
                val pixel = bitmap.getPixel(bitmap.width * x / 4, bitmap.height * y / 4)
                (pixel shr 16 and 255) * 299 + (pixel shr 8 and 255) * 587 + (pixel and 255) * 114
            }
        } / 9000
    }.getOrDefault(0)
}
