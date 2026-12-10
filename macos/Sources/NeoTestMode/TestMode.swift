// Test mode, for the end-to-end suites of the macOS app (macos/test/e2e-voice.mjs,
// in the VM) and the iPhone app (ios/test/e2e-voice.mjs, on the simulator);
// the counterpart of desktop-tauri/src/testmode.rs. Nothing drives a SwiftUI
// window from outside, so the app joins by itself, says what happens on
// stdout, and takes a few commands on stdin. The words are the same on
// both; what differs per platform (the window id, focus, quitting) is the
// app's TestModeHost.
//
//   NEO_TEST_JOIN=host:port[/channel]   join at launch (then that channel)
//   NEO_TEST_NAME=<name>                the name to join with (mac-<pid>,
//                                       iphone-<pid>)
//   NEO_TEST_TRANSPORT=quic|relay       dial only that path
//   NEO_TEST_TOFU=accept                trust a new self-signed certificate
//                                       (never a changed one)
//   NEO_TEST_TONE_HZ, NEO_TEST_RECORD   NeoAudio's hooks: a sine instead of
//                                       the microphone, the mixed output to a WAV
//
// Every stdout line the suite reads starts with "neotest " and is
// key=value pairs after a word:
//
//   neotest started pid=… version=…
//   neotest window id=<CGWindowID>          for screencapture -l (the host's id)
//   neotest status phase=<phase> [error=<code>]
//   neotest untrusted fingerprint=<hex> changed=0|1, neotest trusted …
//   neotest connected session=<n> transport=quic|relay fallback=<why>
//   neotest channel id=<n> name=<name>      your channel changed
//   neotest user session=<n> name=<name> fingerprint=<hex> | neotest left session=<n>
//   neotest talking session=<n> name=<name> on=0|1 context=<ctx>
//   neotest target id=<n> sessions=<a,b>    a VoiceTargetSet was sent
//   neotest stats transport=… sent=… recv=… encoded=… gate=0|1 input_db=… (every 5 s)
//   neotest restore-failed what=<…> error=<code>
//   neotest error what=<…>                  a command on stdin failed
//   neotest quit
//
// Commands on stdin, one per line (NEO_TEST_STDIN=<path>: from that file
// instead, a FIFO the suite writes; the iPhone simulator gives an app no
// usable stdin):
//
//   quit                    quit cleanly (also when stdin closes)
//   channel <name>          join a channel by name ("Root" for the root)
//   whisper <name>          voice target 1 = that user (by fingerprint), and
//                           transmit to it; "whisper off" goes back to the channel
//   mute on|off, deaf on|off
//   lane 3.5: avatar <path>, avatar-dialog <path>, comment <text>,
//   comment-dialog, inspect <name>, close-dialog (TestModeBlobs.swift, which
//   also says avatar, comment, avatar-uploaded, comment-saved)
//
// lane 3.1: chat: say, dm and focus on stdin; chat, sent, unread, badge,
// notify and sound on stdout (TestModeChat.swift).
// lane 3.3: also on stdin shout <channel>|off, listen/unlisten <channel>,
// volume <name> <0..2>, localmute <name> on|off, hold <id>, release [id];
// on stdout neotest listening channels=<names|->, neotest volume session=
// volume= muted=, neotest transmit target=<n>, neotest target id= channel=.
//
// lane 3.2: voice controls
//
//   ptt down|up             the global push-to-talk key, as Carbon would
//                           report it (real key events cannot be injected
//                           reliably into the VM): answers neotest ptt down= target=
//   mode vad|ptt|ptt-mute   the mic mode (settings micMode): neotest mode mode=
//   loopback on|off         the audio diagnostics' loopback test (target 31)
//
// Camera video: camera on|off|state|quality|view|device|devices|autoshow|
// show|hide|focus|tile|frames|stats and cameras on stdin; neotest camera,
// camera-refused, camera-frames, camera-stats, cameras on stdout
// (TestModeCamera.swift, the .NET clients' words). The camera is the
// synthetic test pattern (NEO_TEST_CAMERA=synthetic|device|off).
//
// Test mode keeps everything in memory (NEO_EPHEMERAL): a fresh identity,
// no Keychain, no saved settings.

import Foundation
import NeoKit

/// What test mode needs from the app around it.
@MainActor
public protocol TestModeHost: AnyObject {
    /// The main window's id, for "neotest window" (nil: no such line).
    var windowID: String? { get }
    /// The id of the dialog sheet on screen, for "neotest dialog … window=" (nil: "-").
    func sheetWindowID() -> String?
    /// "focus on|off|auto": override the window's focus (nil: the real one
    /// again); false when there is nothing to override.
    func setFocusOverride(_ focused: Bool?) -> Bool
    /// Quit the app ("quit", after "neotest quit").
    func terminate()
}

/// A launch switch: the environment first, then a launch argument of the
/// same name (UserDefaults' argument domain), as both apps' LaunchOptions.
public enum TestModeEnv {
    public static func value(_ key: String) -> String? {
        if let v = ProcessInfo.processInfo.environment[key], !v.isEmpty { return v }
        if let v = UserDefaults.standard.string(forKey: key), !v.isEmpty { return v }
        return nil
    }
}

public struct TestModeOptions: Sendable, Equatable {
    public var address: String
    public var channel: String?
    public var name: String
    public var transport: TransportPath?
    public var acceptCertificate: Bool

    /// - Parameter namePrefix: the default name is "<prefix>-<pid>".
    public static func current(namePrefix: String) -> TestModeOptions? {
        parse(TestModeEnv.value, namePrefix: namePrefix, pid: getpid())
    }

    /// Parse from a lookup (pure, for the tests).
    public static func parse(_ value: (String) -> String?, namePrefix: String, pid: Int32) -> TestModeOptions? {
        guard let join = value("NEO_TEST_JOIN") else { return nil }
        var address = join
        var channel: String?
        if let slash = join.firstIndex(of: "/"), !join.hasPrefix("https://") {
            address = String(join[..<slash])
            channel = String(join[join.index(after: slash)...]).removingPercentEncoding
            if channel?.isEmpty == true { channel = nil }
        }
        let transport: TransportPath? =
            switch value("NEO_TEST_TRANSPORT") {
            case "quic"?: .quic
            case "relay"?: .relay
            default: nil
            }
        return TestModeOptions(
            address: address, channel: channel, name: value("NEO_TEST_NAME") ?? "\(namePrefix)-\(pid)",
            transport: transport, acceptCertificate: value("NEO_TEST_TOFU") == "accept")
    }
}

@MainActor
public final class TestMode {
    private let options: TestModeOptions
    private let model: AppModel
    private let host: TestModeHost
    private var subscription: EngineSubscription?
    private var joinedChannel = false
    private var lastChannel: ChannelID?
    private var knownUsers = Set<SessionID>()
    private var lastPhase: String?
    private var statsSeen = 0
    // lane 3.1: chat: lines, unread counts and the say/dm/focus commands (TestModeChat.swift).
    private var chat: TestModeChat?
    // lane 3.3: the channels you listen to, as last reported
    private var lastListening: [ChannelID]?
    // lane 3.4: identity, link codes, the admin token, dialogs (TestModeIdentity.swift)
    private var identity: TestModeIdentity?
    /// lane 3.2: the keyboard's control of the transmit path (AppDelegate sets it).
    public var keys: TransmitKeys?

    public init(options: TestModeOptions, model: AppModel, host: TestModeHost) {
        self.options = options
        self.model = model
        self.host = host
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "dev"
        Self.say("started", ["pid": "\(getpid())", "version": version, "core": LibNeoClient.version])
        if let id = host.windowID { Self.say("window", ["id": id]) }
        if TestModeEnv.value("NEO_TEST_TONE_HZ") != nil {
            // A steady sine is not speech: automatic audio (which opens the
            // gate only on voiced frames) would learn it as the noise floor.
            // The tone goes through the manual gate instead.
            model.settings.update { $0.audioAuto = false }
            model.applyAudioSettings()
        }
        subscription = model.engine.subscribe { [weak self] e in self?.event(e) }
        // lane 3.1: chat
        chat = TestModeChat(model: model, host: host)
        track { [weak self] in self?.watch() }
        readStdin()
        // lane 3.4: NEO_TEST_ADMIN_TOKEN and NEO_TEST_LINK_CODE go into the join's options.
        identity = TestModeIdentity(model: model, host: host)
        model.join(TestModeIdentity.joinOptions(ConnectOptions(address: options.address, name: options.name, transport: options.transport)))
    }

    /// One line on stdout, flushed at once.
    public static func say(_ word: String, _ fields: KeyValuePairs<String, String> = [:]) {
        var line = "neotest \(word)"
        for (k, v) in fields { line += " \(k)=\(v.replacingOccurrences(of: " ", with: "_"))" }
        FileHandle.standardOutput.write(Data((line + "\n").utf8))
    }

    private func event(_ e: EngineEvent) {
        switch e {
        case .status(let s):
            let phase = s.phase.rawValue
            if case .idle(let err?) = s {
                Self.say("status", ["phase": phase, "error": err.code.rawValue])
            } else if phase != lastPhase {
                Self.say("status", ["phase": phase])
            }
            lastPhase = phase
            if case .connected(let session) = s {
                let live = model.engine as? LiveEngine
                Self.say("connected", [
                    "session": "\(session)", "transport": (live?.transport ?? .quic).rawValue,
                    "fallback": live?.fallbackReason ?? "-",
                ])
            }
        case .talking(let session, let on, let ctx):
            Self.say("talking", [
                "session": "\(session)", "name": model.state.users[session]?.name ?? "?", "on": on ? "1" : "0",
                "context": ctx.rawValue,
            ])
        case .stats(let s):
            statsSeen += 1
            if statsSeen % 5 == 1 {
                Self.say("stats", [
                    "transport": s.transport.rawValue, "sent": "\(s.datagramsSent)", "recv": "\(s.datagramsRecv)",
                    "encoded": "\(s.framesEncoded)", "gate": s.gateOpen ? "1" : "0", "input_db": String(format: "%.1f", s.inputDb),
                    "rtt_ms": String(format: "%.0f", s.rttMs ?? -1),
                ])
            }
        case .restoreFailed(let what, let error):
            Self.say("restore-failed", ["what": what, "error": error.code.rawValue])
        case .untrustedCert(let u):
            Self.say("untrusted", ["fingerprint": TrustPolicy.normalize(u.fingerprint) ?? u.fingerprint, "changed": u.changedFrom == nil ? "0" : "1"])
        case .server(.userState(let d, _, _)) where d.session != model.state.session && !knownUsers.contains(d.session):
            knownUsers.insert(d.session)
            if let u = model.state.users[d.session] { Self.say("user", ["session": "\(u.session)", "name": u.name, "fingerprint": u.fingerprint ?? "-"]) }
        case .server(.userRemoved(let s, _, _, _, _)):
            knownUsers.remove(s)
            Self.say("left", ["session": "\(s)"])
        case .server(.sync(let snap)):
            knownUsers = []
            for u in snap.users where u.session != snap.session {
                knownUsers.insert(u.session)
                Self.say("user", ["session": "\(u.session)", "name": u.name, "fingerprint": u.fingerprint ?? "-"])
            }
        default: break
        }
    }

    /// Model state the suite cares about: the TOFU question, your channel,
    /// the join's channel.
    private func watch() {
        if let u = model.untrusted, options.acceptCertificate, u.changedFrom == nil {
            DispatchQueue.main.async { [weak self] in
                guard let self, self.model.untrusted == u else { return }
                Self.say("trusted", ["fingerprint": TrustPolicy.normalize(u.fingerprint) ?? u.fingerprint])
                self.model.trustCertificate()
            }
        }
        let me = model.selfUser
        if let me, me.channel != lastChannel {
            lastChannel = me.channel
            Self.say("channel", ["id": "\(me.channel)", "name": model.state.channels[me.channel]?.name ?? "?"])
        }
        // lane 3.3: neotest listening channels=<names> when the set changes
        if let me, me.listening.sorted() != lastListening {
            lastListening = me.listening.sorted()
            let names = me.listening.sorted().map { model.state.channels[$0].map { $0.parent == nil ? "Root" : $0.name } ?? "\($0)" }
            Self.say("listening", ["channels": names.isEmpty ? "-" : names.joined(separator: ",")])
        }
        // end lane 3.3
        if model.state.synced, !joinedChannel, let name = options.channel {
            joinedChannel = true
            DispatchQueue.main.async { [weak self] in self?.command("channel \(name)") }
        }
    }

    private func readStdin() {
        Thread.detachNewThread {
            // read(2) on fd 0, not readLine(): readLine blocks while holding
            // stdin's stdio lock, and anything on the main thread that
            // touches that lock then hangs with it. NSXMLNode's XPath does
            // (its XQuery lexer calls fileno(stdin)), and Sparkle parses
            // every appcast with it: with NEO_UPDATER=1 in test mode the app
            // froze at its first update check.
            let fd = Self.inputFile()
            for line in Self.stdinLines(fd) {
                let text = line.trimmingCharacters(in: .whitespaces)
                if text.isEmpty { continue }
                DispatchQueue.main.async { MainActor.assumeIsolated { TestMode.shared?.command(text) } }
                if text == "quit" { return }
            }
            // stdin closed: the suite went away.
            DispatchQueue.main.async { MainActor.assumeIsolated { TestMode.shared?.command("quit") } }
        }
        TestMode.shared = self
    }

    /// The lines on stdin until it closes, read with read(2) (no stdio lock).
    nonisolated static func stdinLines(_ fd: Int32 = STDIN_FILENO) -> AnySequence<String> {
        AnySequence(AnyIterator(StdinLines(fd: fd)))
    }

    /// Where commands come from: stdin, or the file NEO_TEST_STDIN names
    /// (opening a FIFO waits for its writer; a file that cannot be opened
    /// reads as closed, so the app quits as when stdin closes).
    nonisolated static func inputFile() -> Int32 {
        guard let path = TestModeEnv.value("NEO_TEST_STDIN") else { return STDIN_FILENO }
        let fd = open(path, O_RDONLY)
        if fd < 0 { FileHandle.standardError.write(Data("mumble-neo: cannot open NEO_TEST_STDIN \(path): errno \(errno)\n".utf8)) }
        return fd
    }

    private struct StdinLines: IteratorProtocol {
        let fd: Int32
        var pending = Data()
        var closed = false

        mutating func next() -> String? {
            while true {
                if let nl = pending.firstIndex(of: UInt8(ascii: "\n")) {
                    let line = String(decoding: pending[pending.startIndex..<nl], as: UTF8.self)
                    pending.removeSubrange(pending.startIndex...nl)
                    return line.hasSuffix("\r") ? String(line.dropLast()) : line
                }
                if closed {
                    guard !pending.isEmpty else { return nil }
                    defer { pending.removeAll() }
                    return String(decoding: pending, as: UTF8.self)
                }
                var buf = [UInt8](repeating: 0, count: 4096)
                let n = fd < 0 ? 0 : read(fd, &buf, buf.count)
                if n > 0 {
                    pending.append(contentsOf: buf[0..<n])
                } else if n < 0 && errno == EINTR {
                    continue
                } else {
                    closed = true
                }
            }
        }
    }

    static var shared: TestMode?

    private func command(_ text: String) {
        let parts = text.split(separator: " ", maxSplits: 1).map(String.init)
        let arg = parts.count > 1 ? parts[1] : ""
        // lane 3.1: chat: say <text>, dm <name> <text>, focus on|off|auto
        if chat?.command(parts[0], arg) == true { return }
        switch parts[0] {
        case "quit":
            Self.say("quit")
            host.terminate()
        case "channel":
            let want = arg.lowercased()
            guard let ch = model.state.channels.values.first(where: { $0.name.lowercased() == want || (want == "root" && $0.id == rootChannel) }) else {
                Self.say("error", ["what": "no channel named \(arg)"])
                return
            }
            if model.selfUser?.channel == ch.id { Self.say("channel", ["id": "\(ch.id)", "name": ch.name]) }
            model.joinChannel(ch.id)
        case "whisper":
            if arg == "off" {
                model.whisperTarget = 0
                Self.say("target", ["id": "0"])
                return
            }
            guard let u = model.state.users.values.first(where: { $0.name == arg && $0.session != model.state.session }), let fp = u.fingerprint else {
                Self.say("error", ["what": "no user named \(arg)"])
                return
            }
            model.settings.update { s in
                s.voiceTargets = [VoiceTargetBinding(id: 1, label: "Whisper \(arg)", targets: [StoredVoiceTarget(fingerprints: [fp])])]
            }
            Task { [weak self] in
                guard let self else { return }
                // Defined on the server (and in libneo's audience) before any voice goes to it.
                await self.model.syncVoiceTargetsNow()
                self.model.whisperTarget = 1
                Self.say("target", ["id": "1", "sessions": "\(u.session)"])
            }
        case "mute":
            model.setSelfMute(arg != "off")
        case "deaf":
            model.setSelfDeaf(arg != "off")
        // lane 3.3: shout, listening, local volume, voice-target keys
        //   shout <channel> | shout off   latch the target that talks to that channel
        //   listen <channel>, unlisten <channel>
        //   volume <name> <0..2>, localmute <name> on|off
        //   hold <id>, release [id]       a voice-target key down / up (AppModel.startWhisper)
        case "shout":
            if arg == "off" {
                model.whisperTarget = 0
                Self.say("target", ["id": "0"])
                return
            }
            guard let ch = channelNamed(arg) else { return }
            Task { [weak self] in
                guard let self, let id = await self.model.shoutTo(ch.id) else {
                    Self.say("error", ["what": "no voice target for \(arg)"])
                    return
                }
                Self.say("target", ["id": "\(id)", "channel": "\(ch.id)"])
            }
        case "listen", "unlisten":
            guard let ch = channelNamed(arg) else { return }
            let on = model.selfUser?.listening.contains(ch.id) == true
            if on != (parts[0] == "listen") { model.toggleListening(ch.id) }
        case "volume", "localmute":
            let a = arg.split(separator: " ").map(String.init)
            guard a.count == 2, let u = model.state.users.values.first(where: { $0.name == a[0] && $0.session != model.state.session }) else {
                Self.say("error", ["what": "usage: \(parts[0]) <name> <value>"])
                return
            }
            if parts[0] == "volume" {
                guard let v = Double(a[1]) else {
                    Self.say("error", ["what": "bad volume \(a[1])"])
                    return
                }
                model.setLocal(u.session, volume: v)
            } else {
                model.setLocal(u.session, muted: a[1] != "off")
            }
            let l = model.localSettings(for: u.session)
            Self.say("volume", ["session": "\(u.session)", "volume": String(format: "%.2f", l.volume ?? 1), "muted": l.muted == true ? "1" : "0"])
        case "hold":
            model.startWhisper(target: UInt32(arg) ?? 0)
            Self.say("transmit", ["target": "\(model.transmitTarget)"])
        case "release":
            model.stopWhisper(target: UInt32(arg))
            Self.say("transmit", ["target": "\(model.transmitTarget)"])
        // end lane 3.3
        // lane 3.4: register, linkcode, keys, admin, dialog <kind> [name] (TestModeIdentity.swift)
        case "register", "linkcode", "keys", "admin", "dialog":
            identity?.command(parts[0], arg)
        // lane 3.5: avatars and comments (TestModeBlobs.swift)
        case "avatar", "avatar-dialog", "comment", "comment-dialog", "inspect", "close-dialog":
            BlobTestMode.shared?.command(parts[0], arg)
        // lane 3.2: push to talk, the mic mode, the loopback test
        case "ptt", "mode", "loopback":
            voiceControl(parts[0], arg)
        // camera video (TestModeCamera.swift): camera <verb> …, cameras
        case "camera", "cameras":
            TestModeCamera.shared?.command(parts[0], arg)
        default:
            Self.say("error", ["what": "unknown command \(parts[0])"])
        }
    }

    // lane 3.3: a channel by name ("Root" for the root), or an error line.
    private func channelNamed(_ name: String) -> Channel? {
        let want = name.lowercased()
        if let ch = model.state.channels.values.first(where: { $0.name.lowercased() == want || (want == "root" && $0.id == rootChannel) }) {
            return ch
        }
        Self.say("error", ["what": "no channel named \(name)"])
        return nil
    }
}

// lane 3.2: voice controls (ptt, mode, loopback on stdin)
extension TestMode {
    fileprivate func voiceControl(_ word: String, _ arg: String) {
        guard let keys else {
            Self.say("error", ["what": "no transmit keys"])
            return
        }
        switch word {
        case "ptt":
            keys.pushToTalk(arg == "down")
            Self.say("ptt", ["down": keys.pttDown ? "1" : "0", "target": "\(keys.target)"])
        case "mode":
            guard let mode = MicMode(rawValue: arg) else {
                Self.say("error", ["what": "no mic mode \(arg)"])
                return
            }
            model.settings.update { $0.micMode = mode }
            model.applyAudioSettings()
            keys.configure(.from(model.settings.settings))
            Self.say("mode", ["mode": mode.rawValue])
        case "loopback":
            keys.setLoopback(arg != "off")
            Self.say("loopback", ["on": keys.loopback ? "1" : "0"])
        default: break
        }
    }
}
