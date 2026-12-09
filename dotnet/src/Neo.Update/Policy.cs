// The decisions around an update, as pure values (the Mac's
// NeoKit/Updates/Updates.swift): where the feed is, which build is running,
// whether this launch runs the updater at all, when a scheduled check is due
// and when an update may take the user's attention.
//
// The switches, read from the environment like LaunchOptions:
//
//   NEO_UPDATER=0              never
//   NEO_UPDATER=1              always (a debug build, test mode, a fake run)
//   otherwise                  off in test mode (NEO_TEST_JOIN), on FakeEngine
//                              (NEO_FAKE), in debug builds and when the app
//                              cannot replace itself (not an unpacked release
//                              directory); on in a release build
//   NEO_UPDATE_FEED=<url>      the channel directories' base instead of
//                              https://dist.thenets.org/mumble-neo (a local
//                              site, for an end-to-end test): <url>/<channel>/
//                              manifest.json. A URL ending in manifest.json is
//                              taken as is. It does not turn the updater on.
//   NEO_UPDATE_PUBKEY=<base64> trust this ed25519 key instead of the site's
//                              (a throwaway `dist keygen` key, for that test).
//                              Whoever can set the app's environment can
//                              already replace its files, so this gives
//                              nobody anything new; the app logs it.

using System.Reflection;

namespace Neo.Update;

/// <summary>The running app's version and build number (what the manifest's build is compared with).</summary>
public sealed record AppBuild(string Version, long Build)
{
    /// <summary>
    /// The build stamped at compile time (dotnet/Directory.Build.props:
    /// -p:NeoBuild or NEO_BUILD; 0 for a development build) and the
    /// assembly's informational version (publish.ps1's -Version), without a
    /// "+commit" suffix.
    /// </summary>
    public static AppBuild Current { get; } = Of(typeof(AppBuild).Assembly);

    public static AppBuild Of(Assembly a)
    {
        var build = a.GetCustomAttributes<AssemblyMetadataAttribute>().FirstOrDefault(m => m.Key == "NeoBuild")?.Value;
        var info = a.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion;
        var version = info is { Length: > 0 } ? info.Split('+')[0] : a.GetName().Version?.ToString(3) ?? "dev";
        return new AppBuild(version, long.TryParse(build, out var b) && b > 0 ? b : 0);
    }

    /// <summary>"0.1.0 (848)", or "0.1.0 (development build)".</summary>
    public string Display => Build > 0 ? $"{Version} ({Build})" : $"{Version} (development build)";
}

public static class UpdateFeed
{
    public const string App = "mumble-neo";
    public const string Base = "https://dist.thenets.org/mumble-neo";

    /// <summary>The download page, for an app that cannot update itself.</summary>
    public const string DownloadPage = "https://dist.thenets.org/mumble-neo/";

    /// <summary>The channel's manifest; its signature is the same URL plus ".sig".</summary>
    public static Uri ManifestUrl(UpdateChannel channel, string? overrideBase = null)
    {
        if (Override(overrideBase) is { } o)
        {
            var s = o.AbsoluteUri;
            if (s.EndsWith("/manifest.json", StringComparison.Ordinal)) return o;
            return new Uri($"{s.TrimEnd('/')}/{channel.Id()}/manifest.json");
        }
        return new Uri($"{Base}/{channel.Id()}/manifest.json");
    }

    public static Uri SignatureUrl(Uri manifest) => new(manifest.AbsoluteUri + ".sig");

    /// <summary>An http(s) URL with a host, or null (anything else is ignored).</summary>
    public static Uri? Override(string? raw)
    {
        if (raw?.Trim() is not { Length: > 0 } t || !Uri.TryCreate(t, UriKind.Absolute, out var u)) return null;
        if (u.Scheme != Uri.UriSchemeHttps && u.Scheme != Uri.UriSchemeHttp) return null;
        return u.Host.Length > 0 ? u : null;
    }

    /// <summary>
    /// The keys a manifest and a file may be signed with: the site's, or only
    /// the override (NEO_UPDATE_PUBKEY) when it is a valid key.
    /// </summary>
    public static IReadOnlyList<byte[]> Keys(string? overrideKey) =>
        Signatures.PublicKey(overrideKey) is { } k ? [k] : [Signatures.PublicKey(Signatures.SitePublicKey)!];

    /// <summary>A channel with nothing published yet answers 404 (or 410).</summary>
    public static bool IsUnpublished(int httpStatus) => httpStatus is 404 or 410;
}

/// <summary>Whether this launch runs the updater, and why not.</summary>
public sealed record UpdaterSwitch(bool On, UpdaterSwitch.Reason Why)
{
    public enum Reason { None, Disabled, TestMode, Fake, DebugBuild, NotInstallable }

    public sealed record Inputs(string? Flag, bool TestMode, bool Fake, bool DebugBuild, bool Installable);

    public static UpdaterSwitch Decide(Inputs i)
    {
        switch (i.Flag?.Trim().ToLowerInvariant())
        {
            case "0" or "false" or "no" or "off": return new(false, Reason.Disabled);
            case "1" or "true" or "yes" or "on": return new(true, Reason.None);
        }
        if (i.TestMode) return new(false, Reason.TestMode);
        if (i.Fake) return new(false, Reason.Fake);
        if (i.DebugBuild) return new(false, Reason.DebugBuild);
        if (!i.Installable) return new(false, Reason.NotInstallable);
        return new(true, Reason.None);
    }

    /// <summary>For Settings: why there is no "Check for updates".</summary>
    public string? Explanation => Why switch
    {
        Reason.None => null,
        Reason.Disabled => "Updates are turned off for this launch (NEO_UPDATER=0).",
        Reason.TestMode => "Updates are off in test mode.",
        Reason.Fake => "Updates are off while running on the fake engine.",
        Reason.DebugBuild => "Updates are off in development builds (NEO_UPDATER=1 turns them on).",
        Reason.NotInstallable => "This copy of Mumble Neo cannot update itself.",
        _ => null,
    };
}

/// <summary>
/// When an update may take the user's attention: the spirit of the web
/// client's web/src/update/decide.ts (never cut a live call). A relaunch
/// cannot resume a session, so any session that is not idle (joining,
/// connected, reconnecting) counts as busy.
/// </summary>
public static class UpdatePolicy
{
    /// <summary>The automatic check runs once a day.</summary>
    public static readonly TimeSpan Interval = TimeSpan.FromDays(1);

    /// <summary>The first automatic check of a launch waits this long (the app settles first).</summary>
    public static readonly TimeSpan FirstCheckDelay = TimeSpan.FromSeconds(30);

    /// <summary>A scheduled check is due when automatic checks are on and the last one is a day old (or the clock went back).</summary>
    public static bool Due(bool automatic, DateTimeOffset? lastCheck, DateTimeOffset now) =>
        automatic && (lastCheck is not { } last || now - last >= Interval || last > now + TimeSpan.FromHours(1));

    /// <summary>A ready update found by a scheduled check is shown now, or held until the session ends.</summary>
    public static bool ShowNow(bool manual, bool busy) => manual || !busy;

    public enum Restart { Now, Confirm }

    /// <summary>"Restart now": go ahead, or ask first (restarting disconnects).</summary>
    public static Restart RestartChoice(bool busy) => busy ? Restart.Confirm : Restart.Now;
}
