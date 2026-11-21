// Camera video in the app model: the native port of web/src/state/camera.ts
// (its stores and bindCamera), as the .NET clients' AppModel.Camera.cs.
// Your camera's state and stats come from the engine; the grid's own state
// lives here: which camera tiles are on screen and how big (reported by each
// tile), which cameras you chose to show when they do not show by
// themselves, the enlarged one, and whether the window has been hidden for a
// while.
//
// The wanted set (CameraSelectors.wanted) is worked out whenever any of that
// or the roster changes, and goes to the engine (setCameraWatch) debounced
// by 250 ms and only when it changed; after every sync it is sent again even
// if it looks the same (session ids are new). Settings a live camera follows:
// cameraQuality and cameraDeviceId.

import Foundation
import Observation

extension AppModel {
    /// What this client can do with cameras.
    public var cameraSupport: CameraSupport { engine.cameraSupport }

    /// Your camera as the voice dock shows it (live only when the server agrees).
    public var ownCamera: OwnCamera { CameraSelectors.own(localCamera, selfUser) }

    /// Why you cannot turn your camera on right now, or nil when you can.
    public var cameraBlocker: String? { CameraSelectors.blocker(state, cameraSupport) }

    /// The cameras the grid shows, by name (your own preview is the grid's, from localCamera).
    public var gridCameras: [User] {
        CameraSelectors.gridCameras(state, autoShow: settings.settings.cameraAutoShow, shown: cameraShown)
    }

    /// The cameras the engine should receive now.
    public var wantedCameras: [CameraWant] {
        CameraSelectors.wanted(state, CameraWantedInputs(
            autoShow: settings.settings.cameraAutoShow, shown: cameraShown, tiles: cameraTiles,
            viewQuality: settings.settings.cameraViewQuality, hidden: camerasPaused, decode: cameraSupport.decode))
    }

    // MARK: - actions

    /// Turn your camera on with the device and quality from settings; a failure is an error toast.
    @discardableResult
    public func startCamera() async -> CommandResult {
        let s = settings.settings
        let r = await engine.startCamera(CameraStartRequest(device: s.cameraDeviceId, quality: s.cameraQuality))
        if case .failure(let e) = r, e.code != .disconnected { toast("Could not turn your camera on: \(e.message)", .error) }
        return r
    }

    public func stopCamera() { engine.stopCamera() }

    /// The camera button: on, or off (also cancelling a start).
    public func toggleCamera() {
        if localCamera.isIdle { Task { await startCamera() } } else { stopCamera() }
    }

    /// "Camera quality" (the most you send); a live camera follows it.
    public func setCameraQuality(_ q: CameraQuality) { settings.update { $0.cameraQuality = q } }
    /// "Incoming video quality".
    public func setCameraViewQuality(_ q: CameraQuality) { settings.update { $0.cameraViewQuality = q } }
    /// The camera to open ("" = the default); a live camera switches to it.
    public func setCameraDevice(_ id: String) { settings.update { $0.cameraDeviceId = id } }
    /// "Show cameras automatically".
    public func setCameraAutoShow(_ on: Bool) { settings.update { $0.cameraAutoShow = on } }

    /// Show a camera in the grid (with automatic showing off), or hide it again.
    public func setCameraShown(_ session: SessionID, _ on: Bool) {
        if cameraShown.contains(session) == on { return }
        if on { cameraShown.insert(session) } else { cameraShown.remove(session) }
        scheduleCameraWatch()
    }

    /// Enlarge one camera (nil: back to the grid).
    public func focusCamera(_ session: SessionID?) { cameraFocus = session }

    /// A tile reports where it is (visible, size); nil when it goes away.
    public func reportCameraTile(_ session: SessionID, _ tile: CameraTile?) {
        if cameraTiles[session] == tile { return }
        cameraTiles[session] = tile
        scheduleCameraWatch()
    }

    /// Send the wanted set now if it changed (the debounce timer's job; tests and test mode call it).
    public func flushCameraWatch() {
        watchTimer?.cancel()
        watchTimer = nil
        let want = wantedCameras
        if let sent = sentWants, sent == want { return }
        sentWants = want
        engine.setCameraWatch(want)
    }

    func scheduleCameraWatch() {
        if watchTimer != nil { return }
        watchTimer = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(Int(CameraSelectors.watchDebounceMs)))
            guard let self, !Task.isCancelled else { return }
            self.watchTimer = nil
            self.flushCameraWatch()
        }
    }

    func windowHiddenChanged() {
        hiddenTimer?.cancel()
        hiddenTimer = nil
        if windowHidden {
            hiddenTimer = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(Int(CameraSelectors.hiddenStopMs)))
                guard let self, !Task.isCancelled else { return }
                self.hiddenTimer = nil
                self.setCamerasPaused(true)
            }
        } else {
            setCamerasPaused(false)
        }
    }

    func setCamerasPaused(_ on: Bool) {
        if camerasPaused == on { return }
        camerasPaused = on
        scheduleCameraWatch()
    }

    // MARK: - engine and settings

    /// The camera part of handle: after the event was applied to the state.
    func handleCameraEvent(_ e: EngineEvent) {
        switch e {
        case .localCamera(let lc):
            // A camera that ends with an error while live (a start's own failure is shown by its caller).
            if case .idle(let err?) = lc, case .live = localCamera { toast("Your camera turned off: \(err)", .error) }
            localCamera = lc
        case .cameraStats(let st):
            cameraStats = st
        case .status(let s):
            if case .idle = s { resetCameras() }
            scheduleCameraWatch()
        case .server(let ev):
            // After a sync the engine has nothing subscribed: send the set again even if it looks the same.
            if case .sync = ev { sentWants = nil }
            switch ev {
            case .sync, .userState, .userRemoved, .config, .permission:
                pruneCameras()
                scheduleCameraWatch()
            default: break
            }
        default:
            break
        }
    }

    /// A camera that ends is no longer enlarged or chosen.
    func pruneCameras() {
        if let f = cameraFocus, !CameraSelectors.channelCameras(state).contains(where: { $0.session == f }) { cameraFocus = nil }
        let gone = cameraShown.filter { state.users[$0]?.camera == nil }
        if !gone.isEmpty { cameraShown.subtract(gone) }
    }

    /// Back on the join screen: nothing shown.
    func resetCameras() {
        cameraStats = nil
        cameraShown = []
        cameraFocus = nil
        cameraTiles = [:]
        sentWants = nil
    }

    /// Follow the camera settings: the wanted set depends on some, a live camera follows others.
    func watchCameraSettings(_ old: Settings) {
        withObservationTracking {
            let s = settings.settings
            _ = (s.cameraAutoShow, s.cameraViewQuality, s.cameraQuality, s.cameraDeviceId)
        } onChange: { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                let now = self.settings.settings
                self.cameraSettingsChanged(old, now)
                self.watchCameraSettings(now)
            }
        }
    }

    func cameraSettingsChanged(_ old: Settings, _ now: Settings) {
        if old.cameraAutoShow != now.cameraAutoShow || old.cameraViewQuality != now.cameraViewQuality { scheduleCameraWatch() }
        if localCamera.isIdle { return }
        if old.cameraQuality != now.cameraQuality {
            let q = now.cameraQuality
            Task { [weak self] in
                guard let self, case .failure(let e) = await self.engine.setCameraQuality(q) else { return }
                self.toast("Could not change the camera quality: \(e.message)", .error)
            }
        }
        if old.cameraDeviceId != now.cameraDeviceId {
            let d = now.cameraDeviceId
            Task { [weak self] in
                guard let self, case .failure(let e) = await self.engine.setCameraDevice(d) else { return }
                self.toast("Could not switch cameras: \(e.message)", .error)
            }
        }
    }
}
