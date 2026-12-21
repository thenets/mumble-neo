package org.thenets.mumbleneo.nativeclient.media

import libneo.v1.Libneo.CameraQuality
import org.junit.Assert.*
import org.junit.Test

class CameraGeometryTest {
    @Test fun sensorDirectionDependsOnLensFacing() {
        assertEquals(90, captureRotation(90, 0, true))
        assertEquals(180, captureRotation(90, 90, true))
        assertEquals(0, captureRotation(90, 90, false))
        assertEquals(270, captureRotation(180, 270, false))
        assertTrue(swapsCameraSides(270))
        assertFalse(swapsCameraSides(180))
    }

    @Test fun prefersAnExactWideCameraModeAndCapsPreview() {
        val modes = listOf(1920 to 1080, 1280 to 720, 640 to 480, 640 to 360)
        assertEquals(1280 to 720, chooseCameraSize(modes, 1280, 720))
        assertEquals(640 to 360, chooseCameraSize(modes, 640, 360))
        assertNull(chooseCameraSize(listOf(1 to 240), 640, 360))
        assertEquals(270 to 480, previewSize(720, 1280))
        assertEquals(320 to 240, previewSize(320, 240))
    }

    @Test fun syntheticCameraUsesTheFullPresetAndAnAnimatedI420Pattern() {
        val auto = cameraCaptureFormat(CameraQuality.CAMERA_QUALITY_AUTO)
        assertEquals(CameraCaptureFormat(1280, 720, 30), auto)
        assertEquals(CameraCaptureFormat(640, 360, 15), cameraCaptureFormat(CameraQuality.CAMERA_QUALITY_VERY_LOW))
        val source = SyntheticCameraPattern(auto.width, auto.height)
        val first = source.draw(0)
        assertEquals(1280 * 720 * 3 / 2, first.size)
        assertEquals(235, first[0].toInt() and 255)
        assertTrue((first[auto.width / 2].toInt() and 255) in 40..167)
        assertSame(first, source.draw(24))
        assertEquals(235, first[96].toInt() and 255)
        assertTrue((first[0].toInt() and 255) in 40..167)
    }
}
