#!/usr/bin/env swift

import CryptoKit
import Foundation

struct AppcastError: LocalizedError {
    let errorDescription: String?
    init(_ description: String) { errorDescription = description }
}

let scripts = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
let macOS = scripts.deletingLastPathComponent()
let signTool = ProcessInfo.processInfo.environment["SPARKLE_SIGN_UPDATE"]
    ?? macOS.appendingPathComponent(".build/artifacts/sparkle/Sparkle/bin/sign_update").path
let signatureMarker = Data("<!-- sparkle-signatures:\n".utf8)
let commentEnd = Data("-->".utf8)

func checkReleaseNotes(_ data: Data) throws {
    let xml = try XMLDocument(data: data, options: [.nodeLoadExternalEntitiesNever])
    guard xml.rootElement()?.name == "rss" else { throw AppcastError("expected an RSS appcast") }
    let external = try xml.nodes(forXPath: "//*[local-name()='releaseNotesLink' or local-name()='fullReleaseNotesLink']")
    guard external.isEmpty else {
        throw AppcastError("appcasts staged by this tool must have inline release notes. Publish with --notes or --notes-file.")
    }
}

func verify(_ data: Data, publicKey: Curve25519.Signing.PublicKey) throws {
    guard let marker = data.range(of: signatureMarker, options: .backwards),
          let end = data.range(of: commentEnd, in: marker.upperBound..<data.endIndex),
          let fields = String(data: data[marker.upperBound..<end.lowerBound], encoding: .utf8),
          let tail = String(data: data[end.upperBound...], encoding: .utf8),
          tail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        throw AppcastError("missing or malformed Sparkle signature comment")
    }
    let lines = fields.split(whereSeparator: \.isNewline)
    let signatures = lines.filter { $0.hasPrefix("edSignature:") }
    let lengths = lines.filter { $0.hasPrefix("length:") }
    let content = data[..<marker.lowerBound]
    guard signatures.count == 1, lengths.count == 1,
          let signature = Data(base64Encoded: signatures[0].dropFirst("edSignature:".count)
              .trimmingCharacters(in: .whitespaces)),
          Int(lengths[0].dropFirst("length:".count).trimmingCharacters(in: .whitespaces)) == content.count,
          publicKey.isValidSignature(signature, for: content) else {
        throw AppcastError("invalid appcast signature for the bundle public key")
    }
    try checkReleaseNotes(content)
}

func sign(_ file: URL, key: String, publicKey: Curve25519.Signing.PublicKey) throws {
    let original = try Data(contentsOf: file)
    try checkReleaseNotes(original)
    let directory = file.deletingLastPathComponent().appendingPathComponent(".appcast-\(UUID().uuidString)")
    let fm = FileManager.default
    try fm.createDirectory(at: directory, withIntermediateDirectories: false)
    defer { try? fm.removeItem(at: directory) }
    let staged = directory.appendingPathComponent("appcast.xml")
    try original.write(to: staged)

    let process = Process()
    process.executableURL = URL(fileURLWithPath: signTool)
    process.arguments = ["--ed-key-file", key, staged.path]
    try process.run()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else { throw AppcastError("Sparkle sign_update failed") }

    let bytes = try Data(contentsOf: staged)
    try verify(bytes, publicKey: publicKey)
    try bytes.write(to: file, options: .atomic)
}

func run() throws {
    var arguments = Array(CommandLine.arguments.dropFirst())
    var plist = macOS.appendingPathComponent("Resources/Info.plist").path
    var signingKey: String?
    while let option = arguments.first, option.hasPrefix("--") {
        guard arguments.count >= 2 else { throw AppcastError("missing value for \(option)") }
        let value = arguments[1]
        switch option {
        case "--plist": plist = value
        case "--sign": signingKey = value
        default: throw AppcastError("unknown option \(option)")
        }
        arguments.removeFirst(2)
    }
    guard !arguments.isEmpty else {
        throw AppcastError("usage: appcasts.swift [--plist Info.plist] [--sign private-key-file] appcast.xml ...")
    }
    let plistBytes = try Data(contentsOf: URL(fileURLWithPath: plist))
    let info = try PropertyListSerialization.propertyList(from: plistBytes, format: nil) as? [String: Any]
    guard let encodedKey = info?["SUPublicEDKey"] as? String,
          let key = Data(base64Encoded: encodedKey) else {
        throw AppcastError("\(plist): missing or invalid SUPublicEDKey")
    }
    let publicKey = try Curve25519.Signing.PublicKey(rawRepresentation: key)
    for path in arguments {
        let file = URL(fileURLWithPath: path)
        do {
            if let signingKey {
                try sign(file, key: signingKey, publicKey: publicKey)
            } else {
                try verify(Data(contentsOf: file), publicKey: publicKey)
            }
            print("Verified \(path)")
        } catch {
            throw AppcastError("\(path): \(error.localizedDescription)")
        }
    }
}

do {
    try run()
} catch {
    FileHandle.standardError.write(Data("\(error.localizedDescription)\n".utf8))
    exit(1)
}
