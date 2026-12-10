import CoreGraphics
import Testing

@testable import NeoVideo

/// The iPhone's rotation policy: the shape chosen at open is kept.
@Suite("Camera rotation")
struct CameraRotationTests {
    @Test func snapsToRightAngles() {
        #expect(CameraRotation.rightAngle(0) == 0)
        #expect(CameraRotation.rightAngle(88) == 90)
        #expect(CameraRotation.rightAngle(180) == 180)
        #expect(CameraRotation.rightAngle(271) == 270)
        #expect(CameraRotation.rightAngle(360) == 0)
        #expect(CameraRotation.rightAngle(-90) == 270)
        #expect(CameraRotation.rightAngle(.nan) == 0)
    }

    @Test func quarterTurnsSwapTheSides() {
        #expect(!CameraRotation.swapsSides(0))
        #expect(CameraRotation.swapsSides(90))
        #expect(!CameraRotation.swapsSides(180))
        #expect(CameraRotation.swapsSides(270))
    }

    @Test func onlyTurnsThatKeepTheShapeAreFollowed() {
        #expect(CameraRotation.sameShape(90, 270))
        #expect(CameraRotation.sameShape(0, 180))
        #expect(!CameraRotation.sameShape(90, 0))
        #expect(!CameraRotation.sameShape(180, 270))
    }

    @Test func thePermissionHintNamesThePlatformsSettings() {
        #if os(iOS)
        #expect(AVCameraDevices.settingsPath == "Settings > Privacy & Security > Camera")
        #else
        #expect(AVCameraDevices.settingsPath == "System Settings > Privacy & Security > Camera")
        #endif
    }
}
