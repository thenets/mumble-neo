// Connection-level errors (why an attempt failed or a session ended, from
// Reject reasons and close codes, docs/protocol.md section 7) and
// request-level errors (CommandError). A port of web/src/contracts/errors.ts
// and the result half of contracts/commands.ts.

import Foundation

public enum ErrorCode: String, Equatable, Sendable {
    case unsupported
    /// The info fetch or the QUIC handshake could not reach the server.
    case unreachable
    /// The certificate is not trusted and no usable certHashes were published.
    case certUntrusted = "cert-untrusted"
    case protocolMismatch = "protocol-mismatch"
    case protocolError = "protocol-error"
    case wrongPassword = "wrong-password"
    case nameTaken = "name-taken"
    case nameInvalid = "name-invalid"
    case serverFull = "server-full"
    case banned
    case identityRejected = "identity-rejected"
    case invalidLinkCode = "invalid-link-code"
    case kicked
    case sessionReplaced = "session-replaced"
    case closed
    case registeredOnly = "registered-only"
    case rateLimited = "rate-limited"
    case unimplemented
    /// Web only (a stale page); kept so the codes match.
    case uiOutdated = "ui-outdated"
}

public struct ClientError: Error, Equatable, Sendable {
    /// The join form field an error concerns.
    public enum Field: String, Equatable, Sendable { case password, name, address, linkCode }

    public var code: ErrorCode
    public var message: String
    /// May the engine reconnect automatically after this?
    public var retriable: Bool
    public var field: Field?
    /// For banned: when the ban ends (ms since epoch), 0 = permanent.
    public var banExpires: Double?

    public init(code: ErrorCode, message: String, retriable: Bool, field: Field? = nil, banExpires: Double? = nil) {
        self.code = code
        self.message = message
        self.retriable = retriable
        self.field = field
        self.banExpires = banExpires
    }

    /// Whether the engine must stop retrying (the user has to act).
    public var isFatal: Bool { !retriable }

    /// The field an error belongs to (the contract leaves some unset): JoinScreen.tsx errorField.
    public var joinField: Field? {
        if let field { return field }
        if code == .unreachable || code == .certUntrusted { return .address }
        return nil
    }

    /// Close code bases (docs/protocol.md section 7).
    public static let closeRejectBase = 100
    public static let closeRemoveBase = 200

    private struct Info {
        let code: ErrorCode
        let message: String
        let retriable: Bool
        var field: Field?
    }

    /// RejectReason by number. Close code = 100 + reason.
    private static let reject: [Int: Info] = [
        1: Info(code: .protocolMismatch, message: "The server speaks a different protocol version.", retriable: false),
        2: Info(code: .nameInvalid, message: "That name is not allowed on this server.", retriable: false, field: .name),
        3: Info(code: .wrongPassword, message: "Wrong server password.", retriable: false, field: .password),
        4: Info(code: .nameTaken, message: "That name is already in use.", retriable: false, field: .name),
        5: Info(code: .serverFull, message: "The server is full.", retriable: true),
        6: Info(code: .banned, message: "You are banned from this server.", retriable: false),
        7: Info(code: .identityRejected, message: "The server rejected this identity.", retriable: false),
        8: Info(code: .protocolError, message: "The handshake timed out.", retriable: true),
        9: Info(code: .rateLimited, message: "Too many connection attempts; try again shortly.", retriable: true),
        10: Info(code: .registeredOnly, message: "Only registered users may join this server.", retriable: false),
        11: Info(code: .invalidLinkCode, message: "That code is unknown or expired.", retriable: false, field: .linkCode),
    ]

    /// RemoveReason by number. Close code = 200 + reason.
    private static let remove: [Int: Info] = [
        0: Info(code: .closed, message: "Disconnected.", retriable: true),
        1: Info(code: .kicked, message: "You were kicked.", retriable: false),
        2: Info(code: .banned, message: "You were banned.", retriable: false),
        3: Info(code: .closed, message: "The connection timed out.", retriable: true),
        4: Info(code: .sessionReplaced, message: "You connected from another device.", retriable: false),
        5: Info(code: .closed, message: "The server is restarting.", retriable: true),
        6: Info(code: .closed, message: "The connection could not keep up.", retriable: true),
        7: Info(code: .protocolError, message: "Protocol error.", retriable: true),
    ]

    private static let base: [Int: Info] = [
        0: Info(code: .closed, message: "Disconnected.", retriable: true),
        1: Info(code: .protocolError, message: "Protocol error.", retriable: true),
        2: Info(code: .closed, message: "Server error.", retriable: true),
        3: Info(code: .protocolError, message: "A message was too large.", retriable: true),
        4: Info(code: .unimplemented, message: "This server cannot accept sessions yet.", retriable: false),
    ]

    private static func build(_ info: Info?, _ reason: String, _ fallback: Info) -> ClientError {
        let i = info ?? fallback
        return ClientError(code: i.code, message: reason.isEmpty ? i.message : reason, retriable: i.retriable, field: i.field)
    }

    /// The error for a Reject (reason = RejectReason number).
    public static func fromReject(_ reason: Int, message: String = "", banExpiresUnix: Int64 = 0) -> ClientError {
        var e = build(reject[reason], message, Info(code: .protocolError, message: "Rejected.", retriable: false))
        if e.code == .banned { e.banExpires = Double(banExpiresUnix) * 1000 }
        return e
    }

    /// The error for a session close (close code and reason).
    public static func fromClose(_ closeCode: Int, reason: String = "") -> ClientError {
        if closeCode > closeRejectBase && closeCode < closeRemoveBase {
            return fromReject(closeCode - closeRejectBase, message: reason)
        }
        if closeCode >= closeRemoveBase && closeCode < closeRemoveBase + 100 {
            return build(remove[closeCode - closeRemoveBase], reason, base[0]!)
        }
        return build(base[closeCode], reason, base[0]!)
    }
}

/// neo.proto Code values, kebab-cased, plus two client-side outcomes.
public enum ResultCode: String, Equatable, Sendable {
    case permissionDenied = "permission-denied"
    case adminProtected = "admin-protected"
    case invalidChannelName = "invalid-channel-name"
    case textTooLong = "text-too-long"
    case temporaryChannel = "temporary-channel"
    case notRegistered = "not-registered"
    case invalidUsername = "invalid-username"
    case channelFull = "channel-full"
    case nestingLimit = "nesting-limit"
    case channelCountLimit = "channel-count-limit"
    case channelListenerLimit = "channel-listener-limit"
    case userListenerLimit = "user-listener-limit"
    case rateLimited = "rate-limited"
    case notFound = "not-found"
    case invalidArgument = "invalid-argument"
    case blobTooLarge = "blob-too-large"
    case conflict
    case unimplemented
    case `internal`
    /// Client side: not connected, or the connection dropped before the reply.
    case disconnected
    /// Client side: no reply within the engine's request timeout.
    case timeout

    /// By neo.proto Code number (CODE_OK = 0 and unknown numbers have none).
    public init?(wire: Int) {
        let all: [ResultCode] = [
            .permissionDenied, .adminProtected, .invalidChannelName, .textTooLong, .temporaryChannel, .notRegistered,
            .invalidUsername, .channelFull, .nestingLimit, .channelCountLimit, .channelListenerLimit,
            .userListenerLimit, .rateLimited, .notFound, .invalidArgument, .blobTooLarge, .conflict, .unimplemented,
            .internal,
        ]
        guard wire >= 1 && wire <= all.count else { return nil }
        self = all[wire - 1]
    }
}

public struct CommandError: Error, Equatable, Sendable {
    public var code: ResultCode
    public var message: String
    /// permission-denied: the missing bit.
    public var permission: UInt32?
    public var channel: ChannelID?
    public var session: SessionID?

    public init(code: ResultCode, message: String, permission: UInt32? = nil, channel: ChannelID? = nil, session: SessionID? = nil) {
        self.code = code
        self.message = message
        self.permission = permission
        self.channel = channel
        self.session = session
    }
}
