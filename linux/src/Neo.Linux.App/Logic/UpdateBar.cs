// The update bar's decisions (Updates.cs draws them): which buttons a ready
// update offers, what a finished check says, and the Settings section's
// footnote for each kind of install. Pure: tested on any OS.

using Neo.Platform.Linux.Updates;
using Neo.Update;

namespace Neo.Linux.App;

public static class UpdateBar
{
    public enum Kind { None, Ready, Notice }

    public enum Tone { Info, Success, Warning, Error }

    public enum Button { RestartNow, WhenIdle, Later, Cancel }

    /// <summary>What the bar says once a check is over (Nothing: leave it as it is).</summary>
    public enum Say { Nothing, UpToDate, NotPublished, Available, Failed }

    public static string Css(Tone t) => t switch
    {
        Tone.Success => "success",
        Tone.Warning => "warning",
        Tone.Error => "error",
        _ => "info",
    };

    /// <summary>
    /// A ready update: Restart now, then (during a session, unless it already
    /// waits for the disconnect) When I disconnect, then Later, or Cancel once
    /// the restart waits for the disconnect.
    /// </summary>
    public static IReadOnlyList<Button> ReadyButtons(bool busy, bool restartPending)
    {
        var list = new List<Button> { Button.RestartNow };
        if (busy && !restartPending) list.Add(Button.WhenIdle);
        list.Add(restartPending ? Button.Cancel : Button.Later);
        return list;
    }

    /// <summary>
    /// A check (by hand, or scheduled) is over. By hand, every outcome is
    /// said (a failure only when nothing is ready). Scheduled ones are quiet,
    /// except a newer build this copy cannot install (the Flatpak's new
    /// bundle, an AppImage in a folder it cannot write), said once per build.
    /// </summary>
    public static Say AfterCheck(UpdatePhase phase, bool manual, long build, long noticedBuild, bool staged)
    {
        if (phase == UpdatePhase.CannotInstall) return manual || build != noticedBuild ? Say.Available : Say.Nothing;
        if (!manual) return Say.Nothing;
        return phase switch
        {
            UpdatePhase.UpToDate => Say.UpToDate,
            UpdatePhase.NotPublished => Say.NotPublished,
            UpdatePhase.Failed when !staged => Say.Failed,
            _ => Say.Nothing,
        };
    }

    /// <summary>The Updates section's footnote: where updates come from and what they replace.</summary>
    public static string Footnote(LinuxInstallKind kind) => kind switch
    {
        LinuxInstallKind.AppImage =>
            "Updates come from dist.thenets.org, signed with the Mumble Neo release key, and replace this AppImage in place; your settings and identity are kept elsewhere and stay as they are.",
        LinuxInstallKind.Flatpak =>
            "This is the Flatpak, which cannot replace itself. Mumble Neo checks dist.thenets.org and says when a new version is out; it comes as a new bundle from the download page, installed over this one with flatpak install --user --bundle. Your settings and identity stay as they are.",
        _ => "Only the AppImage updates itself; download new versions from the download page.",
    };
}
