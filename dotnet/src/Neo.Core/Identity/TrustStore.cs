// Trust on first use for a server's HTTPS certificate: a port of
// macos/Sources/NeoKit/Identity/TrustStore.swift, with the policy of
// desktop-tauri/src/trust.rs (and desktop/src/certs.ts):
//
//   - a certificate the system verifies is never asked about (libneo
//     accepts it silently and never reports it);
//   - the first time a server presents one no authority vouches for, the
//     app shows its SHA-256 fingerprint and asks; a yes pins it for the
//     address;
//   - later the pinned certificate is accepted silently, and a different
//     one is refused with a loud warning, with no one-click trust: the user
//     forgets the server's pin first, then is asked again;
//   - the rotating QUIC certificate is never pinned: libneo accepts it when
//     the info fetched over the pinned HTTPS connection lists its hash.
//
// Pins are kept per normalised address (host:port) as lowercase hex in one
// blob in the settings storage: a fingerprint is public, not a secret.
// Remembered passwords are secrets: they go to an ISecretStore (Windows
// Credential Manager, from Neo.Platform).

using System.Text.Json;

namespace Neo.Core;

public static class TrustPolicy
{
    /// <summary>What to do with a certificate libneo reported as untrusted.</summary>
    public abstract record Decision
    {
        private Decision() { }

        /// <summary>It is the pinned one (libneo would not have reported it; kept for completeness).</summary>
        public sealed record Accept : Decision;

        /// <summary>Nothing is pinned: ask, and pin on a yes.</summary>
        public sealed record Ask : Decision;

        /// <summary>Another certificate than the pinned one: refuse until the pin is forgotten.</summary>
        public sealed record Refuse(string Pinned) : Decision;
    }

    public static Decision Decide(string? pinned, string presented)
    {
        if (pinned is null || Normalize(pinned) is not { } p) return new Decision.Ask();
        return p == Normalize(presented) ? new Decision.Accept() : new Decision.Refuse(p);
    }

    /// <summary>
    /// A fingerprint as lowercase hex without separators, or null when it is
    /// not 32 bytes of hex ("AA:BB:…", "aabb…" and "aa bb …" all parse).
    /// </summary>
    public static string? Normalize(string fp)
    {
        var hex = new string(fp.ToLowerInvariant().Where(char.IsAsciiHexDigit).ToArray());
        var rest = fp.Where(c => !char.IsAsciiHexDigit(c) && c != ':' && c != ' ');
        if (hex.Length != 64 || rest.Any()) return null;
        return hex;
    }

    /// <summary>The 32 bytes libneo's ConnectOptions.pinned_cert_sha256 takes.</summary>
    public static byte[]? Bytes(string fp) => Normalize(fp) is { } hex ? Convert.FromHexString(hex) : null;

    /// <summary>"AA:BB:…", the form openssl and trust.rs print and the dialog shows.</summary>
    public static string Display(ReadOnlySpan<byte> fp)
    {
        var parts = new string[fp.Length];
        for (var i = 0; i < fp.Length; i++) parts[i] = fp[i].ToString("X2");
        return string.Join(":", parts);
    }

    public static string Display(string fp) => Bytes(fp) is { } b ? Display(b) : fp;

    /// <summary>
    /// The key pins are stored under: host:port, lowercase, the port
    /// defaulting to 443 as libneo's does (DefaultPort), with or without https://.
    /// </summary>
    public static string AddressKey(string address)
    {
        var a = address.Trim().ToLowerInvariant();
        const string defaultPort = "443";
        if (a.StartsWith("https://", StringComparison.Ordinal)) a = a["https://".Length..];
        if (a.IndexOf('/') is var slash and >= 0) a = a[..slash];
        if (a.StartsWith('['))
        {
            // [v6] or [v6]:port
            var close = a.IndexOf(']');
            if (close >= 0)
            {
                var after = a[(close + 1)..];
                return after.StartsWith(':') && after.Length > 1 ? a : a[..(close + 1)] + ":" + defaultPort;
            }
            return a;
        }
        var colon = a.LastIndexOf(':');
        if (colon >= 0)
        {
            // Two colons or more: a bare IPv6 address.
            if (a.IndexOf(':') != colon) return "[" + a + "]:" + defaultPort;
            return colon == a.Length - 1 ? a + defaultPort : a;
        }
        return a + ":" + defaultPort;
    }
}

/// <summary>TOFU pins in IBlobStorage (a JSON file in the app, memory in tests).</summary>
public sealed class TrustStore : ITrustStore
{
    public const string Key = "mumble-neo:trusted-certificates";

    private readonly IBlobStorage _storage;
    private readonly Dictionary<string, string> _pins;

    public TrustStore(IBlobStorage storage)
    {
        _storage = storage;
        _pins = Decode(storage.Data(Key));
    }

    private static Dictionary<string, string> Decode(byte[]? data)
    {
        if (data is null) return [];
        try
        {
            return JsonSerializer.Deserialize<Dictionary<string, string>>(data) ?? [];
        }
        catch (JsonException)
        {
            return [];
        }
    }

    public string? Pinned(string address) => _pins.GetValueOrDefault(TrustPolicy.AddressKey(address));

    public void Pin(string fingerprint, string address)
    {
        if (TrustPolicy.Normalize(fingerprint) is not { } fp) return;
        _pins[TrustPolicy.AddressKey(address)] = fp;
        Save();
    }

    public void Forget(string address)
    {
        _pins.Remove(TrustPolicy.AddressKey(address));
        Save();
    }

    public IReadOnlyDictionary<string, string> All => _pins;

    private void Save() => _storage.Set(Key, JsonSerializer.SerializeToUtf8Bytes(_pins));
}

/// <summary>One secret string per account, for remembered passwords (Credential Manager on Windows).</summary>
public interface ISecretStore
{
    string? Secret(string account);

    /// <summary>Store a secret; null or "" removes it.</summary>
    void SetSecret(string? value, string account);
}

public sealed class MemorySecrets : ISecretStore
{
    private readonly object _lock = new();
    private readonly Dictionary<string, string> _values = [];

    public string? Secret(string account)
    {
        lock (_lock) return _values.GetValueOrDefault(account);
    }

    public void SetSecret(string? value, string account)
    {
        lock (_lock)
        {
            if (string.IsNullOrEmpty(value)) _values.Remove(account);
            else _values[account] = value;
        }
    }
}

/// <summary>Remembered server passwords ("remember password" on the join form), by address.</summary>
public sealed class PasswordStore(ISecretStore secrets) : IPasswordStore
{
    public string? Password(string address) => secrets.Secret(TrustPolicy.AddressKey(address));

    public void SetPassword(string? password, string address) => secrets.SetSecret(password, TrustPolicy.AddressKey(address));
}
