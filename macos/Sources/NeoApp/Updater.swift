// Self-update with Sparkle 2 (docs/macos.md "Updates"). The decisions are
// NeoKit's (Updates.swift: the feed per channel, the off switches, the
// policy towards a live session); this file only runs them against
// Sparkle's standard updater and its standard UI.
//
// - Info.plist carries SUFeedURL (stable), SUPublicEDKey (dist.thenets.org's
//   key), SUEnableAutomaticChecks and SUScheduledCheckInterval; whether to
//   download and install by itself is the user's choice in Sparkle's prompt.
// - The channel (Settings > Connection > Updates) picks the feed through
//   feedURLString(for:); debug builds also support NEO_UPDATE_FEED.
// - In test mode, on FakeEngine and in debug builds no SPUStandardUpdaterController
//   is made at all (NEO_UPDATER=1 makes one anyway), so nothing checks the
//   network or shows a prompt.
// - A live session is never cut: a scheduled update found while you are
//   connected is held (Sparkle's gentle reminders) and shown when the
//   session ends; Install and Relaunch during a session asks first.

import AppKit
import NeoKit
import NeoUI
import Observation
import Sparkle

@MainActor
final class Updater: NSObject {
    let model: UpdaterModel
    private let app: AppModel
    private let defaults: UserDefaults
    private let feedOverride: String?
    private var checkFeed: String?
    private var testBuilds: [String: Int] = [:]
    private var controller: SPUStandardUpdaterController?
    private var observations: [NSKeyValueObservation] = []
    /// A scheduled update kept back while a session was up.
    private var heldUpdate = false
    /// Sparkle's relaunch, waiting for the session to end.
    private var pendingRelaunch: (() -> Void)?

    static func status(_ launch: LaunchOptions, bundle: Bundle = .main) -> UpdaterSwitch {
        #if DEBUG
        let debug = true
        #else
        let debug = false
        #endif
        return UpdaterSwitch.decide(.init(
            flag: LaunchOptions.value("NEO_UPDATER"),
            testMode: launch.test != nil,
            fake: launch.fake != nil,
            debugBuild: debug,
            bundled: bundle.bundleURL.pathExtension == "app"))
    }

    init(launch: LaunchOptions, app: AppModel, defaults: UserDefaults = .standard) {
        self.app = app
        self.defaults = defaults
        #if DEBUG
        feedOverride = LaunchOptions.value("NEO_UPDATE_FEED")
        #else
        feedOverride = nil
        #endif
        model = UpdaterModel(
            status: Self.status(launch),
            channel: UpdateChannel(stored: defaults.string(forKey: UpdateChannel.defaultsKey)))
        super.init()
    }

    /// Starts Sparkle, when this launch runs the updater
    /// (applicationDidFinishLaunching).
    func start() {
        guard model.status.isOn, controller == nil else {
            if let why = model.status.explanation { log(why) }
            return
        }
        let c = SPUStandardUpdaterController(startingUpdater: false, updaterDelegate: self, userDriverDelegate: self)
        controller = c
        let u = c.updater
        model.onChannel = { [weak self] channel in
            guard let self else { return }
            defaults.set(channel.rawValue, forKey: UpdateChannel.defaultsKey)
            log("channel \(channel.rawValue): \(feedURL)")
        }
        model.onAutomaticChecks = { u.automaticallyChecksForUpdates = $0 }
        model.onCheck = { [weak self] in self?.checkForUpdates() }
        observations = [
            u.observe(\.canCheckForUpdates, options: [.initial, .new]) { [weak self] u, _ in
                MainActor.assumeIsolated { self?.model.canCheck = u.canCheckForUpdates }
            },
            u.observe(\.automaticallyChecksForUpdates, options: [.initial, .new]) { [weak self] u, _ in
                MainActor.assumeIsolated { self?.model.automaticChecks = u.automaticallyChecksForUpdates }
            },
        ]
        c.startUpdater()
        model.lastCheck = u.lastUpdateCheckDate
        watchSession()
        log("on, \(feedURL)")
    }

    var feedURL: String { UpdateFeed.resolve(channel: model.channel, override: feedOverride) }

    /// "Check for Updates…": Sparkle's check, unless the feed is not there
    /// at all (a channel with nothing published yet), which gets a plain
    /// notice instead of Sparkle's "update error" alert.
    private func checkForUpdates() {
        guard let url = URL(string: feedURL) else { return }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        request.httpMethod = "HEAD"
        let channel = model.channel
        let overridden = feedOverride != nil && feedURL != UpdateFeed.url(for: channel)
        model.canCheck = false
        Task { @MainActor [weak self] in
            let status = (try? await URLSession.shared.data(for: request)).flatMap { ($0.1 as? HTTPURLResponse)?.statusCode }
            guard let self, let controller = self.controller else { return }
            self.model.canCheck = controller.updater.canCheckForUpdates
            guard UpdateFeed.isUnpublished(httpStatus: status) else {
                controller.checkForUpdates(nil)
                return
            }
            self.log("no feed at \(url.absoluteString) (HTTP \(status ?? 0))")
            let alert = NSAlert()
            alert.messageText = overridden ? "No releases at this feed" : "No releases on the \(channel.label) channel yet"
            alert.informativeText = overridden
                ? "\(url.absoluteString) is not there (NEO_UPDATE_FEED)."
                : "Nothing has been published on \(channel.label) yet."
                    + (channel == .stable ? " Beta gets new versions first (Settings › Connection › Updates)." : "")
            NSApp.activate()
            alert.runModal()
        }
    }

    /// When the session ends: show a held update, or run a waiting relaunch.
    private func watchSession() {
        withObservationTracking {
            _ = app.state.status
        } onChange: { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                self.sessionChanged()
                self.watchSession()
            }
        }
    }

    private func sessionChanged() {
        guard !UpdatePolicy.busy(app.state.status) else { return }
        if let relaunch = pendingRelaunch {
            pendingRelaunch = nil
            log("session ended: relaunching for the update")
            relaunch()
        } else if heldUpdate {
            heldUpdate = false
            log("session ended: showing the update")
            controller?.checkForUpdates(nil)
        }
    }

    private func log(_ text: String) {
        FileHandle.standardError.write(Data("mumble-neo: updater: \(text)\n".utf8))
    }
}

extension Updater: SPUUpdaterDelegate {
    func feedURLString(for updater: SPUUpdater) -> String? {
        let feed = feedURL
        checkFeed = feed
        return feed
    }

    func updater(_ updater: SPUUpdater, shouldProceedWithUpdate item: SUAppcastItem, updateCheck: SPUUpdateCheck) throws {
        guard item.signingValidationStatus == .succeeded else {
            throw NSError(domain: "MumbleNeo.Update", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "The update feed is not signed by the Mumble Neo release key."
            ])
        }
        let feed = checkFeed ?? feedURL
        let channel = UpdateChannel.allCases.first { UpdateFeed.url(for: $0) == feed }
        let key = channel.map { "NeoUpdateHighestBuild.\($0.rawValue)" }
        let latest = key.map { defaults.integer(forKey: $0) } ?? testBuilds[feed, default: 0]
        guard let build = UpdateFeed.acceptedBuild(item.versionString, latest: latest) else {
            throw NSError(domain: "MumbleNeo.Update", code: 2, userInfo: [
                NSLocalizedDescriptionKey: "The update feed offered an invalid or older build."
            ])
        }
        if let key {
            defaults.set(build, forKey: key)
        } else {
            testBuilds[feed] = build
        }
    }

    func updater(_ updater: SPUUpdater, didFinishUpdateCycleFor updateCheck: SPUUpdateCheck, error: (any Error)?) {
        model.lastCheck = updater.lastUpdateCheckDate
        // A channel with nothing on it yet answers 404: a scheduled check
        // stays quiet (Sparkle shows nothing), this just leaves a log line.
        if let error = error as NSError?, error.code != Int(SUError.noUpdateError.rawValue) {
            log("check failed: \(error.localizedDescription)")
        }
    }

    func updater(_ updater: SPUUpdater, shouldPostponeRelaunchForUpdate item: SUAppcastItem, untilInvokingBlock installHandler: @escaping () -> Void) -> Bool {
        guard UpdatePolicy.relaunch(app.state.status) == .confirm else { return false }
        DispatchQueue.main.async { [weak self] in self?.confirmRelaunch(item, installHandler) }
        return true
    }

    private func confirmRelaunch(_ item: SUAppcastItem, _ relaunch: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = "Relaunch to finish the update?"
        alert.informativeText = "Mumble Neo \(item.displayVersionString) is installed. Relaunching now disconnects you from \(app.address.isEmpty ? "the server" : app.address)."
        alert.addButton(withTitle: "Relaunch Now")
        alert.addButton(withTitle: "When I Disconnect")
        NSApp.activate()
        if alert.runModal() == .alertFirstButtonReturn || !UpdatePolicy.busy(app.state.status) {
            relaunch()
        } else {
            pendingRelaunch = relaunch
            log("relaunch waits for the session to end")
        }
    }
}

extension Updater: @preconcurrency SPUStandardUserDriverDelegate {
    var supportsGentleScheduledUpdateReminders: Bool { true }

    func standardUserDriverShouldHandleShowingScheduledUpdate(_ update: SUAppcastItem, andInImmediateFocus immediateFocus: Bool) -> Bool {
        UpdatePolicy.showScheduledUpdateNow(app.state.status)
    }

    func standardUserDriverWillHandleShowingUpdate(_ handleShowingUpdate: Bool, forUpdate update: SUAppcastItem, state: SPUUserUpdateState) {
        guard !handleShowingUpdate else { return }
        heldUpdate = true
        log("update \(update.displayVersionString) held until the session ends")
        // The session may have ended between the two delegate calls; not
        // from inside Sparkle's own callback.
        DispatchQueue.main.async { [weak self] in self?.sessionChanged() }
    }

    func standardUserDriverDidReceiveUserAttention(forUpdate update: SUAppcastItem) {
        heldUpdate = false
    }

    func standardUserDriverWillFinishUpdateSession() {
        heldUpdate = false
    }
}
