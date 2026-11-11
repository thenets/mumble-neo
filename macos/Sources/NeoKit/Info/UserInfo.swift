// A user's connection details and statistics (a port of
// web/src/components/dialogs/UserInfoDialog.tsx): UserStatsGet every 2 s
// while the dialog is open. The Mac app also keeps the answers as a short
// history, so the dialog can chart ping, loss and bandwidth over the last
// two minutes (Swift Charts); the web dialog shows only the latest numbers.

import Foundation
import Observation

/// One poll, reduced to what the charts plot.
public struct UserStatsSample: Equatable, Sendable, Identifiable {
    /// Seconds since the dialog opened.
    public var t: Double
    /// Round trip as their client measured it, and as the server's QUIC stack does, ms.
    public var pingMs: Double?
    public var serverPingMs: Double?
    /// Loss over the interval since the previous poll, percent: what their
    /// client lost of what was sent to it, and what the server lost of theirs.
    public var lossToClient: Double?
    public var lossToServer: Double?
    /// Their voice bandwidth, kbit/s.
    public var kbps: Double
    public var id: Double { t }
}

/// The last `capacity` polls, with loss computed per interval from the
/// cumulative counters (a counter that went down, after a reconnect, starts
/// over).
public struct UserStatsHistory: Equatable, Sendable {
    public private(set) var samples: [UserStatsSample] = []
    public let capacity: Int
    private var last: UserStats?

    public init(capacity: Int = 60) { self.capacity = capacity }

    public mutating func add(_ s: UserStats, at t: Double) {
        func loss(_ recv: UInt32?, _ lost: UInt32?, _ recv0: UInt32?, _ lost0: UInt32?) -> Double? {
            guard let recv, let lost else { return nil }
            guard let recv0, let lost0, recv >= recv0, lost >= lost0 else { return nil }
            let dr = Double(recv - recv0)
            let dl = Double(lost - lost0)
            return dr + dl > 0 ? dl / (dr + dl) * 100 : nil
        }
        let c = s.fromClient
        let srv = s.fromServer
        let sample = UserStatsSample(
            t: t,
            pingMs: c.map { Double($0.rttMs) },
            serverPingMs: srv.flatMap { $0.quicRttUs > 0 ? Double($0.quicRttUs) / 1000 : nil },
            lossToClient: loss(c?.dgramRecv, c?.dgramLost, last?.fromClient?.dgramRecv, last?.fromClient?.dgramLost),
            lossToServer: loss(srv?.dgramRecv, srv?.dgramLost, last?.fromServer?.dgramRecv, last?.fromServer?.dgramLost),
            kbps: Double(s.bandwidth) / 1000)
        last = s
        samples.append(sample)
        if samples.count > capacity { samples.removeFirst(samples.count - capacity) }
    }
}

@MainActor
@Observable
public final class UserInfoModel {
    /// How often the dialog asks (web REFRESH_MS).
    nonisolated public static let refreshMs: Double = 2000

    public let session: SessionID
    /// The name when the dialog opened (kept after the user leaves).
    public let name: String
    public private(set) var stats: UserStats?
    public private(set) var error: String?
    public private(set) var history = UserStatsHistory()
    @ObservationIgnored private let model: AppModel
    @ObservationIgnored private let opened: Double

    public init(model: AppModel, session: SessionID) {
        self.model = model
        self.session = session
        self.name = model.state.users[session]?.name ?? "session \(session)"
        self.opened = Reducer.now()
    }

    public var user: User? { model.state.users[session] }

    /// One UserStatsGet; nothing while the user is gone.
    public func refresh() async {
        guard model.state.users[session] != nil else { return }
        switch await model.engine.send(.userStatsGet(session: session)) {
        case .success(.userStats(let s)):
            stats = s
            error = nil
            history.add(s, at: (Reducer.now() - opened) / 1000)
        case .success:
            error = "Loading statistics: unexpected reply."
        case .failure(let e):
            error = AppModel.describe(e, what: "Loading statistics")
        }
    }

    /// Poll until cancelled (the dialog's .task).
    public func poll() async {
        while !Task.isCancelled {
            await refresh()
            try? await Task.sleep(for: .milliseconds(Int(Self.refreshMs)))
        }
    }

    /// The state tags under the title (web: "server muted", …).
    nonisolated public static func flags(_ u: User) -> [String] {
        [
            u.mute ? "server muted" : nil,
            u.deaf ? "server deafened" : nil,
            u.suppress ? "suppressed" : nil,
            u.selfMute ? "self muted" : nil,
            u.selfDeaf ? "self deafened" : nil,
            u.prioritySpeaker ? "priority speaker" : nil,
            u.recording ? "recording" : nil,
        ].compactMap { $0 }
    }

    /// The Identity section.
    nonisolated public static func identityRows(_ s: UserStats, user: User?) -> [InfoRow] {
        var rows = [
            InfoRow("Registered", s.registered ? "yes" + (user?.userId.map { " (#\($0))" } ?? "") : "no"),
            InfoRow("Fingerprint", s.fingerprint.isEmpty ? "–" : s.fingerprint, copyable: !s.fingerprint.isEmpty),
            InfoRow("Client", [s.clientName, s.clientVersion].filter { !$0.isEmpty }.joined(separator: " ").nonEmpty ?? "–"),
            InfoRow("OS", s.os.nonEmpty ?? "–"),
        ]
        if let t = s.transport {
            rows.append(InfoRow("Transport", t == .quic ? "QUIC (WebTransport)" : t == .relay ? "WebSocket relay" : "classic Mumble (bridged)"))
        }
        if let a = s.address, !a.isEmpty { rows.append(InfoRow("Address", a, copyable: true)) }
        return rows
    }

    /// The Connection section.
    nonisolated public static func connectionRows(_ s: UserStats) -> [InfoRow] {
        [
            InfoRow("Online", InfoFormat.duration(secs: Double(s.onlineSecs))),
            InfoRow("Idle", InfoFormat.duration(secs: Double(s.idleSecs))),
            InfoRow("Bandwidth", s.bandwidth > 0 ? String(format: "%.1f kbit/s", Double(s.bandwidth) / 1000) : "–"),
        ]
    }

    /// The voice packet table: measure, to them, to the server (web PingRows).
    nonisolated public static func packetRows(_ s: UserStats) -> [(String, String, String)] {
        let dash = "–"
        let c = s.fromClient
        let srv = s.fromServer
        return [
            ("Received", c.map { InfoFormat.count($0.dgramRecv) } ?? dash, srv.map { InfoFormat.count($0.dgramRecv) } ?? dash),
            (
                "Lost",
                c.map { "\(InfoFormat.count($0.dgramLost)) (\(InfoFormat.lossPercent(recv: $0.dgramRecv, lost: $0.dgramLost)))" } ?? dash,
                srv.map { "\(InfoFormat.count($0.dgramLost)) (\(InfoFormat.lossPercent(recv: $0.dgramRecv, lost: $0.dgramLost)))" } ?? dash
            ),
            ("Late", c.map { InfoFormat.count($0.dgramLate) } ?? dash, dash),
            ("Reordered", c.map { InfoFormat.count($0.dgramReordered) } ?? dash, dash),
            (
                "Ping",
                c.map { String(format: "%.1f ms ± %.1f", $0.rttMs, $0.rttVarMs) } ?? dash,
                srv.map { String(format: "%.1f ms", Double($0.quicRttUs) / 1000) } ?? dash
            ),
        ]
    }
}

extension String {
    fileprivate var nonEmpty: String? { isEmpty ? nil : self }
}
