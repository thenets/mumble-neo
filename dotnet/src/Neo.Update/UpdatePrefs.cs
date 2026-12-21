// The updater's own preferences (not part of Settings: the web client has no
// such thing, and Settings round-trips its schema): the channel, automatic
// checks, the last check. One small JSON document in whatever the app keeps
// its files in (Neo.Shell: "mumble-neo:updates", updates.json beside the
// settings); memory only in an ephemeral launch.
//
// And the outcome of an update the platform helper applied, handed to the
// app it relaunches (old or new) as a JSON file named by NEO_UPDATE_RESULT.

using System.Text.Json;
using System.Text.Json.Serialization;

namespace Neo.Update;

/// <summary>Where UpdatePrefs keeps its document.</summary>
public interface IUpdatePrefsStore
{
    byte[]? Load();
    void Save(byte[] data);
}

public sealed class MemoryUpdatePrefsStore : IUpdatePrefsStore
{
    private byte[]? _data;
    public byte[]? Load() => _data;
    public void Save(byte[] data) => _data = data;
}

public sealed class UpdatePrefs(IUpdatePrefsStore store, bool persistBuilds = true)
{
    private readonly object _gate = new();
    private readonly Dictionary<UpdateChannel, long> _seenBuilds = [];

    private sealed record Doc
    {
        [JsonPropertyName("version")] public int Version { get; init; } = 1;
        [JsonPropertyName("channel")] public string Channel { get; init; } = UpdateChannels.Default.Id();
        [JsonPropertyName("automatic")] public bool Automatic { get; init; } = true;
        [JsonPropertyName("lastCheck")] public DateTimeOffset? LastCheck { get; init; }
        [JsonPropertyName("stableBuild")] public long StableBuild { get; init; }
        [JsonPropertyName("betaBuild")] public long BetaBuild { get; init; }
    }

    private Doc Read()
    {
        try
        {
            return store.Load() is { } data ? JsonSerializer.Deserialize<Doc>(data) ?? new Doc() : new Doc();
        }
        catch (Exception e) when (e is JsonException or IOException or UnauthorizedAccessException)
        {
            return new Doc();
        }
    }

    private void Write(Func<Doc, Doc> f)
    {
        lock (_gate)
        {
            try
            {
                store.Save(JsonSerializer.SerializeToUtf8Bytes(f(Read())));
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                // Keep running if preferences are unwritable.
            }
        }
    }

    /// <summary>Remember the newest authenticated manifest build for the channel.</summary>
    internal void RememberBuild(UpdateChannel channel, long build)
    {
        if (build <= 0)
            throw new UpdateException(UpdateError.BadManifest, "The update information has an invalid build number.");
        lock (_gate)
        {
            var latest = _seenBuilds.GetValueOrDefault(channel);
            if (persistBuilds)
            {
                var stored = Read();
                latest = Math.Max(latest, channel == UpdateChannel.Beta ? stored.BetaBuild : stored.StableBuild);
            }
            if (build < latest)
                throw new UpdateException(UpdateError.BadManifest, $"The update server offered build {build}, older than the verified {channel.Label()} build {latest}.");
            if (build == latest) return;

            _seenBuilds[channel] = build;
            if (persistBuilds)
                Write(d => channel == UpdateChannel.Beta ? d with { BetaBuild = build } : d with { StableBuild = build });
        }
    }

    public UpdateChannel Channel
    {
        get => UpdateChannels.Parse(Read().Channel);
        set => Write(d => d with { Channel = value.Id() });
    }

    /// <summary>Check once a day by itself (on by default, as the Mac's SUEnableAutomaticChecks).</summary>
    public bool Automatic
    {
        get => Read().Automatic;
        set => Write(d => d with { Automatic = value });
    }

    public DateTimeOffset? LastCheck
    {
        get => Read().LastCheck;
        set => Write(d => d with { LastCheck = value });
    }
}

/// <summary>What the helper that applied an update says happened.</summary>
public sealed record UpdateOutcome
{
    /// <summary>The variable naming the outcome file in the relaunched app's environment.</summary>
    public const string Variable = "NEO_UPDATE_RESULT";

    [JsonPropertyName("ok")] public bool Ok { get; init; }
    /// <summary>The version and build the update was to.</summary>
    [JsonPropertyName("version")] public string Version { get; init; } = "";
    [JsonPropertyName("build")] public long Build { get; init; }
    /// <summary>Where it stopped when not ok: wait, backup, swap, launch.</summary>
    [JsonPropertyName("step")] public string? Step { get; init; }
    [JsonPropertyName("message")] public string? Message { get; init; }
    /// <summary>The helper's log, for a failure.</summary>
    [JsonPropertyName("log")] public string? Log { get; init; }

    /// <summary>The outcome file named by NEO_UPDATE_RESULT, read once and removed; null when there is none.</summary>
    public static UpdateOutcome? Take(string? path)
    {
        if (path is not { Length: > 0 } || !File.Exists(path)) return null;
        try
        {
            var o = JsonSerializer.Deserialize<UpdateOutcome>(File.ReadAllBytes(path));
            UpdateClient.TryDelete(path);
            return o;
        }
        catch (Exception e) when (e is JsonException or IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    /// <summary>A sentence for the user.</summary>
    public string Describe(AppBuild running) => Ok
        ? $"Mumble Neo was updated to {Version}."
        : $"The update to {Version} was not installed{(Message is { Length: > 0 } m ? $": {m}" : ".")} Mumble Neo is still at {running.Version}.";
}
