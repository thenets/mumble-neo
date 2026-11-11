// A port of web/src/components/dialogs/avatarImage.test.ts (sizes, crop,
// format choice, fit, words), plus the ImageIO pipeline on synthetic images.

import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers

@testable import NeoKit

@Suite("AvatarImage")
struct AvatarImageTests {
    typealias A = AvatarImage

    @Test func orientationTurnsAQuarter() {
        for o in [1, 2, 3, 4] { #expect(A.orientedSize(4000, 3000, o) == (4000, 3000)) }
        for o in [5, 6, 7, 8] { #expect(A.orientedSize(4000, 3000, o) == (3000, 4000)) }
    }

    @Test func decodesBigPicturesSmall() {
        #expect(A.workingSize(800, 600) == (800, 600, false))
        #expect(A.workingSize(6000, 4000) == (1536, A.workShort, true))
        #expect(A.workingSize(40000, 2000) == (A.workLong, 410, true))
    }

    @Test func neverUpscalesTheOutputPastTheCrop() {
        #expect(A.outputSizes(1024) == A.sizes)
        #expect(A.outputSizes(100) == [100, 96, 64, 48, 32])
        #expect(A.outputSizes(10) == [32])
    }

    @Test func cropStartsCentredAndStaysInside() {
        #expect(A.centreCrop(600, 400) == A.Crop(zoom: 1, cx: 300, cy: 200))
        let r = A.cropRect(A.centreCrop(600, 400), 600, 400)
        #expect(r == (100, 0, 400))
        #expect(A.clampCrop(A.Crop(zoom: 1, cx: 0, cy: 0), 600, 400) == A.Crop(zoom: 1, cx: 200, cy: 200))
        #expect(A.clampCrop(A.Crop(zoom: 9, cx: 600, cy: 400), 600, 400) == A.Crop(zoom: 4, cx: 550, cy: 350))
        #expect(A.clampCrop(A.Crop(zoom: 0.2, cx: 300, cy: 200), 600, 400).zoom == 1)
    }

    @Test func pansAndZooms() {
        // 400 px of picture in a 200 pt view: 2 picture px per view point.
        let c = A.panCrop(A.centreCrop(600, 400), 20, 0, view: 200, 600, 400)
        #expect(c.cx == 260)
        #expect(A.panCrop(c, -1000, 0, view: 200, 600, 400).cx == 400)
        #expect(A.zoomCrop(A.centreCrop(600, 400), 2, 600, 400) == A.Crop(zoom: 2, cx: 300, cy: 200))
        #expect(A.zoomCrop(A.centreCrop(600, 400), 10, 600, 400).zoom == 4)
        #expect(A.zoomCrop(A.centreCrop(600, 400), 0.1, 600, 400).zoom == 1)
    }

    @Test func formatChoice() {
        #expect(A.formats(A.types, alpha: false) == ["image/webp", "image/jpeg", "image/png"])
        #expect(A.formats(A.types, alpha: true) == ["image/webp", "image/png", "image/jpeg"])
        #expect(A.formats(["image/png", "image/jpeg"], alpha: true) == ["image/png", "image/jpeg"])
        #expect(A.formats(["image/gif"], alpha: false) == [])
        func eq(_ a: [([String], [Int])], _ b: [([String], [Int])]) -> Bool {
            a.count == b.count && zip(a, b).allSatisfy { $0.0 == $1.0 && $0.1 == $1.1 }
        }
        #expect(eq(A.fitPasses(A.types, alpha: false, sizes: A.sizes), [(["image/webp", "image/jpeg", "image/png"], A.sizes)]))
        #expect(eq(A.fitPasses(A.types, alpha: true, sizes: A.sizes), [
            (["image/webp", "image/png"], [256, 192, 128]),
            (["image/webp", "image/png", "image/jpeg"], A.sizes),
        ]))
        #expect(eq(A.fitPasses(["image/png"], alpha: true, sizes: A.sizes), [(["image/png"], A.sizes)]))
        #expect(eq(A.fitPasses(["image/jpeg"], alpha: true, sizes: A.sizes), [(["image/jpeg"], A.sizes)]))
        #expect(eq(A.fitPasses(A.types, alpha: true, sizes: [64, 32]), [(["image/webp", "image/png", "image/jpeg"], [64, 32])]))
    }

    /// A fake encoder: lossy bytes grow with area and quality, PNG with area only; logs each call.
    final class FakeEncoder {
        var calls: [(Int, String, Double?)] = []
        var webp = true
        var perPx = 1.0
        var png = 3.0
        func encode(_ px: Int, _ type: String, _ q: Double?) -> A.Encoded? {
            calls.append((px, type, q))
            if type == "image/webp" && !webp { return nil }
            let area = Double(px * px)
            let size = type == "image/png" ? Int(area * png) : Int((area * perPx * (0.1 + q!)).rounded())
            return A.Encoded(data: Data(count: size), type: type)
        }
    }

    @Test func fitTakesTheTopQualityWhenItFits() {
        let e = FakeEncoder()
        let f = A.fit(e.encode, maxBytes: 128 << 10, formats: ["image/webp", "image/jpeg"])
        #expect(f?.px == 256 && f?.type == "image/webp" && f?.quality == A.qMax)
        #expect(e.calls.count == 1)
    }

    @Test func fitBisectsQualityBeforeGoingASizeDown() {
        let e = FakeEncoder()
        let limit = Int(256 * 256 * 0.7)
        let f = A.fit(e.encode, maxBytes: limit, formats: ["image/webp"])!
        #expect(f.px == 256)
        #expect(f.encoded.size <= limit)
        #expect(f.quality! > 0.55 && f.quality! <= 0.6)
    }

    @Test func fitStepsDownAndUsesTheFloorAtTheLastSize() {
        let e = FakeEncoder()
        #expect(A.fit(e.encode, maxBytes: Int(128 * 128 * (0.1 + A.qMin)), formats: ["image/webp"])?.px == 128)
        let last = A.fit(e.encode, maxBytes: Int((32 * 32 * (0.1 + A.qFloor)).rounded(.up)), formats: ["image/webp"])
        #expect(last?.px == 32 && last?.quality == A.qFloor)
    }

    @Test func fitSkipsATypeTheEncoderCannotWrite() {
        let e = FakeEncoder()
        e.webp = false
        let f = A.fit(e.encode, maxBytes: 128 << 10, formats: ["image/webp", "image/jpeg"])
        #expect(f?.type == "image/jpeg")
        #expect(e.calls.filter { $0.1 == "image/webp" }.count == 1)
    }

    @Test func pngHasNoQuality() {
        let e = FakeEncoder()
        let f = A.fit(e.encode, maxBytes: 100_000, formats: ["image/png", "image/jpeg"])
        #expect(f?.px == 256 && f?.type == "image/jpeg")
        #expect(A.fit(e.encode, maxBytes: 100_000, formats: ["image/png"])?.px == 128)
    }

    @Test func fitIsNilWhenNothingFitsAndAlwaysUnderTheLimit() {
        let e = FakeEncoder()
        #expect(A.fit(e.encode, maxBytes: 50, formats: A.types) == nil)
        #expect(A.fit(e.encode, maxBytes: 0, formats: ["image/webp"]) == nil)
        e.perPx = 2.3
        var limit = 300
        while limit < 400_000 {
            if let f = A.fit(e.encode, maxBytes: limit, formats: A.formats(A.types, alpha: false)) { #expect(f.encoded.size <= limit) }
            limit = Int((Double(limit) * 1.7).rounded())
        }
    }

    @Test func words() {
        #expect(A.kb(38 * 1024 + 100) == "38 KB")
        #expect(A.kb(2560) == "2.5 KB")
        #expect(A.kb(128 << 10) == "128 KB")
        #expect(A.readout(px: 256, type: "image/webp", bytes: 38 * 1024) == "256 × 256 · WebP · 38 KB")
        #expect(A.tooSmallMessage(300) == "The server allows avatars of 0.3 KB at most; even a 32 × 32 picture does not fit.")
        #expect(A.tooSmallMessage(0) == "This server does not accept avatars.")
    }
}

@Suite("AvatarPipeline")
struct AvatarPipelineTests {
    /// A w×h picture: noisy colour (a photo) or a disc on transparency (a logo).
    static func picture(_ w: Int, _ h: Int, transparent: Bool = false) -> CGImage {
        let cs = CGColorSpace(name: CGColorSpace.sRGB)!
        let g = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: cs,
                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        if transparent {
            g.setFillColor(CGColor(srgbRed: 0.1, green: 0.6, blue: 0.25, alpha: 1))
            g.fillEllipse(in: CGRect(x: w / 4, y: h / 4, width: w / 2, height: h / 2))
        } else {
            var s: UInt32 = 7
            for _ in 0..<4000 {
                s = s &* 1_103_515_245 &+ 12345
                let r = CGFloat(s >> 8 & 0xff) / 255
                s = s &* 1_103_515_245 &+ 12345
                g.setFillColor(CGColor(srgbRed: r, green: CGFloat(s >> 16 & 0xff) / 255, blue: CGFloat(s >> 4 & 0xff) / 255, alpha: 1))
                g.fill(CGRect(x: Int(s % UInt32(w)), y: Int((s >> 12) % UInt32(h)), width: 4 + Int(s % 30), height: 4 + Int(s >> 3 % 30)))
            }
        }
        return g.makeImage()!
    }

    static func jpeg(_ img: CGImage, orientation: Int) -> Data {
        let out = NSMutableData()
        let d = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil)!
        CGImageDestinationAddImage(d, img, [kCGImagePropertyOrientation: orientation, kCGImageDestinationLossyCompressionQuality: 0.9] as CFDictionary)
        #expect(CGImageDestinationFinalize(d))
        return out as Data
    }

    @Test func opensAndAppliesTheOrientation() throws {
        let png = AvatarPipeline.encode(Self.picture(600, 400), type: "image/png")!
        let s = try AvatarPipeline.load(data: png)
        #expect(s.width == 600 && s.height == 400 && s.format == "PNG")
        let turned = try AvatarPipeline.load(data: Self.jpeg(Self.picture(600, 400), orientation: 6))
        #expect(turned.width == 400 && turned.height == 600 && turned.format == "JPEG")
    }

    @Test func decodesBigPicturesAtTheWorkingSize() throws {
        let s = try AvatarPipeline.load(data: Self.jpeg(Self.picture(3000, 2000), orientation: 1))
        #expect(min(s.width, s.height) == AvatarImage.workShort)
    }

    @Test func refusesWhatIsNotAPicture() {
        #expect(throws: AvatarError.self) { try AvatarPipeline.load(data: Data()) }
        #expect(throws: AvatarError.self) { try AvatarPipeline.load(data: Data("%PDF-1.4 not really".utf8)) }
    }

    @Test func aPhotoFitsTheDefaultLimitAtFullSize() throws {
        let s = try AvatarPipeline.load(data: Self.jpeg(Self.picture(1200, 800), orientation: 1))
        let r = try AvatarPipeline.encodeAvatar(s, AvatarImage.centreCrop(Double(s.width), Double(s.height)), maxBytes: 128 << 10)
        #expect(r.px == 256)
        #expect(r.data.count <= 128 << 10)
        #expect(r.mime == "image/webp" || r.mime == "image/jpeg")
        let back = try AvatarPipeline.load(data: r.data)
        #expect(back.width == 256 && back.height == 256)
    }

    @Test func aTransparentLogoKeepsItsTransparency() throws {
        let s = AvatarSource(image: Self.picture(800, 600, transparent: true), format: "PNG")
        let r = try AvatarPipeline.encodeAvatar(s, AvatarImage.centreCrop(800, 600), maxBytes: 128 << 10)
        #expect(r.mime == "image/png" || r.mime == "image/webp")
        #expect(AvatarPipeline.hasAlpha(try AvatarPipeline.load(data: r.data).image))
    }

    @Test func aTightLimitStepsDownAndNothingFitsAtZero() throws {
        let s = AvatarSource(image: Self.picture(1200, 800), format: "PNG")
        let crop = AvatarImage.centreCrop(1200, 800)
        let r = try AvatarPipeline.encodeAvatar(s, crop, maxBytes: 3 << 10)
        #expect(r.data.count <= 3 << 10)
        #expect(throws: AvatarError(AvatarImage.tooSmallMessage(0))) { try AvatarPipeline.encodeAvatar(s, crop, maxBytes: 0) }
    }

    @Test func rendersTheCropNotTheWholePicture() throws {
        // Left half red, right half blue; a crop of the right edge is blue.
        let cs = CGColorSpace(name: CGColorSpace.sRGB)!
        let g = CGContext(data: nil, width: 400, height: 200, bitsPerComponent: 8, bytesPerRow: 0, space: cs,
                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        g.setFillColor(CGColor(srgbRed: 1, green: 0, blue: 0, alpha: 1))
        g.fill(CGRect(x: 0, y: 0, width: 200, height: 200))
        g.setFillColor(CGColor(srgbRed: 0, green: 0, blue: 1, alpha: 1))
        g.fill(CGRect(x: 200, y: 0, width: 200, height: 200))
        let s = AvatarSource(image: g.makeImage()!, format: "PNG")
        let img = AvatarPipeline.render(s, AvatarImage.Crop(zoom: 2, cx: 350, cy: 100), px: 8, flatten: false)!
        var px = [UInt8](repeating: 0, count: 8 * 8 * 4)
        let ctx = CGContext(data: &px, width: 8, height: 8, bitsPerComponent: 8, bytesPerRow: 32, space: cs,
                            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        ctx.draw(img, in: CGRect(x: 0, y: 0, width: 8, height: 8))
        #expect(px[0] < 20 && px[2] > 230)
    }
}
