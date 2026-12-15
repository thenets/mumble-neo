import Foundation

enum WatchHost {
    static func makeClient(config: Data, callbacks: neo_callbacks) -> neo_handle {
        var callbacks = callbacks
        var host = neo_watch_host_callbacks(
            context: Unmanaged.passRetained(WatchHostTransport()).toOpaque(),
            start: { context, request in
                guard let context, let request else { return }
                Unmanaged<WatchHostTransport>.fromOpaque(context).takeUnretainedValue().start(request.pointee)
            },
            cancel: { context, request in
                guard let context else { return }
                Unmanaged<WatchHostTransport>.fromOpaque(context).takeUnretainedValue().cancel(request)
            },
            close: { context, socket in
                guard let context else { return }
                Unmanaged<WatchHostTransport>.fromOpaque(context).takeUnretainedValue().close(socket)
            },
            release: { context in
                guard let context else { return }
                Unmanaged<WatchHostTransport>.fromOpaque(context).release()
            }
        )
        return config.withUnsafeBytes { bytes in
            neo_watch_client_new(bytes.bindMemory(to: UInt8.self).baseAddress, bytes.count, &callbacks, &host)
        }
    }
}

private final class WatchHostTransport: @unchecked Sendable {
    // All task and socket registry access is under this lock. No completion
    // calls Rust or starts socket I/O while holding it.
    private let lock = NSLock()
    private var tasks: [UInt64: Task<Void, Never>] = [:]
    private var sockets: [UInt64: WatchRelaySocket] = [:]

    func start(_ request: neo_watch_request) {
        let id = request.id
        let operation: Operation
        do {
            operation = try Operation(request)
        } catch {
            Self.complete(id, error: error)
            return
        }
        lock.withLock {
            tasks[id] = Task.detached {
                do {
                    try Task.checkCancellation()
                    switch operation {
                    case let .discover(url, pins):
                        CallDiagnostics.record(.discovery)
                        self.finish(id, data: try await WatchDiscovery.fetch(url, pins: pins))
                    case let .open(endpoint, pins):
                        CallDiagnostics.record(.relay)
                        let socket = try await WatchRelaySocket.connect(to: endpoint, pins: pins)
                        self.finish(id, opened: socket)
                    case let .send(socket, data):
                        try await self.socket(socket).send(data)
                        self.finish(id)
                    case let .receive(socket):
                        self.finish(id, data: try await self.socket(socket).receive())
                    }
                } catch {
                    CallDiagnostics.record(.failed, code: (error as NSError).code)
                    self.finish(id, error: error)
                }
            }
        }
    }

    func cancel(_ id: UInt64) {
        let task = lock.withLock { tasks.removeValue(forKey: id) }
        task?.cancel()
    }

    func close(_ id: UInt64) {
        // The open operation uses the socket ID. Removing it under the same
        // lock as finish prevents publishing a socket after it was closed.
        let (opening, socket) = lock.withLock {
            (tasks.removeValue(forKey: id), sockets.removeValue(forKey: id))
        }
        opening?.cancel()
        socket?.close()
    }

    private func socket(_ id: UInt64) throws -> WatchRelaySocket {
        guard let socket = lock.withLock({ sockets[id] }) else { throw WatchRelayError.closed }
        return socket
    }

    private func finish(_ id: UInt64, data: Data = Data(), opened: WatchRelaySocket? = nil, error: (any Error)? = nil) {
        let completed = lock.withLock {
            guard tasks.removeValue(forKey: id) != nil else { return false }
            if let opened { sockets[id] = opened }
            return true
        }
        guard completed else {
            opened?.close()
            return
        }
        if let error {
            Self.complete(id, error: error)
        } else {
            Self.complete(id, status: NEO_WATCH_OK, data: data)
        }
    }

    private static func complete(_ id: UInt64, error: any Error) {
        let message = error.localizedDescription
        switch error {
        case let WatchRelayError.untrustedCertificate(der, digest, pinMismatch):
            complete(id, status: pinMismatch ? NEO_WATCH_PIN_MISMATCH : NEO_WATCH_UNTRUSTED,
                     data: der, message: message, digest: digest)
        case WatchRelayError.textMessage, WatchRelayError.messageTooLarge,
             WatchRelayError.unexpectedSubprotocol, WatchRelayError.invalidEndpoint:
            complete(id, status: NEO_WATCH_PROTOCOL, message: message)
        case let http as WatchHTTPStatusError:
            complete(id, status: Int32(http.status), message: message)
        case WatchDiscoveryError.bodyTooLarge, WatchDiscoveryError.invalidResponse:
            complete(id, status: NEO_WATCH_INVALID_INFO, message: message)
        default:
            complete(id, status: NEO_WATCH_CONNECTION, message: message)
        }
    }

    private static func complete(
        _ id: UInt64, status: Int32, data: Data = Data(), message: String = "", digest: Data = Data()
    ) {
        data.withUnsafeBytes { bytes in
            digest.withUnsafeBytes { sha256 in
                message.withCString { detail in
                    var result = neo_watch_result(
                        status: status,
                        data: bytes.bindMemory(to: UInt8.self).baseAddress,
                        data_len: bytes.count,
                        message: detail,
                        sha256: sha256.bindMemory(to: UInt8.self).baseAddress
                    )
                    neo_watch_complete(id, &result)
                }
            }
        }
    }
}

private enum Operation: Sendable {
    case discover(URL, [WatchRelayCertificatePin])
    case open(WatchRelayEndpoint, [WatchRelayCertificatePin])
    case send(UInt64, Data)
    case receive(UInt64)

    init(_ request: neo_watch_request) throws {
        switch request.kind {
        case NEO_WATCH_DISCOVER:
            self = .discover(try Self.infoURL(request.info_url), Self.pins(request))
        case NEO_WATCH_OPEN:
            guard let relay = request.relay_url else { throw WatchRelayError.invalidEndpoint }
            let endpoint = try WatchRelayEndpoint(advertisedURL: String(cString: relay), infoURL: Self.infoURL(request.info_url))
            self = .open(endpoint, Self.pins(request))
        case NEO_WATCH_SEND:
            let data = request.data.map { Data(bytes: $0, count: request.data_len) } ?? Data()
            self = .send(request.socket, data)
        case NEO_WATCH_RECEIVE:
            self = .receive(request.socket)
        default:
            throw WatchRelayError.invalidEndpoint
        }
    }

    private static func infoURL(_ raw: UnsafePointer<CChar>?) throws -> URL {
        guard let raw, let url = URL(string: String(cString: raw)), url.scheme == "https" else {
            throw WatchRelayError.invalidEndpoint
        }
        return url
    }

    private static func pins(_ request: neo_watch_request) -> [WatchRelayCertificatePin] {
        guard let bytes = request.pins else { return [] }
        return (0..<request.pin_count).map {
            WatchRelayCertificatePin(bytes: Data(bytes: bytes.advanced(by: $0 * 32), count: 32))
        }
    }
}
