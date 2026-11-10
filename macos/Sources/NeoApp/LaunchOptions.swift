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
//   NEO_EPHEMERAL=1       keep settings and recent servers in memory only

import AppKit
import Foundation
import NeoKit
import NeoUI

struct LaunchOptions {
    var fake: FakeScenario?
    var dialog: String?
    var appearance: NSAppearance.Name?
    var settingsPane: SettingsPane?
    var openSettings = false
    var frame: NSRect?
    var ephemeral = false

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
        o.ephemeral = value("NEO_EPHEMERAL") == "1" || o.fake != nil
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

/// Which engine this launch runs on. Phase 2 adds LiveEngine here (the
/// default without NEO_FAKE); until then every launch runs on FakeEngine,
/// on the join screen unless a scenario says otherwise.
@MainActor
enum EngineFactory {
    static func make(_ o: LaunchOptions) -> (Engine, FakeScenario?) {
        let scenario = o.fake ?? .join
        return (scenario.makeEngine(), scenario)
    }
}
