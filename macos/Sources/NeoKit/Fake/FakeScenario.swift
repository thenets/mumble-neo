import Foundation

/// Named starting states for FakeEngine (NEO_FAKE=<name> in the app).
public enum FakeScenario: String, CaseIterable, Sendable {
    /// The join screen; joining works against the fake server.
    case join
    /// Joined as "alex", with the ambient script running.
    case `default`
    /// Joined as "alex", nothing moving (screenshots, UI tests).
    case quiet
    /// Joined, then the connection drops and comes back after 6 s.
    case reconnecting
    /// Joined in Gaming, next to Frank's classic client: the warning shows.
    case classic
    /// Every join is refused: the name is taken.
    case nameTaken = "name-taken"
    /// The certificate is not trusted until it is pinned (TOFU sheet).
    case tofu
    /// Joined as "alex" in a Lobby full of cameras, nothing else moving (the camera grid).
    case cameras

    /// The name the auto-joining scenarios use.
    public static let name = "alex"
    public static let address = "fake.neo.local:8443"

    /// The engine options for this scenario.
    public var options: FakeEngineOptions {
        var o = FakeEngineOptions()
        switch self {
        case .quiet, .classic: o.script = false
        case .cameras:
            o.script = false
            o.extraCameras = 7
        case .nameTaken:
            o.failWith = ClientError(code: .nameTaken, message: "That name is already in use.", retriable: false, field: .name)
        case .tofu: o.requirePin = FakeEngine.certFingerprint
        default: break
        }
        return o
    }

    /// Whether the app joins by itself at launch.
    public var autoJoins: Bool {
        switch self {
        case .default, .quiet, .reconnecting, .classic, .cameras: true
        case .join, .nameTaken, .tofu: false
        }
    }

    /// A FakeEngine set up for this scenario (and, for the auto-joining ones, connecting).
    @MainActor
    public func makeEngine(scheduler: FakeScheduler? = nil) -> FakeEngine {
        let engine = FakeEngine(options: options, scheduler: scheduler)
        return engine
    }

    /// What the scenario does once the engine is connected (after the app's
    /// own connect): move channels, drop the connection.
    @MainActor
    public func afterConnect(_ engine: FakeEngine) {
        switch self {
        case .classic:
            engine.sendNow(.userState(UserStateChange(channel: 2)))
            engine.setTalking(6, true)
        case .reconnecting:
            engine.scheduler.after(1500) { engine.simulateReconnect(ms: 6000) }
        case .quiet:
            engine.setTalking(2, true)
        default:
            break
        }
    }
}
