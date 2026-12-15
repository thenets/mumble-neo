#if targetEnvironment(simulator)
import Foundation
import NeoProto

// Exercise the production identity, relay and Opus paths without taking
// microphone access or presenting a CallKit call on the simulator.
@WatchAudioActor
enum WatchSimulation {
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
            var sequence: UInt16 = 0
            var sender: Task<Void, Never>?
            defer { sender?.cancel() }
            for await event in client.events {
                switch event {
                case .message(let value): roster.apply(value)
                case .status(let status):
                    if status.phase == .failed { throw Failure(detail: status.error) }
                    if status.phase == .reconnecting {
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
                        sender = Task {
                            for i in 0..<250 {
                                guard !Task.isCancelled else { return }
                                client.send(packets[i % packets.count], sequence: initial &+ UInt16(i * 2), target: 31)
                                try? await Task.sleep(for: .milliseconds(20))
                            }
                        }
                    }
                case let .voice(peer, seq, opus):
                    // Only count voice after the server confirms our move, including after restart.
                    guard peer == connection, roster.users[peer]?.channel == testChannel,
                          !opus.isEmpty else { continue }
                    sequence = seq &+ 2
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
                    } else {
                        try Data("ok".utf8).write(to: file, options: .atomic)
                        return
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
