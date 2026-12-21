package org.thenets.mumbleneo.nativeclient.media

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.ImageFormat
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.hardware.camera2.params.OutputConfiguration
import android.hardware.camera2.params.SessionConfiguration
import android.media.Image
import android.media.ImageReader
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.util.Range
import android.view.Surface
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import libneo.v1.Libneo
import org.thenets.mumbleneo.BuildConfig
import org.thenets.mumbleneo.nativeclient.NativeCore

class CameraMedia(
    context: Context,
    private val core: () -> NativeCore?,
    private val onFailure: (String) -> Unit = {},
) : AutoCloseable {
    private val app = context.applicationContext
    private val manager = app.getSystemService(CameraManager::class.java)
    private val cameraThread = HandlerThread("Neo camera capture and encode").apply { start() }
    private val capture = Handler(cameraThread.looper)
    private val cameraExecutor = Executor { task -> capture.post(task) }
    private val presenter = Handler(Looper.getMainLooper())
    private val decoders = Executors.newFixedThreadPool(2) { task ->
        Thread(task, "Neo camera decoder").apply { isDaemon = true }
    }
    private val closed = AtomicBoolean()
    private val mutableState = MutableStateFlow(CameraStatus())
    private val mutableFrames = MutableStateFlow<Map<Int, Bitmap>>(emptyMap())
    val state = mutableState.asStateFlow()
    val frames = mutableFrames.asStateFlow()
    private val viewers = ConcurrentHashMap<Int, Viewer>()
    @Volatile private var visible = true
    @Volatile private var wants: List<Libneo.CameraWant> = emptyList()
    private val hidden = Runnable {
        if (!visible && !closed.get()) {
            sendWatches(emptyList())
            clearViewers()
        }
    }

    // Camera session and encoders are owned by the capture handler.
    private var device: CameraDevice? = null
    private var session: CameraCaptureSession? = null
    private var reader: ImageReader? = null
    private var deviceId = ""
    private var declared = false
    private var requested = false
    private var synthetic = false
    private var attempt = 0
    private var quality = Libneo.CameraQuality.CAMERA_QUALITY_AUTO
    private var displayDegrees = 0
    private var sensorDegrees = 90
    private var front = true
    private var angle = 90
    private var rawWidth = 0
    private var rawHeight = 0
    private var fps = 30
    private var sample = ByteArray(0)
    private var previewAt = 0L
    private var encodeStartNs = 0L
    private var encoders = arrayOfNulls<Encoder>(2)
    private var shareId = 0
    private var encodeConfig = 0

    init { refreshDevices() }

    fun refreshDevices() {
        action {
            if (synthetic) {
                mutableState.update {
                    it.copy(devices = listOf(MediaDevice(SYNTHETIC_DEVICE, "Test pattern")),
                        frontDeviceId = SYNTHETIC_DEVICE, backDeviceId = null)
                }
                return@action
            }
            val cameras = availableCameras()
            val frontId = cameras.firstOrNull { it.facing == CameraCharacteristics.LENS_FACING_FRONT }?.id
            val backId = cameras.firstOrNull { it.facing == CameraCharacteristics.LENS_FACING_BACK }?.id
            mutableState.update { previous ->
                previous.copy(devices = cameras.map { MediaDevice(it.id, it.name) },
                    frontDeviceId = frontId, backDeviceId = backId)
            }
        }
    }

    fun start(
        deviceId: String = "",
        quality: Libneo.CameraQuality = Libneo.CameraQuality.CAMERA_QUALITY_AUTO,
        rotation: Int = Surface.ROTATION_0,
    ) = action { open(deviceId, quality, rotation) }

    fun stop() = action { stopCapture() }

    fun setQuality(quality: Libneo.CameraQuality) = action {
        if (this.quality != quality) {
            this.quality = quality
            if (declared) core()?.cameraSetQuality(quality.number)
        }
    }

    /** Preserve the orientation at camera start, as on iPhone. */
    fun setRotation(rotation: Int) = action {
        displayDegrees = degrees(rotation)
        if (deviceId == SYNTHETIC_DEVICE) return@action
        val rotated = captureRotation(sensorDegrees, displayDegrees, front)
        if (swapsCameraSides(rotated) == swapsCameraSides(angle)) angle = rotated
    }

    fun setVisible(isVisible: Boolean) {
        if (closed.get() || visible == isVisible) return
        visible = isVisible
        capture.removeCallbacks(hidden)
        if (isVisible) {
            restoreWatches()
        } else {
            stop()
            capture.postDelayed(hidden, 10_000)
        }
    }

    fun setSynthetic(enabled: Boolean) {
        if (BuildConfig.DEBUG) action {
            synthetic = enabled
            refreshDevices()
        }
    }

    fun watch(wants: List<Libneo.CameraWant>) {
        if (closed.get()) return
        val desired = wants.distinctBy { it.session }.take(25)
        if (desired == this.wants) return
        this.wants = desired
        if (visible) restoreWatches()
    }

    fun restoreWatches() = action {
        if (visible) {
            val desired = wants
            sendWatches(desired)
            val wanted = desired.map { it.session }.toSet()
            viewers.keys.filterNot { it in wanted }.forEach(::removeViewer)
        }
    }

    /** Drop viewers for the old transport session; local capture keeps its device through reconnect. */
    fun resetSession() {
        clearViewers()
    }

    fun receiveEvent(event: Libneo.CameraEvent) {
        if (closed.get()) return
        when (event.eventCase) {
            Libneo.CameraEvent.EventCase.STARTED -> action {
                if (requested && declared) {
                    mutableState.update { it.copy(starting = false, active = true, error = "") }
                }
            }
            Libneo.CameraEvent.EventCase.STOPPED -> action {
                val stopped = event.stopped
                // A local stop already released its device. Its reply can race with opening the next camera.
                if (stopped.reason != Libneo.CameraStopReason.CAMERA_STOP_REASON_LOCAL) {
                    stopCapture(notifyCore = false)
                    val message = stopped.message.ifBlank {
                        when (stopped.reason) {
                            Libneo.CameraStopReason.CAMERA_STOP_REASON_REFUSED -> "Camera refused (${stopped.code})"
                            Libneo.CameraStopReason.CAMERA_STOP_REASON_PERMISSION -> "Camera permission is required"
                            Libneo.CameraStopReason.CAMERA_STOP_REASON_INVALID_GOPS -> "Camera stream was stopped"
                            Libneo.CameraStopReason.CAMERA_STOP_REASON_SERVER_ENDED -> "Camera was stopped by the server"
                            else -> ""
                        }
                    }
                    if (message.isNotEmpty()) report(message)
                }
            }
            Libneo.CameraEvent.EventCase.VIEWER -> {
                val viewer = event.viewer
                if (viewer.ended || viewer.unsupported.isNotEmpty()) {
                    removeViewer(viewer.session)
                } else {
                    val previous = viewers.compute(viewer.session) { _, old ->
                        if (old?.share == viewer.shareId) old else Viewer(viewer.session, viewer.shareId, old)
                    }
                    previous?.activate()
                }
            }
            Libneo.CameraEvent.EventCase.WATCH_REFUSED -> removeViewer(event.watchRefused.session)
            else -> Unit
        }
    }

    fun receive(frame: NativeCore.CameraFrame) {
        if (closed.get() || frame.session == 0 || wants.none { it.session == frame.session }) return
        // Control and media callbacks have separate dispatch queues. Keep the
        // first keyframe briefly if it arrived ahead of the viewer event.
        val viewer = viewers[frame.session] ?: if (frame.keyframe && viewers.size < 25) {
            viewers.computeIfAbsent(frame.session) { Viewer(frame.session, frame.shareId) }
        } else return
        if (viewer.share == frame.shareId) viewer.offer(frame)
    }

    override fun close() {
        if (!closed.compareAndSet(false, true)) return
        capture.removeCallbacks(hidden)
        clearViewers()
        decoders.shutdown()
        capture.post {
            stopCapture()
            cameraThread.quitSafely()
        }
    }

    private fun action(block: () -> Unit) {
        if (!closed.get()) capture.post {
            if (!closed.get()) try {
                block()
            } catch (error: Exception) {
                stopCapture()
                report(error.message ?: "Camera unavailable")
            } catch (error: LinkageError) {
                stopCapture()
                report(error.message ?: "Camera codec unavailable")
            }
        }
    }

    private fun sendWatches(list: List<Libneo.CameraWant>) {
        core()?.cameraWatch(Libneo.CameraWatchSet.newBuilder().addAllWants(list).build().toByteArray())
    }

    private fun availableCameras(): List<DeviceChoice> = manager.cameraIdList.mapNotNull { id ->
        runCatching {
            val characteristics = manager.getCameraCharacteristics(id)
            val facing = characteristics.get(CameraCharacteristics.LENS_FACING)
            val label = when (facing) {
                CameraCharacteristics.LENS_FACING_FRONT -> "Front camera"
                CameraCharacteristics.LENS_FACING_BACK -> "Back camera"
                else -> "External camera"
            }
            DeviceChoice(id, label, facing)
        }.getOrNull()
    }.sortedBy {
        when (it.facing) {
            CameraCharacteristics.LENS_FACING_FRONT -> 0
            CameraCharacteristics.LENS_FACING_BACK -> 1
            else -> 2
        }
    }.let { list ->
        list.map { device ->
            if (list.count { it.name == device.name } == 1) device
            else device.copy(name = "${device.name} (${device.id})")
        }
    }

    @SuppressLint("MissingPermission")
    private fun open(chosen: String, preset: Libneo.CameraQuality, rotation: Int) {
        if (!visible) return
        if (core() == null) {
            report("Connect before starting the camera")
            return
        }
        val replacing = declared
        releaseDevice()
        requested = true
        quality = preset
        displayDegrees = degrees(rotation)
        val currentAttempt = attempt
        val (targetWidth, targetHeight, targetRate) = cameraCaptureFormat(preset)
        if (synthetic) {
            deviceId = SYNTHETIC_DEVICE
            // The synthetic source has no sensor. The iOS fixture delivers
            // precisely the requested landscape size at every display angle.
            angle = 0
            rawWidth = targetWidth
            rawHeight = targetHeight
            fps = targetRate
            mutableState.update { it.copy(deviceId = deviceId, starting = true, active = replacing, error = "") }
            declare(replacing)
            if (declared) startSynthetic(currentAttempt)
            return
        }
        if (app.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            fail("Camera permission is required")
            return
        }
        val cameras = availableCameras()
        val selected = cameras.firstOrNull { it.id == chosen } ?: cameras.firstOrNull()
        if (selected == null) {
            fail("No camera is available")
            return
        }
        deviceId = selected.id
        val info = manager.getCameraCharacteristics(deviceId)
        front = selected.facing == CameraCharacteristics.LENS_FACING_FRONT
        sensorDegrees = info.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 0
        angle = captureRotation(sensorDegrees, displayDegrees, front)
        val streams = info.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
        val modes = streams?.getOutputSizes(ImageFormat.YUV_420_888).orEmpty().map { it.width to it.height }
        val dimensions = chooseCameraSize(modes, targetWidth, targetHeight)
        if (dimensions == null) {
            fail("This camera cannot capture video")
            return
        }
        rawWidth = dimensions.first
        rawHeight = dimensions.second
        val ranges = info.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES).orEmpty()
        val rate = ranges.filter { it.contains(targetRate) }.minWithOrNull(compareBy<Range<Int>> {
            it.upper - targetRate
        }.thenBy { it.upper - it.lower }) ?: ranges.minByOrNull { kotlin.math.abs(it.upper - targetRate) }
        val minFrame = streams?.getOutputMinFrameDuration(ImageFormat.YUV_420_888,
            android.util.Size(rawWidth, rawHeight)) ?: 0L
        val modeRate = if (minFrame > 0) (1_000_000_000.0 / minFrame).toInt().coerceAtLeast(1) else targetRate
        fps = minOf(targetRate, modeRate, rate?.upper ?: targetRate).coerceAtLeast(1)
        mutableState.update { it.copy(deviceId = deviceId, starting = true, active = replacing, error = "") }
        manager.openCamera(deviceId, cameraExecutor, object : CameraDevice.StateCallback() {
            override fun onOpened(camera: CameraDevice) {
                if (attempt != currentAttempt || closed.get()) {
                    camera.close()
                    return
                }
                device = camera
                guarded(currentAttempt) { configure(camera, currentAttempt, rate, replacing) }
            }

            override fun onDisconnected(camera: CameraDevice) {
                camera.close()
                if (attempt == currentAttempt && !closed.get()) fail("Camera disconnected")
            }

            override fun onError(camera: CameraDevice, error: Int) {
                camera.close()
                if (attempt == currentAttempt && !closed.get()) fail("Camera interrupted")
            }
        })
    }

    private fun configure(camera: CameraDevice, currentAttempt: Int, rate: Range<Int>?, replacing: Boolean) {
        val imageReader = ImageReader.newInstance(rawWidth, rawHeight, ImageFormat.YUV_420_888, 3)
        reader = imageReader
        imageReader.setOnImageAvailableListener({ source ->
            if (attempt == currentAttempt && !closed.get()) guarded(currentAttempt) {
                source.acquireLatestImage()?.use { image -> encodeImage(image) }
            }
        }, capture)
        val callback = object : CameraCaptureSession.StateCallback() {
            override fun onConfigured(configured: CameraCaptureSession) {
                if (attempt != currentAttempt || closed.get()) {
                    configured.close()
                    return
                }
                session = configured
                guarded(currentAttempt) {
                    val request = camera.createCaptureRequest(CameraDevice.TEMPLATE_RECORD)
                    request.addTarget(imageReader.surface)
                    if (rate != null) request.set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, rate)
                    configured.setRepeatingRequest(request.build(), null, capture)
                    declare(replacing)
                }
            }

            override fun onConfigureFailed(configured: CameraCaptureSession) {
                configured.close()
                if (attempt == currentAttempt && !closed.get()) fail("Camera setup failed")
            }
        }
        camera.createCaptureSession(SessionConfiguration(SessionConfiguration.SESSION_REGULAR,
            listOf(OutputConfiguration(imageReader.surface)), cameraExecutor, callback))
    }

    private fun declare(replacing: Boolean) {
        val width = if (swapsCameraSides(angle)) rawHeight else rawWidth
        val height = if (swapsCameraSides(angle)) rawWidth else rawHeight
        val options = Libneo.CameraStartOptions.newBuilder().setCaptureWidth(width).setCaptureHeight(height)
            .setCaptureFps(fps).setQuality(quality).setTemporalLayers(3).build().toByteArray()
        val backend = core()
        val result = if (replacing) backend?.cameraReplace(options) else backend?.cameraStart(options)
        if (result == 0) {
            declared = true
        } else {
            fail("Could not start camera${result?.let { " ($it)" }.orEmpty()}")
        }
    }

    private fun startSynthetic(currentAttempt: Int) {
        val pattern = SyntheticCameraPattern(rawWidth, rawHeight)
        val rate = fps
        val startAt = SystemClock.uptimeMillis()
        capture.post(object : Runnable {
            private var tick = 0L

            override fun run() {
                if (attempt != currentAttempt || closed.get() || !declared) return
                guarded(currentAttempt) {
                    process(pattern.draw(tick), pattern.width, pattern.height, System.nanoTime())
                }
                if (attempt != currentAttempt || closed.get() || !declared) return
                // Use the capture clock, so time spent in VP9 encoding does
                // not get counted again as a delay between frames.
                val elapsed = SystemClock.uptimeMillis() - startAt
                tick = maxOf(tick + 1, elapsed * rate / 1_000)
                capture.postAtTime(this, startAt + (tick * 1_000 + rate - 1) / rate)
            }
        })
    }

    private fun encodeImage(image: Image) {
        if (!declared) return
        val crop = image.cropRect
        val srcWidth = crop.width()
        val srcHeight = crop.height()
        val width = if (swapsCameraSides(angle)) srcHeight else srcWidth
        val height = if (swapsCameraSides(angle)) srcWidth else srcHeight
        resizeSample(width, height)
        val y = image.planes[0]
        val u = image.planes[1]
        val v = image.planes[2]
        if (!NativeMedia.cameraI420(y.buffer.slice(), y.rowStride, y.pixelStride,
                u.buffer.slice(), u.rowStride, u.pixelStride, v.buffer.slice(), v.rowStride, v.pixelStride,
                crop.left, crop.top, srcWidth, srcHeight, angle, sample)) return
        process(sample, width, height, System.nanoTime())
    }

    private fun resizeSample(width: Int, height: Int) {
        val required = width * height + 2 * ((width + 1) / 2) * ((height + 1) / 2)
        if (sample.size != required) sample = ByteArray(required)
    }

    private fun process(i420: ByteArray, width: Int, height: Int, ns: Long) {
        if (!visible) return
        if (ns >= previewAt) {
            val (w, h) = previewSize(width, height)
            val pixels = IntArray(w * h)
            NativeMedia.preview(i420, width, height, w, h, pixels)
            present(0, Bitmap.createBitmap(pixels, w, h, Bitmap.Config.ARGB_8888))
            previewAt = ns + 66_000_000
        }
        val backend = core() ?: return
        val order = backend.cameraFrame(ns) ?: return
        if (order.token <= 0 || order.fps <= 0) return
        if (order.shareId != shareId) {
            releaseEncoders()
            shareId = order.shareId
        }
        if (encodeStartNs == 0L) encodeStartNs = ns
        val changed = encodeConfig != order.configGen
        val pts = (ns - encodeStartNs) / 1_000
        for ((index, layer) in order.layers.withIndex()) {
            if (index >= encoders.size) break
            val temporal = order.temporalLayers.coerceIn(1, 3)
            var encoder = encoders[index]
            if (encoder != null && (encoder.width != layer.width || encoder.height != layer.height ||
                    encoder.temporal != temporal)) {
                encoder.close()
                encoders[index] = null
                encoder = null
            }
            if (changed && encoder != null && !layer.paused &&
                !NativeMedia.vp9Reconfigure(encoder.native, order.fps, layer.bitrate)) {
                encoder.close()
                encoders[index] = null
                encoder = null
            }
            if (!layer.encode || layer.paused) continue
            if (encoder == null) {
                val native = NativeMedia.vp9Encoder(layer.width, layer.height, order.fps, layer.bitrate, temporal)
                if (native != 0L) {
                    encoder = Encoder(layer.width, layer.height, temporal, native)
                    encoders[index] = encoder
                }
            }
            val packet = encoder?.let { NativeMedia.vp9Encode(it.native, i420, width, height, pts, layer.keyframe) }
            if (packet == null) {
                encoder?.close()
                encoders[index] = null
                backend.cameraSubmit(order.token, index, CAMERA_FAILED, 0, EMPTY_PACKET)
            } else {
                backend.cameraSubmit(order.token, index, packet.flags, packet.temporal, packet.data)
            }
        }
        encodeConfig = order.configGen
    }

    private fun guarded(currentAttempt: Int, block: () -> Unit) {
        if (currentAttempt == attempt && !closed.get()) try {
            block()
        } catch (error: Exception) {
            fail(error.message ?: "Camera interrupted")
        } catch (error: LinkageError) {
            fail(error.message ?: "Camera codec unavailable")
        }
    }

    private fun fail(message: String) {
        stopCapture()
        report(message)
    }

    private fun report(message: String) {
        mutableState.update { it.copy(error = message) }
        presenter.post { if (!closed.get()) onFailure(message) }
    }

    private fun stopCapture(notifyCore: Boolean = true) {
        requested = false
        if (notifyCore && declared) core()?.cameraStop()
        declared = false
        releaseDevice()
        mutableState.update { it.copy(deviceId = "", starting = false, active = false, error = "") }
    }

    private fun releaseDevice() {
        attempt++
        session?.close()
        session = null
        device?.close()
        device = null
        reader?.close()
        reader = null
        previewAt = 0
        sample = ByteArray(0)
        present(0, null)
        releaseEncoders()
    }

    private fun releaseEncoders() {
        encoders.forEach { it?.close() }
        encoders.fill(null)
        shareId = 0
        encodeConfig = 0
        encodeStartNs = 0
    }

    private fun removeViewer(id: Int) {
        viewers.remove(id)?.stop()
        present(id, null)
    }

    private fun clearViewers() {
        viewers.keys.toList().forEach(::removeViewer)
    }

    private fun present(id: Int, bitmap: Bitmap?) {
        mutableFrames.update { if (bitmap == null) it - id else it + (id to bitmap) }
    }

    private inner class Viewer(val id: Int, val share: Int, prior: Viewer? = null) {
        private val packets = ArrayDeque<NativeCore.CameraFrame>()
        private val pictures = ArrayDeque<Picture>()
        private val showFrame = Runnable { show() }
        private var live = false
        private var scheduled = false
        private var stopped = false
        private var bytes = 0
        private var generation = 0
        // Owned by the decoder worker while this viewer has a drain scheduled.
        private var codec = 0L
        private var width = 0
        private var height = 0
        private var pixels = IntArray(0)
        private var waitForKeyframe = true
        private var resetRequested = false

        init {
            prior?.stop()
            if (prior != null) present(id, null)
        }

        @Synchronized fun activate() {
            live = true
            if (packets.isNotEmpty()) schedule()
        }

        @Synchronized fun offer(frame: NativeCore.CameraFrame) {
            if (stopped) return
            if (frame.reset || packets.size >= 16 || bytes + frame.data.size > 4 * 1024 * 1024) {
                packets.clear()
                bytes = 0
                clearPictures()
                packets.addLast(frame.copy(reset = true, data = EMPTY_PACKET))
                if (!frame.keyframe || frame.reset) {
                    if (live) schedule()
                    return
                }
            }
            packets.addLast(frame)
            bytes += frame.data.size
            if (live) schedule()
        }

        @Synchronized fun stop() {
            stopped = true
            packets.clear()
            bytes = 0
            clearPictures()
            schedule()
        }

        private fun schedule() {
            if (scheduled) return
            scheduled = true
            try {
                decoders.execute(::drain)
            } catch (_: RejectedExecutionException) {
                scheduled = false
            }
        }

        private fun drain() {
            while (true) {
                val job = synchronized(this) {
                    if (stopped) releaseCodec()
                    val frame = packets.removeFirstOrNull()
                    if (frame == null) {
                        scheduled = false
                        return
                    }
                    bytes -= frame.data.size
                    frame to generation
                }
                val (frame, request) = job
                try {
                    decode(frame, request)
                } catch (error: Exception) {
                    decodeFailure()
                } catch (error: LinkageError) {
                    report(error.message ?: "Camera decoder unavailable")
                    stop()
                }
            }
        }

        private fun decode(frame: NativeCore.CameraFrame, request: Int) {
            if (frame.reset) {
                releaseCodec()
                return
            }
            if (frame.width !in 1..4096 || frame.height !in 1..4096) {
                decodeFailure()
                return
            }
            if (frame.width != width || frame.height != height) releaseCodec()
            if (waitForKeyframe && !frame.keyframe) {
                askKeyframe()
                return
            }
            if (codec == 0L) {
                codec = NativeMedia.vp9Decoder()
                if (codec == 0L) {
                    decodeFailure()
                    return
                }
                width = frame.width
                height = frame.height
                pixels = IntArray(width * height)
            }
            val result = NativeMedia.vp9Decode(codec, frame.data, width, height, pixels)
            if (result < 0) {
                decodeFailure()
                return
            }
            waitForKeyframe = false
            resetRequested = false
            if (result == 0) return
            val bitmap = Bitmap.createBitmap(pixels, width, height, Bitmap.Config.ARGB_8888)
            val delta = ((frame.presentMonoNs - System.nanoTime()) / 1_000_000).coerceIn(0, 1_000)
            synchronized(this) {
                if (stopped || request != generation) return
                if (pictures.size >= 4) pictures.removeAt(1)
                pictures.addLast(Picture(bitmap, SystemClock.uptimeMillis() + delta))
                schedulePicture()
            }
        }

        private fun decodeFailure() {
            releaseCodec()
            synchronized(this) { clearPictures() }
            if (viewers[id] === this) present(id, null)
            askKeyframe()
        }

        private fun askKeyframe() {
            if (resetRequested || closed.get() || viewers[id] !== this) return
            resetRequested = true
            core()?.cameraDecoderReset(id)
        }

        private fun releaseCodec() {
            if (codec != 0L) NativeMedia.vp9FreeDecoder(codec)
            codec = 0
            waitForKeyframe = true
            width = 0
            height = 0
            pixels = IntArray(0)
        }

        private fun clearPictures() {
            generation++
            pictures.clear()
            presenter.removeCallbacks(showFrame)
        }

        private fun schedulePicture() {
            val next = pictures.firstOrNull() ?: return
            presenter.removeCallbacks(showFrame)
            presenter.postAtTime(showFrame, next.deadline)
        }

        @Synchronized private fun show() {
            if (closed.get() || stopped || viewers[id] !== this) return
            val now = SystemClock.uptimeMillis()
            var bitmap: Bitmap? = null
            while (pictures.firstOrNull()?.deadline?.let { it <= now } == true) {
                bitmap = pictures.removeFirst().bitmap
            }
            if (visible && bitmap != null) present(id, bitmap)
            schedulePicture()
        }
    }

    private data class Encoder(val width: Int, val height: Int, val temporal: Int, val native: Long) {
        fun close() = NativeMedia.vp9FreeEncoder(native)
    }

    private data class Picture(val bitmap: Bitmap, val deadline: Long)
    private data class DeviceChoice(val id: String, val name: String, val facing: Int?)

    private companion object {
        const val CAMERA_FAILED = 4
        const val SYNTHETIC_DEVICE = "synthetic"
        val EMPTY_PACKET = ByteArray(0)
        fun degrees(rotation: Int) = when (rotation) {
            Surface.ROTATION_90 -> 90
            Surface.ROTATION_180 -> 180
            Surface.ROTATION_270 -> 270
            else -> 0
        }
    }
}
