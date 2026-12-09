// The updater as the app runs it, with no UI: checks (by hand, or daily by
// itself), the download and its checks, staging through the platform's
// installer, the "ready" prompt held while a session is live, and the
// restart. Each shell draws Status and answers Prompt; the platform part is
// IUpdateInstaller.
//
// Windows (windows/src/Neo.Platform/Updates): ZipDirectoryInstaller below
// unpacks the zip beside the app; the apply step is a helper script that
// waits for the app to quit, swaps the directories with a rollback, and
// relaunches.
//
// What the Linux app (linux/) will need to add to reuse this, nothing of
// which exists yet:
//   - AppImage: an IUpdateInstaller with Target ("linux", arm64|x86_64,
//     ["appimage"]), whose StageAsync copies the verified file next to
//     $APPIMAGE (same directory, so the rename is atomic), chmod +x, and whose
//     Apply renames it over $APPIMAGE (allowed while it runs: the running
//     image keeps its inode) and execs the new one. CannotInstallReason: no
//     $APPIMAGE (not run as an AppImage) or its directory is not writable.
//     AppImageUpdate and the site's .zsync are an alternative for the bytes,
//     but the manifest check here is what proves them.
//   - Flatpak: cannot replace itself from inside the sandbox. Either
//     CannotInstallReason says "update with your software centre / flatpak
//     update" and the UI shows the download page, or a host-side
//     `flatpak-spawn --host flatpak install --bundle` (needs
//     --talk-name=org.freedesktop.Flatpak, which defeats the sandbox).
//   - The GTK UI: the same pieces as Windows' (Settings > Connection >
//     Updates, the ready banner, the tray item), over this class.

namespace Neo.Update;

/// <summary>An update unpacked and ready to apply.</summary>
public sealed record StagedUpdate(string Version, long Build, string Path, string? Notes);

/// <summary>The platform's part: what it can install, where, and how.</summary>
public interface IUpdateInstaller
{
    /// <summary>The platform, arch and kinds this app takes from a manifest.</summary>
    UpdateTarget Target { get; }

    /// <summary>Null when it can install, else a sentence why not (checked before any download).</summary>
    string? CannotInstallReason();

    /// <summary>Where downloads go (a temporary folder of the app's own).</summary>
    string DownloadDirectory { get; }

    /// <summary>Unpack or place a verified file so that Apply is quick.</summary>
    StagedUpdate Stage(VerifiedFile file);

    /// <summary>Remove a staged update that will not be applied.</summary>
    void Discard(StagedUpdate staged);

    /// <summary>
    /// Hand over to whatever replaces the app and relaunches it; the app quits
    /// right after this returns. Throws UpdateException when it cannot start.
    /// </summary>
    void Apply(StagedUpdate staged);
}

/// <summary>The installer of an app that is an unpacked zip (Windows), minus the platform's apply step.</summary>
public abstract class ZipDirectoryInstaller(AppDirectory app, string exeName, UpdateTarget target, string downloads) : IUpdateInstaller
{
    public AppDirectory App { get; } = app;
    public string ExeName { get; } = exeName;
    public UpdateTarget Target { get; } = target;
    public string DownloadDirectory { get; } = downloads;

    public virtual string? CannotInstallReason() =>
        File.Exists(Path.Combine(App.Path, ExeName)) ? App.Unwritable() : $"{ExeName} is not in {App.Path}.";

    public StagedUpdate Stage(VerifiedFile file)
    {
        var staging = App.Staging(file.Manifest.Build);
        ZipStaging.Extract(file.Path, staging, ExeName);
        return new StagedUpdate(file.Manifest.Version, file.Manifest.Build, staging, file.Manifest.Notes);
    }

    public void Discard(StagedUpdate staged) => AppDirectory.DeleteMarked(staged.Path);

    public abstract void Apply(StagedUpdate staged);
}

public enum UpdatePhase
{
    /// <summary>No check yet this launch.</summary>
    Idle,
    Checking,
    /// <summary>The newest release on the channel is not newer than this build.</summary>
    UpToDate,
    /// <summary>The channel has nothing on it yet (404).</summary>
    NotPublished,
    Downloading,
    /// <summary>Downloaded, verified and staged: a restart applies it.</summary>
    Ready,
    /// <summary>Handed to the installer; the app is quitting.</summary>
    Applying,
    /// <summary>A newer release exists but this copy cannot install it (Message says why).</summary>
    CannotInstall,
    Failed,
}

public sealed record UpdateStatus(UpdatePhase Phase, string? Version = null, long Build = 0, double Progress = 0, string? Message = null)
{
    public static readonly UpdateStatus Initial = new(UpdatePhase.Idle);
}

/// <summary>What "Restart now" did.</summary>
public enum RestartResult { Applying, NeedsConfirmation, NothingReady, Failed }

public sealed class Updater
{
    private readonly UpdateClient _client;
    private readonly IUpdateInstaller _installer;
    private readonly UpdatePrefs _prefs;
    private readonly Func<bool> _busy;
    private readonly Action _quit;
    private readonly Func<DateTimeOffset> _now;
    private readonly string? _feedOverride;
    private readonly Action<string> _log;
    private Task? _running;
    private StagedUpdate? _staged;
    private bool _held;
    private bool _restartWhenIdle;

    public Updater(UpdaterSwitch @switch, AppBuild build, UpdateClient client, IUpdateInstaller installer, UpdatePrefs prefs,
        Func<bool> busy, Action quit, string? feedOverride = null, Action<string>? log = null, Func<DateTimeOffset>? now = null)
    {
        Switch = @switch;
        Build = build;
        _client = client;
        _installer = installer;
        _prefs = prefs;
        _busy = busy;
        _quit = quit;
        _feedOverride = feedOverride;
        _log = log ?? (_ => { });
        _now = now ?? (() => DateTimeOffset.UtcNow);
    }

    public UpdaterSwitch Switch { get; }
    public AppBuild Build { get; }
    public UpdateStatus Status { get; private set; } = UpdateStatus.Initial;

    /// <summary>The staged update, once Ready.</summary>
    public StagedUpdate? Staged => _staged;

    /// <summary>Status or a preference changed.</summary>
    public event Action? Changed;

    /// <summary>Show the "update ready" prompt now (Restart now / Later; with a session, also "when I disconnect").</summary>
    public event Action<StagedUpdate>? Prompt;

    /// <summary>A ready update is waiting for the session to end before it is shown.</summary>
    public bool Held => _held;

    /// <summary>"When I disconnect" was chosen: the restart runs when the session ends.</summary>
    public bool RestartPending => _restartWhenIdle;

    public UpdateChannel Channel
    {
        get => _prefs.Channel;
        set
        {
            if (value == _prefs.Channel) return;
            _prefs.Channel = value;
            _log($"channel {value.Id()}: {ManifestUrl}");
            // What was found or staged belongs to the other channel's answer.
            if (_staged is { } s) _installer.Discard(s);
            _staged = null;
            _held = false;
            _restartWhenIdle = false;
            if (_running is null) Status = UpdateStatus.Initial;
            Changed?.Invoke();
        }
    }

    public bool AutomaticChecks
    {
        get => _prefs.Automatic;
        set
        {
            _prefs.Automatic = value;
            Changed?.Invoke();
        }
    }

    public DateTimeOffset? LastCheck => _prefs.LastCheck;

    public Uri ManifestUrl => UpdateFeed.ManifestUrl(_prefs.Channel, _feedOverride);

    /// <summary>A check or download is under way (true from the first Changed of a check to its last).</summary>
    public bool Busy => _inRun;

    private bool _inRun;

    /// <summary>A scheduled check, when one is due (the shell calls this on a timer).</summary>
    public Task TickAsync()
    {
        if (!Switch.On || _running is not null || _staged is not null || Status.Phase == UpdatePhase.Applying) return Task.CompletedTask;
        return UpdatePolicy.Due(_prefs.Automatic, _prefs.LastCheck, _now()) ? CheckAsync(manual: false) : Task.CompletedTask;
    }

    /// <summary>
    /// Check the channel; when there is a newer build, download, verify and
    /// stage it, then prompt (a manual check, or no live session) or hold the
    /// prompt until the session ends. A check already running is joined.
    /// </summary>
    public Task CheckAsync(bool manual)
    {
        if (!Switch.On) return Task.CompletedTask;
        if (_running is { } r)
        {
            if (manual && Status.Phase is UpdatePhase.Downloading or UpdatePhase.Checking) _pendingManual = true;
            return r;
        }
        if (Status.Phase == UpdatePhase.Applying) return Task.CompletedTask;
        if (_staged is { } s)
        {
            // Already staged: a manual check shows it again; a newer one may exist, so look anyway.
            if (manual) ShowOrHold(s, manual: true);
        }
        _pendingManual = manual;
        var run = Run();
        // Run's finally clears _running; when it finished before returning here, keep it cleared.
        _running = run.IsCompleted ? null : run;
        return run;
    }

    private bool _pendingManual;

    private async Task Run()
    {
        var channel = _prefs.Channel;
        var url = ManifestUrl;
        _inRun = true;
        try
        {
            Set(new UpdateStatus(UpdatePhase.Checking));
            var found = await _client.CheckAsync(url, UpdateFeed.App, channel.Id());
            _prefs.LastCheck = _now();
            if (channel != _prefs.Channel) return; // switched meanwhile: the other channel's turn
            if (found is CheckResult.NotPublished np)
            {
                _log($"nothing published at {np.Url} (HTTP {np.Status})");
                Set(new UpdateStatus(UpdatePhase.NotPublished, Message: _feedOverride is not null
                    ? $"No releases at {np.Url}."
                    : $"No releases on the {channel.Label()} channel yet."
                      + (channel == UpdateChannel.Stable ? " Beta gets new versions first." : "")));
                return;
            }
            var m = ((CheckResult.Found)found).Manifest;
            if (!m.IsNewerThan(Build.Build))
            {
                _log($"up to date: {Build.Display}; {channel.Id()} has {m.Version} ({m.Build})");
                Set(new UpdateStatus(UpdatePhase.UpToDate, m.Version, m.Build));
                return;
            }
            if (_staged is { } s && s.Build == m.Build)
            {
                Set(new UpdateStatus(UpdatePhase.Ready, s.Version, s.Build));
                return;
            }
            if (m.Pick(_installer.Target) is not { } artifact)
            {
                Set(new UpdateStatus(UpdatePhase.UpToDate, m.Version, m.Build,
                    Message: $"{m.Version} has no download for {_installer.Target.Platform} {_installer.Target.Arch}."));
                return;
            }
            if (_installer.CannotInstallReason() is { } why)
            {
                _log($"{m.Version} ({m.Build}) available, cannot install: {why}");
                Set(new UpdateStatus(UpdatePhase.CannotInstall, m.Version, m.Build, Message: why));
                if (_pendingManual) _log("manual check: the shell offers the download page");
                return;
            }
            _log($"{m.Version} ({m.Build}) available; downloading {artifact.Url}");
            Set(new UpdateStatus(UpdatePhase.Downloading, m.Version, m.Build));
            var progress = new Progress<double>(p =>
            {
                if (Status.Phase == UpdatePhase.Downloading && p - Status.Progress >= 0.01) Set(Status with { Progress = p });
            });
            var file = await _client.DownloadAsync(m, artifact, _installer.DownloadDirectory, progress);
            _log($"verified {file.Path} (size, sha256, signature)");
            StagedUpdate staged;
            try
            {
                staged = await Task.Run(() => _installer.Stage(file));
            }
            finally
            {
                // Staged or refused, the download is not needed any more.
                UpdateClient.TryDelete(file.Path);
            }
            if (channel != _prefs.Channel)
            {
                _installer.Discard(staged);
                return;
            }
            if (_staged is { } old && old.Path != staged.Path) _installer.Discard(old);
            _staged = staged;
            _log($"staged {staged.Version} ({staged.Build}) in {staged.Path}");
            Set(new UpdateStatus(UpdatePhase.Ready, staged.Version, staged.Build));
            ShowOrHold(staged, _pendingManual);
        }
        catch (UpdateException e)
        {
            _log($"check failed ({e.Kind}): {e.Message}");
            Set(new UpdateStatus(UpdatePhase.Failed, Message: e.Message));
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            _log($"check failed: {e}");
            Set(new UpdateStatus(UpdatePhase.Failed, Message: e.Message));
        }
        finally
        {
            _running = null;
            _inRun = false;
            _pendingManual = false;
            Changed?.Invoke();
        }
    }

    private void ShowOrHold(StagedUpdate s, bool manual)
    {
        if (UpdatePolicy.ShowNow(manual, _busy()))
        {
            _held = false;
            Prompt?.Invoke(s);
        }
        else
        {
            _held = true;
            _log($"update {s.Version} held until the session ends");
        }
    }

    /// <summary>The session's state changed: show a held prompt, or run a restart that waited, once it is idle.</summary>
    public void SessionChanged()
    {
        if (_busy() || _staged is not { } s) return;
        if (_restartWhenIdle)
        {
            _restartWhenIdle = false;
            _log("session ended: restarting for the update");
            RestartNow(confirmed: true);
        }
        else if (_held)
        {
            _held = false;
            _log("session ended: showing the update");
            Prompt?.Invoke(s);
        }
    }

    /// <summary>
    /// "Restart now": apply the staged update and quit. With a live session it
    /// asks first (NeedsConfirmation) unless confirmed.
    /// </summary>
    public RestartResult RestartNow(bool confirmed = false)
    {
        if (_staged is not { } s) return RestartResult.NothingReady;
        if (!confirmed && UpdatePolicy.RestartChoice(_busy()) == UpdatePolicy.Restart.Confirm) return RestartResult.NeedsConfirmation;
        try
        {
            Set(new UpdateStatus(UpdatePhase.Applying, s.Version, s.Build));
            _log($"applying {s.Version} ({s.Build}) from {s.Path}");
            _installer.Apply(s);
        }
        catch (Exception e) when (e is UpdateException or IOException or UnauthorizedAccessException or InvalidOperationException
                                       or System.ComponentModel.Win32Exception)
        {
            _log($"cannot apply: {e.Message}");
            Set(new UpdateStatus(UpdatePhase.Failed, s.Version, s.Build, Message: e.Message));
            return RestartResult.Failed;
        }
        _quit();
        return RestartResult.Applying;
    }

    /// <summary>"When I disconnect": restart once the session ends (now, if it already has).</summary>
    public void RestartWhenIdle()
    {
        if (_staged is null) return;
        _restartWhenIdle = true;
        _held = false;
        _log("restart waits for the session to end");
        Changed?.Invoke();
        SessionChanged();
    }

    /// <summary>"Later": nothing until the next launch's check, or the menu item.</summary>
    public void Later()
    {
        _held = false;
        _restartWhenIdle = false;
        Changed?.Invoke();
    }

    private void Set(UpdateStatus s)
    {
        Status = s;
        Changed?.Invoke();
    }
}
