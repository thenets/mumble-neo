// The servers joined before, and the stores the join window leans on. A port
// of macos/Sources/NeoKit/State/Recents.swift: RecentServers (the web's join
// record grown into a list), and the password and TOFU pin interfaces with
// their in-memory implementations. TrustStore and PasswordStore
// (Identity/TrustStore.cs) are the persistent ones.

using System.ComponentModel;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Neo.Core;

/// <summary>A server joined before, for the join window's list.</summary>
public sealed record RecentServer(
    [property: JsonPropertyName("address")] string Address,
    [property: JsonPropertyName("name")] string Name,
    /// <summary>Ms since epoch.</summary>
    [property: JsonPropertyName("lastJoined")] double LastJoined)
{
    [JsonIgnore]
    public string Id => Settings.ServerKey(Address);
}

/// <summary>
/// The servers joined before, most recent first (at most Limit), kept in
/// IBlobStorage once a join syncs.
/// </summary>
public sealed class RecentServers : INotifyPropertyChanged
{
    public const string Key = "mumble-neo:recent-servers";
    public const int Limit = 8;

    private readonly IBlobStorage _storage;

    public RecentServers(IBlobStorage storage)
    {
        _storage = storage;
        Servers = Decode(storage.Data(Key));
    }

    public event PropertyChangedEventHandler? PropertyChanged;

    public ValueList<RecentServer> Servers { get; private set; }

    internal static ValueList<RecentServer> Decode(byte[]? data)
    {
        if (data is null) return default;
        try
        {
            var list = JsonSerializer.Deserialize<List<RecentServer>>(data);
            return (list ?? []).Where(s => s is { Address.Length: > 0, Name: not null }).Take(Limit).ToValueList();
        }
        catch (JsonException)
        {
            return default;
        }
    }

    /// <summary>Record a join (moves the server to the top).</summary>
    public void Note(string address, string name, double at)
    {
        var key = Settings.ServerKey(address);
        var list = Servers.Where(s => s.Id != key).ToList();
        list.Insert(0, new RecentServer(address.Trim(' ', '\t'), name, at));
        Set(list.Take(Limit).ToValueList());
    }

    public void Forget(string address)
    {
        var key = Settings.ServerKey(address);
        Set(Servers.RemoveAll(s => s.Id == key));
    }

    private void Set(ValueList<RecentServer> servers)
    {
        Servers = servers;
        _storage.Set(Key, JsonSerializer.SerializeToUtf8Bytes(Servers.AsImmutableArray()));
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(Servers)));
    }
}

/// <summary>Where remembered server passwords live (Swift's PasswordStoring).</summary>
public interface IPasswordStore
{
    string? Password(string address);
    void SetPassword(string? password, string address);
}

public sealed class MemoryPasswords : IPasswordStore
{
    private readonly Dictionary<string, string> _values = [];

    public string? Password(string address) => _values.GetValueOrDefault(Settings.ServerKey(address));

    public void SetPassword(string? password, string address)
    {
        if (password is null) _values.Remove(Settings.ServerKey(address));
        else _values[Settings.ServerKey(address)] = password;
    }
}

/// <summary>TOFU pins (SHA-256 of a server's HTTPS certificate, per address); Swift's TrustStoring.</summary>
public interface ITrustStore
{
    string? Pinned(string address);
    void Pin(string fingerprint, string address);
    void Forget(string address);
}

public sealed class MemoryTrust : ITrustStore
{
    private readonly Dictionary<string, string> _pins = [];

    public string? Pinned(string address) => _pins.GetValueOrDefault(Settings.ServerKey(address));
    public void Pin(string fingerprint, string address) => _pins[Settings.ServerKey(address)] = fingerprint;
    public void Forget(string address) => _pins.Remove(Settings.ServerKey(address));
}
