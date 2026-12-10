// Test mode's camera words, the same vocabulary as the .NET clients'
// TestModeCore.Camera.cs (docs/windows.md, "Camera video"), so
// web/integration/native-e2e.mjs drives the camera step on every platform.
// In test mode the camera is the synthetic test pattern (NEO_TEST_CAMERA,
// EngineFactory.cameras): no device, no permission prompt.
//
//   neotest camera phase=idle|starting|live share=<id|-> width=<n> height=<n> fps=<n> quality=<q> error=<why|->
//                                     your camera changed (and the answer to "camera state")
//   neotest camera-refused session=<n> message=<…>   the server refused to send a camera
//
//   camera on|off                     turn your camera on (Settings' device and quality) / off
//   camera state                      neotest camera …
//   camera quality auto|high|mid|low|verylow   "Camera quality" (a live camera follows it)
//   camera view auto|high|mid|low|verylow      "Incoming video quality"
//   camera device <id>|default        the camera to open
//   camera devices                    neotest camera-device id= name= (each), then neotest camera-devices count=<n>
//   camera autoshow on|off            "Show cameras automatically"
//   camera show|hide <name>           with autoshow off: show / hide someone's camera
//   camera focus <name>|off           enlarge a camera / back to the grid
//   camera tile <name> <w> <h> [scale] [hidden]   report a tile's size (as a drawn tile would)
//   cameras                           neotest cameras grid=<sessions|-> wanted=<sessions|-> focus=<n|-> blocker=<why|->
//   camera frames                     neotest camera-frames session=<n> frames=<n> width=<n> height=<n> luma=<0..255>
//                                     mirrored=0|1 (each camera
//                                     that had a picture; session 0 is your preview), then neotest camera-frames total=<n>
//   camera stats                      neotest camera-stats send_fps= send_kbps= step= layers=<WxH,…|-> view=<session:fps:WxH,…|->

import Foundation
import NeoKit
import NeoUI

@MainActor
public final class TestModeCamera {
    static var shared: TestModeCamera?
    private let model: AppModel
    private let frames: CameraFrameStore
    private var subscription: EngineSubscription?

    public init(model: AppModel, frames: CameraFrameStore) {
        self.model = model
        self.frames = frames
        subscription = model.engine.subscribe { [weak self] e in
            switch e {
            case .localCamera(let lc): self?.sayCamera(lc)
            case let .cameraWatchRefused(session, message): TestMode.say("camera-refused", ["session": "\(session)", "message": message])
            default: break
            }
        }
        Self.shared = self
    }

    private func error(_ what: String) { TestMode.say("error", ["what": what]) }

    private func otherUser(_ name: String) -> User? {
        model.state.users.values.first { $0.name == name && $0.session != model.state.session }
    }

    func command(_ word: String, _ arg: String) {
        if word == "cameras" {
            sayCameras()
            return
        }
        let a = arg.split(separator: " ").map(String.init)
        let verb = a.first ?? "state"
        let rest = a.dropFirst().joined(separator: " ")
        switch verb {
        case "on":
            if let why = model.cameraBlocker {
                error("camera: \(why)")
                return
            }
            Task { await model.startCamera() }
        case "off":
            model.stopCamera()
        case "state":
            sayCamera(model.localCamera)
        case "quality", "view":
            guard let q = CameraQuality(rawValue: rest) else {
                error("no camera quality \(rest)")
                return
            }
            if verb == "quality" { model.setCameraQuality(q) } else { model.setCameraViewQuality(q) }
            TestMode.say("camera-\(verb)", ["value": q.rawValue])
        case "device":
            model.setCameraDevice(rest == "default" || rest.isEmpty ? "" : rest)
            let id = model.settings.settings.cameraDeviceId
            TestMode.say("camera-device", ["id": id.isEmpty ? "default" : id])
        case "devices":
            let list = model.engine.cameraDevices()
            for d in list { TestMode.say("camera-device", ["id": d.id, "name": d.name]) }
            TestMode.say("camera-devices", ["count": "\(list.count)"])
        case "autoshow":
            model.setCameraAutoShow(rest != "off")
            TestMode.say("camera-autoshow", ["on": model.settings.settings.cameraAutoShow ? "1" : "0"])
        case "show", "hide":
            guard let u = otherUser(rest) else {
                error("no user named \(rest)")
                return
            }
            model.setCameraShown(u.session, verb == "show")
        case "focus":
            if rest == "off" {
                model.focusCamera(nil)
                return
            }
            guard let u = otherUser(rest) else {
                error("no user named \(rest)")
                return
            }
            model.focusCamera(u.session)
        case "tile":
            guard a.count >= 4, let u = otherUser(a[1]), let w = Double(a[2]), let h = Double(a[3]) else {
                error("usage: camera tile <name> <w> <h> [scale] [hidden]")
                return
            }
            let scale = a.count > 4 ? Double(a[4]) ?? 1 : 1
            model.reportCameraTile(u.session, CameraTile(visible: !a.contains("hidden"), width: w, height: h, scale: scale))
        case "frames":
            let all = frames.allCounters
            for (s, c) in all.sorted(by: { $0.key < $1.key }) {
                TestMode.say("camera-frames", [
                    "session": "\(s)", "frames": "\(c.frames)", "width": "\(c.width)", "height": "\(c.height)", "luma": "\(c.luma)",
                    "mirrored": c.mirrored ? "1" : "0",
                ])
            }
            TestMode.say("camera-frames", ["total": "\(all.values.reduce(0) { $0 + $1.frames })"])
        case "stats":
            sayStats()
        default:
            error("usage: camera on|off|state|quality|view|device|devices|autoshow|show|hide|focus|tile|frames|stats (not \(verb))")
        }
    }

    func sayCamera(_ lc: LocalCameraState) {
        switch lc {
        case let .live(share, w, h, fps, q, _):
            TestMode.say("camera", ["phase": "live", "share": "\(share)", "width": "\(w)", "height": "\(h)", "fps": "\(fps)", "quality": q.rawValue, "error": "-"])
        case .idle(let err):
            TestMode.say("camera", ["phase": "idle", "share": "-", "error": err ?? "-"])
        case .starting:
            TestMode.say("camera", ["phase": "starting", "share": "-", "error": "-"])
        }
    }

    private func sayCameras() {
        model.flushCameraWatch()
        func list(_ s: [SessionID]) -> String { s.isEmpty ? "-" : s.map(String.init).joined(separator: ",") }
        TestMode.say("cameras", [
            "grid": list(model.gridCameras.map(\.session)), "wanted": list(model.wantedCameras.map(\.session)),
            "focus": model.cameraFocus.map(String.init) ?? "-", "blocker": model.cameraBlocker ?? "-",
        ])
    }

    private func sayStats() {
        let st = model.cameraStats
        let o = st?.outgoing
        let layers = o.map { $0.layers.isEmpty ? "-" : $0.layers.map { "\($0.width)x\($0.height)" }.joined(separator: ",") } ?? "-"
        let view =
            st.map { s in
                s.incoming.isEmpty ? "-" : s.incoming.values.sorted { $0.session < $1.session }.map { "\($0.session):\(Int($0.fps.rounded())):\($0.width)x\($0.height)" }.joined(separator: ",")
            } ?? "-"
        TestMode.say("camera-stats", [
            "send_fps": String(format: "%.1f", o?.fps ?? 0), "send_kbps": "\((o?.bitrate ?? 0) / 1000)", "step": o.map { "\($0.step)/\($0.steps)" } ?? "-",
            "layers": layers, "view": view,
        ])
    }
}
