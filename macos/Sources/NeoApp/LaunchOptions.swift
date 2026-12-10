// How this launch starts: which engine, and the debug switches used for
// screenshots and UI checks. Each is read from the environment or from a
// launch argument of the same name (`-NEO_FAKE quiet`, which UserDefaults'
// argument domain picks up).
//
//   NEO_FAKE=<scenario>   run on FakeEngine (FakeScenario: join, default,
//                         quiet, reconnecting, classic, name-taken, tofu)
//   NEO_DIALOG=<kind>     open a dialog once joined (serverInfo, encryption,
//                         classicWarning, localVolume, or any DialogRoute kind)
//   NEO_APPEARANCE=light|dark   force the window appearance
//   NEO_SETTINGS=<pane>   open Settings at launch (a SettingsPane name, or 1)
//   NEO_FRAME=x,y,w,h     place the main window
//   NEO_EPHEMERAL=1       keep settings, recent servers, pins, passwords and
//                         the identity key in memory only (no Keychain)
//   NEO_IDENTITY_FILE=path  keep the identity key in this file, not the Keychain
//
// Without NEO_FAKE the app runs on LiveEngine (libneo + NeoAudio). The test
// mode (NeoTestMode's TestMode.swift: NEO_TEST_JOIN and friends) implies
// NEO_EPHEMERAL.

import AppKit
import Foundation
import NeoAudio
import NeoKit
import NeoLive
import NeoTestMode
import NeoVideo
import NeoUI

struct LaunchOptions {
    var fake: FakeScenario?
    var dialog: String?
    var appearance: NSAppearance.Name?
    var settingsPane: SettingsPane?
    var openSettings = false
    var frame: NSRect?
    var ephemeral = false
    var identityFile: String?
    var test: TestModeOptions?

    static func value(_ key: String) -> String? {
        if let v = ProcessInfo.processInfo.environment[key], !v.isEmpty { return v }
        if let v = UserDefaults.standard.string(forKey: key), !v.isEmpty { return v }
        return nil
    }

    static func current() -> LaunchOptions {
        var o = LaunchOptions()
        if let f = value("NEO_FAKE") {
            o.fake = FakeScenario(rawValue: f) ?? (f == "1" ? .default : nil)
            if o.fake == nil { FileHandle.standardError.write(Data("mumble-neo: unknown NEO_FAKE scenario \(f); using join\n".utf8)) }
            o.fake = o.fake ?? .join
        }
        o.dialog = value("NEO_DIALOG")
        switch value("NEO_APPEARANCE") {
        case "dark"?: o.appearance = .darkAqua
        case "light"?: o.appearance = .aqua
        default: break
        }
        if let p = value("NEO_SETTINGS") {
            o.openSettings = true
            o.settingsPane = SettingsPane.allCases.first { $0.rawValue.lowercased().hasPrefix(p.lowercased()) || "\($0)" == p }
        }
        if let f = value("NEO_FRAME") {
            let n = f.split(separator: ",").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
            if n.count == 4 { o.frame = NSRect(x: n[0], y: n[1], width: n[2], height: n[3]) }
        }
        o.identityFile = value("NEO_IDENTITY_FILE")
        o.test = TestModeOptions.current(namePrefix: "mac")
        o.ephemeral = value("NEO_EPHEMERAL") == "1" || o.fake != nil || o.test != nil
        return o
    }

    /// The dialog NEO_DIALOG names, for the fake world.
    func dialogRoute() -> DialogRoute? {
        switch dialog {
        case "serverInfo"?: .serverInfo
        case "encryption"?: .encryption
        case "classicWarning"?: .classicWarning
        case "localVolume"?: .localVolume(session: 2)
        case "userInfo"?: .userInfo(session: 2)
        case "identity"?: .identity
        case "voiceTargets"?: .voiceTargets
        case "banList"?: .banList
        case "acl"?: .acl(channel: 1)
        default: nil
        }
    }
}

/// Which engine this launch runs on: FakeEngine with NEO_FAKE, otherwise
/// the live stack (libneo, NeoAudio) with the identity from the Keychain
/// (a file with NEO_IDENTITY_FILE, memory with NEO_EPHEMERAL).
@MainActor
enum EngineFactory {
    struct Made {
        var engine: Engine
        var scenario: FakeScenario?
        var audio: AudioBridge?
        var camera: CameraBridge?
    }

    static func make(_ o: LaunchOptions) -> Made {
        if let scenario = o.fake { return Made(engine: scenario.makeEngine(), scenario: scenario) }
        let key = identity(o)
        var audio = AudioController.Options.fromEnvironment()
        // The test tone replaces the microphone: no capture, no permission.
        if audio.testToneHz != nil { audio.captureEnabled = false }
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "dev"
        do {
            let parts = try LiveStack.make(identity: key, clientVersion: version, audio: audio, cameras: cameras(o))
            return Made(engine: parts.engine, scenario: nil, audio: parts.audio, camera: parts.camera)
        } catch {
            warn("cannot start the live engine (\(error)); running on the fake join screen")
            return Made(engine: FakeScenario.join.makeEngine(), scenario: .join)
        }
    }

    /// The cameras: AVFoundation's, or in test mode the synthetic test pattern
    /// (NEO_TEST_CAMERA=synthetic, the default there; =device keeps the real
    /// cameras, =off sends none; =synthetic also works outside test mode).
    static func cameras(_ o: LaunchOptions) -> (any CameraDevices)? {
        let want = ProcessInfo.processInfo.environment["NEO_TEST_CAMERA"] ?? UserDefaults.standard.string(forKey: "NEO_TEST_CAMERA")
        if want == "off" { return nil }
        if want == "synthetic" || (o.test != nil && want != "device") { return SyntheticCameraDevices() }
        return AVCameraDevices()
    }

    static func identity(_ o: LaunchOptions) -> IdentityKey {
        let storage: KeyStorage =
            if let f = o.identityFile { FileKeyStorage(url: URL(fileURLWithPath: f)) }
            else if o.ephemeral { MemoryKeyStorage() }
            else { KeychainKeyStorage() }
        do {
            return try IdentityStore.loadOrCreate(storage)
        } catch {
            // The Keychain refused (locked, or the user said no): a key for
            // this launch only, so the app still works; the next launch asks again.
            warn("cannot keep the identity key (\(error)); using a temporary one")
            return (try? IdentityStore.loadOrCreate(MemoryKeyStorage()))!
        }
    }

    static func warn(_ text: String) {
        FileHandle.standardError.write(Data("mumble-neo: \(text)\n".utf8))
    }
}
