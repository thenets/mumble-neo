// Where Settings live: one blob, {"version": 13, "settings": {...}}, the
// shape the web keeps in localStorage and the Mac in UserDefaults. A port of
// macos/Sources/NeoKit/Settings/SettingsStore.swift. The storage is an
// interface: FileBlobStorage in the app (one JSON file per key under
// %LOCALAPPDATA%\Mumble Neo), MemoryBlobStorage in tests and ephemeral runs.

using System.ComponentModel;
using System.Text;

namespace Neo.Core;

/// <summary>A place to keep one blob of bytes per key (Swift's BlobStorage). Thread-safe.</summary>
public interface IBlobStorage
{
    byte[]? Data(string key);

    /// <summary>Store bytes under a key; null removes it.</summary>
    void Set(string key, byte[]? data);
}

/// <summary>In-memory storage (tests, previews, FakeEngine runs that must not persist).</summary>
public sealed class MemoryBlobStorage : IBlobStorage
{
    private readonly Dictionary<string, byte[]> _values = [];
    private readonly object _lock = new();

    public MemoryBlobStorage(IReadOnlyDictionary<string, byte[]>? values = null)
    {
        if (values is not null) foreach (var (k, v) in values) _values[k] = v;
    }

    public byte[]? Data(string key)
    {
        lock (_lock) return _values.TryGetValue(key, out var v) ? v : null;
    }

    public void Set(string key, byte[]? data)
    {
        lock (_lock)
        {
            if (data is null) _values.Remove(key);
            else _values[key] = data;
        }
    }
}

/// <summary>
/// One file per key in a directory (the app passes %LOCALAPPDATA%\Mumble Neo):
/// "mumble-neo:settings" is settings.json, "mumble-neo:recent-servers" is
/// recent-servers.json. Writes go to a temporary file first and replace the
/// old one, so a crash never leaves half a file.
/// </summary>
public sealed class FileBlobStorage : IBlobStorage
{
    private const string Prefix = "mumble-neo:";
    private readonly object _lock = new();

    public FileBlobStorage(string directory) => Directory = Path.GetFullPath(directory);

    public string Directory { get; }

    /// <summary>The file a key is kept in.</summary>
    public string PathFor(string key)
    {
        var name = key.StartsWith(Prefix, StringComparison.Ordinal) ? key[Prefix.Length..] : key;
        var sb = new StringBuilder(name.Length);
        foreach (var c in name) sb.Append(char.IsAsciiLetterOrDigit(c) || c is '-' or '_' or '.' ? c : '-');
        var safe = sb.ToString().Trim('.');
        if (safe.Length == 0) safe = "blob";
        return Path.Combine(Directory, safe + ".json");
    }

    public byte[]? Data(string key)
    {
        var path = PathFor(key);
        lock (_lock)
        {
            try
            {
                return File.Exists(path) ? File.ReadAllBytes(path) : null;
            }
            catch (IOException)
            {
                return null;
            }
            catch (UnauthorizedAccessException)
            {
                return null;
            }
        }
    }

    public void Set(string key, byte[]? data)
    {
        var path = PathFor(key);
        lock (_lock)
        {
            try
            {
                if (data is null)
                {
                    if (File.Exists(path)) File.Delete(path);
                    return;
                }
                System.IO.Directory.CreateDirectory(Directory);
                var tmp = path + ".tmp";
                File.WriteAllBytes(tmp, data);
                File.Move(tmp, path, overwrite: true);
            }
            catch (IOException)
            {
                // Best effort, as UserDefaults: a full disk loses this save, not the app.
            }
            catch (UnauthorizedAccessException)
            {
            }
        }
    }
}

/// <summary>Raised by SettingsStore when the settings change: the old and the new value.</summary>
public sealed class SettingsChangedEventArgs(Settings oldValue, Settings newValue) : EventArgs
{
    public Settings OldValue { get; } = oldValue;
    public Settings NewValue { get; } = newValue;
}

public sealed class SettingsStore : INotifyPropertyChanged
{
    public const string Key = "mumble-neo:settings";

    private readonly IBlobStorage _storage;
    private Settings _settings;

    public SettingsStore(IBlobStorage storage)
    {
        _storage = storage;
        _settings = Load(storage.Data(Key));
    }

    public event PropertyChangedEventHandler? PropertyChanged;

    /// <summary>After every change (and its save).</summary>
    public event EventHandler<SettingsChangedEventArgs>? Changed;

    /// <summary>The current settings; assigning saves them.</summary>
    public Settings Settings
    {
        get => _settings;
        set
        {
            if (value == _settings) return;
            var old = _settings;
            _settings = value;
            Save();
            PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(Settings)));
            Changed?.Invoke(this, new SettingsChangedEventArgs(old, value));
        }
    }

    /// <summary>Parse a stored blob: any version, any garbage.</summary>
    public static Settings Load(byte[]? data)
    {
        if (JsonValue.Parse(data) is not { } blob) return new Settings();
        return SettingsCoercion.Migrate(blob["version"], blob["settings"]);
    }

    /// <summary>The blob for a Settings value.</summary>
    public static byte[] Encode(Settings s) =>
        JsonValue.Obj(("version", Settings.SchemaVersion), ("settings", s.Json)).Serialized();

    /// <summary>Change the settings; the result is coerced (a bad value falls back).</summary>
    public void Update(Func<Settings, Settings> change) => Settings = SettingsCoercion.Coerce(change(_settings).Json);

    private void Save() => _storage.Set(Key, Encode(_settings));
}
