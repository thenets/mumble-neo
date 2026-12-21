package org.thenets.mumbleneo.nativeclient

import android.Manifest
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.view.Surface
import com.google.protobuf.ByteString
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import libneo.v1.Libneo
import neo.v1.Neo
import org.thenets.mumbleneo.BuildConfig
import org.thenets.mumbleneo.VoiceService
import org.thenets.mumbleneo.core.Address
import org.thenets.mumbleneo.core.NoticeText
import org.thenets.mumbleneo.core.Status
import org.thenets.mumbleneo.core.VoiceNotice
import org.thenets.mumbleneo.nativeclient.media.*

/** One owner for the call. The activity only supplies things requiring a window. */
internal class CallSession(private val service: VoiceService, val launch: Launch) : PhoneActions {
    interface Host {
        fun requestAudio()
        fun requestCamera()
        fun openPermissions()
        fun showUpdates()
        fun showNotices()
        fun recover(address: String, pin: String?, password: String, tokens: List<String>)
        fun ended()
    }

    var host: Host? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val storage = Storage(service, launch.ephemeral)
    val frames = MutableStateFlow<Map<Int, Bitmap>>(emptyMap())
    private val flow = MutableStateFlow(launch.initial(storage.initial()))
    val state = flow.asStateFlow()
    private var ui: AppState
        get() = flow.value
        set(value) {
            flow.value = value
            if (foreground && value.joined) updateNotice()
        }

    private var foreground = false
    private var starting = false
    private var lastNotice: VoiceNotice? = null
    private var visible = false
    private var active = false
    private var currentChat: String? = null
    // Stop locally before waiting for the server echo, also during restore.
    private var mutePending = false
    private var deafPending = false
    private var held: Int? = null
    private var rotation = Surface.ROTATION_0
    private var focus: Int? = null
    private val tileSizes = mutableMapOf<Int, Pair<Int, Int>>()
    @Volatile private var generation = 0
    private var pending: Libneo.ConnectOptions? = null
    private var expectedUser: Int? = null
    private var checkingRecovery = false
    @Volatile private var core: NativeCore? = null
    @Volatile private var voice: VoiceMedia? = null
    @Volatile private var video: CameraMedia? = null
    private var mediaJob: Job? = null
    private var previous: AppState? = null
    private var snapshot: AppState? = null
    private var inspected: Int? = null
    private var comment: String? = null
    private val replies = mutableMapOf<Int, () -> Unit>()
    private val targets = mutableMapOf<Int, Neo.VoiceTargetSet>()
    private val blobs = Blobs(service, scope, !launch.ephemeral, { core }, ::notice) { session, update ->
        ui = ui.copy(members = ui.members.map { if (it.session == session) update(it) else it })
    }
    private var noticeJob: Job? = null
    private val fake get() = launch.fake.isNotEmpty()

    fun offerUpdates(available: Boolean) { ui = ui.copy(updateAvailable = available) }
    fun prefill(address: String) {
        if (ui.joined || ui.joining) disconnect()
        ui = ui.copy(address = address, name = ui.recentNames[address] ?: ui.name, error = "", trust = null)
    }

    fun visible(value: Boolean, orientation: Int) {
        visible = value
        rotation = orientation
        video?.setRotation(rotation)
        video?.setVisible(value)
        if (value && ui.joined && !fake) ensureForeground()
    }

    fun active(value: Boolean) {
        active = value
        if (!value) hold(null) else {
            reading(currentChat)
            permissionsChanged()
        }
    }

    private var micService = false
    fun permissionsChanged() {
        val allowed = service.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (ui.joined && !fake && visible && allowed != micService) ensureForeground()
        voice?.refreshDevices()
    }

    fun notice(text: String) {
        if (text.isBlank()) return
        ui = ui.copy(notice = text)
        noticeJob?.cancel()
        noticeJob = scope.launch { delay(5500); dismissNotice() }
    }
    override fun dismissNotice() { ui = ui.copy(notice = "") }
    override fun password(address: String) = storage.password(address)
    override fun updates() { host?.showUpdates() }
    override fun notices() { host?.showNotices() }
    override fun permissions() { host?.openPermissions() }

    override fun forget(address: String) {
        storage.forget(address)
        ui = ui.copy(recovered = ui.recovered - address, recent = ui.recent - address, recentNames = ui.recentNames - address,
            address = ui.address.takeUnless { it == address }.orEmpty())
    }

    override fun recover(address: String, password: String) {
        val server = Address.normalize(address) ?: return joinError("Enter a valid server address.", "address")
        if (ui.joined || ui.joining || !ui.hasLegacy) return
        val interrupted = storage.recovery(server)
        if (interrupted != null) {
            checkingRecovery = true
            expectedUser = interrupted.first
            join(server, interrupted.second, password, ui.remember, "")
        } else host?.recover(server, storage.config.pins[server], password, storage.tokens(server))
    }
    fun redeem(address: String, password: String, code: String, userId: Int, name: String) {
        if (ui.joined || ui.joining) return
        if (!storage.beginRecovery(address, userId, name)) return joinError("Cannot save the recovery progress. Check free storage.")
        expectedUser = userId
        join(address, name, password, ui.remember, code)
    }
    fun joinError(message: String, field: String = "") {
        ui = ui.copy(joining = false, error = message, errorField = field)
    }

    override fun join(address: String, name: String, password: String, remember: Boolean, code: String) {
        if (ui.joining || ui.joined) return
        val server = Address.normalize(address) ?: return joinError("Enter a valid server address.", "address")
        if (name.isBlank()) return joinError("Enter a display name.", "name")
        val options = connectOptions(server, name.trim(), password, code, storage.tokens(server),
            storage.config.pins[server], launch.transport)
        if (fake) {
            ui = launch.fakeJoin(ui.copy(address = server, name = name))
            return
        }
        ui = ui.copy(address = server, name = name.trim(), remember = remember, tokens = options.tokensList)
        connect(options)
    }

    private fun connect(options: Libneo.ConnectOptions) {
        val epoch = ++generation
        pending = options
        ui = ui.copy(joining = true, trust = null, error = "", errorField = "", phase = "Connecting")
        val listener = object : NativeCore.Listener {
            override fun onEvent(kind: Int, data: ByteArray) {
                scope.launch {
                    if (generation != epoch) return@launch
                    try {
                        when (kind) {
                            1 -> status(Libneo.Status.parseFrom(data).also { testMode.status(it) })
                            2 -> Neo.ServerMessage.parseFrom(data).let { server(it); testMode.server(it); testReplies.remove(it.req)?.invoke(it) }
                            3 -> Libneo.Stats.parseFrom(data).let { stats(it); testMode.stats(it) }
                            4 -> Libneo.BlobEvent.parseFrom(data).let { blobs.event(it); testMode.blob(it) }
                            6 -> Libneo.CameraEvent.parseFrom(data).let { video?.receiveEvent(it); testMode.camera(it) }
                        }
                    } catch (e: Exception) {
                        fail(e.message ?: "Could not read the server response.")
                    }
                }
            }
            override fun onVoice(session: Int, seq: Int, flags: Int, context: Int, opus: ByteArray) {
                if (epoch == generation) voice?.receive(session, seq, flags, opus, context)
            }
            override fun onCameraFrame(frame: NativeCore.CameraFrame) {
                if (epoch == generation) video?.receive(frame)
            }
        }
        scope.launch {
            try {
                val identity = withContext(Dispatchers.IO) { if (launch.ephemeral) Identity.temporary() else Identity.load() }
                if (epoch != generation) return@launch
                val client = withContext(Dispatchers.IO + NonCancellable) { NativeCore(service, identity, listener) }
                if (epoch != generation || !isActive) { client.close(); return@launch }
                core = client
                ui = ui.copy(fingerprint = identity.fingerprint, versions = mapOf(
                    "Mumble Neo" to BuildConfig.VERSION_NAME, "Protocol core" to client.version(), "Android" to Build.VERSION.RELEASE))
                val result = withContext(Dispatchers.IO) { client.connect(options.toByteArray()) }
                if (epoch == generation && result < 0) fail("Connection failed ($result).")
            } catch (e: CancellationException) { throw e }
              catch (e: Exception) { if (epoch == generation) fail(e.message ?: "The identity key is unavailable.") }
              catch (e: LinkageError) { if (epoch == generation) fail("The native client could not load on this device.") }
        }
    }

    override fun trust(accept: Boolean) {
        val prompt = ui.trust ?: return
        ui = ui.copy(trust = null)
        if (!accept) { pending = null; expectedUser = null; return }
        if (prompt.previous != null) {
            storage.change { it.copy(pins = it.pins - prompt.address) }
            pending = null
            expectedUser = null
            joinError("Old certificate forgotten. Join again to verify the new certificate.")
            return
        }
        if (fake) { ui = launch.fakeJoin(ui, true); return }
        val options = pending ?: return
        storage.change { it.pin(prompt.address, prompt.fingerprint) }
        connect(options.toBuilder().addPinnedCertSha256(prompt.fingerprint.pinBytes()).build())
    }

    private fun status(s: Libneo.Status) {
        when (s.phase) {
            Libneo.Phase.PHASE_IDLE -> return
            Libneo.Phase.PHASE_CONNECTING -> ui = ui.copy(phase = "Connecting")
            Libneo.Phase.PHASE_HANDSHAKING -> ui = ui.copy(phase = "Authenticating")
            Libneo.Phase.PHASE_SYNCING -> {
                ui = ui.copy(phase = "Syncing")
                snapshot = ui.copy(members = emptyList(), channels = emptyList(), session = s.session)
            }
            Libneo.Phase.PHASE_CONNECTED -> connected(s)
            Libneo.Phase.PHASE_RECONNECTING -> {
                if (previous == null) previous = ui.copy(frames = emptyMap())
                held = null
                targets.clear()
                replies.clear()
                blobs.reset()
                ui = ui.copy(phase = "Reconnecting", retryAt = System.currentTimeMillis() + s.retryInMs,
                    talking = false, loopback = false, level = 0f, members = ui.members.map { it.copy(talking = false) })
                syncAudio()
                voice?.resetSession()
                video?.resetSession()
            }
            Libneo.Phase.PHASE_FAILED -> {
                if (s.hasUntrustedCert() && s.untrustedCert.sha256.size() == 32) {
                    val fingerprint = s.untrustedCert.sha256.toByteArray().joinToString(":") { "%02X".format(it) }
                    val prompt = TrustPrompt(ui.address, fingerprint, s.untrustedCert.reason, storage.config.pins[ui.address])
                    val saved = pending
                    val checking = checkingRecovery
                    val expected = expectedUser
                    disconnect()
                    pending = saved
                    checkingRecovery = checking
                    expectedUser = expected
                    ui = ui.copy(trust = prompt)
                    if (launch.acceptTestCert && prompt.previous == null) trust(true)
                } else if (checkingRecovery && s.errorCode in setOf("name-taken", "registered-only", "wrong-password")) {
                    val password = pending?.password.orEmpty()
                    val address = ui.address
                    storage.clearRecovery(address)
                    disconnect()
                    recover(address, password)
                } else fail(s.error.ifBlank { s.errorCode }, when (s.errorCode) {
                    "wrong-password" -> "password"
                    "name-taken", "name-invalid", "invalid-username", "bad-name" -> "name"
                    "invalid-link-code", "bad-link-code" -> "code"
                    "unreachable" -> "address"
                    else -> ""
                })
            }
            else -> Unit
        }
    }

    private fun connected(s: Libneo.Status) {
        val fresh = snapshot ?: ui
        snapshot = null
        val reconnect = previous
        val connected = fresh.copy(session = s.session, joined = true, joining = false, retryAt = 0,
            phase = "Connected", serverName = s.server.config.serverName.ifBlank { s.server.name },
            serverInfo = listOf(s.server.name, s.server.version, ui.address, s.server.config.maxUsers.toString() + " users",
                "Protocol ${s.server.sessionProtocol}", s.fallbackReason).filter(String::isNotBlank).joinToString("\n"),
            transport = if (s.transportValue == 1) "QUIC" else "Relay")
        if (connected.me == null) return fail("The server did not provide your session.")
        if (expectedUser != null && connected.me?.userId != expectedUser) return fail("Account recovery could not be verified.")
        val recovery = expectedUser != null
        expectedUser = null
        checkingRecovery = false
        previous = null
        val options = pending
        val saved = options == null || runCatching {
            storage.joined(connected.name, connected.address, options.password, connected.remember, connected.me?.userId)
        }.isSuccess
        ui = connected.copy(recent = storage.config.servers.map { it.address },
            recentNames = connected.recentNames + (connected.address to connected.name),
            recovered = if (recovery && saved) connected.recovered + connected.address else connected.recovered)
        if (!saved) notice("Could not save the server credentials.")
        pending = null
        if (reconnect != null) ui.restore(reconnect, comment).forEach { change(it) }
        if (voice == null) {
            if (visible) ensureForeground()
            startMedia()
            if (!launch.ephemeral && visible) host?.requestAudio()
        }
        syncTargets()
        syncAudio()
        blobs.requestPending()
        watch(focus)
        video?.restoreWatches()
        if (ui.me?.userId != null) listKeys()
        listOfNotNull(0, ui.me?.channel).distinct().forEach(::query)
    }

    private fun stats(s: Libneo.Stats) {
        ui = ui.copy(rtt = s.rttMs, diagnostics = listOf(
            "${ui.transport} · ${s.rttMs} ms", "Voice sent  ${s.voiceSent}", "Received  ${s.voiceReceived}",
            "Undecryptable  ${s.voiceUndecryptable}", "Dropped  ${s.voiceDroppedSend}", "Bytes up / down  ${s.bytesSent} / ${s.bytesReceived}",
        ).joinToString("\n"))
    }

    private fun fail(message: String, field: String = "") {
        disconnect()
        joinError(message.ifBlank { "The connection was closed." }, field)
    }

    override fun retry() {
        if (fake) ui = ui.copy(retryAt = 0, phase = "Connected") else core?.retryNow()
    }

    override fun disconnect() {
        ++generation
        pending = null
        expectedUser = null
        checkingRecovery = false
        previous = null
        snapshot = null
        currentChat = null
        mutePending = false
        deafPending = false
        held = null
        focus = null
        tileSizes.clear()
        inspected = null
        comment = null
        noticeJob?.cancel()
        testReplies.clear()
        replies.clear()
        targets.clear()
        blobs.reset()
        mediaJob?.cancel()
        frames.value = emptyMap()
        val oldVoice = voice
        val oldVideo = video
        voice = null
        video = null
        oldVoice?.close()
        oldVideo?.close()
        core?.close()
        core = null
        foreground = false
        starting = false
        lastNotice = null
        service.finishCall()
        ui = storage.initial().copy(address = ui.address, name = ui.name, remember = ui.remember,
            updateAvailable = ui.updateAvailable, versions = ui.versions)
        host?.ended()
    }

    fun close() {
        testMode.close()
        host = null
        disconnect()
        scope.cancel()
    }


    private fun server(msg: Neo.ServerMessage) {
        val base = snapshot ?: ui
        val next = when {
            msg.hasServerConfig() -> base.copy(serverName = msg.serverConfig.serverName,
                cameraBlocker = if (msg.serverConfig.camera.enabled) "" else "Cameras are disabled on this server.")
            msg.hasChannelState() -> base.channel(msg.channelState)
            msg.hasChannelRemoved() -> base.copy(channels = base.channels.filterNot { it.id == msg.channelRemoved.channelId })
            msg.hasUserState() -> base.member(msg.userState) { storage.local(base.address, it) }
            msg.hasUserRemoved() -> {
                val id = msg.userRemoved.session
                voice?.removeSpeaker(id)
                blobs.remove(id)
                base.copy(members = base.members.filterNot { it.session == id })
            }
            msg.hasPermission() -> base.copy(channels = base.channels.map {
                when {
                    it.id == msg.permission.channelId -> it.copy(permissions = msg.permission.permissions)
                    msg.permission.flush -> it.copy(permissions = 0)
                    else -> it
                }
            })
            msg.hasServerSync() -> {
                val sync = msg.serverSync
                val current = base.copy(session = sync.session, channels = base.channels.map {
                    if (it.id == 0) it.copy(permissions = sync.rootPermissions) else it
                })
                if (previous != null || sync.welcomeText.isBlank()) current
                else current.append(ChatLine("", sync.welcomeText, System.currentTimeMillis(), system = true), null)
            }
            msg.hasText() -> {
                val text = msg.text
                val from = base.members.find { it.session == text.actor }
                val peer = if (text.sessionsCount > 0) from?.peerKey.orEmpty() else ""
                base.append(ChatLine(from?.name ?: "Server", text.message, System.currentTimeMillis(),
                    mine = text.actor == base.session, peer = peer, peerName = from?.name.orEmpty()), currentChat.takeIf { active })
            }
            msg.hasKeys() -> base.copy(keys = msg.keys.fingerprintsList.toList())
            msg.hasKeyLinkCode() -> {
                val code = msg.keyLinkCode.code
                scope.launch {
                    delay((msg.keyLinkCode.expiresUnix * 1000 - System.currentTimeMillis()).coerceAtLeast(1))
                    if (ui.linkCode == code) ui = ui.copy(linkCode = "")
                }
                base.copy(linkCode = code)
            }
            msg.hasUserStats() && msg.userStats.session == inspected -> with(msg.userStats) {
                val sample = UserSample(session, fromClient.rttMs, fromClient.dgramLost, fromClient.dgramRecv, bandwidth)
                val details = listOf("$clientName $clientVersion", os, "Online for $onlineSecs seconds",
                    "Idle for $idleSecs seconds", fingerprint).filter(String::isNotBlank).joinToString("\n")
                base.copy(userInfo = details, userStats = (base.userStats + sample).takeLast(60))
            }
            else -> base
        }
        if (snapshot == null && base.joined && msg.hasText()) {
            val line = next.messages.last()
            if (next.unread != base.unread) {
                if (base.settings.notifySound) cue("message")
                val kind = when {
                    line.peer.isNotBlank() -> "direct"
                    base.me?.let { line.text.contains("@" + it.name, ignoreCase = true) } == true -> "mention"
                    else -> null
                }
                if (kind != null) testMode.say("notify", "kind" to kind, "from" to line.sender)
            }
        }
        if (snapshot == null && base.joined && base.settings.presenceSound &&
            (msg.hasUserState() || msg.hasUserRemoved())) {
            val id = if (msg.hasUserState()) msg.userState.session else msg.userRemoved.session
            if (id != base.session) {
                val wasHere = base.members.any { it.session == id && it.channel == base.me?.channel }
                val here = next.members.any { it.session == id && it.channel == next.me?.channel }
                if (here != wasHere) cue(if (here) "join" else "leave")
            }
        }
        if (snapshot != null) snapshot = next else ui = next
        if (msg.hasUserState()) {
            val delta = msg.userState
            if (snapshot == null && delta.session == ui.session) {
                if (delta.hasSelfMute()) mutePending = false
                if (delta.hasSelfDeaf()) deafPending = false
            }
            blobs.track(delta, snapshot == null)
        }
        if (snapshot == null && (msg.hasUserState() || msg.hasUserRemoved() || msg.hasChannelState() || msg.hasChannelRemoved())) {
            syncAudio()
            syncTargets()
            watch(focus)
            if (msg.hasUserState() && base.me?.channel != ui.me?.channel) ui.me?.let { query(it.channel) }
            if (msg.hasChannelState() && base.channels.none { it.id == msg.channelState.channelId }) query(msg.channelState.channelId)
        }
        if (msg.hasPermission() && msg.permission.flush) listOfNotNull(0, ui.me?.channel).distinct().forEach(::query)
        val reply = replies.remove(msg.req)
        if (msg.hasResult() && msg.result.codeValue != 0) {
            notice(msg.result.message.ifBlank { msg.result.code.name.removePrefix("CODE_").replace('_', ' ').lowercase() })
        } else reply?.invoke()
    }

    private fun send(builder: Neo.ClientMessage.Builder, done: (() -> Unit)? = null) {
        if (fake) { done?.invoke(); return }
        if (!ui.joined || ui.reconnecting) return notice("Wait for the connection to resume.")
        val req = core?.send(builder.build().toByteArray()) ?: return
        if (req < 0) notice("Could not send the request ($req).")
        else if (done != null) replies[req.toInt()] = done
    }

    private fun query(id: Int) = send(Neo.ClientMessage.newBuilder()
        .setPermissionQuery(Neo.PermissionQuery.newBuilder().setChannelId(id)))

    private fun change(value: Neo.UserStateChange, done: (() -> Unit)? = null) {
        if (fake) {
            val user = ui.me ?: return
            ui = ui.member(Neo.UserState.newBuilder().setSession(user.session)
                .setSelfMute(if (value.hasSelfMute()) value.selfMute else user.selfMute)
                .setSelfDeaf(if (value.hasSelfDeaf()) value.selfDeaf else user.selfDeaf)
                .setChannelId(if (value.hasChannelId()) value.channelId else user.channel).build())
        }
        if (!fake && !ui.reconnecting && (value.session == 0 || value.session == ui.session) &&
            (value.hasSelfMute() || value.hasSelfDeaf())) {
            mutePending = value.selfMute
            deafPending = value.selfDeaf
            syncAudio()
        }
        send(Neo.ClientMessage.newBuilder().setUserState(value), done)
    }

    override fun removeChannel(channel: Int) {
        if (channel == 0) return
        send(Neo.ClientMessage.newBuilder().setChannelRemove(Neo.ChannelRemove.newBuilder().setChannelId(channel))) {
            notice("Channel removed.")
        }
    }
    override fun move(channel: Int) = change(Neo.UserStateChange.newBuilder().setChannelId(channel).build())
    override fun listen(channel: Int) {
        val change = Neo.UserStateChange.newBuilder()
        if (ui.me?.listening?.contains(channel) == true) change.addListeningRemove(channel)
        else change.addListeningAdd(channel)
        change(change.build())
    }
    override fun mute() {
        val me = ui.me ?: return
        val change = Neo.UserStateChange.newBuilder().setSelfMute(!me.selfMute)
        if (me.selfMute && me.selfDeaf) change.selfDeaf = false
        change(change.build())
    }
    override fun deafen() {
        val me = ui.me ?: return
        change(Neo.UserStateChange.newBuilder().setSelfDeaf(!me.selfDeaf).setSelfMute(!me.selfDeaf).build())
    }
    override fun local(session: Int, volume: Float, muted: Boolean) {
        ui = ui.copy(members = ui.members.map {
            if (it.session != session) it else it.copy(volume = volume, localMute = muted).also { user -> storage.saveLocal(ui.address, user) }
        })
        syncAudio()
    }
    override fun hold(target: Int?) {
        if (target != null && (!active || ui.reconnecting || target !in 0..31)) return
        if (held == target) return
        if (ui.loopback) ui = ui.copy(loopback = false)
        if (held != null) {
            held = null
            syncAudio()
        }
        if (target != null && target in 1..30 && !fake && targets[target]?.targetsCount != 1)
            return notice("The voice target is unavailable.")
        held = target
        if (target == 31) ui = ui.copy(loopback = true)
        syncAudio()
    }

    private fun syncTargets() {
        if (!ui.joined || ui.reconnecting) return
        val resolved = ui.settings.targets.filter { it.id in 1..30 }.associate { it.id to ui.resolve(it) }
        for (id in targets.keys.toList() + (resolved.keys - targets.keys)) {
            if (targets[id] == resolved[id]) continue
            if (held == id) hold(null)
            val value = resolved[id] ?: Neo.VoiceTargetSet.newBuilder().setId(id).build()
            send(Neo.ClientMessage.newBuilder().setVoiceTarget(value))
        }
        targets.clear()
        targets.putAll(resolved)
    }

    override fun message(text: String, peer: String, tree: Boolean) {
        val me = ui.me ?: return
        if (text.isBlank()) return
        val msg = Neo.TextMessageSend.newBuilder().setMessage(text.trim())
        val recipient = ui.members.find { it.peerKey == peer }
        when {
            peer.isNotBlank() -> msg.addSessions(recipient?.session ?: return notice("That person is offline."))
            tree -> msg.addTreeIds(me.channel)
            else -> msg.addChannelIds(me.channel)
        }
        send(Neo.ClientMessage.newBuilder().setText(msg)) {
            ui = ui.append(ChatLine(me.name, msg.message, System.currentTimeMillis(), mine = true, peer = peer,
                peerName = recipient?.name.orEmpty()), currentChat)
        }
    }
    override fun reading(peer: String?) {
        currentChat = peer
        if (active && peer != null && peer in ui.unread) ui = ui.copy(unread = ui.unread - peer)
    }

    override fun profile(name: String, address: String, remember: Boolean) {
        storage.profile(name, address, remember)
        ui = ui.copy(name = name, remember = remember, defaultAddress = address, address = if (ui.joined) ui.address else address)
    }
    override fun settings(value: Settings) {
        val old = ui.settings
        ui = ui.copy(settings = value)
        storage.saveSettings(value)
        if (old.micMode != value.micMode) hold(null)
        syncAudio()
        syncTargets()
        if (old.front != value.front && ui.cameraOn) startCamera()
        if (old.quality != value.quality) video?.setQuality(quality(value.quality))
        if (old.viewQuality != value.viewQuality || old.autoShow != value.autoShow) watch(focus)
    }
    override fun comment(text: String) {
        change(Neo.UserStateChange.newBuilder().setComment(text).build()) { comment = text }
    }
    override fun avatar(uri: Uri?) {
        if (uri == null) change(Neo.UserStateChange.newBuilder().setResetAvatar(true).build())
        else blobs.uploadAvatar(uri)
    }
    override fun register() = send(Neo.ClientMessage.newBuilder().setRegister(Neo.RegisterUser.getDefaultInstance())) { listKeys() }
    override fun listKeys() = send(Neo.ClientMessage.newBuilder().setKeyList(Neo.KeyList.getDefaultInstance()))
    override fun createLink() = send(Neo.ClientMessage.newBuilder().setKeyLinkCreate(Neo.KeyLinkCreate.getDefaultInstance()))
    override fun removeKey(fingerprint: String) = send(Neo.ClientMessage.newBuilder()
        .setKeyRemove(Neo.KeyRemove.newBuilder().setFingerprint(fingerprint))) { listKeys() }
    override fun tokens(values: List<String>) {
        send(Neo.ClientMessage.newBuilder().setTokens(Neo.TokensSet.newBuilder().addAllTokens(values))) {
            ui = ui.copy(tokens = values)
            runCatching { storage.tokens(ui.address, values) }.onFailure { notice("Could not save the tokens.") }
        }
    }
    override fun userInfo(session: Int) {
        if (fake) return
        if (ui.reconnecting || ui.members.none { it.session == session }) return
        if (inspected != session) {
            inspected = session
            ui = ui.copy(userInfo = "", userStats = emptyList())
        }
        send(Neo.ClientMessage.newBuilder().setUserStatsGet(Neo.UserStatsGet.newBuilder().setSession(session)))
    }
    override fun moderate(session: Int, action: String) {
        val user = ui.members.find { it.session == session } ?: return
        val d = Neo.UserStateChange.newBuilder().setSession(session)
        when (action) {
            "mute" -> d.mute = !user.mute
            "deaf" -> d.deaf = !user.deaf
            "priority" -> d.prioritySpeaker = !user.priority
            "suppress" -> d.suppress = !user.suppress
            "resetComment" -> d.comment = ""
            "resetAvatar" -> d.resetAvatar = true
            "register" -> return send(Neo.ClientMessage.newBuilder().setRegister(Neo.RegisterUser.newBuilder().setSession(session)))
            else -> return
        }
        change(d.build())
    }


    private fun cue(kind: String) {
        if (ui.me?.selfDeaf == true || ui.me?.deaf == true) return
        testMode.say("sound", "kind" to kind)
        if (launch.ephemeral) return
        scope.launch(Dispatchers.IO) {
            runCatching {
                val tone = android.media.ToneGenerator(android.media.AudioManager.STREAM_MUSIC, 25)
                try {
                    tone.startTone(when (kind) {
                        "join" -> android.media.ToneGenerator.TONE_PROP_ACK
                        "leave" -> android.media.ToneGenerator.TONE_PROP_NACK
                        else -> android.media.ToneGenerator.TONE_PROP_BEEP
                    }, 80)
                    delay(120)
                } finally { tone.release() }
            }
        }
    }

    private fun updateNotice() {
        val me = ui.me
        val status = Status(true, me?.selfMute == true, me?.selfDeaf == true, ui.talking)
        val next = VoiceNotice(NoticeText.title(ui.address), NoticeText.text(status, ui.reconnecting), ui.unread.values.sum())
        if (next != lastNotice) {
            lastNotice = next
            VoiceService.update(service, next)
        }
    }

    private fun ensureForeground() {
        val allowed = service.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (starting || foreground && allowed == micService) return
        starting = VoiceService.start(service, lastNotice ?: VoiceNotice(NoticeText.title(ui.address), "Connected", 0))
        if (!starting) promoted(false, false)
    }

    fun promoted(success: Boolean, microphone: Boolean) {
        starting = false
        foreground = success
        micService = success && microphone
        if (!success) {
            notice("Background audio unavailable. Keep the app open.")
            return
        }
        lastNotice = null
        updateNotice()
        if (visible && voice?.state?.value?.interrupted == true) voice?.resumeAudio()
    }

    private fun startMedia() {
        val engine = core ?: return
        val audio = VoiceMedia(service, engine::sendVoice)
        val camera = CameraMedia(service, { engine }) { message ->
            scope.launch { if (engine === core) notice(message) }
        }
        voice = audio
        video = camera
        audio.setTone(launch.tone)
        audio.setRecording(launch.recording)
        audio.setSilentPlayback(launch.silent)
        camera.setSynthetic(launch.synthetic)
        camera.setVisible(visible)
        audio.start()
        ui = ui.copy(liveFrames = frames.asStateFlow())
        mediaJob = scope.launch {
            launch {
                var lastError = ""
                audio.state.collect { status ->
                    if (status.interrupted && held != null) hold(null)
                    if (status.error != lastError) notice(status.error)
                    lastError = status.error
                    val inputs = status.inputs.map { it.name }
                    val outputs = status.outputs.map { it.name }
                    if (inputs != ui.inputs || outputs != ui.outputs) syncAudio()
                    ui = ui.copy(micAllowed = status.micAllowed || launch.tone != null,
                        interrupted = status.interrupted, speaker = status.speaker, route = status.route,
                        inputs = inputs, outputs = outputs,
                        level = status.level, talking = status.talking, members = ui.members.map {
                            val talking = if (it.session == ui.session) status.talking else it.session in status.speakers
                            val context = when (status.speakers[it.session]) {
                                1 -> "shout"
                                2 -> "whisper"
                                3 -> "listen"
                                31 -> "loopback"
                                else -> ""
                            }
                            if (it.talking == talking && it.talkContext == context) it else it.copy(talking = talking, talkContext = context)
                        })
                }
            }
            launch { camera.frames.collect { frames.value = it } }
            launch { camera.state.collect { ui = ui.copy(cameraOn = it.active || it.starting) } }
        }
    }

    private fun syncAudio() {
        val audio = voice ?: return
        val s = ui.settings
        val me = ui.me ?: return
        val devices = audio.state.value
        audio.apply(VoiceSettings(
            audioAuto = s.audioAuto, outputAuto = s.outputAuto, outputDenoise = s.outputDenoise, outputLevel = s.outputLevel,
            mode = s.micMode, thresholdDb = s.threshold, releaseMs = s.releaseMs, gainDb = s.gainDb,
            echoCancellation = s.echo, noiseSuppression = s.noise, autoGain = s.autoGain,
            outputVolume = s.outputVolume, jitterMinMs = s.jitterMinMs, jitterMaxMs = s.jitterMaxMs,
            inputDevice = devices.inputs.find { it.name == s.inputDevice }?.id.orEmpty(),
            outputDevice = devices.outputs.find { it.name == s.outputDevice }?.id.orEmpty(),
            muted = mutePending || me.selfMute || me.mute || me.suppress, deafened = deafPending || me.selfDeaf || me.deaf,
            heldTarget = held, connected = ui.joined && !ui.reconnecting,
            volumes = ui.members.associate { it.session to it.volume },
            mutedSpeakers = ui.members.filter { it.localMute }.map { it.session }.toSet(),
            prioritySpeakers = ui.members.filter { it.priority }.map { it.session }.toSet(),
        ))
    }

    override fun speaker() {
        if (fake) ui = ui.copy(speaker = !ui.speaker)
        else voice?.setSpeakerRoute(!ui.speaker)
    }
    override fun resumeAudio() { voice?.resumeAudio() }

    private fun quality(label: String) = when (label) {
        "high" -> Libneo.CameraQuality.CAMERA_QUALITY_HIGH
        "mid" -> Libneo.CameraQuality.CAMERA_QUALITY_MID
        "low" -> Libneo.CameraQuality.CAMERA_QUALITY_LOW
        "verylow", "very-low" -> Libneo.CameraQuality.CAMERA_QUALITY_VERY_LOW
        else -> Libneo.CameraQuality.CAMERA_QUALITY_AUTO
    }
    override fun camera() {
        if (fake) { ui = ui.copy(cameraOn = !ui.cameraOn); return }
        if (ui.cameraOn) video?.stop()
        else if (launch.synthetic || service.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
            startCamera()
        else host?.requestCamera()
    }
    fun startCamera() {
        if (!visible || !ui.joined) return
        val devices = video?.state?.value ?: return
        val id = if (ui.settings.front) devices.frontDeviceId else devices.backDeviceId
        video?.start(id.orEmpty(), quality(ui.settings.quality), rotation)
    }
    override fun tileSize(session: Int, width: Int, height: Int) {
        if (session == 0) return
        if (width <= 0 || height <= 0) tileSizes.remove(session)
        else if (tileSizes.put(session, width to height) == (width to height)) return
        if (focus != null) watch(focus)
    }
    override fun watch(focus: Int?) {
        this.focus = focus
        if (!ui.joined || ui.reconnecting) return
        val watching = ui.members.filter { it.camera && it.session != ui.session && it.channel == ui.me?.channel &&
            (focus != null || ui.settings.autoShow) }
        val width = service.resources.displayMetrics.widthPixels
        video?.watch(watching.map {
            val size = when { focus == it.session -> width; focus != null && focus > 0 -> width / 4
                watching.size > 1 -> width / 2; else -> width }
            val measured = if (focus != null) tileSizes[it.session] else null
            Libneo.CameraWant.newBuilder().setSession(it.session).setQuality(quality(ui.settings.viewQuality))
                .setTileWidth(measured?.first ?: size).setTileHeight(measured?.second ?: (size * 9 / 16)).build()
        })
    }

    val testMode by lazy { TestMode(this, launch, service) }
    private val testReplies = mutableMapOf<Int, (Neo.ServerMessage) -> Unit>()
    fun testRequest(message: Neo.ClientMessage, result: (Neo.ServerMessage) -> Unit) {
        if (!BuildConfig.DEBUG) return
        val id = core?.send(message.toByteArray()) ?: return
        if (id > 0) testReplies[id.toInt()] = result
    }
    fun testScreen(screen: String) {
        if (BuildConfig.DEBUG) ui = ui.copy(initialScreen = screen)
    }
}
