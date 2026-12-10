import AppKit
import NeoKit
import NeoLive
import NeoTestMode
import NeoUI
import Observation
import SwiftUI

/// Everything the app's windows share.
@MainActor
final class AppContext {
    let launch: LaunchOptions
    let model: AppModel
    let devices: AudioDeviceProviding
    let scenario: FakeScenario?
    /// The live engine's audio (nil on FakeEngine).
    let audio: AudioBridge?
    // lane 3.5: avatars and long comments by hash (BlobStore), and the fake world's pictures
    let blobs: BlobStore
    private var fakeBlobs: EngineSubscription?
    private var blobsWatch: EngineSubscription?
    /// lane 3.2: the keyboard's control of the transmit path (push to talk,
    /// voice-target keys, M / D, the loopback test).
    let keys: TransmitKeys
    /// Camera pictures for the grid (the engine's camera sink).
    let cameraFrames = CameraFrameStore()
    /// Self-update (Sparkle; off in test mode, fake runs and debug builds).
    let updater: Updater

    /// The versions the Settings Connection pane and About show.
    static var versions: [(String, String)] {
        let info = Bundle.main.infoDictionary
        let app = (info?["CFBundleShortVersionString"] as? String ?? "dev") + " (\(info?["CFBundleVersion"] as? String ?? "0"))"
        return [("Mumble Neo", app), ("Protocol core", LibNeoClient.version)]
    }

    init() {
        launch = LaunchOptions.current()
        let storage: BlobStorage = launch.ephemeral ? MemoryStorage() : UserDefaultsStorage()
        let made = EngineFactory.make(launch)
        scenario = made.scenario
        audio = made.audio
        devices = made.audio.map { LiveAudioDevices($0) } ?? StaticAudioDevices()
        let live = made.audio != nil
        model = AppModel(
            engine: made.engine, settings: SettingsStore(storage: storage), recents: RecentServers(storage: storage),
            storage: storage,
            passwords: live ? PasswordStore(secrets: launch.ephemeral ? MemorySecrets() : KeychainSecrets()) : MemoryPasswords(),
            trust: live ? TrustStore(storage: storage) : MemoryTrust())
        // lane 3.5: the blob cache (memory only when ephemeral) and its source
        blobs = BlobStore(cache: Self.blobCache(ephemeral: launch.ephemeral), source: made.engine as? BlobSource)
        blobsWatch = blobs.watch(made.engine)
        if let fake = made.engine as? FakeEngine {
            let source = FakeBlobSource()
            blobs.source = source
            fakeSource = source
            fakeBlobs = FakeBlobs.install(on: fake, source: source)
        }
        keys = Self.makeTransmitKeys(model)  // lane 3.2
        updater = Updater(launch: launch, app: model)
        made.engine.setCameraSink(cameraFrames.sink)
        if scenario != nil && scenario != .join {
            // A fake run starts from a known form: the scenario's server and name.
            model.settings.settings.defaultAddress = FakeScenario.address
            model.settings.settings.displayName = FakeScenario.name
        }
    }

    // lane 3.5: the blob cache
    private var fakeSource: FakeBlobSource?

    static func blobCache(ephemeral: Bool) -> BlobCaching {
        if ephemeral { return MemoryBlobCache() }
        do {
            return try DiskBlobCache(directory: DiskBlobCache.defaultDirectory())
        } catch {
            EngineFactory.warn("cannot keep the blob cache on disk (\(error)); keeping it in memory")
            return MemoryBlobCache()
        }
    }

    var appearance: NSAppearance? {
        if let a = launch.appearance { return NSAppearance(named: a) }
        switch model.settings.settings.theme {
        case .system: return nil
        case .light: return NSAppearance(named: .aqua)
        case .dark: return NSAppearance(named: .darkAqua)
        }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    let context = AppContext()
    private var window: NSWindow?
    private var toolbar: ToolbarController?
    private var statusItem: StatusItemController?
    private var keys: KeyMonitor?
    private var testMode: TestMode?
    private var cameraTestMode: TestModeCamera?
    private var blobTestMode: BlobTestMode? // lane 3.5
    /// Global push-to-talk and voice-target keys (Carbon, Hotkeys.swift).
    var hotkeys: GlobalHotkeys = NoHotkeys()
    // lane 3.1: chat: focus, notifications, cues and the dock badge (Notifications.swift).
    private(set) var chatDesktop: ChatDesktop?

    func applicationWillFinishLaunching(_ note: Notification) {
        // An Objective-C exception on the main thread crashes the app where
        // it was raised, instead of AppKit logging and swallowing it. One
        // swallowed after unwinding through Swift frames leaves them half
        // run (in the earbuds crash, the concurrency runtime's executor record), and
        // the app then crashes somewhere unrelated, or carries on corrupt.
        UserDefaults.standard.register(defaults: ["NSApplicationCrashOnExceptions": true])
    }

    func applicationDidFinishLaunching(_ note: Notification) {
        NSApp.setActivationPolicy(.regular)
        let model = context.model
        let w = makeWindow()
        window = w
        toolbar = ToolbarController(window: w, model: model) { [weak self] in self?.openSettings() }
        statusItem = StatusItemController(model: model) { [weak self] in self?.showMainWindow() }
        keys = KeyMonitor(keys: context.keys, window: w)  // lane 3.2
        hotkeys = CarbonHotkeys(keys: context.keys)
        hotkeys.install(model: model)
        track { [weak self] in
            guard let self else { return }
            NSApp.appearance = self.context.appearance
        }
        w.makeKeyAndOrderFront(nil)
        NSApp.activate()
        // lane 3.1: chat
        chatDesktop = ChatDesktop(model: model, window: w, testMode: context.launch.test != nil)
        startScenario()
        if let t = context.launch.test {
            testMode = TestMode(options: t, model: model, host: MacTestModeHost(window: w))
            testMode?.keys = context.keys  // lane 3.2
        }
        // lane 3.5: avatars and comments in test mode
        if context.launch.test != nil { blobTestMode = BlobTestMode(model: model, blobs: context.blobs) }
        if context.launch.test != nil { cameraTestMode = TestModeCamera(model: model, frames: context.cameraFrames) }
        context.updater.start()
        if context.launch.openSettings {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in self?.openSettings() }
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { showMainWindow() }
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationWillTerminate(_ note: Notification) {
        context.model.engine.dispose()
    }

    private func makeWindow() -> NSWindow {
        let root = RootView(devices: context.devices).environment(context.model)
            .environment(context.blobs) // lane 3.5
            .environment(context.keys)  // lane 3.2
            .environment(context.cameraFrames)
        let host = NSHostingController(rootView: root)
        host.sizingOptions = [.minSize]
        let w = NSWindow(contentViewController: host)
        w.title = "Mumble Neo"
        w.styleMask = [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
        w.toolbarStyle = .unified
        w.titlebarSeparatorStyle = .automatic
        w.setFrameAutosaveName(context.launch.ephemeral ? "" : "MumbleNeoMain")
        if let f = context.launch.frame {
            w.setFrame(f, display: true)
        } else if !w.setFrameUsingName("MumbleNeoMain") {
            w.setContentSize(NSSize(width: 1100, height: 720))
            w.center()
        }
        w.isReleasedWhenClosed = false
        w.delegate = self
        w.tabbingMode = .disallowed
        return w
    }

    func showMainWindow() {
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate()
    }

    func openSettings() {
        NSApp.activate()
        // The SwiftUI Settings scene's own action (what ⌘, sends).
        if let open = SettingsLauncher.open {
            open()
        } else if !NSApp.sendAction(Selector(("showSettingsWindow:")), to: nil, from: nil) {
            NSApp.sendAction(Selector(("showPreferencesWindow:")), to: nil, from: nil)
        }
    }

    func showAbout() {
        let credits = NSAttributedString(
            string: AppContext.versions.map { "\($0.0): \($0.1)" }.joined(separator: "\n"),
            attributes: [.font: NSFont.systemFont(ofSize: NSFont.smallSystemFontSize), .foregroundColor: NSColor.secondaryLabelColor])
        NSApp.orderFrontStandardAboutPanel(options: [.credits: credits, .applicationName: "Mumble Neo"])
        NSApp.activate()
    }

    /// The fake scenario's start: join by itself, then whatever it scripts.
    private func startScenario() {
        guard let scenario = context.scenario, let fake = context.model.engine as? FakeEngine else { return }
        let model = context.model
        if scenario.autoJoins {
            model.join(ConnectOptions(address: FakeScenario.address, name: FakeScenario.name))
        }
        VoiceDemo.start(model: model, fake: fake)  // lane 3.3: screenshot setups
        var started = false
        track { [weak self] in
            guard !started, model.state.synced else { return }
            started = true
            scenario.afterConnect(fake)
            if let d = self?.context.launch.dialogRoute() {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { model.openDialog(d) }
            }
        }
    }

    // MARK: - NSWindowDelegate

    func windowWillClose(_ note: Notification) {
        // Closing the window keeps the session; the status item and the dock reopen it.
    }
}

/// Re-run `apply` whenever an observable it read changes.
@MainActor
func track(_ apply: @escaping @MainActor () -> Void) {
    withObservationTracking {
        apply()
    } onChange: {
        Task { @MainActor in track(apply) }
    }
}

/// The global hotkeys seam (Carbon RegisterEventHotKey for push-to-talk and
/// the voice-target keys): Phase 3 supplies the real one.
@MainActor
protocol GlobalHotkeys {
    func install(model: AppModel)
}

struct NoHotkeys: GlobalHotkeys {
    func install(model: AppModel) {}
}

/// The device menus' lists, from Core Audio through the live engine's audio
/// controller (it refreshes them when devices come and go).
@MainActor
final class LiveAudioDevices: AudioDeviceProviding {
    private let audio: AudioBridge
    init(_ audio: AudioBridge) { self.audio = audio }
    var inputs: [AudioDevice] { audio.inputs.map { AudioDevice(id: $0.uid, name: $0.name) } }
    var outputs: [AudioDevice] { audio.outputs.map { AudioDevice(id: $0.uid, name: $0.name) } }
}
