package org.thenets.mumbleneo.nativeclient.media

import android.Manifest
import android.annotation.SuppressLint
import android.annotation.TargetApi
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioRouting
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.locks.LockSupport
import kotlin.math.PI
import kotlin.math.sin
import kotlin.random.Random
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import org.thenets.mumbleneo.BuildConfig

class VoiceMedia(
    context: Context,
    private val send: (target: Int, seq: Int, flags: Int, opus: ByteArray) -> Int,
) : AutoCloseable {
    private val app = context.applicationContext
    private val audio = app.getSystemService(AudioManager::class.java)
    private val main = Handler(Looper.getMainLooper())
    private val settings = AtomicReference(VoiceSettings())
    private val running = AtomicBoolean()
    private val inbox = ArrayBlockingQueue<StampedVoice>(256)
    private val removed = ConcurrentHashMap.newKeySet<Int>()
    private val epoch = AtomicInteger()
    private val routeEpoch = AtomicInteger()
    private val mutableState = MutableStateFlow(VoiceStatus(
        aecAvailable = AcousticEchoCanceler.isAvailable(),
        nsAvailable = NoiseSuppressor.isAvailable(),
    ))
    val state = mutableState.asStateFlow()

    private val attributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()
    private val focusRequest = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
        .setAudioAttributes(attributes)
        .setAcceptsDelayedFocusGain(true)
        .setOnAudioFocusChangeListener(::focusChanged, main)
        .build()
    private val devices = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) = routesChanged()
        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) = routesChanged()
    }
    private val playbackRouteChanged = AudioRouting.OnRoutingChangedListener { track ->
        if (track === legacyOutput) publishRoutes()
    }
    @Volatile private var legacyOutput: AudioTrack? = null
    private var communicationRoutes: AutoCloseable? = null
    @Volatile private var focus = false
    @Volatile private var speaker = true
    @Volatile private var toneHz = 0.0
    @Volatile private var silentPlayback = false
    @Volatile private var recordFile: File? = null
    @Volatile private var heldBlocked = false
    @Volatile private var closed = false
    @Volatile private var recorder: AudioRecord? = null
    @Volatile private var captureThread: Thread? = null
    private var previousMode = AudioManager.MODE_NORMAL
    private var previousSpeaker = false
    private var legacyBluetooth = false
    private var focusedOnce = false

    fun start() {
        if (closed || !running.compareAndSet(false, true)) return
        main.post {
            if (!running.get()) return@post
            previousMode = audio.mode
            previousSpeaker = legacySpeaker()
            audio.registerAudioDeviceCallback(devices, main)
            if (Build.VERSION.SDK_INT >= 31) {
                communicationRoutes = CommunicationRoutes(audio, Executor { main.post(it) }) { publishRoutes() }
            }
            refreshDevices()
            requestFocus()
        }
        captureThread = worker("Neo audio capture", ::capture)
        worker("Neo audio playback", ::playback)
    }

    fun apply(value: VoiceSettings) {
        val previous = settings.getAndSet(value)
        if (value.heldTarget == null) heldBlocked = false
        if (value.outputDevice != previous.outputDevice) refreshDevices()
        if (value.inputDevice != previous.inputDevice || value.echoCancellation != previous.echoCancellation
            || value.noiseSuppression != previous.noiseSuppression || value.autoGain != previous.autoGain
            || value.audioAuto != previous.audioAuto) {
            routeEpoch.incrementAndGet()
        }
        if (value.connected != previous.connected || value.deafened && !previous.deafened) {
            resetSession()
        }
        if (effective(value).let { !it.connected || it.deafened || it.muted || it.mode != "vad" && it.heldTarget == null }) {
            mutableState.update { it.copy(talking = false) }
        }
        if (value.deafened || value.mutedSpeakers != previous.mutedSpeakers) {
            mutableState.update { it.copy(speakers = if (value.deafened) emptyMap() else it.speakers - value.mutedSpeakers) }
        }
        wakeCapture()
    }

    /** Recheck the permission after a grant and update the available Android routes. */
    fun refreshDevices() {
        val allowed = app.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        mutableState.update { it.copy(micAllowed = allowed) }
        wakeCapture()
        main.post { publishRoutes(reselect = true) }
    }

    fun setSpeakerRoute(enabled: Boolean) {
        speaker = enabled
        refreshDevices()
    }

    fun resumeAudio() {
        main.post { if (running.get()) requestFocus() }
    }

    fun receive(session: Int, seq: Int, flags: Int, opus: ByteArray, context: Int = 0) {
        if (!running.get() || !focus || !settings.get().connected || settings.get().deafened) return
        val frame = StampedVoice(epoch.get(), IncomingVoice(session, seq, flags, opus, context))
        if (!inbox.offer(frame)) {
            inbox.poll()
            inbox.offer(frame)
        }
    }

    fun resetSession() {
        epoch.incrementAndGet()
        inbox.clear()
        removed.clear()
        mutableState.update { it.copy(talking = false, speakers = emptyMap()) }
        wakeCapture()
    }

    fun removeSpeaker(session: Int) {
        removed.add(session)
        inbox.removeIf { it.voice.session == session }
        mutableState.update { it.copy(speakers = it.speakers - session) }
    }

    fun setTone(frequencyHz: Double?) {
        if (!BuildConfig.DEBUG) return
        toneHz = frequencyHz?.takeIf { it.isFinite() }?.coerceIn(40.0, 4_000.0) ?: 0.0
        wakeCapture()
    }

    fun setSilentPlayback(enabled: Boolean) {
        if (BuildConfig.DEBUG) silentPlayback = enabled
    }

    fun setRecording(file: File?) {
        if (!BuildConfig.DEBUG) return
        recordFile = file?.canonicalFile?.also { destination ->
            require(listOf(app.filesDir, app.cacheDir).any { destination.toPath().startsWith(it.canonicalFile.toPath()) }) {
                "Voice test recordings must use app-private storage"
            }
        }
    }

    override fun close() {
        if (closed) return
        closed = true
        running.set(false)
        wakeCapture()
        runCatching { recorder?.stop() }
        resetSession()
        main.post {
            communicationRoutes?.close()
            communicationRoutes = null
            audio.unregisterAudioDeviceCallback(devices)
            audio.abandonAudioFocusRequest(focusRequest)
            if (focusedOnce) {
                clearRoute()
                audio.mode = previousMode
            }
        }
    }

    private fun requestFocus() {
        if (focus) return
        val result = audio.requestAudioFocus(focusRequest)
        focusChanged(if (result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) AudioManager.AUDIOFOCUS_GAIN
            else AudioManager.AUDIOFOCUS_LOSS)
    }

    private fun focusChanged(change: Int) {
        if (!running.get()) return
        val nowFocused = change == AudioManager.AUDIOFOCUS_GAIN
        focus = nowFocused
        if (nowFocused) {
            focusedOnce = true
            audio.mode = AudioManager.MODE_IN_COMMUNICATION
            refreshDevices()
        } else {
            heldBlocked = settings.get().heldTarget != null
            runCatching { recorder?.stop() }
            if (focusedOnce) {
                clearRoute()
                audio.mode = previousMode
            }
            resetSession()
        }
        mutableState.update { it.copy(interrupted = !nowFocused) }
        wakeCapture()
    }

    private fun publishRoutes(reselect: Boolean = false) {
        if (closed) return
        val inputs = audio.getDevices(AudioManager.GET_DEVICES_INPUTS).map(::uiDevice)
        val outputs = if (Build.VERSION.SDK_INT >= 31) audio.availableCommunicationDevices
        else audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).filter { isCallOutput(it.type) }
        val preferred = preferredRoute(outputs)
        if (reselect && focus) chooseRoute(preferred)
        val currentRoute = if (Build.VERSION.SDK_INT >= 31) audio.communicationDevice
        else runCatching { legacyOutput?.routedDevice }.getOrNull()
        val activeRoute = currentRoute ?: preferred
        mutableState.update {
            it.copy(inputs = inputs, outputs = outputs.map(::uiDevice),
                route = activeRoute?.let(::uiDevice)?.name.orEmpty(),
                speaker = activeRoute?.let { device -> device.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER } ?: speaker)
        }
    }

    private fun preferredRoute(candidates: List<AudioDeviceInfo>): AudioDeviceInfo? {
        val selection = settings.get().outputDevice
        val builtIn = if (speaker) AudioDeviceInfo.TYPE_BUILTIN_SPEAKER else AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
        return candidates.firstOrNull { it.id.toString() == selection }
            ?: candidates.firstOrNull { it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
                it.type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES || it.type == AudioDeviceInfo.TYPE_USB_HEADSET }
            ?: candidates.firstOrNull { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
                (Build.VERSION.SDK_INT >= 31 && it.type == AudioDeviceInfo.TYPE_BLE_HEADSET) }
            ?: candidates.firstOrNull { it.type == builtIn }
    }

    private fun chooseRoute(preferred: AudioDeviceInfo?) {
        if (Build.VERSION.SDK_INT >= 31) {
            if (preferred != null && audio.communicationDevice?.id != preferred.id) audio.setCommunicationDevice(preferred)
        } else {
            setLegacyBluetooth(preferred?.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO)
            setLegacySpeaker(preferred?.let { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER } ?: speaker)
        }
    }

    @TargetApi(31)
    private class CommunicationRoutes(
        private val audio: AudioManager,
        executor: Executor,
        onChange: () -> Unit,
    ) : AutoCloseable {
        private val listener = AudioManager.OnCommunicationDeviceChangedListener { onChange() }

        init { audio.addOnCommunicationDeviceChangedListener(executor, listener) }

        override fun close() { audio.removeOnCommunicationDeviceChangedListener(listener) }
    }

    private fun routesChanged() {
        routeEpoch.incrementAndGet()
        refreshDevices()
    }

    private fun clearRoute() {
        if (Build.VERSION.SDK_INT >= 31) audio.clearCommunicationDevice() else {
            setLegacyBluetooth(false)
            setLegacySpeaker(previousSpeaker)
        }
    }

    @Suppress("DEPRECATION")
    @SuppressLint("MissingPermission")
    private fun setLegacyBluetooth(enabled: Boolean) {
        if (enabled == legacyBluetooth) return
        runCatching {
            if (enabled && audio.isBluetoothScoAvailableOffCall) {
                audio.startBluetoothSco()
                audio.isBluetoothScoOn = true
                legacyBluetooth = true
            } else if (legacyBluetooth) {
                audio.isBluetoothScoOn = false
                audio.stopBluetoothSco()
                legacyBluetooth = false
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun legacySpeaker() = audio.isSpeakerphoneOn

    @Suppress("DEPRECATION")
    private fun setLegacySpeaker(value: Boolean) { audio.isSpeakerphoneOn = value }

    private fun effective(base: VoiceSettings): VoiceSettings =
        base.copy(connected = base.connected && focus, heldTarget = base.heldTarget?.takeUnless { heldBlocked })

    private fun wakeCapture() { LockSupport.unpark(captureThread) }

    private fun worker(name: String, run: () -> Unit) = Thread({
        Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO)
        try {
            run()
        } catch (error: Exception) {
            mediaError(error.message ?: name)
        } catch (error: LinkageError) {
            mediaError(error.message ?: name)
        }
    }, name).apply {
        isDaemon = true
        start()
    }

    private fun mediaError(message: String) { mutableState.update { it.copy(error = message) } }

    private fun capture() {
        val sequence = Transmitter()
        var input: CaptureDevice? = null
        var deviceGeneration = -1
        var sessionGeneration = -1
        var generator = InputLeveler()
        val cleaner = NoiseCleaner()
        var tone = 0.0
        var phase = 0.0
        var retryAt = 0L
        var publishAt = 0L
        val samples = FloatArray(VOICE_SAMPLES)
        try {
            while (running.get()) {
                val config = effective(settings.get())
                val device = routeEpoch.get()
                val session = epoch.get()
                val frequency = toneHz
                if (session != sessionGeneration) {
                    sequence.stop()
                    sessionGeneration = session
                }
                if (device != deviceGeneration || tone != frequency || !config.connected) {
                    sequence.stop()
                    input?.close()
                    input = null
                    deviceGeneration = device
                    tone = frequency
                    generator = InputLeveler()
                    cleaner.close()
                    retryAt = 0
                }
                val now = SystemClock.elapsedRealtime()
                if (!config.connected || (frequency == 0.0 && !state.value.micAllowed)) {
                    sequence.stop()
                    input?.close()
                    input = null
                    mutableState.update { it.copy(talking = false, inputDb = -70f, level = 0f) }
                    LockSupport.parkNanos(20_000_000)
                    continue
                }
                if (frequency > 0) {
                    val step = 2 * PI * frequency / VOICE_RATE
                    for (i in samples.indices) {
                        samples[i] = (sin(phase) * 0.22).toFloat()
                        phase = (phase + step) % (2 * PI)
                    }
                } else {
                    if (input == null && now >= retryAt) {
                        input = openCapture(config)
                        retryAt = now + 1_000
                    }
                    val capture = input
                    if (capture == null) {
                        sequence.stop()
                        LockSupport.parkNanos(20_000_000)
                        continue
                    }
                    if (!capture.read(samples)) {
                        capture.close()
                        input = null
                        sequence.stop()
                        continue
                    }
                }
                val current = effective(settings.get())
                val clipped = voicePeak(samples) >= 0.70795f
                val probability = if (frequency > 0) 1f else cleaner.process(samples, current.audioAuto)
                val inputLevel = generator.process(samples, current, probability)
                val db = voiceDb(samples)
                val gateSettings = current.copy(thresholdDb = inputLevel.thresholdDb,
                    releaseMs = if (current.audioAuto) 400 else current.releaseMs)
                val talking = sequence.frame(samples, db, gateSettings, inputLevel.voiced)
                if (now >= publishAt || talking != state.value.talking) {
                    publishAt = now + 50
                    mutableState.update {
                        it.copy(inputDb = db, gainDb = inputLevel.gainDb, thresholdDb = inputLevel.thresholdDb,
                            level = ((db + 60f) / 54f).coerceIn(0f, 1f), talking = talking, clipping = clipped)
                    }
                }
                if (frequency > 0) LockSupport.parkNanos(20_000_000)
            }
        } finally {
            sequence.close()
            cleaner.close()
            input?.close()
        }
    }

    @SuppressLint("MissingPermission")
    private fun openCapture(config: VoiceSettings): CaptureDevice? {
        if (app.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return null
        for (rate in sampleRates) {
            val minimum = AudioRecord.getMinBufferSize(rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            if (minimum <= 0) continue
            val capture = runCatching {
                AudioRecord.Builder()
                    .setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
                    .setAudioFormat(format(rate, AudioFormat.CHANNEL_IN_MONO))
                    .setBufferSizeInBytes(maxOf(minimum, rate / 10 * 2))
                    .build()
            }.getOrNull() ?: continue
            if (capture.state != AudioRecord.STATE_INITIALIZED) {
                capture.release()
                continue
            }
            val preferred = audio.getDevices(AudioManager.GET_DEVICES_INPUTS)
                .firstOrNull { it.id.toString() == config.inputDevice }
            if (preferred != null) capture.preferredDevice = preferred
            @Suppress("DEPRECATION") val session = capture.audioSessionId
            val echo = runCatching {
                AcousticEchoCanceler.create(session)?.apply { enabled = config.audioAuto || config.echoCancellation }
            }.getOrNull()
            val noise = runCatching {
                NoiseSuppressor.create(session)?.apply { enabled = !config.audioAuto && config.noiseSuppression }
            }.getOrNull()
            val gain = runCatching {
                AutomaticGainControl.create(session)?.apply { enabled = !config.audioAuto && config.autoGain }
            }.getOrNull()
            val device = CaptureDevice(capture, rate, listOfNotNull(echo, noise, gain))
            if (runCatching { capture.startRecording(); capture.recordingState == AudioRecord.RECORDSTATE_RECORDING }
                    .getOrDefault(false)) {
                recorder = capture
                return device
            }
            device.close()
        }
        mediaError("Microphone unavailable")
        return null
    }

    private inner class CaptureDevice(
        private val record: AudioRecord,
        rate: Int,
        private val effects: List<android.media.audiofx.AudioEffect>,
    ) {
        private val pcm = ShortArray(rate / 50)
        fun read(samples: FloatArray): Boolean {
            var written = 0
            while (running.get() && written < pcm.size) {
                val count = record.read(pcm, written, pcm.size - written, AudioRecord.READ_BLOCKING)
                if (count <= 0) return false
                written += count
            }
            if (written != pcm.size) return false
            resampleVoice(pcm, samples)
            return true
        }

        fun close() {
            if (recorder === record) recorder = null
            runCatching { record.stop() }
            effects.forEach { it.release() }
            record.release()
        }
    }

    private inner class Transmitter : AutoCloseable {
        private val gate = VoiceGate()
        private var bitrate = 40_000
        private val encoder = NativeMedia.opusEncoder(bitrate)
        private var next = Random.nextInt(0x8000) * 2
        private var spurt: Int? = null
        private var terminator: Pair<Int, Int>? = null

        init { check(encoder != 0L) { "Opus encoder unavailable" } }

        fun frame(pcm: FloatArray, db: Float, config: VoiceSettings, voiced: Boolean): Boolean {
            flush()
            val target = (config.heldTarget ?: 0).coerceIn(0, 31)
            if (spurt != null && spurt != target) {
                stop()
                flush()
            }
            val rate = config.bitrate.coerceIn(6_000, 128_000)
            if (rate != bitrate) {
                NativeMedia.opusBitrate(encoder, rate)
                bitrate = rate
            }
            var sent = false
            for (frame in gate.frame(pcm, db, config, voiced)) {
                val current = effective(settings.get())
                if (!running.get() || !current.connected || current.muted || current.deafened ||
                    current.heldTarget != config.heldTarget || current.mode != config.mode) break
                val bytes = NativeMedia.opusEncode(encoder, frame) ?: continue
                if (effective(settings.get()) != current || !running.get()) break
                val seq = next
                next = nextVoiceSequence(seq)
                spurt = target
                sent = (send(target, seq, 0, bytes) == 0) || sent
            }
            if (!gate.open) finish()
            return sent
        }

        private fun finish() {
            val target = spurt ?: return
            val seq = next
            spurt = null
            next = nextVoiceSequence(seq)
            send(target, seq, VOICE_TERMINATOR, EMPTY_PACKET)
            terminator = target to seq
        }

        private fun flush() {
            val (target, seq) = terminator ?: return
            terminator = null
            send(target, seq, VOICE_TERMINATOR, EMPTY_PACKET)
        }

        fun stop() {
            flush()
            finish()
            gate.reset()
        }

        override fun close() {
            stop()
            flush()
            NativeMedia.opusFreeEncoder(encoder)
        }
    }

    private fun playback() {
        val speakers = mutableMapOf<Int, Speaker>()
        val samples = FloatArray(VOICE_SAMPLES)
        val pcm = ShortArray(VOICE_SAMPLES)
        var output: PlaybackDevice? = null
        var wave: WaveRecording? = null
        var lastRecording: File? = null
        var previousEpoch = -1
        var retryAt = 0L
        var publishAt = 0L
        var nextTick = System.nanoTime()
        try {
            while (running.get()) {
                val now = SystemClock.elapsedRealtime()
                val config = effective(settings.get())
                val activeEpoch = epoch.get()
                if (activeEpoch != previousEpoch || !config.connected) {
                    speakers.values.forEach(Speaker::close)
                    speakers.clear()
                    output?.flush()
                    previousEpoch = activeEpoch
                }
                val gone = removed.toList()
                removed.removeAll(gone.toSet())
                val iterator = speakers.iterator()
                while (iterator.hasNext()) {
                    val (id, s) = iterator.next()
                    if (id in gone || id in config.mutedSpeakers || config.deafened || now - s.lastMs > 30_000) {
                        s.close()
                        iterator.remove()
                    }
                }
                val minJitter = if (config.outputAuto) 40 else config.jitterMinMs
                val maxJitter = if (config.outputAuto) 300 else config.jitterMaxMs
                for (i in 0 until 256) {
                    val message = inbox.poll() ?: break
                    val packet = message.voice
                    if (message.epoch != activeEpoch || config.deafened || !config.connected ||
                        packet.session in config.mutedSpeakers || packet.session in gone) continue
                    val s = speakers[packet.session] ?: if (speakers.size < 64 && !packet.terminator) {
                        Speaker().also { speakers[packet.session] = it }
                    } else continue
                    s.lastMs = now
                    s.jitter.push(packet, now, maxJitter)
                }
                val talking = speakers.mapNotNull { (id, s) -> s.jitter.talking(now)?.let { id to it } }.toMap()
                val priority = config.prioritySpeakers.any { it in talking }
                samples.fill(0f)
                for ((id, s) in speakers) {
                    val gain = (config.volumes[id] ?: 1f) * if (priority && id !in config.prioritySpeakers) 0.3f else 1f
                    s.mix(samples, now, minJitter, maxJitter, gain,
                        config.outputAuto || config.outputDenoise, config.outputAuto || config.outputLevel)
                }
                if (now >= publishAt || talking != state.value.speakers) {
                    publishAt = now + 50
                    mutableState.update { it.copy(speakers = talking) }
                }
                mixToShort(samples, pcm, config.outputVolume)
                val file = recordFile
                if (file != lastRecording) {
                    wave?.close()
                    wave = file?.let { runCatching { WaveRecording(it) }.getOrElse { error ->
                        mediaError(error.message ?: "Recording unavailable")
                        null
                    } }
                    lastRecording = file
                }
                wave?.let { recording ->
                    try {
                        recording.write(pcm)
                    } catch (error: IOException) {
                        runCatching { recording.close() }
                        mediaError(error.message ?: "Voice recording failed")
                        wave = null
                    }
                }

                if (silentPlayback || !config.connected || config.deafened) {
                    output?.close()
                    output = null
                } else {
                    if (output == null && now >= retryAt) {
                        output = openPlayback()
                        retryAt = now + 1_000
                    }
                    if (output?.write(pcm) == false) {
                        output.close()
                        output = null
                    }
                }

                nextTick += 20_000_000
                val clock = System.nanoTime()
                if (nextTick < clock - 60_000_000) nextTick = clock
                while (running.get() && nextTick > System.nanoTime()) {
                    LockSupport.parkNanos(nextTick - System.nanoTime())
                }
            }
        } finally {
            wave?.close()
            speakers.values.forEach(Speaker::close)
            output?.close()
        }
    }

    private class Speaker {
        val jitter = VoiceJitter()
        var lastMs = 0L
        private val decoder = NativeMedia.opusDecoder()
        private val pcm = FloatArray(VOICE_SAMPLES)
        private var lastDecoded = 0L
        private val cleaner = NoiseCleaner()
        private var leveler: PlaybackLeveler? = null

        fun mix(out: FloatArray, now: Long, minMs: Int, maxMs: Int, gain: Float, denoise: Boolean, level: Boolean) {
            val frame = jitter.next(now, minMs, maxMs) ?: return
            if (decoder == 0L) return
            if (now - lastDecoded > 250) NativeMedia.opusResetDecoder(decoder)
            lastDecoded = now
            if (!NativeMedia.opusDecode(decoder, frame.opus, frame.fec, pcm) &&
                !NativeMedia.opusDecode(decoder, null, false, pcm)) return
            val probability = cleaner.process(pcm, denoise)
            if (level) {
                val processor = leveler ?: PlaybackLeveler().also { leveler = it }
                processor.process(pcm, probability)
            } else leveler = null
            for (i in out.indices) out[i] += pcm[i] * gain
        }

        fun close() {
            cleaner.close()
            if (decoder != 0L) NativeMedia.opusFreeDecoder(decoder)
        }
    }

    private fun openPlayback(): PlaybackDevice? {
        for (rate in sampleRates) {
            val minimum = AudioTrack.getMinBufferSize(rate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
            if (minimum <= 0) continue
            val track = runCatching {
                AudioTrack.Builder()
                    .setAudioAttributes(attributes)
                    .setAudioFormat(format(rate, AudioFormat.CHANNEL_OUT_MONO))
                    .setTransferMode(AudioTrack.MODE_STREAM)
                    .setBufferSizeInBytes(maxOf(minimum, rate / 50 * 4))
                    .setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
                    .build()
            }.getOrNull() ?: continue
            if (track.state == AudioTrack.STATE_INITIALIZED && runCatching { track.play() }.isSuccess) {
                return PlaybackDevice(track, rate)
            }
            track.release()
        }
        mediaError("Voice playback unavailable")
        return null
    }

    private inner class PlaybackDevice(private val track: AudioTrack, rate: Int) {
        private val converted = ShortArray(rate / 50)

        init {
            if (Build.VERSION.SDK_INT < 31) {
                legacyOutput = track
                track.addOnRoutingChangedListener(playbackRouteChanged, main)
                main.post { publishRoutes() }
            }
        }

        fun write(pcm: ShortArray): Boolean {
            val frame = if (pcm.size == converted.size) pcm else converted.also { resampleOutput(pcm, it) }
            var written = 0
            while (written < frame.size) {
                val n = track.write(frame, written, frame.size - written, AudioTrack.WRITE_BLOCKING)
                if (n <= 0) return false
                written += n
            }
            return true
        }

        fun flush() {
            runCatching {
                track.pause()
                track.flush()
                track.play()
            }
        }

        fun close() {
            if (legacyOutput === track) {
                legacyOutput = null
                track.removeOnRoutingChangedListener(playbackRouteChanged)
                main.post { publishRoutes() }
            }
            runCatching { track.stop() }
            track.release()
        }
    }

    private class WaveRecording(file: File) : AutoCloseable {
        private val out = RandomAccessFile(file, "rw")
        private val buffer = ByteArray(VOICE_SAMPLES * 2)
        private var count = 0
        init {
            out.setLength(0)
            header()
        }

        private fun header() {
            out.seek(0)
            out.writeBytes("RIFF")
            out.writeInt(Integer.reverseBytes(36 + count))
            out.writeBytes("WAVEfmt ")
            out.writeInt(Integer.reverseBytes(16))
            out.writeShort(java.lang.Short.reverseBytes(1).toInt())
            out.writeShort(java.lang.Short.reverseBytes(1).toInt())
            out.writeInt(Integer.reverseBytes(VOICE_RATE))
            out.writeInt(Integer.reverseBytes(VOICE_RATE * 2))
            out.writeShort(java.lang.Short.reverseBytes(2).toInt())
            out.writeShort(java.lang.Short.reverseBytes(16).toInt())
            out.writeBytes("data")
            out.writeInt(Integer.reverseBytes(count))
        }

        fun write(pcm: ShortArray) {
            if (count > Int.MAX_VALUE - buffer.size - 36) throw IOException("Voice recording size limit")
            for (i in pcm.indices) {
                buffer[i * 2] = pcm[i].toByte()
                buffer[i * 2 + 1] = (pcm[i].toInt() shr 8).toByte()
            }
            out.write(buffer)
            count += buffer.size
        }

        override fun close() {
            try { header() } finally { out.close() }
        }
    }

    private data class StampedVoice(val epoch: Int, val voice: IncomingVoice)

    companion object {
        private val EMPTY_PACKET = ByteArray(0)
        private val sampleRates = listOf(VOICE_RATE, 44_100, 32_000, 16_000, 8_000)

        private fun format(rate: Int, channel: Int) = AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(rate)
            .setChannelMask(channel)
            .build()

        private fun isCallOutput(type: Int): Boolean = type in setOf(
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, AudioDeviceInfo.TYPE_BUILTIN_EARPIECE,
            AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
        )

        private fun uiDevice(device: AudioDeviceInfo): MediaDevice {
            val name = when (device.type) {
                AudioDeviceInfo.TYPE_BUILTIN_MIC -> "Built-in microphone"
                AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "Speaker"
                AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "Earpiece"
                AudioDeviceInfo.TYPE_WIRED_HEADSET -> "Wired headset"
                AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> "Wired headphones"
                else -> device.productName.toString()
            }
            return MediaDevice(device.id.toString(), name)
        }
    }
}
