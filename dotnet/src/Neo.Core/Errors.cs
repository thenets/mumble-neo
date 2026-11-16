// Connection-level errors (why an attempt failed or a session ended, from
// Reject reasons and close codes, docs/protocol.md section 7) and
// request-level errors (CommandError). A port of
// macos/Sources/NeoKit/Errors.swift (web/src/contracts/errors.ts).

namespace Neo.Core;

public enum ErrorCode
{
    Unsupported,
    /// <summary>The info fetch or the QUIC handshake could not reach the server.</summary>
    Unreachable,
    /// <summary>The certificate is not trusted and no usable certHashes were published.</summary>
    CertUntrusted,
    ProtocolMismatch,
    ProtocolError,
    WrongPassword,
    NameTaken,
    NameInvalid,
    ServerFull,
    Banned,
    IdentityRejected,
    InvalidLinkCode,
    Kicked,
    SessionReplaced,
    Closed,
    RegisteredOnly,
    RateLimited,
    Unimplemented,
    /// <summary>Web only (a stale page); kept so the codes match.</summary>
    UiOutdated,
}

/// <summary>The join form field an error concerns.</summary>
public enum ClientErrorField { Password, Name, Address, LinkCode }

public static class ErrorCodes
{
    /// <summary>The kebab-case code shared with the web ("cert-untrusted").</summary>
    public static string RawValue(this ErrorCode c) => c switch
    {
        ErrorCode.Unsupported => "unsupported",
        ErrorCode.Unreachable => "unreachable",
        ErrorCode.CertUntrusted => "cert-untrusted",
        ErrorCode.ProtocolMismatch => "protocol-mismatch",
        ErrorCode.ProtocolError => "protocol-error",
        ErrorCode.WrongPassword => "wrong-password",
        ErrorCode.NameTaken => "name-taken",
        ErrorCode.NameInvalid => "name-invalid",
        ErrorCode.ServerFull => "server-full",
        ErrorCode.Banned => "banned",
        ErrorCode.IdentityRejected => "identity-rejected",
        ErrorCode.InvalidLinkCode => "invalid-link-code",
        ErrorCode.Kicked => "kicked",
        ErrorCode.SessionReplaced => "session-replaced",
        ErrorCode.Closed => "closed",
        ErrorCode.RegisteredOnly => "registered-only",
        ErrorCode.RateLimited => "rate-limited",
        ErrorCode.Unimplemented => "unimplemented",
        _ => "ui-outdated",
    };

    public static ErrorCode? FromRaw(string raw) =>
        Enum.GetValues<ErrorCode>().Select(c => (ErrorCode?)c).FirstOrDefault(c => c!.Value.RawValue() == raw);

    public static string RawValue(this ClientErrorField f) => f switch
    {
        ClientErrorField.Password => "password",
        ClientErrorField.Name => "name",
        ClientErrorField.Address => "address",
        _ => "linkCode",
    };
}

public sealed record ClientError(
    ErrorCode Code,
    string Message,
    /// <summary>May the engine reconnect automatically after this?</summary>
    bool Retriable,
    ClientErrorField? Field = null,
    /// <summary>For banned: when the ban ends (ms since epoch), 0 = permanent.</summary>
    double? BanExpires = null)
{
    /// <summary>Whether the engine must stop retrying (the user has to act).</summary>
    public bool IsFatal => !Retriable;

    /// <summary>The field an error belongs to (the contract leaves some unset): JoinScreen.tsx errorField.</summary>
    public ClientErrorField? JoinField
    {
        get
        {
            if (Field is { } f) return f;
            if (Code is ErrorCode.Unreachable or ErrorCode.CertUntrusted) return ClientErrorField.Address;
            return null;
        }
    }

    /// <summary>Close code bases (docs/protocol.md section 7).</summary>
    public const int CloseRejectBase = 100;
    public const int CloseRemoveBase = 200;

    private sealed record Info(ErrorCode Code, string Message, bool Retriable, ClientErrorField? Field = null);

    /// <summary>RejectReason by number. Close code = 100 + reason.</summary>
    private static readonly Dictionary<int, Info> Reject = new()
    {
        [1] = new(ErrorCode.ProtocolMismatch, "The server speaks a different protocol version.", false),
        [2] = new(ErrorCode.NameInvalid, "That name is not allowed on this server.", false, ClientErrorField.Name),
        [3] = new(ErrorCode.WrongPassword, "Wrong server password.", false, ClientErrorField.Password),
        [4] = new(ErrorCode.NameTaken, "That name is already in use.", false, ClientErrorField.Name),
        [5] = new(ErrorCode.ServerFull, "The server is full.", true),
        [6] = new(ErrorCode.Banned, "You are banned from this server.", false),
        [7] = new(ErrorCode.IdentityRejected, "The server rejected this identity.", false),
        [8] = new(ErrorCode.ProtocolError, "The handshake timed out.", true),
        [9] = new(ErrorCode.RateLimited, "Too many connection attempts; try again shortly.", true),
        [10] = new(ErrorCode.RegisteredOnly, "Only registered users may join this server.", false),
        [11] = new(ErrorCode.InvalidLinkCode, "That code is unknown or expired.", false, ClientErrorField.LinkCode),
    };

    /// <summary>RemoveReason by number. Close code = 200 + reason.</summary>
    private static readonly Dictionary<int, Info> Remove = new()
    {
        [0] = new(ErrorCode.Closed, "Disconnected.", true),
        [1] = new(ErrorCode.Kicked, "You were kicked.", false),
        [2] = new(ErrorCode.Banned, "You were banned.", false),
        [3] = new(ErrorCode.Closed, "The connection timed out.", true),
        [4] = new(ErrorCode.SessionReplaced, "You connected from another device.", false),
        [5] = new(ErrorCode.Closed, "The server is restarting.", true),
        [6] = new(ErrorCode.Closed, "The connection could not keep up.", true),
        [7] = new(ErrorCode.ProtocolError, "Protocol error.", true),
    };

    private static readonly Dictionary<int, Info> Base = new()
    {
        [0] = new(ErrorCode.Closed, "Disconnected.", true),
        [1] = new(ErrorCode.ProtocolError, "Protocol error.", true),
        [2] = new(ErrorCode.Closed, "Server error.", true),
        [3] = new(ErrorCode.ProtocolError, "A message was too large.", true),
        [4] = new(ErrorCode.Unimplemented, "This server cannot accept sessions yet.", false),
    };

    private static ClientError Build(Info? info, string reason, Info fallback)
    {
        var i = info ?? fallback;
        return new ClientError(i.Code, reason.Length == 0 ? i.Message : reason, i.Retriable, i.Field);
    }

    /// <summary>The error for a Reject (reason = RejectReason number).</summary>
    public static ClientError FromReject(int reason, string message = "", long banExpiresUnix = 0)
    {
        var e = Build(Reject.GetValueOrDefault(reason), message, new Info(ErrorCode.ProtocolError, "Rejected.", false));
        if (e.Code == ErrorCode.Banned) e = e with { BanExpires = banExpiresUnix * 1000.0 };
        return e;
    }

    /// <summary>The error for a session close (close code and reason).</summary>
    public static ClientError FromClose(int closeCode, string reason = "")
    {
        if (closeCode > CloseRejectBase && closeCode < CloseRemoveBase)
        {
            return FromReject(closeCode - CloseRejectBase, reason);
        }
        if (closeCode >= CloseRemoveBase && closeCode < CloseRemoveBase + 100)
        {
            return Build(Remove.GetValueOrDefault(closeCode - CloseRemoveBase), reason, Base[0]);
        }
        return Build(Base.GetValueOrDefault(closeCode), reason, Base[0]);
    }
}

/// <summary>neo.proto Code values, kebab-cased, plus two client-side outcomes.</summary>
public enum ResultCode
{
    PermissionDenied,
    AdminProtected,
    InvalidChannelName,
    TextTooLong,
    TemporaryChannel,
    NotRegistered,
    InvalidUsername,
    ChannelFull,
    NestingLimit,
    ChannelCountLimit,
    ChannelListenerLimit,
    UserListenerLimit,
    RateLimited,
    NotFound,
    InvalidArgument,
    BlobTooLarge,
    Conflict,
    Unimplemented,
    Internal,
    /// <summary>Client side: not connected, or the connection dropped before the reply.</summary>
    Disconnected,
    /// <summary>Client side: no reply within the engine's request timeout.</summary>
    Timeout,
}

public static class ResultCodes
{
    /// <summary>By neo.proto Code number (CODE_OK = 0 and unknown numbers have none).</summary>
    public static ResultCode? FromWire(int wire) =>
        wire >= 1 && wire <= (int)ResultCode.Internal + 1 ? (ResultCode)(wire - 1) : null;

    /// <summary>The kebab-case code shared with the web ("permission-denied").</summary>
    public static string RawValue(this ResultCode c) => c switch
    {
        ResultCode.PermissionDenied => "permission-denied",
        ResultCode.AdminProtected => "admin-protected",
        ResultCode.InvalidChannelName => "invalid-channel-name",
        ResultCode.TextTooLong => "text-too-long",
        ResultCode.TemporaryChannel => "temporary-channel",
        ResultCode.NotRegistered => "not-registered",
        ResultCode.InvalidUsername => "invalid-username",
        ResultCode.ChannelFull => "channel-full",
        ResultCode.NestingLimit => "nesting-limit",
        ResultCode.ChannelCountLimit => "channel-count-limit",
        ResultCode.ChannelListenerLimit => "channel-listener-limit",
        ResultCode.UserListenerLimit => "user-listener-limit",
        ResultCode.RateLimited => "rate-limited",
        ResultCode.NotFound => "not-found",
        ResultCode.InvalidArgument => "invalid-argument",
        ResultCode.BlobTooLarge => "blob-too-large",
        ResultCode.Conflict => "conflict",
        ResultCode.Unimplemented => "unimplemented",
        ResultCode.Internal => "internal",
        ResultCode.Disconnected => "disconnected",
        _ => "timeout",
    };
}

public sealed record CommandError(
    ResultCode Code,
    string Message,
    /// <summary>permission-denied: the missing bit.</summary>
    uint? Permission = null,
    uint? Channel = null,
    uint? Session = null);
