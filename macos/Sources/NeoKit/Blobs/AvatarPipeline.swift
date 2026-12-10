// Your avatar's pipeline (the web's avatarUpload.ts, on ImageIO):
//
//   - open: any image ImageIO decodes (PNG, JPEG, HEIC, WebP, GIF's first
//     frame, TIFF, BMP, …), EXIF orientation applied, decoded straight to a
//     working copy of at most workShort on its short side (an ImageIO
//     thumbnail, so a 50 MP photo never sits in memory at full size)
//   - encode: the square crop at up to 256 px in the best type the server
//     takes (WebP when ImageIO can write it, else PNG for transparency, JPEG
//     flattened on white for a photo), quality then size stepped down until
//     it fits the live max_avatar_bytes (AvatarImage.fit)
//   - upload with BlobStore.put(.avatar); remove with userState.resetAvatar

import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// A decoded picture, oriented, at its working size.
public struct AvatarSource: @unchecked Sendable {
    public let image: CGImage
    public var width: Int { image.width }
    public var height: Int { image.height }
    /// What it was read as ("JPEG"), for the readout.
    public let format: String
}

public struct AvatarResult: Equatable, Sendable {
    public var data: Data
    public var px: Int
    public var mime: String
    public var readout: String { AvatarImage.readout(px: px, type: mime, bytes: data.count) }
}

public struct AvatarError: Error, Equatable, LocalizedError {
    public var message: String
    public var errorDescription: String? { message }
    public init(_ message: String) { self.message = message }
}

public enum AvatarPipeline {
    /// Open a file as a picture (the error is the sentence to show).
    public static func load(url: URL) throws(AvatarError) -> AvatarSource {
        let data: Data
        do { data = try Data(contentsOf: url, options: .mappedIfSafe) } catch { throw AvatarError("That file could not be read.") }
        return try load(data: data)
    }

    public static func load(data: Data) throws(AvatarError) -> AvatarSource {
        if data.isEmpty { throw AvatarError("That file is empty.") }
        guard let src = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              let uti = CGImageSourceGetType(src), CGImageSourceGetCount(src) > 0 else {
            throw AvatarError("That file is not an image this \(ClientIdentity.device()) can open. Choose a PNG, JPEG, HEIC, WebP or GIF image.")
        }
        let format = label(uti as String)
        let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any] ?? [:]
        let w = props[kCGImagePropertyPixelWidth] as? Int ?? 0
        let h = props[kCGImagePropertyPixelHeight] as? Int ?? 0
        let o = props[kCGImagePropertyOrientation] as? Int ?? 1
        var opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        if w > 0 && h > 0 {
            let oriented = AvatarImage.orientedSize(w, h, o)
            let work = AvatarImage.workingSize(oriented.width, oriented.height)
            opts[kCGImageSourceThumbnailMaxPixelSize] = max(work.width, work.height)
        }
        guard let img = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else {
            throw AvatarError("That \(format) image could not be read; the file may be damaged. Try another image.")
        }
        if img.width < 1 || img.height < 1 { throw AvatarError("That image has no pixels.") }
        return AvatarSource(image: img, format: format)
    }

    static func label(_ uti: String) -> String {
        guard let t = UTType(uti) else { return "image" }
        if t.conforms(to: .png) { return "PNG" }
        if t.conforms(to: .jpeg) { return "JPEG" }
        if t.conforms(to: .heic) || t.conforms(to: .heif) { return "HEIC" }
        if t.conforms(to: .webP) { return "WebP" }
        if t.conforms(to: .gif) { return "GIF" }
        if t.conforms(to: .tiff) { return "TIFF" }
        if t.conforms(to: .bmp) { return "BMP" }
        return t.localizedDescription ?? "image"
    }

    /// The crop drawn at px × px (flattened on white for a type without alpha).
    public static func render(_ s: AvatarSource, _ crop: AvatarImage.Crop, px: Int, flatten: Bool) -> CGImage? {
        guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
              let g = CGContext(data: nil, width: px, height: px, bitsPerComponent: 8, bytesPerRow: 0, space: cs,
                                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        g.interpolationQuality = .high
        if flatten {
            g.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
            g.fill(CGRect(x: 0, y: 0, width: px, height: px))
        }
        let W = Double(s.width), H = Double(s.height)
        let r = AvatarImage.cropRect(crop, W, H)
        let k = Double(px) / r.side
        // Core Graphics' origin is bottom-left; the crop's is top-left.
        g.draw(s.image, in: CGRect(x: -r.sx * k, y: -(H - r.sy - r.side) * k, width: W * k, height: H * k))
        return g.makeImage()
    }

    /// Whether any pixel is not fully opaque.
    public static func hasAlpha(_ img: CGImage) -> Bool {
        switch img.alphaInfo {
        case .none, .noneSkipFirst, .noneSkipLast: return false
        default: break
        }
        let w = img.width, h = img.height
        var px = [UInt8](repeating: 0, count: w * h * 4)
        let ok = px.withUnsafeMutableBytes { buf -> Bool in
            guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
                  let g = CGContext(data: buf.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: cs,
                                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            g.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
            return true
        }
        guard ok else { return false }
        var i = 3
        while i < px.count {
            if px[i] < 255 { return true }
            i += 4
        }
        return false
    }

    /// The types ImageIO can write here.
    static let writable: Set<String> = Set((CGImageDestinationCopyTypeIdentifiers() as? [String]) ?? [])

    /// Encode as a MIME type (quality for lossy types); nil when ImageIO cannot write it.
    public static func encode(_ img: CGImage, type mime: String, quality: Double? = nil) -> Data? {
        guard let uti = UTType(mimeType: mime)?.identifier, writable.contains(uti) else { return nil }
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, uti as CFString, 1, nil) else { return nil }
        var props: [CFString: Any] = [:]
        if let q = quality { props[kCGImageDestinationLossyCompressionQuality] = q }
        CGImageDestinationAddImage(dest, img, props as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return out as Data
    }

    /// The crop, encoded to fit maxBytes (the error says why nothing fits).
    public static func encodeAvatar(_ s: AvatarSource, _ crop: AvatarImage.Crop, maxBytes: Int, allowed: [String] = AvatarImage.types) throws(AvatarError) -> AvatarResult {
        if maxBytes <= 0 { throw AvatarError(AvatarImage.tooSmallMessage(maxBytes)) }
        let side = AvatarImage.cropRect(crop, Double(s.width), Double(s.height)).side
        let sizes = AvatarImage.outputSizes(side)
        var drawn: [String: CGImage] = [:]
        func image(_ px: Int, _ flatten: Bool) -> CGImage? {
            let key = "\(px)/\(flatten)"
            if let c = drawn[key] { return c }
            let c = render(s, crop, px: px, flatten: flatten)
            drawn[key] = c
            return c
        }
        guard let first = image(sizes[0], false) else { throw AvatarError("The picture could not be drawn.") }
        let alpha = hasAlpha(first)
        let enc: (Int, String, Double?) -> AvatarImage.Encoded? = { px, type, q in
            guard let img = image(px, alpha && !AvatarImage.keepsAlpha(type)), let d = encode(img, type: type, quality: q) else { return nil }
            return AvatarImage.Encoded(data: d, type: type)
        }
        for (types, sides) in AvatarImage.fitPasses(allowed, alpha: alpha, sizes: sizes) {
            if let f = AvatarImage.fit(enc, maxBytes: maxBytes, formats: types, sizes: sides) {
                return AvatarResult(data: f.encoded.data, px: f.px, mime: f.type)
            }
        }
        throw AvatarError(AvatarImage.tooSmallMessage(maxBytes))
    }

    /// Decode a fetched avatar for display (nil when it is not an image).
    public static func decode(_ data: Data, maxPixel: Int = 256) -> CGImage? {
        guard let src = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetCount(src) > 0 else { return nil }
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel,
        ]
        return CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary)
    }
}
