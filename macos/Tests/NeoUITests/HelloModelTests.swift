import NeoProto
import Testing

@testable import NeoUI

@Suite("Hello window", .timeLimit(.minutes(1)))
@MainActor
struct HelloModelTests {
    @Test func describesStatuses() {
        var s = Libneo_V1_Status()
        #expect(HelloModel.describe(s) == "idle")
        s.phase = .reconnecting
        s.retryInMs = 2500
        s.error = "connection refused"
        #expect(HelloModel.describe(s) == "reconnecting in 2.5 s: connection refused")
        s = Libneo_V1_Status()
        s.phase = .connected
        #expect(HelloModel.describe(s) == "connected")
    }

    @Test func showsVersionStatusAndEcho() async throws {
        let model = HelloModel()
        #expect(model.version.hasPrefix("libneo "))
        model.start()
        defer { model.stop() }
        while model.echo.isEmpty {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(model.echo == "echo: \(HelloModel.echoText)")
        #expect(model.status == "idle")
        #expect(model.error == nil)
    }
}
