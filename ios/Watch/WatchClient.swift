import CryptoKit
import Foundation
import NeoProto
import Security

enum WatchLoginError: LocalizedError {
    case keychain(OSStatus)
    case core(Int64)
    case link
    var errorDescription: String? {
        switch self {
        case .keychain(let status): "Cannot open the watch identity (\(status)). Unlock the watch and try again."
        case .core(let status): "Voice connection failed (\(status))."
        case .link: "Open Mumble Neo on your paired iPhone and connect with a registered account on this server."
        }
    }
}

enum WatchIdentity {
    static func load() throws -> P256.Signing.PrivateKey {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "org.thenets.mumbleneo.watch",
            kSecAttrAccount as String: "identity-v1"
        ]
        var value: CFTypeRef?
        var read = query
        read[kSecReturnData as String] = true
        let status = SecItemCopyMatching(read as CFDictionary, &value)
        if status == errSecSuccess, let data = value as? Data {
            return try P256.Signing.PrivateKey(rawRepresentation: data)
        }
        guard status == errSecItemNotFound else { throw WatchLoginError.keychain(status) }
        let key = P256.Signing.PrivateKey()
        var write = query
        write[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        write[kSecValueData as String] = key.rawRepresentation
        let saved = SecItemAdd(write as CFDictionary, nil)
        guard saved == errSecSuccess else { throw WatchLoginError.keychain(saved) }
        return key
    }
}

enum WatchEvent: Sendable {
    case status(Libneo_V1_Status)
    case message(Neo_V1_ServerMessage)
    case voice(UInt32, UInt16, Data)
}

private final class WatchCallbacks: Sendable {
    let key: P256.Signing.PrivateKey
    let output: AsyncStream<WatchEvent>.Continuation
    init(_ key: P256.Signing.PrivateKey, _ output: AsyncStream<WatchEvent>.Continuation) {
        self.key = key
        self.output = output
    }
}

// Callbacks can arrive on any Rust worker. Only copied values enter the
// main-actor event loop. The context outlives the last callback on free.
final class WatchClient: Sendable {
    let events: AsyncStream<WatchEvent>
    let handle: neo_handle
    private let callbacks: WatchCallbacks

    init(server: WatchServerConfiguration, linkCode: String? = nil, password: String = "") throws {
        let key = try WatchIdentity.load()
        var cfg = Libneo_V1_ClientConfig()
        cfg.clientName = "Mumble Neo for Apple Watch"
        cfg.clientVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "dev"
        cfg.os = "watchOS"
        cfg.identitySpki = key.publicKey.derRepresentation
        var options = Libneo_V1_ConnectOptions()
        options.address = server.address
        options.username = server.displayName
        options.password = password
        options.linkCode = linkCode ?? ""
        options.e2Ee = true
        options.transport = .relay
        options.autoReconnect = true
        if let pin = server.pinnedCertificate { options.pinnedCertSha256 = [try WatchRelayCertificatePin(pin).bytes] }
        let encoded = try options.serializedBytes() as [UInt8]
        let (events, output) = AsyncStream<WatchEvent>.makeStream()
        self.events = events
        callbacks = WatchCallbacks(key, output)
        var cb = neo_callbacks()
        cb.ctx = Unmanaged.passUnretained(callbacks).toOpaque()
        cb.sign = { ctx, data, n, result in
            guard let ctx, let data, let result else { return -1 }
            let key = Unmanaged<WatchCallbacks>.fromOpaque(ctx).takeUnretainedValue().key
            guard let sig = try? key.signature(for: Data(bytes: data, count: n)) else { return -1 }
            sig.rawRepresentation.copyBytes(to: result, count: 64)
            return 0
        }
        cb.on_event = { ctx, kind, data, n in
            guard let ctx, let data else { return }
            let output = Unmanaged<WatchCallbacks>.fromOpaque(ctx).takeUnretainedValue().output
            switch kind {
            case Int32(NEO_EVENT_STATUS):
                if let status = try? Libneo_V1_Status(serializedBytes: Data(bytes: data, count: n)) {
                    output.yield(.status(status))
                }
            case Int32(NEO_EVENT_SERVER_MESSAGE):
                if let message = try? Neo_V1_ServerMessage(serializedBytes: Data(bytes: data, count: n)) {
                    output.yield(.message(message))
                }
            default: break
            }
        }
        cb.on_voice = { ctx, frame in
            guard let ctx, let frame else { return }
            let f = frame.pointee
            let packet: Data
            if f.flags & UInt8(NEO_VOICE_TERMINATOR) != 0 {
                packet = Data()
            } else {
                guard let bytes = f.opus, f.opus_len > 0, f.opus_len <= WatchOpus.maxPacket else { return }
                packet = Data(bytes: bytes, count: f.opus_len)
            }
            Unmanaged<WatchCallbacks>.fromOpaque(ctx).takeUnretainedValue().output
                .yield(.voice(f.sender, f.seq, packet))
        }
        let h = WatchHost.makeClient(config: try cfg.serializedData(), callbacks: cb)
        guard h > 0 else { throw WatchLoginError.core(h) }
        handle = h
        let rc = encoded.withUnsafeBufferPointer { neo_connect(h, $0.baseAddress, $0.count) }
        guard rc == 0 else { throw WatchLoginError.core(Int64(rc)) }
    }

    deinit {
        // Free joins the Rust session and dispatcher threads. Keep their
        // borrowed callback context alive until both have stopped.
        callbacks.output.finish()
        DispatchQueue.global(qos: .utility).async { [handle, callbacks] in
            withExtendedLifetime(callbacks) { _ = neo_client_free(handle) }
        }
    }

    func update(session: UInt32, channel: UInt32? = nil, muted: Bool? = nil, deaf: Bool? = nil) throws {
        var change = Neo_V1_UserStateChange()
        change.session = session
        if let channel { change.channelID = channel }
        if let muted { change.selfMute = muted }
        if let deaf { change.selfDeaf = deaf }
        var message = Neo_V1_ClientMessage()
        message.userState = change
        let bytes = try message.serializedBytes() as [UInt8]
        let req = bytes.withUnsafeBufferPointer { neo_send(handle, $0.baseAddress, $0.count) }
        if req < 0 { throw WatchLoginError.core(req) }
    }

    @discardableResult
    func send(_ opus: Data, sequence: UInt16, target: UInt8 = 0) -> Int32 {
        opus.withUnsafeBytes { bytes in
            neo_send_voice(handle, target, sequence, opus.isEmpty ? UInt8(NEO_VOICE_TERMINATOR) : 0, nil, bytes.bindMemory(to: UInt8.self).baseAddress, bytes.count)
        }
    }
}
