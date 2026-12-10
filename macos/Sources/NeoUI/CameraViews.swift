// Camera video on screen (web/src/components/Camera.tsx): the frame store
// the engine's pictures go to, the camera grid above the chat (your
// preview first, mirrored, then your channel's cameras; a click enlarges
// one), the camera button's menu items, and the camera badge beside names.
// The layout and the badge's logic are NeoKit's CameraGrid (tested on the
// host); this file only draws them.

import Accelerate
import CoreGraphics
import NeoKit
import SwiftUI
import Synchronization

/// The engine's camera sink as the views use it: the newest picture of each
/// camera, already converted to a CGImage on the camera's own thread, so the
/// main thread only swaps images; older pictures are dropped as soon as a
/// newer one arrives. Per-camera counters for test mode.
/// A camera picture ready to draw.
public struct CameraPicture: Equatable, @unchecked Sendable {
    public var image: CGImage
    public var width: Int
    public var height: Int
    public var mirrored: Bool
    public static func == (a: CameraPicture, b: CameraPicture) -> Bool { a.image === b.image }
}

/// What arrived for one camera.
public struct CameraFrameCounters: Equatable, Sendable {
    public var frames = 0
    public var width = 0
    public var height = 0
    public var mirrored = false
    /// The newest picture's mean luma, sampled (0 black ... 255 white).
    public var luma = 0
}

@MainActor
@Observable
public final class CameraFrameStore {
    /// The newest picture per session (CameraFrames.selfSession: your preview).
    public private(set) var pictures: [SessionID: CameraPicture] = [:]
    /// What the engine is given (Engine.setCameraSink).
    @ObservationIgnored public let sink = CameraFrameSinkRelay()

    public init() {
        sink.onPictures = { [weak self] all in
            for (s, p) in all { self?.pictures[s] = p }
        }
        sink.onEnded = { [weak self] s in self?.pictures[s] = nil }
    }

    /// Every camera that ever had a picture, with its counters.
    public var allCounters: [SessionID: CameraFrameCounters] { sink.allCounters }
}

/// The sink itself: converts on the camera's thread, hands the newest
/// pictures to the main thread in batches.
public final class CameraFrameSinkRelay: CameraFrameSink, @unchecked Sendable {
    /// Pictures not yet taken by the main thread (only the newest is kept).
    private let pending = Mutex<[SessionID: CameraPicture]>([:])
    private let counters = Mutex<[SessionID: CameraFrameCounters]>([:])
    @MainActor var onPictures: (@MainActor ([SessionID: CameraPicture]) -> Void)?
    @MainActor var onEnded: (@MainActor (SessionID) -> Void)?

    public var allCounters: [SessionID: CameraFrameCounters] { counters.withLock { $0 } }

    /// The mean of every 8th luma sample of every 8th row: cheap enough per frame.
    static func sampledLuma(_ f: VideoFrame) -> Int {
        var sum = 0, n = 0
        var r = 0
        while r < f.height {
            let row = f.y + r * f.strideY
            var c = 0
            while c < f.width {
                sum += Int(row[c])
                n += 1
                c += 8
            }
            r += 8
        }
        return n == 0 ? 0 : sum / n
    }

    public func cameraFrame(_ session: SessionID, _ frame: VideoFrame) {
        counters.withLock { c in
            var x = c[session] ?? CameraFrameCounters()
            x.frames += 1
            x.width = frame.width
            x.height = frame.height
            x.mirrored = frame.mirrored
            x.luma = Self.sampledLuma(frame)
            c[session] = x
        }
        guard let image = CameraImage.make(frame) else { return }
        let p = CameraPicture(image: image, width: frame.width, height: frame.height, mirrored: frame.mirrored)
        let first = pending.withLock { q -> Bool in
            let was = q.isEmpty
            q[session] = p
            return was
        }
        guard first else { return }
        Task { @MainActor [weak self] in
            guard let self else { return }
            let all = self.pending.withLock { q -> [SessionID: CameraPicture] in
                let out = q
                q = [:]
                return out
            }
            self.onPictures?(all)
        }
    }

    public func cameraEnded(_ session: SessionID) {
        pending.withLock { q in _ = q.removeValue(forKey: session) }
        Task { @MainActor [weak self] in self?.onEnded?(session) }
    }
}

/// I420 to a CGImage (BT.601 video range), with vImage.
enum CameraImage {
    nonisolated(unsafe) static var info: vImage_YpCbCrToARGB = {
        var info = vImage_YpCbCrToARGB()
        var range = vImage_YpCbCrPixelRange(Yp_bias: 16, CbCr_bias: 128, YpRangeMax: 235, CbCrRangeMax: 240, YpMax: 255, YpMin: 0, CbCrMax: 255, CbCrMin: 0)
        var bt601 = vImage_YpCbCrToARGBMatrix(Yp: 1, Cr_R: 1.402, Cr_G: -0.714136, Cb_G: -0.344136, Cb_B: 1.772)
        _ = vImageConvert_YpCbCrToARGB_GenerateConversion(&bt601, &range, &info, kvImage420Yp8_Cb8_Cr8, kvImageARGB8888, vImage_Flags(kvImageNoFlags))
        return info
    }()

    static func make(_ f: VideoFrame) -> CGImage? {
        let w = f.width, h = f.height
        let rowBytes = w * 4
        guard let data = CFDataCreateMutable(nil, rowBytes * h) else { return nil }
        CFDataSetLength(data, rowBytes * h)
        let out = CFDataGetMutableBytePtr(data)!
        var y = vImage_Buffer(data: f.y, height: vImagePixelCount(h), width: vImagePixelCount(w), rowBytes: f.strideY)
        var u = vImage_Buffer(data: f.u, height: vImagePixelCount(f.chromaHeight), width: vImagePixelCount((w + 1) / 2), rowBytes: f.strideUV)
        var v = vImage_Buffer(data: f.v, height: vImagePixelCount(f.chromaHeight), width: vImagePixelCount((w + 1) / 2), rowBytes: f.strideUV)
        var dst = vImage_Buffer(data: out, height: vImagePixelCount(h), width: vImagePixelCount(w), rowBytes: rowBytes)
        var map: [UInt8] = [0, 1, 2, 3]
        var conv = info
        let rc = vImageConvert_420Yp8_Cb8_Cr8ToARGB8888(&y, &u, &v, &dst, &conv, &map, 255, vImage_Flags(kvImageNoFlags))
        guard rc == kvImageNoError, let provider = CGDataProvider(data: data) else { return nil }
        return CGImage(
            width: w, height: h, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: rowBytes, space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipFirst.rawValue), provider: provider, decode: nil, shouldInterpolate: true,
            intent: .defaultIntent)
    }
}

/// The camera grid above the chat: nothing when no tile is shown.
public struct CameraGridView: View {
    @Environment(AppModel.self) private var model
    @Environment(CameraFrameStore.self) private var frames: CameraFrameStore?
    @Environment(\.displayScale) private var scale

    public init() {}

    public var body: some View {
        let tiles = CameraGrid.tiles(model)
        GeometryReader { geo in
            let focus = CameraGrid.focusIndex(tiles, model.cameraFocus)
            let rects = CameraGrid.layout(count: tiles.count, width: geo.size.width, height: geo.size.height, focus: focus)
            ZStack(alignment: .topLeading) {
                ForEach(Array(zip(tiles, rects)), id: \.0.id) { tile, r in
                    CameraTileView(tile: tile, picture: frames?.pictures[tile.frameSession], focused: focus.map { tiles[$0].id == tile.id } ?? false)
                        .frame(width: r.width, height: r.height)
                        .offset(x: r.x, y: r.y)
                        .onTapGesture {
                            guard !tile.isSelf else { return }
                            model.focusCamera(model.cameraFocus == tile.session ? nil : tile.session)
                        }
                        .onAppear { report(tile, r) }
                        .onChange(of: r) { _, r in report(tile, r) }
                        .onDisappear { if !tile.isSelf { model.reportCameraTile(tile.session, nil) } }
                }
            }
        }
        .padding(8)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Cameras")
        .accessibilityIdentifier("camera-grid")
    }

    func report(_ tile: CameraGridTile, _ r: CameraTileRect) {
        guard !tile.isSelf else { return }
        model.reportCameraTile(tile.session, CameraTile(visible: r.width > 0, width: r.width, height: r.height, scale: scale))
    }
}

public struct CameraTileView: View {
    let tile: CameraGridTile
    let picture: CameraPicture?
    let focused: Bool

    public init(tile: CameraGridTile, picture: CameraPicture?, focused: Bool) {
        self.tile = tile
        self.picture = picture
        self.focused = focused
    }

    public var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 10).fill(Color.black.opacity(0.88))
            if let p = picture {
                Image(decorative: p.image, scale: 1)
                    .resizable()
                    .interpolation(.medium)
                    .aspectRatio(CGFloat(p.width) / CGFloat(max(1, p.height)), contentMode: .fit)
                    .scaleEffect(x: p.mirrored ? -1 : 1, y: 1)
            } else {
                VStack(spacing: 6) {
                    if tile.isSelf && !tile.live { ProgressView().controlSize(.small).tint(.white) }
                    Image(systemName: "video.fill").font(.title2).foregroundStyle(.white.opacity(0.5))
                }
            }
            VStack {
                Spacer()
                HStack(spacing: 4) {
                    Text(tile.isSelf ? "\(tile.name) (you)" : tile.name)
                        .font(.caption.weight(.semibold))
                        .lineLimit(1)
                    if tile.isSelf && !tile.live { Text("starting…").font(.caption2) }
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(.black.opacity(0.55), in: Capsule())
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(6)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(focused ? Neo.accent : Color.white.opacity(0.08), lineWidth: focused ? 2 : 1))
        .contentShape(Rectangle())
        .help(tile.isSelf ? "Your camera (mirrored for you; others see it the right way round)" : (focused ? "Back to the camera grid" : "Enlarge \(tile.name)’s camera"))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(tile.isSelf ? "Your camera" : "\(tile.name)’s camera")
    }
}

/// The chat column with the camera grid above it while there are tiles.
public struct ChatWithCameras: View {
    @Environment(AppModel.self) private var model

    public init() {}

    public var body: some View {
        let hasTiles = !CameraGrid.tiles(model).isEmpty
        GeometryReader { geo in
            VStack(spacing: 0) {
                if hasTiles {
                    CameraGridView()
                        .frame(height: max(160, geo.size.height * (model.cameraFocus != nil ? 0.62 : 0.45)))
                    Divider()
                }
                ChatView()
            }
        }
    }
}

/// The camera button's menu: device and quality (Settings > Video has the rest).
public struct CameraMenuItems: View {
    @Environment(AppModel.self) private var model

    public init() {}

    public var body: some View {
        let s = model.settings.settings
        let devices = model.engine.cameraDevices()
        Section("Camera") {
            Picker("Camera", selection: Binding(get: { s.cameraDeviceId }, set: { model.setCameraDevice($0) })) {
                Text(CameraDefaults.defaultLabel).tag("")
                ForEach(devices) { Text($0.name).tag($0.id) }
            }
            .pickerStyle(.inline)
        }
        Section("Camera quality") {
            Picker("Camera quality", selection: Binding(get: { s.cameraQuality }, set: { model.setCameraQuality($0) })) {
                ForEach(CameraQuality.allCases, id: \.self) { q in Text("\(q.label) — \(q.sendDescription)").tag(q) }
            }
            .pickerStyle(.inline)
        }
    }
}

/// The camera button in the voice dock (and its menu).
public struct CameraButton: View {
    @Environment(AppModel.self) private var model

    public init() {}

    public var body: some View {
        let own = model.ownCamera
        let blocker = model.cameraBlocker
        let on = own != .idle
        Menu {
            CameraMenuItems()
        } label: {
            Label(on ? "Turn Camera Off" : "Turn Camera On", systemImage: on ? "video.fill" : "video.slash")
        } primaryAction: {
            model.toggleCamera()
        }
        .menuStyle(.button)
        .tint(on ? Neo.accent : nil)
        .fixedSize()
        .disabled(blocker != nil && !on)
        .help(on ? "Turn your camera off" : (blocker ?? "Turn your camera on"))
        .accessibilityIdentifier("camera-button")
    }
}

/// The camera mark beside a name (CameraGrid.badge): a button when it does something.
public struct CameraBadgeView: View {
    let user: User
    @Environment(AppModel.self) private var model: AppModel?

    public init(user: User) { self.user = user }

    public var body: some View {
        if let model, let badge = CameraGrid.badge(model, user) {
            if badge.action == .none {
                StateGlyph(symbol: "video.fill", color: Neo.accent, help: badge.tooltip)
                    .accessibilityLabel(badge.label)
            } else {
                Button {
                    CameraGrid.act(model, user.session, badge.action)
                } label: {
                    Image(systemName: badge.pressed ? "video.circle.fill" : "video.fill")
                        .font(.caption)
                        .foregroundStyle(Neo.accent)
                }
                .buttonStyle(.plain)
                .help(badge.tooltip)
                .accessibilityLabel(badge.label)
            }
        }
    }
}

/// Settings > Video.
struct VideoPane: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let s = model.settings.settings
        let devices = model.engine.cameraDevices()
        Section {
            Picker("Camera", selection: Binding(get: { s.cameraDeviceId }, set: { model.setCameraDevice($0) })) {
                Text(CameraDefaults.defaultLabel).tag("")
                ForEach(devices) { Text($0.name).tag($0.id) }
                if !s.cameraDeviceId.isEmpty && !devices.contains(where: { $0.id == s.cameraDeviceId }) {
                    Text("Saved camera (not connected)").tag(s.cameraDeviceId)
                }
            }
            Picker("Camera quality", selection: Binding(get: { s.cameraQuality }, set: { model.setCameraQuality($0) })) {
                ForEach(CameraQuality.allCases, id: \.self) { Text($0.label).tag($0) }
            }
            Text(s.cameraQuality.sendDescription).font(.caption).foregroundStyle(.secondary)
        } header: {
            Text("Your camera")
        } footer: {
            Text(model.cameraSupport.encode ? "The most your camera sends; it steps down by itself when your connection needs it." : (model.cameraSupport.reason ?? ""))
                .foregroundStyle(.secondary)
        }
        Section {
            Picker("Incoming video quality", selection: Binding(get: { s.cameraViewQuality }, set: { model.setCameraViewQuality($0) })) {
                ForEach(CameraQuality.allCases, id: \.self) { Text($0.label).tag($0) }
            }
            Text(s.cameraViewQuality.viewDescription).font(.caption).foregroundStyle(.secondary)
            Toggle("Show cameras automatically", isOn: Binding(get: { s.cameraAutoShow }, set: { model.setCameraAutoShow($0) }))
        } header: {
            Text("Other people's cameras")
        } footer: {
            #if os(iOS)
            Text("With automatic showing off, tap the camera mark beside a name to show that camera.").foregroundStyle(.secondary)
            #else
            Text("With automatic showing off, click the camera mark beside a name to show that camera.").foregroundStyle(.secondary)
            #endif
        }
    }
}
