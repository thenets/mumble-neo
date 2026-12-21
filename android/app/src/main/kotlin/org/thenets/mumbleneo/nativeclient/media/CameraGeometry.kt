package org.thenets.mumbleneo.nativeclient.media

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import libneo.v1.Libneo.CameraQuality

internal fun captureRotation(sensor: Int, displayDegrees: Int, front: Boolean): Int =
    (sensor + if (front) displayDegrees else -displayDegrees).mod(360)

internal fun swapsCameraSides(rotation: Int) = rotation.mod(180) != 0

internal fun chooseCameraSize(sizes: List<Pair<Int, Int>>, width: Int, height: Int): Pair<Int, Int>? {
    val usable = sizes.filter { (w, h) -> w in 2..4096 && h in 2..4096 && w % 2 == 0 && h % 2 == 0 }
    val landscape = usable.filter { (w, h) -> w >= h }
    val candidates = landscape.ifEmpty { usable }
    val aspect = width.toDouble() / height
    val wide = candidates.filter { (w, h) -> abs(w.toDouble() / h - aspect) < 0.07 }
    return wide.ifEmpty { candidates }.minByOrNull { (w, h) ->
        val area = w * h
        val target = width * height
        // A smaller camera mode costs less power than overshooting.
        abs(area - target) * if (area > target) 2L else 1L
    }
}

internal fun previewSize(width: Int, height: Int): Pair<Int, Int> {
    val long = max(width, height)
    val maxDimension = min(480, long)
    return max(1, width * maxDimension / long) to max(1, height * maxDimension / long)
}

internal data class CameraCaptureFormat(val width: Int, val height: Int, val fps: Int)

internal fun cameraCaptureFormat(quality: CameraQuality) = when (quality) {
    CameraQuality.CAMERA_QUALITY_MID -> CameraCaptureFormat(960, 540, 30)
    CameraQuality.CAMERA_QUALITY_LOW -> CameraCaptureFormat(640, 360, 30)
    CameraQuality.CAMERA_QUALITY_VERY_LOW -> CameraCaptureFormat(640, 360, 15)
    else -> CameraCaptureFormat(1280, 720, 30)
}

/** The moving I420 test pattern shared with the native Apple client. */
internal class SyntheticCameraPattern(val width: Int, val height: Int) {
    private val lumaSize = width * height
    private val chromaSize = ((width + 1) / 2) * ((height + 1) / 2)
    private val columns = IntArray(width) { it * 128 / width }
    private val pixels = ByteArray(lumaSize + 2 * chromaSize)

    init {
        val hue = 7u * 2_654_435_761u
        pixels.fill((64u + (hue shr 8) % 128u).toByte(), lumaSize, lumaSize + chromaSize)
        pixels.fill((64u + (hue shr 16) % 128u).toByte(), lumaSize + chromaSize)
    }

    /** Reuses the previous frame's allocation. The encoder runs before the next call. */
    fun draw(tick: Long): ByteArray {
        val shift = (tick * 3 % 256).toInt()
        val bar = (tick * 4 % width).toInt()
        val barEnd = min(width, bar + max(2, width / 24))
        for (row in 0 until height) {
            val start = row * width
            val shade = row * 128 / height + shift
            for (column in columns.indices) pixels[start + column] = (40 + ((columns[column] + shade) and 127)).toByte()
            pixels.fill(235.toByte(), start + bar, start + barEnd)
        }
        return pixels
    }
}
