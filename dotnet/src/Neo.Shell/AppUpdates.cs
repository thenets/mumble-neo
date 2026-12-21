// The updater wired to the app (Neo.Update has no Neo.Core): its switch from
// the launch options, its preferences beside the settings, "busy" from the
// session, the feed and key overrides from the environment, and the outcome
// of an update the platform helper just applied. Each shell adds its
// installer (Windows: Neo.Platform's WindowsUpdateInstaller; Linux:
// Neo.Platform.Linux's AppImageUpdateInstaller or FlatpakUpdateInstaller) and draws
// Updater.Status and Updater.Prompt.

using Neo.Core;
using Neo.Update;

namespace Neo.Shell;

public static class AppUpdates
{
    /// <summary>The key of the preferences document (updates.json beside the settings).</summary>
    public const string StorageKey = "mumble-neo:updates";

    /// <summary>Whether this launch runs the updater (NEO_UPDATER, test mode, the fake engine, a debug build, the installer).</summary>
    public static UpdaterSwitch Decide(LaunchOptions o, bool debugBuild, bool installable) =>
        UpdaterSwitch.Decide(new UpdaterSwitch.Inputs(
            LaunchOptions.Value("NEO_UPDATER"), o.Test is not null, o.Fake is not null, debugBuild, installable));

    /// <summary>A session the user would lose by restarting (anything but idle).</summary>
    public static bool Busy(AppModel model) => model.State.Status.Phase != ConnectionPhase.Idle;

    public static Updater Make(AppServices app, UpdaterSwitch sw, IUpdateInstaller installer, Action quit)
    {
        var o = app.Launch;
        var build = AppBuild.Current;
#if DEBUG
        var keyOverride = LaunchOptions.Value("NEO_UPDATE_PUBKEY");
        var feedOverride = LaunchOptions.Value("NEO_UPDATE_FEED");
        if (keyOverride is not null)
        {
            Log.Info(Signatures.PublicKey(keyOverride) is null
                ? "updater: NEO_UPDATE_PUBKEY is not a 32-byte base64 key; ignored"
                : "updater: trusting NEO_UPDATE_PUBKEY instead of the site's key (a test)");
        }
        var persistBuilds = keyOverride is null && feedOverride is null;
#else
        const string? keyOverride = null;
        const string? feedOverride = null;
        const bool persistBuilds = true;
#endif
        IUpdatePrefsStore store = o.Ephemeral ? new MemoryUpdatePrefsStore() : new BlobPrefsStore(app.Storage);
        var client = new UpdateClient(UpdateClient.MakeHttp(build), UpdateFeed.Keys(keyOverride));
        var model = app.Model;
        var prefs = new UpdatePrefs(store, persistBuilds);
        var updater = new Updater(sw, build, client, installer, prefs,
            () => Busy(model), quit, feedOverride, line => Log.Info($"updater: {line}"));
        model.PropertyChanged += (_, e) =>
        {
            if (e.PropertyName == nameof(AppModel.State)) updater.SessionChanged();
        };
        return updater;
    }

    /// <summary>The outcome of an update applied before this launch (NEO_UPDATE_RESULT), once; the variable is cleared so a child does not see it.</summary>
    public static UpdateOutcome? TakeOutcome()
    {
        var path = LaunchOptions.Value(UpdateOutcome.Variable);
        if (path is null) return null;
        Environment.SetEnvironmentVariable(UpdateOutcome.Variable, null);
        var outcome = UpdateOutcome.Take(path);
        if (outcome is not null) Log.Info($"updater: outcome of the last update: {(outcome.Ok ? "ok" : $"failed at {outcome.Step}: {outcome.Message}")}");
        return outcome;
    }

    /// <summary>
    /// The app is up (its window shown): tell the update helper that started
    /// it (NEO_UPDATE_READY_FILE), which otherwise puts the previous version
    /// back. NEO_UPDATE_TEST_CRASH=1 (set by the helper only for its rollback
    /// test) exits here instead, as a build that cannot start would.
    /// </summary>
    public static void SignalReady()
    {
        var path = LaunchOptions.Value("NEO_UPDATE_READY_FILE");
        if (path is null) return;
        Environment.SetEnvironmentVariable("NEO_UPDATE_READY_FILE", null);
        if (LaunchOptions.Value("NEO_UPDATE_TEST_CRASH") == "1")
        {
            Log.Info("updater: NEO_UPDATE_TEST_CRASH: exiting before saying ready");
            Environment.Exit(3);
        }
        try
        {
            File.WriteAllText(path, $"{Environment.ProcessId}\n");
            Log.Info($"updater: ready ({AppBuild.Current.Display})");
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            Log.Error("updater: cannot write the ready file", e);
        }
    }

    private sealed class BlobPrefsStore(IBlobStorage storage) : IUpdatePrefsStore
    {
        public byte[]? Load() => storage.Data(StorageKey);
        public void Save(byte[] data) => storage.Set(StorageKey, data);
    }
}
