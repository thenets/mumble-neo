import Foundation

enum WatchDiscoveryError: LocalizedError {
    case invalidResponse
    case bodyTooLarge

    var errorDescription: String? {
        switch self {
        case .invalidResponse: "Connection info returned an invalid HTTP response."
        case .bodyTooLarge: "Connection info exceeds 1 MiB."
        }
    }
}

enum WatchDiscovery {
    static func fetch(_ url: URL, pins: [WatchRelayCertificatePin]) async throws -> Data {
        try Task.checkCancellation()
        let (responses, continuation) = AsyncThrowingStream<Data, any Error>.makeStream()
        let delegate = WatchDiscoveryDelegate(url: url, pins: pins, response: continuation)
        let session = URLSession(configuration: WatchHTTPSDelegate.configuration(), delegate: delegate, delegateQueue: nil)
        var request = URLRequest(url: url)
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        let task = session.dataTask(with: request)

        defer { session.invalidateAndCancel() }
        return try await withTaskCancellationHandler {
            task.resume()
            var results = responses.makeAsyncIterator()
            let body = try await results.next()
            try Task.checkCancellation()
            guard let body else { throw WatchDiscoveryError.invalidResponse }
            return body
        } onCancel: {
            task.cancel()
        }
    }
}

private final class WatchDiscoveryDelegate: WatchHTTPSDelegate, URLSessionDataDelegate, @unchecked Sendable {
    private static let maximumBodySize = 1 << 20
    private let response: AsyncThrowingStream<Data, any Error>.Continuation
    // Only the serial URLSession delegate queue accesses the buffer.
    private var body = Data()

    init(url: URL, pins: [WatchRelayCertificatePin], response: AsyncThrowingStream<Data, any Error>.Continuation) {
        self.response = response
        super.init(url: url, pins: pins) { response.finish(throwing: $0) }
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
    ) {
        let error: (any Error)?
        switch (response as? HTTPURLResponse)?.statusCode {
        case .some(200):
            error = response.expectedContentLength > Int64(Self.maximumBodySize) ? WatchDiscoveryError.bodyTooLarge : nil
        case .some(let status):
            error = WatchHTTPStatusError(status: status)
        case .none:
            error = WatchDiscoveryError.invalidResponse
        }
        if let error {
            self.response.finish(throwing: error)
            completionHandler(.cancel)
        } else {
            completionHandler(.allow)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard data.count <= Self.maximumBodySize - body.count else {
            response.finish(throwing: WatchDiscoveryError.bodyTooLarge)
            dataTask.cancel()
            return
        }
        body.append(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        if let error {
            response.finish(throwing: error)
        } else {
            response.yield(body)
            response.finish()
        }
    }
}
