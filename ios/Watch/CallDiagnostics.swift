import Foundation

/// Only stage names and numeric errors from the last development call.
/// Never record addresses, server messages, identity information or audio.
enum CallDiagnostics {
    enum Stage: String {
        case start, microphone, link, callKit, category, configured, activated
        case identity, audio, audioReady, audioRetry, deactivated
        case connecting, discovery, relay, handshake, syncing, connected, reconnecting
        case timeout, failed, reset, ended
    }

    #if DEBUG
    private static let queue = DispatchQueue(label: "Watch.callDiagnostics", qos: .utility)
    private static let file = URL.cachesDirectory.appending(path: "last-voice-stages.txt")
    #endif

    static func record(_ stage: Stage, code: Int? = nil) {
        #if DEBUG
        queue.async {
            let previous = stage == .start ? "" : (try? String(contentsOf: file, encoding: .utf8)) ?? ""
            let line = stage.rawValue + (code.map { " \($0)" } ?? "") + "\n"
            try? (String(previous.suffix(1000)) + line).write(to: file, atomically: true, encoding: .utf8)
        }
        #endif
    }
}
