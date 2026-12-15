#if targetEnvironment(simulator)
import Foundation
import NeoProto

// Exercise the production identity, relay and Opus paths without taking
// microphone access or presenting a CallKit call on the simulator.
@WatchAudioActor
enum WatchSimulation {
    // Chromium feeds a gated 660 Hz + 2640 Hz fixture. Check the spectrum
    // after Opus decode and rendering so local 440 Hz loopback cannot pass.
    private static func hearsBrowser(_ pcm: [Float]) -> Bool {
        func power(_ hz: Double) -> Double {
            let coefficient = 2 * cos(2 * .pi * hz / Double(WatchOpus.rate))
            var a = 0.0, b = 0.0
            for sample in pcm {
                let next = Double(sample) + coefficient * a - b
                b = a
                a = next
            }
            return a * a + b * b - coefficient * a * b
        }
        return max(power(660), power(2640)) > 16 * max(1, power(440), power(900))
    }

    static func run(_ server: WatchServerConfiguration) async {
        let file = URL.documentsDirectory.appending(path: "relay-result")
        do {
            let password = ProcessInfo.processInfo.environment["NEO_WATCH_TEST_PASSWORD"] ?? ""
            let client = try WatchClient(server: server, password: password)
            let packets = try WatchAudio.makeTestTone(frameCount: 30)
            let audio = WatchAudio()
            try audio.startPlaybackOnly(manualRendering: true)
            defer { audio.stop() }
            var roster = WatchRoster()
            let testChannel: UInt32 = 42
            var connection: UInt32?
            var firstPass = true
            var matches = 0
            var sequence: UInt16 = 0
            var sender: Task<Void, Never>?
            defer { sender?.cancel() }
            for await event in client.events {
                switch event {
                case .message(let value): roster.apply(value)
                case .status(let status):
                    if status.phase == .failed { throw Failure(detail: status.error) }
                    if status.phase == .reconnecting {
                        matches = 0
                        connection = nil
                        roster = WatchRoster()
                        sender?.cancel()
                    }
                    if status.phase == .connected {
                        guard roster.users[status.session] != nil, !roster.tree.isEmpty else {
                            throw Failure(detail: "Connected without a synchronized roster")
                        }
                        guard roster.channels[testChannel]?.canEnter == true else {
                            throw Failure(detail: "Missing or inaccessible test channel")
                        }
                        connection = status.session
                        try client.update(session: status.session, channel: testChannel)
                        sender?.cancel()
                        let initial = sequence
                        let target: UInt8 = firstPass ? 31 : 0
                        sender = Task {
                            for i in 0..<1500 {
                                guard !Task.isCancelled else { return }
                                client.send(packets[i % packets.count], sequence: initial &+ UInt16(i * 2), target: target)
                                try? await Task.sleep(for: .milliseconds(20))
                            }
                        }
                    }
                case let .voice(peer, seq, opus):
                    // Only count voice after the server confirms our move, including after restart.
                    guard let me = connection, roster.users[me]?.channel == testChannel,
                          roster.users[peer]?.channel == testChannel, !opus.isEmpty else { continue }
                    if firstPass {
                        guard peer == me else { continue }
                    } else {
                        guard peer != me, roster.users[peer]?.name == "Browser-test" else { continue }
                    }
                    if firstPass { sequence = seq &+ 2 }
                    audio.play(sender: peer, seq: seq, opus: opus)
                    let pcm = try audio.renderTestAudio()
                    guard pcm.contains(where: { abs($0) > 0.01 }) else { continue }
                    if firstPass {
                        sender?.cancel()
                        try Data("connected".utf8).write(to: file, options: .atomic)
                        firstPass = false
                        connection = nil
                        audio.stop()
                        try audio.startPlaybackOnly(manualRendering: true)
                    } else if matches < 5, hearsBrowser(pcm) {
                        matches += 1
                        if matches == 5 {
                            // Keep sending until the browser also recognizes our tone.
                            try Data("ok".utf8).write(to: file, options: .atomic)
                        }
                    }
                }
            }
        } catch {
            try? Data(error.localizedDescription.utf8).write(to: file, options: .atomic)
        }
    }

    private struct Failure: LocalizedError {
        let detail: String
        var errorDescription: String? { detail }
    }
}
#endif
