#if os(iOS) && WATCH_COMPANION
import Dispatch
import Foundation
import NeoKit
import OSLog
import UIKit
import WatchConnectivity

// WCSession hands off its reply closure on a private queue. Only the main
// actor consumes it, exactly once, including on timeout or cancellation.
private final class WatchLinkReply: @unchecked Sendable {
    private var handler: (([String: Any]) -> Void)?
    init(_ handler: @escaping ([String: Any]) -> Void) { self.handler = handler }
    @MainActor var pending: Bool { handler != nil }
    @MainActor func finish(_ code: String? = nil) {
        let send = handler
        handler = nil
        send?(code.map { ["code": $0] } ?? [:])
    }
}

@MainActor
final class PhoneWatchConfigurationPublisher: NSObject, WCSessionDelegate {
    private static let avatarCacheKey = "mumble-neo:watch-avatar-hashes"
    private let model: AppModel
    private let defaults: UserDefaults
    private let logger = Logger(subsystem: "org.thenets.mumbleneo.ios", category: "WatchConnectivity")
    private var session: WCSession?
    private var avatarHashes: [String: Data]
    private var lastSent: WatchConfigurationSnapshot?

    init(model: AppModel, defaults: UserDefaults = .standard) {
        self.model = model
        self.defaults = defaults
        avatarHashes = defaults.dictionary(forKey: Self.avatarCacheKey) as? [String: Data] ?? [:]
        super.init()
    }

    func start() {
        guard session == nil, WCSession.isSupported() else { return }
        let session = WCSession.default
        self.session = session
        session.delegate = self
        session.activate()
        track { [weak self] in self?.refresh() }
    }

    func refresh() {
        let snapshot = makeSnapshot()
        guard let session, session.activationState == .activated, session.isPaired, session.isWatchAppInstalled,
              snapshot != lastSent else { return }
        do {
            let data = try WatchConfigurationPayload.encode(snapshot)
            try session.updateApplicationContext([WatchConfigurationPayload.contextKey: data])
            lastSent = snapshot
        } catch {
            logger.error("Could not update the watch configuration: \(error.localizedDescription)")
        }
    }

    private func makeSnapshot() -> WatchConfigurationSnapshot {
        let profile = model.settings.settings
        let defaultAddress = WatchServerConfiguration.endpoint(profile.defaultAddress) ?? ""
        let state = model.state
        // Both AppModel trust actions clear untrusted immediately after changing the pin.
        _ = model.untrusted

        var servers = model.recents.servers.map { (address: $0.address, name: $0.name) }
        servers.append((address: defaultAddress, name: profile.displayName))

        // Share only rooms visible to the currently authenticated phone.
        // Snapshot size is bounded so a large tree never blocks server sync.
        var activeEndpoint: String?
        var rooms: [WatchChannel]?
        var hashes = avatarHashes
        if state.synced, case .connected = state.status, let user = state.selfUser,
           let address = WatchServerConfiguration.endpoint(model.address) {
            activeEndpoint = address.lowercased()
            if state.channels.count <= 256 {
                let ordered = WatchChannel.ordered(state.channels.mapValues {
                    WatchChannel(id: $0.id, name: $0.name, parent: $0.parent, position: $0.position, canEnter: $0.canEnter)
                })
                if let data = try? PropertyListEncoder().encode(ordered), data.count <= 32_768 {
                    rooms = ordered
                }
            }
            hashes[address.lowercased()] = user.avatarHash.flatMap { $0.count == 32 ? $0 : nil }
        }
        var seen: Set<String> = []
        let configurations: [WatchServerConfiguration] = servers.compactMap { server in
            guard let address = WatchServerConfiguration.endpoint(server.address), seen.insert(address.lowercased()).inserted else { return nil }
            return WatchServerConfiguration(
                address: address,
                displayName: server.name,
                pinnedCertificate: model.trust.pinned(address),
                avatarHash: hashes[address.lowercased()],
                channels: address.lowercased() == activeEndpoint ? rooms : nil
            )
        }
        hashes = hashes.filter { seen.contains($0.key) }
        if hashes != avatarHashes {
            avatarHashes = hashes
            defaults.set(hashes, forKey: Self.avatarCacheKey)
        }
        return WatchConfigurationSnapshot(servers: configurations, displayName: profile.displayName, defaultAddress: defaultAddress)
    }

    nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any],
                             replyHandler: @escaping ([String: Any]) -> Void) {
        guard let address = message["linkServer"] as? String, let pin = message["pin"] as? String else {
            replyHandler([:])
            return
        }
        let reply = WatchLinkReply(replyHandler)
        Task { @MainActor in self.offerLink(address, pin: pin, reply: reply) }
    }

    private func offerLink(_ address: String, pin: String, reply: WatchLinkReply) {
        guard let user = model.state.selfUser, let account = user.userId,
              let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
                .first(where: { $0.activationState == .foregroundActive }),
              var presenter = scene.keyWindow?.rootViewController else { reply.finish(); return }

        func stillConnected() -> Bool {
            guard let session, session.activationState == .activated, session.isPaired, session.isReachable,
                  scene.activationState == .foregroundActive, model.state.synced,
                  case .connected = model.state.status,
                  model.state.selfUser?.session == user.session, model.state.selfUser?.userId == account,
                  let endpoint = WatchServerConfiguration.endpoint(model.address) else { return false }
            return endpoint.lowercased() == address && (model.trust.pinned(endpoint) ?? "") == pin
        }
        guard stillConnected() else { reply.finish(); return }
        while let next = presenter.presentedViewController { presenter = next }
        guard !(presenter is UIAlertController) else { reply.finish(); return }
        let alert = UIAlertController(title: "Link Apple Watch?",
            message: "Your paired watch will be able to sign in as \(user.name) on \(address) with its own key. Joining from the watch disconnects this phone.",
            preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in reply.finish() })
        alert.addAction(UIAlertAction(title: "Link Watch", style: .default) { _ in
            Task { @MainActor in
                guard reply.pending, stillConnected() else { reply.finish(); return }
                let identity = IdentityModel(model: self.model)
                await identity.createCode()
                reply.finish(stillConnected() && identity.codeLeft() > 0 ? identity.code?.code : nil)
            }
        })
        presenter.present(alert, animated: true)
        Task { @MainActor [weak alert] in
            try? await Task.sleep(for: .seconds(20))
            guard reply.pending else { return }
            alert?.dismiss(animated: true)
            reply.finish()
        }
    }

    nonisolated func session(
        _ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: (any Error)?
    ) {
        guard activationState == .activated else { return }
        publishForActiveWatch()
    }

    nonisolated func sessionWatchStateDidChange(_ session: WCSession) {
        publishForActiveWatch()
    }

    nonisolated func sessionDidBecomeInactive(_ session: WCSession) {}

    nonisolated func sessionDidDeactivate(_ session: WCSession) {
        session.activate()
    }

    private nonisolated func publishForActiveWatch() {
        DispatchQueue.main.async { [weak self] in
            self?.lastSent = nil
            self?.refresh()
        }
    }
}
#endif
