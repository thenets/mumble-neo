package org.thenets.mumbleneo.nativeclient

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

class NativeCallbacksTest {
    @Test
    fun stopClearsOrderedControlWorkAfterAnInflightDelivery() {
        val release = CountDownLatch(1)
        val started = LinkedBlockingQueue<Thread>()
        val delivered = LinkedBlockingQueue<Int>()
        val callbacks = NativeCallbacks(Identity.temporary(), object : NativeCore.Listener {
            override fun onEvent(kind: Int, data: ByteArray) {
                delivered.add(kind)
                if (kind == 1) {
                    started.add(Thread.currentThread())
                    release.await(2, TimeUnit.SECONDS)
                }
            }
        })
        try {
            callbacks.event(1, byteArrayOf())
            val worker = checkNotNull(started.poll(2, TimeUnit.SECONDS))
            callbacks.event(2, byteArrayOf())
            callbacks.stop()
            callbacks.event(3, byteArrayOf())
            release.countDown()
            worker.join(2_000)
            assertFalse(worker.isAlive)
            assertEquals(listOf(1), delivered.toList())
        } finally {
            release.countDown()
            callbacks.stop()
        }
    }

    @Test
    fun overflowingCameraQueueResumesAtTheNextKeyframeWithAReset() {
        val release = CountDownLatch(1)
        val started = CountDownLatch(1)
        val initialFrames = CountDownLatch(33)
        val received = LinkedBlockingQueue<NativeCore.CameraFrame>()
        val callbacks = NativeCallbacks(Identity.temporary(), object : NativeCore.Listener {
            override fun onEvent(kind: Int, data: ByteArray) {}
            override fun onCameraFrame(frame: NativeCore.CameraFrame) {
                if (frame.timestampUs == 0L) {
                    started.countDown()
                    release.await(2, TimeUnit.SECONDS)
                }
                if (frame.timestampUs in 0..32) initialFrames.countDown()
                else received.add(frame)
            }
        })

        fun send(i: Long, keyframe: Boolean = false) =
            callbacks.camera(3, 8, 0, keyframe, 0, false, 64, 48, i, 0, byteArrayOf(1))

        try {
            send(0, true)
            assertTrue(started.await(2, TimeUnit.SECONDS))
            for (i in 1L..33L) send(i)
            release.countDown()
            assertTrue(initialFrames.await(2, TimeUnit.SECONDS))
            send(34)
            send(35, true)
            val reset = checkNotNull(received.poll(2, TimeUnit.SECONDS))
            val keyframe = checkNotNull(received.poll(2, TimeUnit.SECONDS))
            assertEquals(35L, reset.timestampUs)
            assertTrue(reset.reset)
            assertEquals(35L, keyframe.timestampUs)
            assertTrue(keyframe.keyframe)
        } finally {
            release.countDown()
            callbacks.stop()
        }
    }
}
