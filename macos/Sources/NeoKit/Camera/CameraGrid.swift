// The camera grid and the camera badge as data (web/src/components/
// Camera.tsx, the .NET clients' Neo.Shell/Logic/CameraGrid.cs): which tiles
// the grid shows (your own preview first, mirrored, then your channel's
// cameras by name), which one is enlarged, where each tile goes in the space
// the view gives the grid, and what the camera mark beside a name says and
// does. NeoUI draws it and reports each tile back (AppModel.reportCameraTile)
// so the wanted set follows what is on screen. Pure: tested on the host.

import Foundation

/// One tile: your preview (isSelf, under CameraFrames.selfSession in the sink) or someone's camera.
public struct CameraGridTile: Equatable, Sendable, Identifiable {
    public var session: SessionID
    public var name: String
    public var isSelf: Bool
    public var live: Bool
    public var camera: CameraInfo?
    public var id: SessionID { session }
    /// The session its pictures come under in the frame sink.
    public var frameSession: SessionID { isSelf ? CameraFrames.selfSession : session }
}

/// A tile's place in the grid, in the grid's own coordinates.
public struct CameraTileRect: Equatable, Sendable {
    public var x: Double
    public var y: Double
    public var width: Double
    public var height: Double
    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }
}

public enum CameraBadgeAction: Equatable, Sendable { case none, show, hide, enlarge, unfocus }

/// The camera mark beside a name: static (action none, the tooltip says why) or a button.
public struct CameraBadge: Equatable, Sendable {
    public var action: CameraBadgeAction
    public var label: String
    public var tooltip: String
    public var pressed: Bool
}

public enum CameraGrid {
    /// The tiles' shape (16:9, as on the web).
    public static let aspect = 16.0 / 9.0
    /// The space between tiles, points.
    public static let gap = 8.0
    /// The share of the height an enlarged tile takes; the rest is the row of the others under it.
    public static let focusShare = 0.78

    /// The grid's tiles: your preview first (while your camera is starting or on), then the cameras the grid shows.
    @MainActor
    public static func tiles(_ model: AppModel) -> [CameraGridTile] {
        guard let me = model.selfUser else { return [] }
        var out: [CameraGridTile] = []
        let own = model.ownCamera
        if own != .idle {
            var live = false
            if case .live = own { live = true }
            out.append(CameraGridTile(session: me.session, name: me.name, isSelf: true, live: live, camera: me.camera))
        }
        if model.cameraSupport.decode {
            for u in model.gridCameras { out.append(CameraGridTile(session: u.session, name: u.name, isSelf: false, live: true, camera: u.camera)) }
        }
        return out
    }

    /// The enlarged tile's index, or nil (a focus on a tile that is not shown counts as none).
    public static func focusIndex(_ tiles: [CameraGridTile], _ focus: SessionID?) -> Int? {
        guard let focus else { return nil }
        return tiles.firstIndex { $0.session == focus && !$0.isSelf }
    }

    /// Where each of count tiles goes in a width x height area: the column
    /// count that makes the tiles biggest, centred; with focus, that tile
    /// across the top (focusShare of the height) and the others in one row
    /// under it.
    public static func layout(count: Int, width: Double, height: Double, focus: Int? = nil, gap: Double = gap, aspect: Double = aspect) -> [CameraTileRect] {
        guard count > 0, width > 0, height > 0 else { return [] }
        if let f = focus, f >= 0, f < count, count > 1 {
            let bigH = (height - gap) * focusShare
            let big = fit(width, bigH, aspect)
            let rowH = height - bigH - gap
            let small = grid(count - 1, width, rowH, gap, aspect, rowsMax: 1)
            let bigRect = CameraTileRect(x: (width - big.w) / 2, y: (bigH - big.h) / 2, width: big.w, height: big.h)
            var out: [CameraTileRect] = []
            var j = 0
            for i in 0..<count {
                if i == f {
                    out.append(bigRect)
                    continue
                }
                var r = small[j]
                j += 1
                r.y += bigH + gap
                out.append(r)
            }
            return out
        }
        return grid(count, width, height, gap, aspect)
    }

    private static func grid(_ count: Int, _ width: Double, _ height: Double, _ gap: Double, _ aspect: Double, rowsMax: Int = .max) -> [CameraTileRect] {
        guard count > 0, width > 0, height > 0 else { return [] }
        var bestW = -1.0, bestH = 0.0, bestCols = count
        for cols in 1...count {
            let rows = (count + cols - 1) / cols
            if rows > rowsMax { continue }
            let cellW = (width - Double(cols - 1) * gap) / Double(cols)
            let cellH = (height - Double(rows - 1) * gap) / Double(rows)
            if cellW <= 0 || cellH <= 0 { continue }
            let (w, h) = fit(cellW, cellH, aspect)
            if w > bestW + 1e-9 {
                bestW = w
                bestH = h
                bestCols = cols
            }
        }
        if bestW <= 0 { return Array(repeating: CameraTileRect(x: 0, y: 0, width: 0, height: 0), count: count) }
        let nRows = (count + bestCols - 1) / bestCols
        let gridH = Double(nRows) * bestH + Double(nRows - 1) * gap
        let top = (height - gridH) / 2
        var out: [CameraTileRect] = []
        for i in 0..<count {
            let row = i / bestCols
            // The last row may be short: centre it.
            let inRow = row == nRows - 1 ? count - row * bestCols : bestCols
            let rowW = Double(inRow) * bestW + Double(inRow - 1) * gap
            let left = (width - rowW) / 2
            let col = i - row * bestCols
            out.append(CameraTileRect(x: left + Double(col) * (bestW + gap), y: top + Double(row) * (bestH + gap), width: bestW, height: bestH))
        }
        return out
    }

    private static func fit(_ w: Double, _ h: Double, _ aspect: Double) -> (w: Double, h: Double) {
        w / h > aspect ? (h * aspect, h) : (w, w / aspect)
    }

    /// The picture's place inside a tile: the whole picture, letterboxed (contain).
    public static func contain(_ tile: CameraTileRect, pictureWidth: Int, pictureHeight: Int) -> CameraTileRect {
        guard pictureWidth > 0, pictureHeight > 0, tile.width > 0, tile.height > 0 else { return tile }
        let (w, h) = fit(tile.width, tile.height, Double(pictureWidth) / Double(pictureHeight))
        return CameraTileRect(x: tile.x + (tile.width - w) / 2, y: tile.y + (tile.height - h) / 2, width: w, height: h)
    }

    /// The camera mark beside a user's name (nil: no camera).
    @MainActor
    public static func badge(_ model: AppModel, _ user: User) -> CameraBadge? {
        guard let cam = user.camera else { return nil }
        let what = CameraSelectors.describe(cam)
        let own = user.session == model.state.session
        let sameChannel = model.selfUser.map { $0.channel == user.channel } ?? false
        let why: String? =
            own ? "Your camera is on"
            : !sameChannel ? "\(what). Join their channel to see it"
            : !model.cameraSupport.decode ? "\(what). This \(ClientIdentity.device()) cannot show camera video"
            : nil
        if let why { return CameraBadge(action: .none, label: own ? "Your camera is on" : "\(user.name)’s camera is on", tooltip: why, pressed: false) }
        let autoShow = model.settings.settings.cameraAutoShow
        let focused = model.cameraFocus == user.session
        let shown = model.cameraShown.contains(user.session)
        let (action, label): (CameraBadgeAction, String) =
            autoShow
            ? (focused ? (.unfocus, "Back to the camera grid") : (.enlarge, "Enlarge \(user.name)’s camera"))
            : (shown ? (.hide, "Hide \(user.name)’s camera") : (.show, "Show \(user.name)’s camera"))
        return CameraBadge(action: action, label: label, tooltip: "\(what): \(label.prefix(1).lowercased())\(label.dropFirst())", pressed: autoShow ? focused : shown)
    }

    /// Do what a badge (or a click on a tile) says.
    @MainActor
    public static func act(_ model: AppModel, _ session: SessionID, _ action: CameraBadgeAction) {
        switch action {
        case .show: model.setCameraShown(session, true)
        case .hide: model.setCameraShown(session, false)
        case .enlarge: model.focusCamera(session)
        case .unfocus: model.focusCamera(nil)
        case .none: break
        }
    }
}
