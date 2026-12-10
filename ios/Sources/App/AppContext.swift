// Everything the app's screens share: the iPhone counterpart of AppContext
// in macos/Sources/NeoApp/AppDelegate.swift. Storage is memory when the run
// is ephemeral, UserDefaults otherwise; the engine comes from EngineFactory
// (the live stack, or FakeEngine); the AppModel gets the password and trust
// stores (the Keychain with the live engine, memory on FakeEngine, as on
// macOS); avatars and long comments come through a BlobStore; camera
// pictures through a CameraFrameStore (the engine's camera sink).

import Foundation
import NeoKit
import NeoLive
import NeoUI
import NeoVideo
import Observation

@MainActor
final class AppContext {
    let launch: LaunchOptions
    let model: AppModel
    let scenario: FakeScenario?
    let blobs: BlobStore
    /// The phone's navigation (PhoneNavigation.swift).
    let nav = PhoneNavigation()
    /// The live engine's audio and cameras (nil on FakeEngine).
    let audio: AudioBridge?
    let camera: CameraBridge?
    /// The input and output lists for NeoUI's device menus (the audio
    /// session's ports with the live engine, a fixed list on FakeEngine).
    let devices: AudioDeviceProviding
    /// The audio route, permission and interruptions for the UI (nil on FakeEngine).
    let phoneAudio: PhoneAudio?
    /// Camera pictures for the grid (the engine's camera sink).
    let cameraFrames = CameraFrameStore()
    /// Test mode, when NEO_TEST_JOIN asks for it.
    private(set) var testMode: PhoneTestMode?
    private var blobsWatch: EngineSubscription?
    private var fakeBlobs: EngineSubscription?
    private var fakeSource: FakeBlobSource?

    /// The versions Settings' About section shows.
    static var versions: [(String, String)] {
        let info = Bundle.main.infoDictionary
        let app = (info?["CFBundleShortVersionString"] as? String ?? "dev") + " (\(info?["CFBundleVersion"] as? String ?? "0"))"
        return [("Mumble Neo", app), ("Protocol core", LibNeoClient.version)]
    }

    init(launch: LaunchOptions = .current()) {
        self.launch = launch
        for w in launch.warnings { EngineFactory.warn(w) }
        let storage: BlobStorage = launch.ephemeral ? MemoryStorage() : UserDefaultsStorage()
        let made = EngineFactory.make(launch)
        scenario = made.scenario
        audio = made.audio
        camera = made.camera
        phoneAudio = made.audio.map(PhoneAudio.init)
        devices = made.audio.map { LiveAudioDevices($0) } ?? StaticAudioDevices(
            inputs: [NeoUI.AudioDevice(id: "", name: "iPhone Microphone")], outputs: [NeoUI.AudioDevice(id: "", name: "Speaker")])
        model = AppModel(
            engine: made.engine, settings: SettingsStore(storage: storage), recents: RecentServers(storage: storage),
            storage: storage,
            // The Keychain and the stored pins with the live engine, as macOS
            // does; a fake run keeps them in memory.
            passwords: made.live ? PasswordStore(secrets: launch.ephemeral ? MemorySecrets() : KeychainSecrets()) : MemoryPasswords(),
            trust: made.live ? TrustStore(storage: storage) : MemoryTrust())
        blobs = BlobStore(cache: Self.blobCache(ephemeral: launch.ephemeral), source: made.engine as? BlobSource)
        blobsWatch = blobs.watch(made.engine)
        made.engine.setCameraSink(cameraFrames.sink)
        if let fake = made.engine as? FakeEngine {
            let source = FakeBlobSource()
            blobs.source = source
            fakeSource = source
            fakeBlobs = FakeBlobs.install(on: fake, source: source)
        }
        if let scenario, scenario != .join {
            // A fake run starts from a known form: the scenario's server and name.
            model.settings.settings.defaultAddress = FakeScenario.address
            model.settings.settings.displayName = FakeScenario.name
        }
        if let m = launch.micMode {
            model.settings.update { $0.micMode = m }
            model.applyAudioSettings()
        }
    }

    static func blobCache(ephemeral: Bool) -> BlobCaching {
        if ephemeral { return MemoryBlobCache() }
        do {
            // Caches, not DiskBlobCache.defaultDirectory() (Application
            // Support, under the macOS app's name): the system may purge it.
            let base = try FileManager.default.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            return try DiskBlobCache(directory: base.appendingPathComponent("blobs", isDirectory: true))
        } catch {
            EngineFactory.warn("cannot keep the blob cache on disk (\(error)); keeping it in memory")
            return MemoryBlobCache()
        }
    }

    /// The fake scenario's start: join by itself, then whatever it scripts,
    /// then the screen or dialog the launch options ask for.
    func start() {
        let model = model
        if let t = launch.test, model.engine is LiveEngine { testMode = PhoneTestMode(options: t, context: self) }
        if let scenario, model.engine is FakeEngine, scenario.autoJoins || (launch.autoJoin && scenario != .join) {
            model.join(ConnectOptions(address: FakeScenario.address, name: FakeScenario.name))
        }
        var started = false
        track { [weak self] in
            guard !started, model.state.synced, let self else { return }
            started = true
            if let fake = model.engine as? FakeEngine { self.scenario?.afterConnect(fake) }
            if self.launch.demoVoice { DemoVoice.seed(model) }
            if self.launch.dockExpanded { self.nav.dockExpanded = true }
            if self.launch.demoChat, let fake = model.engine as? FakeEngine { DemoChat.seed(model, engine: fake) }
            let launch = self.launch
            let nav = self.nav
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
                if let screen = launch.screen { nav.open(screen, model: model) }
                if let d = launch.dialogRoute { model.openDialog(d) }
            }
        }
    }
}

/// The device menus' lists from the audio session, through the live
/// engine's audio controller (it refreshes them when the route changes).
@MainActor
final class LiveAudioDevices: AudioDeviceProviding {
    private let audio: AudioBridge
    init(_ audio: AudioBridge) { self.audio = audio }
    var inputs: [AudioDevice] { audio.inputs.map { AudioDevice(id: $0.uid, name: $0.name) } }
    var outputs: [AudioDevice] { audio.outputs.map { AudioDevice(id: $0.uid, name: $0.name) } }
}

/// Voice targets for screenshots of the whisper control (NEO_DEMO_VOICE=1),
/// a subset of macOS's VoiceDemo.
@MainActor
enum DemoVoice {
    static func seed(_ model: AppModel) {
        let fp = { (s: SessionID) in model.state.users[s]?.fingerprint ?? "" }
        model.settings.update { s in
            s.voiceTargets = [
                VoiceTargetBinding(id: 1, label: "Alice", targets: [StoredVoiceTarget(fingerprints: [fp(2)])]),
                VoiceTargetBinding(id: 2, label: "Shout Gaming", targets: [StoredVoiceTarget(channel: 2, links: true, children: true)]),
            ]
        }
    }
}

/// Re-run `apply` whenever an observable it read changes (as NeoApp's track).
@MainActor
func track(_ apply: @escaping @MainActor () -> Void) {
    withObservationTracking {
        apply()
    } onChange: {
        Task { @MainActor in track(apply) }
    }
}
