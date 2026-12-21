package org.thenets.mumbleneo.nativeclient

import android.content.Context
import android.os.Build
import android.util.Log
import com.google.protobuf.ByteString
import libneo.v1.Libneo.ClientConfig
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/** Owns one libneo handle. Run connection changes on the session worker. */
class NativeCore(
    context: Context,
    identity: Identity,
    listener: Listener,
    cameraEnabled: Boolean = true,
) : AutoCloseable {
    interface Listener {
        fun onEvent(kind: Int, data: ByteArray)
        fun onVoice(session: Int, seq: Int, flags: Int, opus: ByteArray) {}
        fun onVoice(session: Int, seq: Int, flags: Int, context: Int, opus: ByteArray) {
            onVoice(session, seq, flags, opus)
        }
        fun onCameraFrame(frame: CameraFrame) {}
    }

    data class CameraFrame(
        val session: Int,
        val shareId: Int,
        val layer: Int,
        val keyframe: Boolean,
        val temporal: Int,
        val reset: Boolean,
        val width: Int,
        val height: Int,
        val timestampUs: Long,
        val presentMonoNs: Long,
        val data: ByteArray,
    )

    data class CameraLayerOrder(
        val width: Int,
        val height: Int,
        val bitrate: Int,
        val encode: Boolean,
        val keyframe: Boolean,
        val paused: Boolean,
    )

    data class CameraOrder(
        val token: Long,
        val shareId: Int,
        val configGen: Int,
        val fps: Int,
        val temporalLayers: Int,
        val layers: List<CameraLayerOrder>,
    )

    private val callbacks = NativeCallbacks(identity, listener)
    private val handle: AtomicLong

    init {
        val app = context.applicationContext
        val config = ClientConfig.newBuilder()
            .setClientName("Mumble Neo for Android")
            .setClientVersion(app.packageManager.getPackageInfo(app.packageName, 0).versionName.orEmpty())
            .setOs("Android ${Build.VERSION.RELEASE}")
            .setIdentitySpki(ByteString.copyFrom(identity.spki))
            .setCamera(cameraEnabled)
            .build()
        val opened = try {
            NativeJni.open(app, config.toByteArray(), callbacks)
        } catch (failure: Throwable) {
            callbacks.stop()
            throw failure
        }
        if (opened <= 0) {
            callbacks.stop()
            error("Could not create the native client ($opened)")
        }
        handle = AtomicLong(opened)
    }

    fun connect(options: ByteArray): Int = NativeJni.connect(handle.get(), options)
    fun disconnect(): Int = NativeJni.disconnect(handle.get())
    fun retryNow(): Int = NativeJni.retryNow(handle.get())
    fun send(msg: ByteArray): Long = NativeJni.send(handle.get(), msg)
    fun blobGet(hash: ByteArray): Long = NativeJni.blobGet(handle.get(), hash)
    fun blobPut(options: ByteArray, data: ByteArray): Long = NativeJni.blobPut(handle.get(), options, data)
    fun blobCancel(transfer: Long): Int = NativeJni.blobCancel(handle.get(), transfer)
    fun sendVoice(target: Int, seq: Int, flags: Int, opus: ByteArray): Int =
        NativeJni.sendVoice(handle.get(), target, seq, flags, opus)

    fun cameraStart(options: ByteArray): Int = NativeJni.cameraStart(handle.get(), options)
    fun cameraReplace(options: ByteArray): Int = NativeJni.cameraReplace(handle.get(), options)
    fun cameraSetQuality(quality: Int): Int = NativeJni.cameraSetQuality(handle.get(), quality)
    fun cameraStop(): Int = NativeJni.cameraStop(handle.get())
    fun cameraWatch(options: ByteArray): Int = NativeJni.cameraWatch(handle.get(), options)
    fun cameraDecoderReset(session: Int): Int = NativeJni.cameraDecoderReset(handle.get(), session)
    fun cameraFrame(captureMonoNs: Long): CameraOrder? =
        NativeJni.cameraFrame(handle.get(), captureMonoNs)?.let { values ->
            CameraOrder(
                token = values[0],
                shareId = values[1].toInt(),
                configGen = values[2].toInt(),
                fps = values[3].toInt(),
                temporalLayers = values[4].toInt(),
                layers = (5 until values.size step 6).map { base ->
                    CameraLayerOrder(
                        width = values[base].toInt(),
                        height = values[base + 1].toInt(),
                        bitrate = values[base + 2].toInt(),
                        encode = values[base + 3] != 0L,
                        keyframe = values[base + 4] != 0L,
                        paused = values[base + 5] != 0L,
                    )
                },
            )
        }

    fun cameraSubmit(token: Long, layer: Int, flags: Int, temporal: Int, data: ByteArray): Int =
        NativeJni.cameraSubmit(handle.get(), token, layer, flags, temporal, data)

    fun version(): String = NativeJni.version()

    /** Stop new deliveries immediately and release the JNI reference after libneo drains. */
    override fun close() {
        val opened = handle.getAndSet(0)
        if (opened == 0L) return
        callbacks.stop()
        closer.execute { NativeJni.free(opened) }
    }

    private companion object {
        val closer = Executors.newSingleThreadExecutor { Thread(it, "Neo core teardown").apply { isDaemon = true } }
    }
}

/** Called by JNI. Native callback threads only copy and hand off their result. */
internal class NativeCallbacks(
    private val identity: Identity,
    private val listener: NativeCore.Listener,
) {
    private val closed = AtomicBoolean()
    private val control = dispatcher("Neo control")
    private val voice = dispatcher("Neo voice", 128)
    private val camera = dispatcher("Neo camera", 32)
    private val droppedCameras = ConcurrentHashMap<Int, Int>()

    fun event(kind: Int, data: ByteArray) {
        dispatch(control) { listener.onEvent(kind, data) }
    }

    fun voice(session: Int, seq: Int, flags: Int, context: Int, data: ByteArray) {
        dispatch(voice) { listener.onVoice(session, seq, flags, context, data) }
    }

    fun camera(
        session: Int,
        share: Int,
        layer: Int,
        keyframe: Boolean,
        temporal: Int,
        reset: Boolean,
        width: Int,
        height: Int,
        timestampUs: Long,
        presentMonoNs: Long,
        data: ByteArray,
    ) {
        // Libneo calls this serially for each sender. After a dropped frame,
        // wait for a decoder reset or a keyframe before resuming that sender.
        val lost = droppedCameras[session] == share
        if (lost && !keyframe && !reset) return
        val frame = NativeCore.CameraFrame(
            session, share, layer, keyframe, temporal, reset,
            width, height, timestampUs, presentMonoNs, data,
        )
        val accepted = dispatch(camera) {
            if (lost && !reset) {
                listener.onCameraFrame(frame.copy(reset = true, keyframe = false, data = byteArrayOf()))
            }
            listener.onCameraFrame(frame)
        }
        if (accepted) {
            droppedCameras.remove(session)
        } else if (!closed.get()) {
            // Limit entries even when senders leave without another frame.
            if (droppedCameras.size >= 25) droppedCameras.clear()
            droppedCameras[session] = share
        }
    }

    fun sign(message: ByteArray): ByteArray? {
        if (closed.get()) return null
        return try {
            identity.sign(message)
        } catch (failure: Exception) {
            Log.e("NativeCore", "Identity key could not sign", failure)
            null
        }
    }

    fun stop() {
        closed.set(true)
        listOf(control, voice, camera).forEach {
            it.shutdown()
            it.queue.clear()
        }
        droppedCameras.clear()
    }

    private fun dispatch(executor: ThreadPoolExecutor, run: () -> Unit): Boolean {
        if (closed.get()) return false
        return try {
            executor.execute { if (!closed.get()) run() }
            true
        } catch (_: RejectedExecutionException) {
            false
        }
    }

    private fun dispatcher(name: String, capacity: Int? = null) = ThreadPoolExecutor(
        1, 1, 0, TimeUnit.MILLISECONDS,
        if (capacity == null) LinkedBlockingQueue() else ArrayBlockingQueue(capacity),
    ) { Thread(it, name).apply { isDaemon = true } }
}

/** Names and callback signatures are also used by Rust. */
private object NativeJni {
    init {
        System.loadLibrary("neo_android")
    }

    external fun open(context: Context, config: ByteArray, callbacks: NativeCallbacks): Long
    external fun free(handle: Long): Int
    external fun version(): String
    external fun connect(handle: Long, options: ByteArray): Int
    external fun disconnect(handle: Long): Int
    external fun retryNow(handle: Long): Int
    external fun send(handle: Long, msg: ByteArray): Long
    external fun blobGet(handle: Long, hash: ByteArray): Long
    external fun blobPut(handle: Long, options: ByteArray, data: ByteArray): Long
    external fun blobCancel(handle: Long, transfer: Long): Int
    external fun sendVoice(handle: Long, target: Int, seq: Int, flags: Int, opus: ByteArray): Int
    external fun cameraStart(handle: Long, options: ByteArray): Int
    external fun cameraReplace(handle: Long, options: ByteArray): Int
    external fun cameraSetQuality(handle: Long, quality: Int): Int
    external fun cameraStop(handle: Long): Int
    external fun cameraWatch(handle: Long, options: ByteArray): Int
    external fun cameraDecoderReset(handle: Long, session: Int): Int
    external fun cameraFrame(handle: Long, captureMonoNs: Long): LongArray?
    external fun cameraSubmit(handle: Long, token: Long, layer: Int, flags: Int, temporal: Int, data: ByteArray): Int
}
