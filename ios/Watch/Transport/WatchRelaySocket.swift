import Foundation

/// One binary WebSocket message per call. The protocol core owns framing and
/// calls receive from one read loop and send from one ordered write loop.
protocol WatchRelayBinarySocket: Sendable {
    func send(_ message: Data) async throws
    func receive() async throws -> Data
    func close()
}

final class WatchRelaySocket: WatchRelayBinarySocket {
    static let subprotocol = "neo.v1"
    static let maximumMessageSize = 70_000

    private let session: URLSession
    private let task: URLSessionWebSocketTask

    private init(session: URLSession, task: URLSessionWebSocketTask) {
        self.session = session
        self.task = task
    }

    deinit { close() }

    /// On a physical Watch, the caller starts this from an active CallKit call.
    static func connect(
        to endpoint: WatchRelayEndpoint,
        pinnedCertificate: String? = nil
    ) async throws -> WatchRelaySocket {
        let pins = try pinnedCertificate.map { [try WatchRelayCertificatePin($0)] } ?? []
        return try await connect(to: endpoint, pins: pins)
    }

    static func connect(
        to endpoint: WatchRelayEndpoint,
        pins: [WatchRelayCertificatePin]
    ) async throws -> WatchRelaySocket {
        try Task.checkCancellation()
        let (handshake, continuation) = AsyncThrowingStream<Void, any Error>.makeStream()
        let delegate = WatchRelayDelegate(
            handshake: continuation,
            url: endpoint.url,
            pins: endpoint.usesInfoAuthority ? pins : []
        )
        let configuration = WatchHTTPSDelegate.configuration()
        let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
        let task = session.webSocketTask(with: endpoint.url, protocols: [subprotocol])
        task.maximumMessageSize = maximumMessageSize
        let socket = WatchRelaySocket(session: session, task: task)

        return try await withTaskCancellationHandler {
            do {
                task.resume()
                var result = handshake.makeAsyncIterator()
                let opened: Void? = try await result.next()
                try Task.checkCancellation()
                guard opened != nil else { throw WatchRelayError.closed }
                return socket
            } catch {
                socket.close()
                throw error
            }
        } onCancel: {
            socket.close()
        }
    }

    func send(_ message: Data) async throws {
        try Self.validateSize(message)
        try await task.send(.data(message))
    }

    func receive() async throws -> Data {
        do {
            return try Self.binaryData(from: await task.receive())
        } catch WatchRelayError.textMessage {
            close(code: .unsupportedData)
            throw WatchRelayError.textMessage
        } catch WatchRelayError.messageTooLarge {
            close(code: .messageTooBig)
            throw WatchRelayError.messageTooLarge
        }
    }

    func close() {
        close(code: .normalClosure)
    }

    private func close(code: URLSessionWebSocketTask.CloseCode) {
        task.cancel(with: code, reason: nil)
        session.finishTasksAndInvalidate()
    }

    static func validateSize(_ data: Data) throws {
        guard data.count <= maximumMessageSize else { throw WatchRelayError.messageTooLarge }
    }

    static func binaryData(from message: URLSessionWebSocketTask.Message) throws -> Data {
        guard case let .data(data) = message else { throw WatchRelayError.textMessage }
        try validateSize(data)
        return data
    }
}

private final class WatchRelayDelegate: WatchHTTPSDelegate, URLSessionWebSocketDelegate, @unchecked Sendable {
    private let handshake: AsyncThrowingStream<Void, any Error>.Continuation

    init(
        handshake: AsyncThrowingStream<Void, any Error>.Continuation,
        url: URL,
        pins: [WatchRelayCertificatePin]
    ) {
        self.handshake = handshake
        super.init(url: url, pins: pins) { handshake.finish(throwing: $0) }
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol negotiatedProtocol: String?
    ) {
        guard negotiatedProtocol == WatchRelaySocket.subprotocol else {
            handshake.finish(throwing: WatchRelayError.unexpectedSubprotocol(negotiatedProtocol))
            return
        }
        handshake.yield(())
        handshake.finish()
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didCompleteWithError error: (any Error)?
    ) {
        if let status = (task.response as? HTTPURLResponse)?.statusCode, (400...599).contains(status) {
            handshake.finish(throwing: WatchHTTPStatusError(status: status))
        } else {
            handshake.finish(throwing: error ?? WatchRelayError.closed)
        }
    }
}
