#if os(watchOS)
import Combine
import Dispatch
import Foundation
import WatchConnectivity

@MainActor
final class WatchConfigurationStore: NSObject, ObservableObject, WCSessionDelegate {
    @Published private(set) var snapshot: WatchConfigurationSnapshot?
    private let defaults: UserDefaults
    private var started = false

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        snapshot = WatchConfigurationPayload.decode(defaults.data(forKey: WatchConfigurationPayload.cacheKey))
        super.init()
    }

    func start() {
        guard !started, WCSession.isSupported() else { return }
        started = true
        let session = WCSession.default
        session.delegate = self
        session.activate()
    }

    func receive(_ data: Data?) {
        guard let data, let incoming = WatchConfigurationPayload.decode(data), incoming != snapshot else { return }
        defaults.set(data, forKey: WatchConfigurationPayload.cacheKey)
        snapshot = incoming
    }

    nonisolated func session(
        _ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: (any Error)?
    ) {
        guard activationState == .activated else { return }
        enqueue(session.receivedApplicationContext)
    }

    nonisolated func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        enqueue(applicationContext)
    }

    // WatchConnectivity calls both delegate methods on the same serial queue.
    private nonisolated func enqueue(_ context: [String: Any]) {
        let data = context[WatchConfigurationPayload.contextKey] as? Data
        DispatchQueue.main.async { [weak self] in self?.receive(data) }
    }
}
#endif
