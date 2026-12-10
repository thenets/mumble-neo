// The cameras, full screen, pushed over the channel list (a row on the home
// screen leads here while someone in your channel has a camera on; the video
// button in its toolbar always does). The grid is NeoUI's CameraGridView: your
// preview first, then your channel's cameras; tap one to enlarge it. An
// enlarged camera takes the screen with the others in a strip beside it
// (under it in portrait), because the desktop's "one big, the rest in a row
// under it" leaves the others too small to see on a phone. Your own camera
// is the toolbar's button (tap: on or off; hold: which camera, front or
// back, and the quality). The voice dock stays at the bottom.

import NeoKit
import NeoUI
import SwiftUI

struct CamerasScreen: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let tiles = CameraGrid.tiles(model)
        let focus = CameraGrid.focusIndex(tiles, model.cameraFocus)
        Group {
            if tiles.isEmpty {
                NoCamerasView()
            } else if let focus {
                FocusedCameras(tiles: tiles, focus: focus)
            } else {
                CameraGridView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .animation(.snappy(duration: 0.2), value: model.cameraFocus)
        .navigationTitle("Cameras")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) { CameraButton() }
        }
        .voiceDock()
    }
}

/// Nobody's camera is on (yours included).
struct NoCamerasView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let blocker = model.cameraBlocker
        ContentUnavailableView {
            Label("No Cameras On", systemImage: "video.slash")
        } description: {
            Text(blocker ?? "Nobody in your channel has a camera on.")
        } actions: {
            if blocker == nil {
                Button("Turn Your Camera On") { model.toggleCamera() }
                    .buttonStyle(.borderedProminent)
                    .buttonBorderShape(.capsule)
                    .controlSize(.large)
            }
        }
    }
}

/// One camera enlarged; the others in a strip to tap through.
struct FocusedCameras: View {
    let tiles: [CameraGridTile]
    let focus: Int
    @Environment(AppModel.self) private var model
    @Environment(CameraFrameStore.self) private var frames: CameraFrameStore?
    @Environment(\.displayScale) private var scale

    var body: some View {
        let big = tiles[focus]
        let others = CameraStrip.others(tiles, focus: focus)
        GeometryReader { geo in
            let wide = geo.size.width > geo.size.height
            let strip = CameraStrip.tileSize(wide: wide, available: wide ? geo.size.height : geo.size.width)
            let layout = wide ? AnyLayout(HStackLayout(spacing: 8)) : AnyLayout(VStackLayout(spacing: 8))
            layout {
                GeometryReader { inner in
                    tile(big, focused: true, size: inner.size)
                }
                if !others.isEmpty {
                    ScrollView(wide ? .vertical : .horizontal, showsIndicators: false) {
                        let stack = wide ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
                        stack {
                            ForEach(others) { t in
                                tile(t, focused: false, size: strip)
                                    .frame(width: strip.width, height: strip.height)
                            }
                        }
                    }
                    .frame(width: wide ? strip.width : nil, height: wide ? nil : strip.height)
                }
            }
            .padding(8)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Cameras")
        .accessibilityIdentifier("camera-grid")
    }

    func tile(_ t: CameraGridTile, focused: Bool, size: CGSize) -> some View {
        CameraTileView(tile: t, picture: frames?.pictures[t.frameSession], focused: focused)
            .onTapGesture {
                guard !t.isSelf else { return }
                model.focusCamera(focused ? nil : t.session)
            }
            .accessibilityAddTraits(t.isSelf ? [] : .isButton)
            .accessibilityHint(t.isSelf ? "" : focused ? "Back to all cameras" : "Enlarges this camera")
            .onAppear { report(t, size) }
            .onChange(of: size) { _, s in report(t, s) }
            .onDisappear { if !t.isSelf { model.reportCameraTile(t.session, nil) } }
    }

    /// The tile's size goes to the model, which picks the layer to receive.
    func report(_ t: CameraGridTile, _ size: CGSize) {
        guard !t.isSelf else { return }
        model.reportCameraTile(t.session, CameraTile(visible: size.width > 0, width: size.width, height: size.height, scale: scale))
    }
}

/// The strip beside an enlarged camera (pure, for the tests).
enum CameraStrip {
    /// Every tile but the enlarged one, in grid order (your preview first).
    static func others<Tile>(_ tiles: [Tile], focus: Int) -> [Tile] {
        tiles.enumerated().filter { $0.offset != focus }.map(\.element)
    }

    /// A strip tile: 16:9, about a third of the screen's short side across
    /// in portrait (three show at a time), a quarter of the height down the
    /// side in landscape; never smaller than a comfortable tap target.
    static func tileSize(wide: Bool, available: CGFloat) -> CGSize {
        if wide {
            let h = max(64, (available - 16 - 2 * 8) / 4)
            return CGSize(width: (h * CGFloat(CameraGrid.aspect)).rounded(), height: h.rounded())
        }
        let w = max(112, (available - 16 - 2 * 8) / 3)
        return CGSize(width: w.rounded(), height: (w / CGFloat(CameraGrid.aspect)).rounded())
    }
}

/// The home screen's camera row: who has a camera on in your channel.
enum CameraSummary {
    /// The people (not you) whose camera is on in your channel, by name.
    static func people(_ s: AppState) -> [User] {
        guard let me = s.selfUser else { return [] }
        return s.users.values
            .filter { $0.channel == me.channel && $0.camera != nil && $0.session != me.session }
            .sorted(by: Tree.userOrder)
    }

    /// "Alice", "Alice and Grace", "Alice, Grace and 5 others".
    static func line(_ names: [String]) -> String {
        switch names.count {
        case 0: return "Nobody"
        case 1: return names[0]
        case 2: return "\(names[0]) and \(names[1])"
        case 3: return "\(names[0]), \(names[1]) and \(names[2])"
        default: return "\(names[0]), \(names[1]) and \(names.count - 2) others"
        }
    }
}
