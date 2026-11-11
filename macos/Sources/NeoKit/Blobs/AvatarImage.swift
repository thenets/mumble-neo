// The avatar pipeline's arithmetic, a port of
// web/src/components/dialogs/avatarImage.ts (its tests too): the working
// size a picture is decoded at, the square crop, the formats the server
// takes and the order to try them in, and the fit: the best size and
// quality whose encoding stays under the server's live max_avatar_bytes.
// AvatarPipeline does the decoding and encoding (ImageIO).

import Foundation

public enum AvatarImage {
    /// The media types the server takes as an avatar (session/blob_server.go avatarMimes; it sniffs the bytes too).
    public static let types = ["image/png", "image/jpeg", "image/webp"]
    /// The output side, px.
    public static let size = 256
    /// The sides tried, largest first, when the output does not fit.
    public static let sizes = [256, 192, 128, 96, 64, 48, 32]
    public static let maxZoom = 4.0
    /// The decoded copy's short side: enough for `size` at maxZoom.
    public static let workShort = 256 * 4
    /// The decoded copy's long side, at most.
    public static let workLong = 8192
    /// Lossy quality: tried first, the lowest at a size before going a size down, the lowest at the last size.
    public static let qMax = 0.9
    public static let qMin = 0.5
    public static let qFloor = 0.1
    /// Transparency is kept down to this side before a picture is flattened into a JPEG.
    public static let alphaMin = 128

    // MARK: sizes

    /// The displayed size of a stored w×h under EXIF orientation o (5–8 turn it a quarter).
    public static func orientedSize(_ w: Int, _ h: Int, _ o: Int = 1) -> (width: Int, height: Int) {
        (5...8).contains(o) ? (h, w) : (w, h)
    }

    /// The size to decode a w×h image at: scaled down (never up) to workShort / workLong.
    public static func workingSize(_ w: Int, _ h: Int) -> (width: Int, height: Int, scaled: Bool) {
        let s = min(1, Double(workShort) / Double(min(w, h)), Double(workLong) / Double(max(w, h)))
        if s >= 1 { return (w, h, false) }
        return (max(1, Int((Double(w) * s).rounded())), max(1, Int((Double(h) * s).rounded())), true)
    }

    /// The sides to try for a crop whose source square is `side` px: no upscaling past the source.
    public static func outputSizes(_ side: Double) -> [Int] {
        let last = sizes.last!
        let first = max(last, min(size, Int(side.rounded())))
        return [first] + sizes.filter { $0 < first }
    }

    // MARK: crop

    public struct Crop: Equatable, Sendable {
        /// ≥ 1: 1 = the short side fills the square.
        public var zoom: Double
        /// Centre of the crop in image pixels.
        public var cx: Double
        public var cy: Double
        public init(zoom: Double, cx: Double, cy: Double) {
            self.zoom = zoom
            self.cx = cx
            self.cy = cy
        }
    }

    /// Clamp a crop so the square stays inside the image.
    public static func clampCrop(_ c: Crop, _ w: Double, _ h: Double) -> Crop {
        let zoom = min(maxZoom, max(1, c.zoom))
        let half = min(w, h) / zoom / 2
        return Crop(zoom: zoom, cx: min(w - half, max(half, c.cx)), cy: min(h - half, max(half, c.cy)))
    }

    /// The source square for a crop (top-left origin).
    public static func cropRect(_ c: Crop, _ w: Double, _ h: Double) -> (sx: Double, sy: Double, side: Double) {
        let k = clampCrop(c, w, h)
        let side = min(w, h) / k.zoom
        return (k.cx - side / 2, k.cy - side / 2, side)
    }

    /// The largest centred square: what a picked image starts as.
    public static func centreCrop(_ w: Double, _ h: Double) -> Crop { Crop(zoom: 1, cx: w / 2, cy: h / 2) }

    /// Move the crop by (dx, dy) view points of a view `view` wide (dragging right moves the picture right).
    public static func panCrop(_ c: Crop, _ dx: Double, _ dy: Double, view: Double, _ w: Double, _ h: Double) -> Crop {
        let k = clampCrop(c, w, h)
        let per = min(w, h) / k.zoom / view
        return clampCrop(Crop(zoom: k.zoom, cx: k.cx - dx * per, cy: k.cy - dy * per), w, h)
    }

    /// Zoom by a factor about the crop's centre.
    public static func zoomCrop(_ c: Crop, _ factor: Double, _ w: Double, _ h: Double) -> Crop {
        let k = clampCrop(c, w, h)
        return clampCrop(Crop(zoom: k.zoom * factor, cx: k.cx, cy: k.cy), w, h)
    }

    // MARK: format and fit

    /// The types to try, best first: WebP, then PNG for transparency or JPEG for a photo; only those allowed.
    public static func formats(_ allowed: [String], alpha: Bool) -> [String] {
        let pref = alpha ? ["image/webp", "image/png", "image/jpeg"] : ["image/webp", "image/jpeg", "image/png"]
        return pref.filter { allowed.contains($0) }
    }

    /// The fit's passes, (types, sides) each: a transparent picture tries the types that keep alpha down to alphaMin first.
    public static func fitPasses(_ allowed: [String], alpha: Bool, sizes: [Int]) -> [([String], [Int])] {
        let all = formats(allowed, alpha: alpha)
        let every = (all, sizes)
        if !alpha { return [every] }
        let keep = all.filter(keepsAlpha)
        let big = sizes.filter { $0 >= alphaMin }
        return !keep.isEmpty && !big.isEmpty && keep.count < all.count ? [(keep, big), every] : [every]
    }

    public static func isLossy(_ type: String) -> Bool { type == "image/jpeg" || type == "image/webp" }
    public static func keepsAlpha(_ type: String) -> Bool { type != "image/jpeg" }

    public struct Encoded: Equatable, Sendable {
        public var data: Data
        public var type: String
        public var size: Int { data.count }
        public init(data: Data, type: String) {
            self.data = data
            self.type = type
        }
    }

    public struct Fit: Equatable, Sendable {
        public var encoded: Encoded
        public var px: Int
        public var type: String
        public var quality: Double?
    }

    /// The best encoding under maxBytes: at each side (largest first), each
    /// type in order; a lossy type at qMax, else the highest quality down to
    /// qMin (qFloor at the last side) that fits, by bisection. A type the
    /// encoder cannot produce (nil) is skipped from then on.
    public static func fit(
        _ encode: (_ px: Int, _ type: String, _ quality: Double?) -> Encoded?, maxBytes: Int, formats: [String],
        sizes: [Int] = AvatarImage.sizes
    ) -> Fit? {
        if maxBytes <= 0 { return nil }
        var skip = Set<String>()
        func fits(_ b: Encoded?, _ type: String) -> Encoded? {
            guard let b, b.type == type else {
                skip.insert(type)
                return nil
            }
            return b.size <= maxBytes ? b : nil
        }
        for (i, px) in sizes.enumerated() {
            for type in formats where !skip.contains(type) {
                if !isLossy(type) {
                    if let b = fits(encode(px, type, nil), type) { return Fit(encoded: b, px: px, type: type) }
                    continue
                }
                if let top = fits(encode(px, type, qMax), type) { return Fit(encoded: top, px: px, type: type, quality: qMax) }
                if skip.contains(type) { continue }
                var lo = i == sizes.count - 1 ? qFloor : qMin
                guard let low = fits(encode(px, type, lo), type) else { continue }
                var best = Fit(encoded: low, px: px, type: type, quality: lo)
                var hi = qMax
                for _ in 0..<5 {
                    let q = (((lo + hi) / 2) * 1000).rounded() / 1000
                    if let b = encode(px, type, q), b.type == type, b.size <= maxBytes {
                        best = Fit(encoded: b, px: px, type: type, quality: q)
                        lo = q
                    } else {
                        hi = q
                    }
                }
                return best
            }
        }
        return nil
    }

    // MARK: words

    /// Bytes as KB (1024), one decimal under 10 KB: "38 KB", "2.5 KB".
    public static func kb(_ bytes: Int) -> String {
        let k = Double(bytes) / 1024
        let v = k < 10 ? (k * 10).rounded() / 10 : k.rounded()
        return v == v.rounded() ? "\(Int(v)) KB" : "\(v) KB"
    }

    public static func typeLabel(_ type: String) -> String {
        switch type {
        case "image/webp": "WebP"
        case "image/jpeg": "JPEG"
        case "image/png": "PNG"
        default: type
        }
    }

    /// "256 × 256 · WebP · 38 KB"
    public static func readout(px: Int, type: String, bytes: Int) -> String { "\(px) × \(px) · \(typeLabel(type)) · \(kb(bytes))" }

    /// Why nothing fits, with the limit.
    public static func tooSmallMessage(_ maxBytes: Int) -> String {
        if maxBytes <= 0 { return "This server does not accept avatars." }
        let px = sizes.last!
        return "The server allows avatars of \(kb(maxBytes)) at most; even a \(px) × \(px) picture does not fit."
    }
}
