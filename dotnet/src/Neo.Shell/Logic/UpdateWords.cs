// What the updater's UI says (Windows: Neo.App/Updates.cs and the Connection
// pane; Linux: Neo.Linux.App/Updates.cs and its Connection page): the status
// line, the "update ready" banner, the last check. Pure: tested on any OS.

using Neo.Update;

namespace Neo.Shell;

public static class UpdateWords
{
    /// <summary>The Updates section's status line.</summary>
    public static string Status(UpdateStatus s, StagedUpdate? staged, bool restartPending) => s.Phase switch
    {
        UpdatePhase.Checking => "Checking for updates…",
        UpdatePhase.Downloading => $"Downloading {s.Version}… {(int)Math.Round(s.Progress * 100)}%",
        UpdatePhase.Applying => $"Restarting to install {s.Version}…",
        _ when staged is not null => restartPending
            ? $"{staged.Version} installs when you disconnect."
            : $"{staged.Version} is ready to install.",
        UpdatePhase.UpToDate => s.Message ?? $"Up to date{(s.Version is { Length: > 0 } v ? $" ({v} is the newest)" : "")}.",
        UpdatePhase.NotPublished => s.Message ?? "No releases on this channel yet.",
        UpdatePhase.CannotInstall => $"{s.Version} is available. {s.Message}",
        UpdatePhase.Failed => $"The last check failed: {s.Message}",
        _ => "Not checked yet.",
    };

    /// <summary>The banner's text for a ready update.</summary>
    public static string Ready(StagedUpdate staged, bool busy, string? server, bool restartPending)
    {
        if (restartPending) return $"Mumble Neo restarts to install {staged.Version} when you disconnect.";
        var s = $"Mumble Neo {staged.Version} is ready to install.";
        return busy ? $"{s} Restarting now disconnects you from {(string.IsNullOrEmpty(server) ? "the server" : server)}." : s;
    }

    /// <summary>"Today at 14:03", "Yesterday at 09:10", "8 Dec 2026 at 22:00", or "Never".</summary>
    public static string LastCheck(DateTimeOffset? when, DateTimeOffset now)
    {
        if (when is not { } w) return "Never";
        var local = w.ToLocalTime();
        var today = now.ToLocalTime().Date;
        var time = local.ToString("HH:mm", System.Globalization.CultureInfo.InvariantCulture);
        if (local.Date == today) return $"Today at {time}";
        if (local.Date == today.AddDays(-1)) return $"Yesterday at {time}";
        return $"{local.ToString("d MMM yyyy", System.Globalization.CultureInfo.InvariantCulture)} at {time}";
    }
}
