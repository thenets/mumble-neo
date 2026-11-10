import NeoKit
import NeoProto
import Observation
import SwiftUI

/// The phase 0 window's model: starts a libneo client, asks the core for an
/// echo, and shows what comes back. It proves the C ABI, the callbacks and
/// the dispatcher end to end; the real shell (phase 1 lane C) replaces it.
@MainActor
@Observable
public final class HelloModel {
    public private(set) var version = LibNeoClient.version
    public private(set) var status = "starting…"
    public private(set) var echo = ""
    public private(set) var error: String?

    private var client: LibNeoClient?
    private var task: Task<Void, Never>?

    public init() {}

    /// Text the hello window asks the core to echo back.
    public static let echoText = "hello from Swift"

    public func start() {
        guard client == nil else { return }
        do {
            var cfg = Libneo_V1_ClientConfig()
            cfg.clientName = "Mumble Neo for Mac"
            cfg.capabilities = ["e2ee-audio-v1"]
            let c = try LibNeoClient(config: cfg)
            client = c
            task = Task { [weak self] in
                for await event in c.events {
                    self?.apply(event)
                }
            }
            try c.debugEcho(Self.echoText)
        } catch {
            self.error = "\(error)"
        }
    }

    public func stop() {
        task?.cancel()
        client?.close()
        client = nil
    }

    func apply(_ event: LibNeoEvent) {
        switch event {
        case .status(let s): status = Self.describe(s)
        case .log(let l) where l.message.hasPrefix("echo: "): echo = l.message
        default: break
        }
    }

    /// A one-line summary of a Status ("idle", "reconnecting in 2.0 s: …").
    public nonisolated static func describe(_ s: Libneo_V1_Status) -> String {
        var text: String
        switch s.phase {
        case .idle: text = "idle"
        case .connecting: text = "connecting"
        case .handshaking: text = "handshaking"
        case .syncing: text = "syncing"
        case .connected: text = "connected"
        case .reconnecting: text = String(format: "reconnecting in %.1f s", Double(s.retryInMs) / 1000)
        case .failed: text = "failed"
        case .UNRECOGNIZED(let n): text = "phase \(n)"
        }
        if !s.error.isEmpty { text += ": \(s.error)" }
        return text
    }
}

public struct HelloView: View {
    let model: HelloModel

    public init(model: HelloModel) { self.model = model }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Mumble Neo").font(.largeTitle.bold())
            LabeledContent("Core", value: model.version)
            LabeledContent("Status", value: model.status)
            LabeledContent("Echo", value: model.echo.isEmpty ? "waiting…" : model.echo)
            if let error = model.error {
                Text(error).foregroundStyle(.red)
            }
        }
        .textSelection(.enabled)
        .padding(24)
        .frame(minWidth: 520, alignment: .leading)
        .task { model.start() }
    }
}
