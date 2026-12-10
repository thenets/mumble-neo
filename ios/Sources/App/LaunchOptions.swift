// How this launch starts: which engine, and the debug switches used for
// screenshots and UI checks. The iPhone counterpart of
// macos/Sources/NeoApp/LaunchOptions.swift (which lives in NeoApp, a
// macOS-only target, so it is not reused). Each switch is read from the
// environment (`SIMCTL_CHILD_NEO_FAKE=quiet xcrun simctl launch …`) or from
// a launch argument of the same name (`… org.thenets.mumbleneo.ios -NEO_FAKE
// quiet`, which UserDefaults' argument domain picks up), as on macOS.
//
//   NEO_FAKE=<scenario>     run on FakeEngine (FakeScenario: join, default,
//                           quiet, reconnecting, classic, name-taken, tofu,
//                           cameras; 1 = default)
//   NEO_EPHEMERAL=1         keep settings, recent servers, pins, passwords
//                           and the identity key in memory only, no Keychain
//                           (implied by NEO_FAKE)
//   NEO_IDENTITY_FILE=path  keep the identity key in this file, not the
//                           Keychain (a path the app can write: its container)
//   NEO_APPEARANCE=light|dark   force the colour scheme
//   NEO_SCREEN=<screen>     once joined, open a screen: chat, settings,
//                           member (Alice's card; member:<session> for
//                           another), dm (a direct conversation with Alice),
//                           cameras (the camera grid), settings:<pane>
//   NEO_SETTINGS=1|<pane>   the same as NEO_SCREEN=settings (macOS's name);
//                           a pane name opens that pane (voice, video, …)
//   NEO_DIALOG=<kind>       open a dialog once joined (the DialogRoute kinds
//                           macOS's NEO_DIALOG takes)
//   NEO_MIC_MODE=vad|ptt|ptt-mute   start in this transmit mode
//   NEO_ORIENTATION=landscape   turn to landscape at launch (screenshots on
//                           a headless simulator, which has no rotate command)
//   NEO_AUTOJOIN=1         press Join at launch in the scenarios that stay
//                           on the join screen (tofu: the certificate
//                           sheet; name-taken: the refusal under the name)
//   NEO_DOCK=expanded       open the voice dock's audio details once joined
//   NEO_DEMO_VOICE=1        seed two voice targets (a whisper to Alice, a
//                           shout into Gaming) so the whisper control shows
//   NEO_DEMO_CHAT=1         seed a conversation (Markdown, a mention, a long
//                           line, a direct message from Alice) for the chat
//   NEO_TEST_JOIN=host:port[/channel]   test mode: join at launch, "neotest"
//                           lines on stdout, commands on stdin (NeoTestMode;
//                           ios/Sources/TestMode/PhoneTestMode.swift), with
//                           NEO_TEST_NAME, NEO_TEST_TRANSPORT, NEO_TEST_TOFU,
//                           NEO_TEST_CAMERA, NEO_TEST_ADMIN_TOKEN,
//                           NEO_TEST_LINK_CODE; implies NEO_EPHEMERAL
//
// Without NEO_FAKE the app runs on the live engine (EngineFactory: libneo,
// NeoAudio and NeoVideo through NeoLive). NeoAudio's own test hooks,
// NEO_TEST_TONE_HZ, NEO_TEST_RECORD and NEO_TEST_SILENT, are read there.

import Foundation
import NeoKit
import NeoTestMode

/// A screen NEO_SCREEN opens once joined.
enum LaunchScreen: Equatable {
    case chat
    case directMessage
    case settings
    /// A settings pane by name (SettingsPane.named).
    case settingsPane(String)
    case cameras
    case member(SessionID)

    init?(_ raw: String) {
        let parts = raw.lowercased().split(separator: ":", maxSplits: 1).map(String.init)
        switch parts.first {
        case "chat"?: self = .chat
        case "dm"?: self = .directMessage
        case "settings"?: self = parts.count == 2 ? .settingsPane(parts[1]) : .settings
        case "cameras"?: self = .cameras
        case "member"?:
            if parts.count == 2 {
                guard let s = SessionID(parts[1]) else { return nil }
                self = .member(s)
            } else {
                self = .member(2)
            }
        default: return nil
        }
    }
}

enum Appearance: String, Equatable {
    case light, dark
}

struct LaunchOptions: Equatable {
    var fake: FakeScenario?
    var ephemeral = false
    var appearance: Appearance?
    var screen: LaunchScreen?
    var dialog: String?
    var micMode: MicMode?
    var demoVoice = false
    /// NEO_DOCK=expanded: the dock's audio details open once joined.
    var dockExpanded = false
    var demoChat = false
    var autoJoin = false
    var landscape = false
    var identityFile: String?
    /// Test mode (NEO_TEST_JOIN and friends; ios/Sources/TestMode).
    var test: TestModeOptions?
    /// Lines for stderr: switches that were given but not understood.
    var warnings: [String] = []

    /// The switches of this process (environment first, then launch arguments).
    static func current() -> LaunchOptions {
        parse(value)
    }

    /// One switch of this process: the environment, then a launch argument.
    static func value(_ key: String) -> String? {
        if let v = ProcessInfo.processInfo.environment[key], !v.isEmpty { return v }
        if let v = UserDefaults.standard.string(forKey: key), !v.isEmpty { return v }
        return nil
    }

    /// Parse from a lookup (pure, for the tests).
    static func parse(_ value: (String) -> String?) -> LaunchOptions {
        var o = LaunchOptions()
        if let f = value("NEO_FAKE") {
            o.fake = FakeScenario(rawValue: f) ?? (f == "1" ? .default : nil)
            if o.fake == nil {
                o.warnings.append("unknown NEO_FAKE scenario \(f); using join")
                o.fake = .join
            }
        }
        switch value("NEO_APPEARANCE") {
        case "dark"?: o.appearance = .dark
        case "light"?: o.appearance = .light
        case let v?: o.warnings.append("unknown NEO_APPEARANCE \(v)")
        case nil: break
        }
        if let s = value("NEO_SCREEN") {
            o.screen = LaunchScreen(s)
            if o.screen == nil { o.warnings.append("unknown NEO_SCREEN \(s)") }
        } else if let pane = value("NEO_SETTINGS") {
            o.screen = pane == "1" ? .settings : .settingsPane(pane.lowercased())
        }
        o.dialog = value("NEO_DIALOG")
        if let m = value("NEO_MIC_MODE") {
            o.micMode = MicMode(rawValue: m)
            if o.micMode == nil { o.warnings.append("unknown NEO_MIC_MODE \(m)") }
        }
        o.demoVoice = value("NEO_DEMO_VOICE") == "1"
        o.dockExpanded = value("NEO_DOCK") == "expanded"
        o.demoChat = value("NEO_DEMO_CHAT") == "1"
        o.autoJoin = value("NEO_AUTOJOIN") == "1"
        o.landscape = value("NEO_ORIENTATION") == "landscape"
        o.identityFile = value("NEO_IDENTITY_FILE")
        if o.fake == nil { o.test = TestModeOptions.parse(value, namePrefix: "iphone", pid: getpid()) }
        o.ephemeral = value("NEO_EPHEMERAL") == "1" || o.fake != nil || o.test != nil
        return o
    }

    /// The dialog NEO_DIALOG names, for the fake world (macOS's mapping).
    var dialogRoute: DialogRoute? {
        switch dialog {
        case "serverInfo"?: .serverInfo
        case "encryption"?: .encryption
        case "classicWarning"?: .classicWarning
        case "localVolume"?: .localVolume(session: 2)
        case "userInfo"?: .userInfo(session: 2)
        case "identity"?: .identity
        case "comment"?: .comment(session: nil)
        case "avatar"?: .avatar
        case "voiceTargets"?: .voiceTargets
        case "banList"?: .banList
        case "acl"?: .acl(channel: 1)
        default: nil
        }
    }
}
