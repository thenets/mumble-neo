// Persisted user preferences, schema version 13: the shape, the defaults and
// the coercion that turns any parsed payload (hand-edited, half-written, or
// from an older version) into a complete Settings. A port of
// web/src/settings/schema.ts. Pure: no storage access (SettingsStore does
// that), so it is unit-tested directly.
//
// Every field is validated on load; a bad value falls back to its default.
// Fields that do not apply natively yet (pluginOrigins, positionalAudio,
// shareAudio, shareMode) are kept, and so is any key this build does not
// know (`extra`), so a payload round-trips unchanged.

import Foundation

public enum MicMode: String, Equatable, Sendable, CaseIterable { case vad, ptt, pttMute = "ptt-mute" }
public enum SendKey: String, Equatable, Sendable, CaseIterable { case enter, ctrlEnter = "ctrl-enter" }
public enum NoiseSuppression: String, Equatable, Sendable, CaseIterable { case rnnoise, deepfilter, browser, off }
public enum PositionalMode: String, Equatable, Sendable, CaseIterable { case auto, on, off }
public enum ShareModeSetting: String, Equatable, Sendable, CaseIterable { case quality, fast }
public enum ThemeChoice: String, Equatable, Sendable, CaseIterable { case system, light, dark }

/// One whisper/shout target as stored: users by fingerprint (sessions change
/// on every reconnect), resolved to sessions when the VoiceTarget is sent.
public struct StoredVoiceTarget: Equatable, Sendable {
    public var fingerprints: [String]?
    public var channel: ChannelID?
    /// Whichever channel you are in when it is sent.
    public var currentChannel: Bool
    public var group: String?
    public var links: Bool
    public var children: Bool
    public init(fingerprints: [String]? = nil, channel: ChannelID? = nil, currentChannel: Bool = false, group: String? = nil, links: Bool = false, children: Bool = false) {
        self.fingerprints = fingerprints
        self.channel = channel
        self.currentChannel = currentChannel
        self.group = group
        self.links = links
        self.children = children
    }
}

/// A key that, held, sends voice to VoiceTarget `id` instead of your channel.
public struct VoiceTargetBinding: Equatable, Sendable, Identifiable {
    /// VoiceTarget id, 1..30.
    public var id: Int
    public var label: String
    /// KeyboardEvent.code; "" = no key.
    public var key: String
    public var targets: [StoredVoiceTarget]
    public init(id: Int, label: String, key: String = "", targets: [StoredVoiceTarget] = []) {
        self.id = id
        self.label = label
        self.key = key
        self.targets = targets
    }
}

public struct Settings: Equatable, Sendable {
    public static let schemaVersion = 13

    // Profile
    public var displayName = ""
    /// host:port joined by default.
    public var defaultAddress = ""
    public var rememberPassword = true

    // Voice (capture and gate)
    public var micMode: MicMode = .vad
    /// "Auto-enhance input".
    public var audioAuto = true
    public var inputGainDb: Double = 0
    public var noiseSuppression: NoiseSuppression = .rnnoise
    public var echoCancellation = true
    public var openThresholdDb: Double = -45
    public var releaseAfterMs: Double = 500
    public var pttKey = "Space"
    /// The desktop apps' global push-to-talk key, an Electron accelerator ("" = none).
    public var globalPttKey = ""
    public var inputDeviceId = ""
    public var autoGain = true

    // Playback
    public var outputDeviceId = ""
    /// Percent, 0..200.
    public var outputVolume: Double = 100
    /// "Auto-enhance output".
    public var outputAuto = false
    public var outputDenoise = true
    public var outputLevel = true
    public var jitterMinMs: Double = 40
    public var jitterMaxMs: Double = 300

    // Whisper / shout
    public var voiceTargets: [VoiceTargetBinding] = []

    // Plugins (web only; kept so they round-trip)
    public var pluginOrigins: [String] = []
    public var positionalAudio: PositionalMode = .auto

    // Access tokens, per server (serverKey(address))
    public var accessTokens: [String: [String]] = [:]

    // Screen sharing (later milestone; kept)
    public var shareAudio = false
    public var shareMode: ShareModeSetting = .fast

    // Camera (docs/protocol.md section 12; v13)
    /// The camera to open ("" = the system's default).
    public var cameraDeviceId = ""
    /// "Camera quality": the most you send (the adaptation runs below it); a live camera follows it.
    public var cameraQuality: CameraQuality = .auto
    /// "Incoming video quality": the most you receive of each camera (Auto: from the tile's size).
    public var cameraViewQuality: CameraQuality = .auto
    /// Show the cameras in your channel by themselves; off, a click on a camera badge shows one.
    public var cameraAutoShow = true

    // Text & chat
    public var sendKey: SendKey = .enter
    public var notifySound = true
    public var presenceSound = true
    public var highlightMentions = true
    public var groupMessages = true

    // Appearance
    public var theme: ThemeChoice = .system
    /// 0 = 100%, each step +10%.
    public var textScale = 0
    public var reduceMotion = false
    public var alwaysShowMembers = false

    /// Keys this build does not know, kept verbatim.
    public var extra: [String: JSONValue] = [:]

    public init() {}

    public static let defaults = Settings()

    public static let inputGainRange: ClosedRange<Double> = -12...24
    public static let jitterMinRange: ClosedRange<Double> = 20...200
    public static let jitterMaxRange: ClosedRange<Double> = 60...1000
    public static let outputVolumeRange: ClosedRange<Double> = 0...200
    public static let maxTokenLength = 128
    public static let maxTokensPerServer = 32
    static let maxTokenServers = 64
    static let maxPluginOrigins = 32

    /// The keys the schema owns (everything else goes to `extra`).
    public static let knownKeys: Set<String> = [
        "displayName", "defaultAddress", "rememberPassword", "micMode", "audioAuto", "inputGainDb",
        "noiseSuppression", "echoCancellation", "openThresholdDb", "releaseAfterMs", "pttKey", "globalPttKey",
        "inputDeviceId", "autoGain", "outputDeviceId", "outputVolume", "outputAuto", "outputDenoise", "outputLevel",
        "jitterMinMs", "jitterMaxMs", "voiceTargets", "pluginOrigins", "positionalAudio", "accessTokens",
        "shareAudio", "shareMode", "sendKey", "notifySound", "presenceSound", "highlightMentions", "groupMessages",
        "theme", "textScale", "reduceMotion", "alwaysShowMembers", "cameraDeviceId", "cameraQuality", "cameraViewQuality",
        "cameraAutoShow",
    ]

    // MARK: - access tokens

    /// The key a server's tokens (and password) are stored under: its address, lowercased.
    public static func serverKey(_ address: String) -> String {
        address.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    /// The tokens stored for a server address.
    public func tokens(for address: String) -> [String] { accessTokens[Self.serverKey(address)] ?? [] }

    /// accessTokens with one server's list replaced (an empty list removes the entry).
    public static func withTokens(_ all: [String: [String]], _ address: String, _ tokens: [String]) -> [String: [String]] {
        var out = all
        let list = SettingsCoercion.tokenList(.array(tokens.map { .string($0) }))
        out[serverKey(address)] = list.isEmpty ? nil : list
        return out
    }
}

/// The coercion helpers (web schema.ts guards), public for the tests.
public enum SettingsCoercion {
    static let keyCode = try! NSRegularExpression(pattern: "^[A-Za-z0-9]{1,32}$")
    static let hexFingerprint = try! NSRegularExpression(pattern: "^[0-9a-f]{16,128}$")
    static let acceleratorKey = try! NSRegularExpression(
        pattern: #"^(?:[a-z0-9]|f(?:[1-9]|1[0-9]|2[0-4])|space|tab|capslock|numlock|scrolllock|backspace|delete|insert|return|enter|up|down|left|right|home|end|pageup|pagedown|escape|esc|volumeup|volumedown|volumemute|medianexttrack|mediaprevioustrack|mediastop|mediaplaypause|printscreen|num[0-9]|numdec|numadd|numsub|nummult|numdiv|plus|[-=\[\]\\;',./`])$"#)
    static let modifiers: Set<String> = [
        "command", "cmd", "control", "ctrl", "commandorcontrol", "cmdorctrl", "alt", "option", "altgr", "shift", "super",
        "meta",
    ]

    static func matches(_ re: NSRegularExpression, _ s: String) -> Bool {
        re.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
    }

    static func oneOf<T: RawRepresentable>(_ v: JSONValue?, _ fallback: T) -> T where T.RawValue == String {
        v?.string.flatMap(T.init(rawValue:)) ?? fallback
    }

    static func numIn(_ v: JSONValue?, _ range: ClosedRange<Double>, _ fallback: Double) -> Double {
        guard let n = v?.number else { return fallback }
        return min(range.upperBound, max(range.lowerBound, n))
    }

    static func bool(_ v: JSONValue?, _ fallback: Bool) -> Bool { v?.bool ?? fallback }

    /// A string cut to `max` UTF-16 units (JS slice), or the fallback.
    static func str(_ v: JSONValue?, _ max: Int, _ fallback: String = "") -> String {
        guard let s = v?.string else { return fallback }
        let u = Array(s.utf16)
        if u.count <= max { return s }
        return String(utf16CodeUnits: Array(u[0..<max]), count: max)
    }

    /// JS Math.round: halves round up.
    static func jsRound(_ x: Double) -> Double { (x + 0.5).rounded(.down) }

    /// Whether `s` is an accelerator Electron accepts: distinct modifiers, then exactly one key.
    public static func isAccelerator(_ v: JSONValue?) -> Bool {
        guard let s = v?.string, !s.isEmpty, s.utf16.count <= 64 else { return false }
        var parts = s.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
        let key = parts.removeLast().lowercased()
        guard matches(acceleratorKey, key) else { return false }
        let mods = parts.map { $0.lowercased() }
        return mods.allSatisfy(modifiers.contains) && Set(mods).count == mods.count
    }

    static func target(_ raw: JSONValue) -> StoredVoiceTarget? {
        guard let o = raw.object else { return nil }
        var t = StoredVoiceTarget()
        if let fps = o["fingerprints"]?.array {
            let ok = fps.compactMap(\.string).filter { matches(hexFingerprint, $0) }.prefix(64)
            if !ok.isEmpty { t.fingerprints = Array(ok) }
        }
        if let c = o["channel"]?.number, c >= 0, c.rounded() == c, c <= Double(UInt32.max) { t.channel = ChannelID(c) }
        if o["currentChannel"]?.bool == true { t.currentChannel = true }
        if let g = o["group"]?.string, !g.isEmpty { t.group = str(.string(g), 64) }
        if o["links"]?.bool == true { t.links = true }
        if o["children"]?.bool == true { t.children = true }
        return t.fingerprints != nil || t.channel != nil || t.currentChannel ? t : nil
    }

    public static func voiceTargets(_ raw: JSONValue?) -> [VoiceTargetBinding] {
        guard let list = raw?.array else { return [] }
        var out: [VoiceTargetBinding] = []
        var ids = Set<Int>()
        for b in list {
            guard let o = b.object, let n = o["id"]?.number, n.rounded() == n, n >= 1, n <= 30 else { continue }
            let id = Int(n)
            guard ids.insert(id).inserted else { continue }
            let key = o["key"]?.string.flatMap { matches(keyCode, $0) ? $0 : nil } ?? ""
            let targets = (o["targets"]?.array ?? []).compactMap(target).prefix(16)
            out.append(VoiceTargetBinding(id: id, label: str(o["label"], 64, "Target \(id)"), key: key, targets: Array(targets)))
        }
        return out.sorted { $0.id < $1.id }
    }

    /// Keep "*" and well-formed origins (scheme://host[:port], nothing else), deduplicated.
    public static func pluginOrigins(_ raw: JSONValue?) -> [String] {
        guard let list = raw?.array else { return [] }
        var out: [String] = []
        for v in list {
            guard let s = v.string, s.utf16.count <= 256 else { continue }
            let o = s.trimmingCharacters(in: .whitespacesAndNewlines)
            if (o == "*" || isOrigin(o)) && !out.contains(o) { out.append(o) }
            if out.count == Settings.maxPluginOrigins { break }
        }
        return out
    }

    /// Whether `o` is exactly an origin as the URL parser serialises it.
    static func isOrigin(_ o: String) -> Bool {
        guard let c = URLComponents(string: o), let scheme = c.scheme?.lowercased(), let host = c.host, !host.isEmpty
        else { return false }
        let defaults = ["http": 80, "https": 443, "ws": 80, "wss": 443, "ftp": 21]
        guard let def = defaults[scheme] else { return false }
        if c.user != nil || c.password != nil || c.query != nil || c.fragment != nil || !c.path.isEmpty { return false }
        if let p = c.port, p == def { return false }
        let canonical = "\(scheme)://\(host.lowercased())" + (c.port.map { ":\($0)" } ?? "")
        return canonical == o
    }

    /// Trimmed, non-empty, deduplicated tokens, at most maxTokensPerServer.
    public static func tokenList(_ raw: JSONValue?) -> [String] {
        guard let list = raw?.array else { return [] }
        var out: [String] = []
        for v in list {
            guard let s = v.string else { continue }
            let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
            if t.isEmpty || t.utf16.count > Settings.maxTokenLength || out.contains(t) { continue }
            out.append(t)
            if out.count == Settings.maxTokensPerServer { break }
        }
        return out
    }

    public static func accessTokens(_ raw: JSONValue?) -> [String: [String]] {
        guard let o = raw?.object else { return [:] }
        var out: [String: [String]] = [:]
        // JS object key order is insertion order; sort for determinism here.
        for (k, v) in o.sorted(by: { $0.key < $1.key }) {
            let key = k.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if key.isEmpty || key.utf16.count > 255 || out[key] != nil { continue }
            let list = tokenList(v)
            if list.isEmpty { continue }
            out[key] = list
            if out.count == Settings.maxTokenServers { break }
        }
        return out
    }

    /// Coerce an arbitrary parsed payload into a complete v13 Settings.
    public static func coerce(_ raw: JSONValue?) -> Settings {
        guard let o = raw?.object else { return Settings() }
        let d = Settings.defaults
        var s = Settings()
        s.displayName = str(o["displayName"], 64)
        s.defaultAddress = str(o["defaultAddress"], 255).trimmingCharacters(in: .whitespacesAndNewlines)
        s.rememberPassword = bool(o["rememberPassword"], d.rememberPassword)

        s.micMode = oneOf(o["micMode"], d.micMode)
        s.audioAuto = bool(o["audioAuto"], d.audioAuto)
        s.inputGainDb = numIn(o["inputGainDb"], Settings.inputGainRange, d.inputGainDb)
        s.noiseSuppression = oneOf(o["noiseSuppression"], d.noiseSuppression)
        s.echoCancellation = bool(o["echoCancellation"], d.echoCancellation)
        s.openThresholdDb = numIn(o["openThresholdDb"], -60 ... -6, d.openThresholdDb)
        s.releaseAfterMs = numIn(o["releaseAfterMs"], 0...1500, d.releaseAfterMs)
        s.pttKey = o["pttKey"]?.string.flatMap { matches(keyCode, $0) ? $0 : nil } ?? d.pttKey
        s.globalPttKey = isAccelerator(o["globalPttKey"]) ? o["globalPttKey"]!.string! : d.globalPttKey
        s.inputDeviceId = str(o["inputDeviceId"], 256)
        s.autoGain = bool(o["autoGain"], d.autoGain)

        s.outputDeviceId = str(o["outputDeviceId"], 256)
        s.outputVolume = jsRound(numIn(o["outputVolume"], Settings.outputVolumeRange, d.outputVolume))
        s.outputAuto = bool(o["outputAuto"], d.outputAuto)
        s.outputDenoise = bool(o["outputDenoise"], d.outputDenoise)
        s.outputLevel = bool(o["outputLevel"], d.outputLevel)
        s.jitterMinMs = numIn(o["jitterMinMs"], Settings.jitterMinRange, d.jitterMinMs)
        s.jitterMaxMs = max(s.jitterMinMs + 20, numIn(o["jitterMaxMs"], Settings.jitterMaxRange, d.jitterMaxMs))

        s.voiceTargets = voiceTargets(o["voiceTargets"])
        s.pluginOrigins = pluginOrigins(o["pluginOrigins"])
        s.positionalAudio = oneOf(o["positionalAudio"], d.positionalAudio)
        s.accessTokens = accessTokens(o["accessTokens"])
        s.shareAudio = bool(o["shareAudio"], d.shareAudio)
        s.shareMode = oneOf(o["shareMode"], d.shareMode)

        s.cameraDeviceId = str(o["cameraDeviceId"], 256)
        s.cameraQuality = oneOf(o["cameraQuality"], d.cameraQuality)
        s.cameraViewQuality = oneOf(o["cameraViewQuality"], d.cameraViewQuality)
        s.cameraAutoShow = bool(o["cameraAutoShow"], d.cameraAutoShow)

        s.sendKey = oneOf(o["sendKey"], d.sendKey)
        s.notifySound = bool(o["notifySound"], d.notifySound)
        s.presenceSound = bool(o["presenceSound"], d.presenceSound)
        s.highlightMentions = bool(o["highlightMentions"], d.highlightMentions)
        s.groupMessages = bool(o["groupMessages"], d.groupMessages)

        s.theme = oneOf(o["theme"], d.theme)
        s.textScale = Int(jsRound(numIn(o["textScale"], 0...4, Double(d.textScale))))
        s.reduceMotion = bool(o["reduceMotion"], d.reduceMotion)
        s.alwaysShowMembers = bool(o["alwaysShowMembers"], d.alwaysShowMembers)

        s.extra = o.filter { !Settings.knownKeys.contains($0.key) }
        return s
    }

    /// The open threshold version 1 shipped as its default (it kept the gate shut).
    static let v1DefaultOpenThresholdDb: Double = -32
    static let v2DefaultHoldMs: Double = 200
    static let v2DefaultReleaseMs: Double = 500

    /// Bring a stored payload of any known version to v13 (v12 -> v13 only
    /// adds the camera settings, so 3...13 coerce as they are). Unknown versions
    /// are discarded wholesale (defaults). See web schema.ts migrate for the
    /// history of each step.
    public static func migrate(version: JSONValue?, settings: JSONValue?) -> Settings {
        guard let v = version?.number, v.rounded() == v else { return Settings() }
        let n = Int(v)
        if (3...Settings.schemaVersion).contains(n) { return coerce(settings) }
        guard n == 1 || n == 2 else { return Settings() }
        var o = settings?.object ?? [:]
        if n == 1 && o["openThresholdDb"]?.number == v1DefaultOpenThresholdDb {
            o["openThresholdDb"] = .number(Settings.defaults.openThresholdDb)
        }
        let hold = numIn(o["holdOpenMs"], 0...1000, v2DefaultHoldMs)
        let release = numIn(o["releaseAfterMs"], 0...1500, v2DefaultReleaseMs)
        // v2 stored defaults too, so its untouched pair (200 + 500) is taken as never chosen.
        o["releaseAfterMs"] = .number(
            hold == v2DefaultHoldMs && release == v2DefaultReleaseMs
                ? Settings.defaults.releaseAfterMs : min(1500, hold + release))
        o["holdOpenMs"] = nil
        o["defaultServerId"] = nil
        return coerce(.object(o))
    }
}

extension Settings {
    /// The settings as the web's JSON object (unknown keys included).
    public var json: JSONValue {
        func num(_ d: Double) -> JSONValue { .number(d) }
        let targets: [JSONValue] = voiceTargets.map { b in
            .object([
                "id": .number(Double(b.id)), "label": .string(b.label), "key": .string(b.key),
                "targets": .array(
                    b.targets.map { t in
                        var o: [String: JSONValue] = [:]
                        if let f = t.fingerprints { o["fingerprints"] = .array(f.map { .string($0) }) }
                        if let c = t.channel { o["channel"] = .number(Double(c)) }
                        if t.currentChannel { o["currentChannel"] = true }
                        if let g = t.group { o["group"] = .string(g) }
                        if t.links { o["links"] = true }
                        if t.children { o["children"] = true }
                        return .object(o)
                    }),
            ])
        }
        var o: [String: JSONValue] = extra
        o["displayName"] = .string(displayName)
        o["defaultAddress"] = .string(defaultAddress)
        o["rememberPassword"] = .bool(rememberPassword)
        o["micMode"] = .string(micMode.rawValue)
        o["audioAuto"] = .bool(audioAuto)
        o["inputGainDb"] = num(inputGainDb)
        o["noiseSuppression"] = .string(noiseSuppression.rawValue)
        o["echoCancellation"] = .bool(echoCancellation)
        o["openThresholdDb"] = num(openThresholdDb)
        o["releaseAfterMs"] = num(releaseAfterMs)
        o["pttKey"] = .string(pttKey)
        o["globalPttKey"] = .string(globalPttKey)
        o["inputDeviceId"] = .string(inputDeviceId)
        o["autoGain"] = .bool(autoGain)
        o["outputDeviceId"] = .string(outputDeviceId)
        o["outputVolume"] = num(outputVolume)
        o["outputAuto"] = .bool(outputAuto)
        o["outputDenoise"] = .bool(outputDenoise)
        o["outputLevel"] = .bool(outputLevel)
        o["jitterMinMs"] = num(jitterMinMs)
        o["jitterMaxMs"] = num(jitterMaxMs)
        o["voiceTargets"] = .array(targets)
        o["pluginOrigins"] = .array(pluginOrigins.map { .string($0) })
        o["positionalAudio"] = .string(positionalAudio.rawValue)
        o["accessTokens"] = .object(accessTokens.mapValues { .array($0.map { .string($0) }) })
        o["shareAudio"] = .bool(shareAudio)
        o["shareMode"] = .string(shareMode.rawValue)
        o["cameraDeviceId"] = .string(cameraDeviceId)
        o["cameraQuality"] = .string(cameraQuality.rawValue)
        o["cameraViewQuality"] = .string(cameraViewQuality.rawValue)
        o["cameraAutoShow"] = .bool(cameraAutoShow)
        o["sendKey"] = .string(sendKey.rawValue)
        o["notifySound"] = .bool(notifySound)
        o["presenceSound"] = .bool(presenceSound)
        o["highlightMentions"] = .bool(highlightMentions)
        o["groupMessages"] = .bool(groupMessages)
        o["theme"] = .string(theme.rawValue)
        o["textScale"] = num(Double(textScale))
        o["reduceMotion"] = .bool(reduceMotion)
        o["alwaysShowMembers"] = .bool(alwaysShowMembers)
        return .object(o)
    }
}
