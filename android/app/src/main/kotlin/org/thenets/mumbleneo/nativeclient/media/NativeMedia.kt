package org.thenets.mumbleneo.nativeclient.media

import java.nio.ByteBuffer

internal data class NativeVideoPacket(val flags: Int, val temporal: Int, val data: ByteArray)

internal object NativeMedia {
    init { System.loadLibrary("neomedia") }

    external fun opusEncoder(bitrate: Int): Long
    external fun opusBitrate(encoder: Long, bitrate: Int)
    external fun opusEncode(encoder: Long, samples: FloatArray): ByteArray?
    external fun opusFreeEncoder(encoder: Long)
    external fun opusDecoder(): Long
    external fun opusDecode(decoder: Long, packet: ByteArray?, fec: Boolean, samples: FloatArray): Boolean
    external fun opusResetDecoder(decoder: Long)
    external fun opusFreeDecoder(decoder: Long)

    external fun denoiser(): Long
    external fun denoise(handle: Long, samples: FloatArray): Float
    external fun freeDenoiser(handle: Long)

    external fun vp9Encoder(width: Int, height: Int, fps: Int, bitrate: Int, temporal: Int): Long
    external fun vp9Reconfigure(encoder: Long, fps: Int, bitrate: Int): Boolean
    external fun vp9Encode(
        encoder: Long, i420: ByteArray, width: Int, height: Int, ptsUs: Long, keyframe: Boolean,
    ): NativeVideoPacket?
    external fun vp9FreeEncoder(encoder: Long)
    external fun vp9Decoder(): Long
    external fun vp9Decode(decoder: Long, data: ByteArray, width: Int, height: Int, pixels: IntArray): Int
    external fun vp9FreeDecoder(decoder: Long)
    external fun cameraI420(
        y: ByteBuffer, yRow: Int, yPixel: Int,
        u: ByteBuffer, uRow: Int, uPixel: Int,
        v: ByteBuffer, vRow: Int, vPixel: Int,
        x: Int, top: Int, width: Int, height: Int, rotation: Int, out: ByteArray,
    ): Boolean
    external fun preview(
        i420: ByteArray, width: Int, height: Int, outputWidth: Int, outputHeight: Int, pixels: IntArray,
    )
}
