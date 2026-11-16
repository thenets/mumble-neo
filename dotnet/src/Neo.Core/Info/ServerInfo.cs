// What the server info dialog shows: a port of
// macos/Sources/NeoKit/Info/ServerInfo.swift (web ServerInfoDialog.tsx). The
// web client fetches /api/v1/info itself; here libneo already fetched it for
// the connection (over the pinned HTTPS connection) and reports it in every
// STATUS (libneo.v1.ServerInfo), so the live engine keeps the last one.

using System.Globalization;

namespace Neo.Core;

/// <summary>/api/v1/info as libneo reported it.</summary>
public sealed record ServerInfoSummary(
    string Name,
    string Version,
    /// <summary>The info layer's protocol and the session protocol (from ServerHello; 0 before it).</summary>
    uint InfoProtocol = 1,
    uint SessionProtocol = 0,
    bool PasswordRequired = false,
    uint MaxUsers = 0,
    string WebtransportUrl = "",
    bool HasRelay = false,
    /// <summary>The QUIC certificate's hashes, base64 as /api/v1/info lists them (empty: CA-signed).</summary>
    ValueList<string> CertHashes = default,
    /// <summary>When the current QUIC certificate expires, ms since the epoch.</summary>
    double? CertNotAfter = null)
{
    public static ServerInfoSummary From(Libneo.V1.ServerInfo p) => new(
        p.Name, p.Version, p.InfoProtocol, p.SessionProtocol, p.PasswordRequired, p.MaxUsers, p.WebtransportUrl, p.HasRelay,
        p.CertHashes.Select(h => h.ToBase64()).ToValueList(),
        p.CertNotAfterUnix > 0 ? p.CertNotAfterUnix * 1000.0 : null);
}

/// <summary>An engine that knows the server's /api/v1/info (Swift's ServerInfoProviding).</summary>
public interface IServerInfoProvider
{
    ServerInfoSummary? ServerInfo { get; }
}

public sealed partial class FakeEngine : IServerInfoProvider
{
    /// <summary>The scripted server's info, while a session is up.</summary>
    public ServerInfoSummary? ServerInfo => Status is not ConnectionStatus.Connected
        ? null
        : new ServerInfoSummary(
            "Fake Server", "0.0.0-fake", SessionProtocol: 2, MaxUsers: Config.MaxUsers,
            WebtransportUrl: "https://voice.example:8443/neo/v1", HasRelay: true,
            CertHashes: ["q83vASNFZ4mrze8BI0VniavN7wEjRWeJq83vASNFZ4k=", "ESIzRFVmd4iZqrvM3e7/ABEiM0RVZneImaq7zN3u/wA="],
            CertNotAfter: DateTimeOffset.UtcNow.AddDays(9).ToUnixTimeMilliseconds());
}

public sealed partial class AppModel
{
    /// <summary>The server's /api/v1/info, when the engine knows it.</summary>
    public ServerInfoSummary? ServerInfo => (Engine as IServerInfoProvider)?.ServerInfo;
}

/// <summary>One label and value of an info dialog.</summary>
public sealed record InfoRow(
    string Label,
    string Value,
    /// <summary>Monospaced and copyable (hashes, addresses, fingerprints).</summary>
    bool Copyable = false)
{
    public string Id => Label;
}

public static class ServerInfoRows
{
    /// <summary>The dialog's title: the configured name, else the info's, else "Server".</summary>
    public static string Title(ServerConfig? config, ServerInfoSummary? info)
    {
        if (config?.ServerName is { Length: > 0 } n) return n;
        if (info?.Name is { Length: > 0 } m) return m;
        return "Server";
    }

    /// <summary>"mumble-neo 1.2.3 · protocol 1".</summary>
    public static string? Subtitle(ServerInfoSummary? info) =>
        info is null ? null : $"mumble-neo {info.Version} · protocol {info.InfoProtocol}";

    /// <summary>The Server section (web: Name … Next hash).</summary>
    public static List<InfoRow> Server(ServerInfoSummary i, int online, ServerConfig? config, double now)
    {
        var max = i.MaxUsers > 0 ? $"{i.MaxUsers}" : (config?.MaxUsers ?? 0) > 0 ? $"{config!.MaxUsers}" : "∞";
        string cert;
        if (i.CertHashes.IsEmpty)
        {
            cert = "CA-signed";
        }
        else
        {
            cert = "self-signed, pinned by hash";
            if (i.CertNotAfter is { } end)
            {
                var when = DateTimeOffset.FromUnixTimeMilliseconds((long)end).ToLocalTime().ToString("g", CultureInfo.CurrentCulture);
                cert += $" · expires {(end > now ? $"in {InfoFormat.Span(end - now)}" : "now")} ({when})";
            }
        }
        var rows = new List<InfoRow>
        {
            new("Name", i.Name),
            new("Version", i.Version),
            new("Online", $"{online} / {max}"),
            new("Password", i.PasswordRequired ? "required" : "none"),
            new("Address", i.WebtransportUrl, Copyable: true),
            new("Relay", i.HasRelay ? "available (WebSocket over HTTPS)" : "none"),
            new("Certificate", cert),
        };
        for (var n = 0; n < i.CertHashes.Count; n++)
            rows.Add(new InfoRow(n == 0 ? "Current hash" : n == 1 ? "Next hash" : $"Hash {n + 1}", i.CertHashes[n], Copyable: true));
        return rows;
    }

    /// <summary>The Limits section (web: Bandwidth … Suggests).</summary>
    public static List<InfoRow> Limits(ServerConfig c)
    {
        var rows = new List<InfoRow>
        {
            new("Bandwidth", $"{(long)InfoFormat.Round(c.MaxBandwidth / 1000.0)} kbit/s per speaker"),
            new("Text message", $"{InfoFormat.Count(c.TextMessageLength)} characters"),
            new("Comment", $"{InfoFormat.Count(c.MaxCommentLength)} bytes"),
            new("Avatar", InfoFormat.Kib(c.MaxAvatarBytes)),
            new("Attachment", InfoFormat.Kib(c.MaxAttachmentBytes)),
            new("Messages", $"{c.MessageLimit}/s, bursts of {c.MessageBurst}"),
            new("Channel depth", c.ChannelNestingLimit > 0 ? $"{c.ChannelNestingLimit}" : "∞"),
            new("Listeners", c.MaxListenersPerUser > 0 ? $"{c.MaxListenersPerUser} per user" : "unlimited"),
            new("Registration", c.RegisteredOnly ? "registered users only" : "anyone may join"),
            new("Recording", c.AllowRecording ? "allowed" : "not allowed"),
        };
        var suggests = new[] { c.SuggestPushToTalk ? "push to talk" : null, c.SuggestPositional ? "positional audio" : null }
            .OfType<string>().ToList();
        if (suggests.Count > 0) rows.Add(new InfoRow("Suggests", string.Join(", ", suggests)));
        return rows;
    }
}
