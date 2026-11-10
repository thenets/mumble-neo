import Foundation
import NeoKit
import NeoProto
import Testing

@Suite("LibNeo C ABI", .timeLimit(.minutes(1)))
struct LibNeoClientTests {
    @Test func versionNamesTheCoreAndProtocol() {
        let v = LibNeoClient.version
        #expect(v.hasPrefix("libneo "))
        #expect(v.contains("protocol 2"))
    }

    @Test func newClientSendsIdleThenEchoes() async throws {
        var cfg = Libneo_V1_ClientConfig()
        cfg.clientName = "NeoKitTests"
        let client = try LibNeoClient(config: cfg)
        defer { client.close() }

        try client.debugEcho("ping from Swift")
        // In order, from the dispatcher: the idle Status, then the echo.
        var seen: [String] = []
        loop: for await event in client.events {
            switch event {
            case .status(let s):
                seen.append("status \(HelloPhase.name(s.phase))")
            case .log(let l):
                seen.append("log \(l.message)")
                if l.message.hasPrefix("echo: ") { break loop }
            default:
                seen.append("other")
            }
        }
        #expect(seen == ["status idle", "log echo: ping from Swift"])
    }

    @Test func freedClientRefusesCallsAndEndsItsStream() async throws {
        let client = try LibNeoClient(config: Libneo_V1_ClientConfig())
        client.close()
        client.close() // idempotent
        #expect(throws: LibNeoError.closed) { try client.debugEcho("late") }
        // The stream is finished: iterating it ends (after at most the idle
        // Status, if it was delivered before the free).
        var n = 0
        for await _ in client.events { n += 1 }
        #expect(n <= 1)
    }

    @Test func logLevelIsValidated() throws {
        let client = try LibNeoClient(config: Libneo_V1_ClientConfig())
        defer { client.close() }
        try client.setLogLevel(.debug)
        #expect(throws: LibNeoError.invalid) { try client.setLogLevel(.unspecified) }
    }

    @Test func manyClientsLiveSideBySide() async throws {
        let clients = try (0..<8).map { _ in try LibNeoClient(config: Libneo_V1_ClientConfig()) }
        for (i, c) in clients.enumerated() { try c.debugEcho("client \(i)") }
        for (i, c) in clients.enumerated() {
            for await event in c.events {
                if case .log(let l) = event {
                    #expect(l.message == "echo: client \(i)")
                    break
                }
            }
            c.close()
        }
    }
}

enum HelloPhase {
    static func name(_ p: Libneo_V1_Phase) -> String { p == .idle ? "idle" : "\(p)" }
}
