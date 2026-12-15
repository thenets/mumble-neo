import Foundation
import WidgetKit

@MainActor
final class WatchWidgetPublisher {
    private let fileURL = WatchWidgetSnapshot.fileURL
    private let clock = ContinuousClock()
    private let refreshInterval: Duration = .seconds(30)
    private var lastWrite: ContinuousClock.Instant?
    private var lastReload: ContinuousClock.Instant?
    private var retryAfter: ContinuousClock.Instant?
    private var reloadTask: Task<Void, Never>?
    private var channel: String?
    private var isSpeaking = false

    init() { clear() }

    func update(channel: String?, isSpeaking: Bool) {
        guard let fileURL else { return }
        guard let channel, !channel.isEmpty else {
            if self.channel != nil { clear() }
            return
        }

        let now = clock.now
        guard retryAfter.map({ now >= $0 }) ?? true else { return }
        let age = lastWrite.map { $0.duration(to: now) } ?? refreshInterval
        let changedChannel = self.channel != channel
        let changedActivity = self.isSpeaking != isSpeaking
        // Renew the channel while connected and renew sustained activity before its shorter expiry.
        let heartbeat: Duration = isSpeaking ? refreshInterval : .seconds(180)
        guard changedChannel || age >= (changedActivity ? refreshInterval : heartbeat) else { return }

        let snapshot = WatchWidgetSnapshot(
            channel: String(channel.prefix(80)),
            isSpeaking: isSpeaking,
            updatedAt: .now
        )
        do {
            try JSONEncoder().encode(snapshot).write(to: fileURL, options: [.atomic, .completeFileProtection])
            self.channel = channel
            self.isSpeaking = isSpeaking
            lastWrite = now
            retryAfter = nil
            requestReload()
        } catch {
            retryAfter = now.advanced(by: .seconds(5))
        }
    }

    func clear() {
        guard let fileURL else { return }
        do {
            try FileManager.default.removeItem(at: fileURL)
            requestReload()
        } catch let error as CocoaError where error.code == .fileNoSuchFile {
            // There is no snapshot to invalidate.
        } catch {
            // The existing snapshot still expires if protected storage is unavailable.
            return
        }
        channel = nil
        isSpeaking = false
        lastWrite = nil
        retryAfter = nil
    }

    private func requestReload() {
        guard reloadTask == nil else { return }
        let now = clock.now
        if let deadline = lastReload?.advanced(by: refreshInterval), now < deadline {
            reloadTask = Task { [weak self, clock] in
                try? await clock.sleep(until: deadline)
                guard let self, !Task.isCancelled else { return }
                reloadTask = nil
                reload()
            }
        } else {
            reload()
        }
    }

    private func reload() {
        lastReload = clock.now
        WidgetCenter.shared.reloadTimelines(ofKind: WatchWidgetSnapshot.kind)
    }
}
