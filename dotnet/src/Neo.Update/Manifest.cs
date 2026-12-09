// The channel manifest, schema 1 (the dist repo's docs/manifest.md): its
// fields, the order a client checks it in, and the choice of artifact.
// Unknown fields are ignored at every level; a schema other than 1 means no
// update.

using System.Text.Json;
using System.Text.Json.Serialization;

namespace Neo.Update;

/// <summary>Which dist.thenets.org channel the app follows.</summary>
public enum UpdateChannel { Stable, Beta }

public static class UpdateChannels
{
    /// <summary>A new install follows stable (as the Mac app).</summary>
    public const UpdateChannel Default = UpdateChannel.Stable;

    /// <summary>"stable", "beta": the URL segment and the manifest's `channel`.</summary>
    public static string Id(this UpdateChannel c) => c == UpdateChannel.Beta ? "beta" : "stable";

    public static string Label(this UpdateChannel c) => c == UpdateChannel.Beta ? "Beta" : "Stable";

    /// <summary>A stored value, or the default for anything else.</summary>
    public static UpdateChannel Parse(string? s) =>
        string.Equals(s?.Trim(), "beta", StringComparison.OrdinalIgnoreCase) ? UpdateChannel.Beta : Default;
}

public sealed record ReleaseArtifact
{
    [JsonPropertyName("platform")] public string Platform { get; init; } = "";
    [JsonPropertyName("arch")] public string Arch { get; init; } = "";
    [JsonPropertyName("kind")] public string Kind { get; init; } = "";
    [JsonPropertyName("name")] public string Name { get; init; } = "";
    [JsonPropertyName("url")] public string Url { get; init; } = "";
    [JsonPropertyName("size")] public long Size { get; init; }
    [JsonPropertyName("sha256")] public string Sha256 { get; init; } = "";
    [JsonPropertyName("signature")] public string Signature { get; init; } = "";
}

public sealed record ReleaseManifest
{
    public const int SupportedSchema = 1;

    [JsonPropertyName("schema")] public int Schema { get; init; }
    [JsonPropertyName("app")] public string App { get; init; } = "";
    [JsonPropertyName("name")] public string Name { get; init; } = "";
    [JsonPropertyName("channel")] public string Channel { get; init; } = "";
    [JsonPropertyName("version")] public string Version { get; init; } = "";
    [JsonPropertyName("build")] public long Build { get; init; }
    [JsonPropertyName("published")] public string Published { get; init; } = "";
    [JsonPropertyName("notes")] public string? Notes { get; init; }
    [JsonPropertyName("notes_url")] public string? NotesUrl { get; init; }
    [JsonPropertyName("artifacts")] public IReadOnlyList<ReleaseArtifact> Artifacts { get; init; } = [];

    /// <summary>
    /// Steps 2 to 4 of the spec, on the bytes exactly as received: the
    /// signature (the .sig file's text) must verify with one of the keys
    /// before anything is parsed; then the schema, the app and the channel
    /// must be the ones asked for.
    /// </summary>
    /// <exception cref="UpdateException">Anything that fails, with a sentence for the user.</exception>
    public static ReleaseManifest Verify(byte[] bytes, string signature, IEnumerable<byte[]> keys, string app, string channel)
    {
        if (Signatures.Signature(signature) is not { } sig)
            throw new UpdateException(UpdateError.BadSignature, "The update information's signature is not a signature.");
        if (!Signatures.Verify(bytes, sig, keys))
            throw new UpdateException(UpdateError.BadSignature, "The update information is not signed by the Mumble Neo release key.");
        ReleaseManifest? m;
        try
        {
            // Only the schema first: a future schema may not parse as this one.
            using (var doc = JsonDocument.Parse(bytes))
            {
                if (!doc.RootElement.TryGetProperty("schema", out var schema) || schema.ValueKind != JsonValueKind.Number
                    || !schema.TryGetInt32(out var n) || n != SupportedSchema)
                    throw new UpdateException(UpdateError.UnsupportedSchema, "The update information is in a newer format than this version understands. Download the new version by hand.");
            }
            m = JsonSerializer.Deserialize<ReleaseManifest>(bytes);
        }
        catch (JsonException e)
        {
            throw new UpdateException(UpdateError.BadManifest, $"The update information cannot be read ({e.Message}).");
        }
        if (m is null) throw new UpdateException(UpdateError.BadManifest, "The update information is empty.");
        if (m.App != app || m.Channel != channel)
            throw new UpdateException(UpdateError.BadManifest, $"The update information is for {m.App}/{m.Channel}, not {app}/{channel}.");
        return m;
    }

    /// <summary>Step 5: a release is newer exactly when its build is greater than the installed one.</summary>
    public bool IsNewerThan(long installedBuild) => Build > installedBuild;

    /// <summary>
    /// The artifact for this app: the platform, then the exact arch before
    /// universal, then the first kind the installer takes (in its order of
    /// preference); a tie goes to the first in the array. Null when the
    /// release has nothing for us.
    /// </summary>
    public ReleaseArtifact? Pick(UpdateTarget target)
    {
        var mine = Artifacts.Where(a => a.Platform == target.Platform).ToList();
        foreach (var arch in new[] { target.Arch, "universal" })
        {
            foreach (var kind in target.Kinds)
            {
                if (mine.FirstOrDefault(a => a.Arch == arch && a.Kind == kind) is { } hit) return hit;
            }
        }
        return null;
    }
}

/// <summary>What this app can install: the manifest's platform, arch and kind names.</summary>
public sealed record UpdateTarget(string Platform, string Arch, IReadOnlyList<string> Kinds)
{
    /// <summary>The manifest's name for an architecture: arm64, x86_64 (or null for one it does not publish).</summary>
    public static string? ArchName(System.Runtime.InteropServices.Architecture a) => a switch
    {
        System.Runtime.InteropServices.Architecture.Arm64 => "arm64",
        System.Runtime.InteropServices.Architecture.X64 => "x86_64",
        _ => null,
    };

    /// <summary>
    /// This process's architecture: the build the user unpacked (an x64 build
    /// running emulated on an ARM64 PC stays x64).
    /// </summary>
    public static string ProcessArch =>
        ArchName(System.Runtime.InteropServices.RuntimeInformation.ProcessArchitecture) ?? "unknown";
}

public enum UpdateError
{
    Network,
    NotPublished,
    BadSignature,
    UnsupportedSchema,
    BadManifest,
    NoArtifact,
    BadDownload,
    BadPackage,
    CannotInstall,
}

/// <summary>A failed step, with a sentence the UI can show as is.</summary>
public sealed class UpdateException(UpdateError kind, string message, Exception? inner = null) : Exception(message, inner)
{
    public UpdateError Kind { get; } = kind;
}
