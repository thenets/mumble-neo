// The tray icon's state and menu as data (macos/Sources/NeoApp/
// StatusItemController.swift, desktop-tauri/src/tray.rs, desktop/src/tray.ts):
// not connected, connected, talking, muted, deafened; a tooltip naming the
// state and the server; and the status item's menu (the state, the mic mode,
// mute, deafen, show, disconnect, quit) plus the desktop app's "Keep running
// in the tray when closed". TrayIcon.cs draws it. Pure: tested on any OS.

using Neo.Core;

namespace Neo.Shell;

public enum TrayState { Offline, Idle, Talking, Muted, Deafened }

public enum TrayAction { None, ToggleMute, ToggleDeaf, Show, Disconnect, ToggleCloseToTray, Quit, CheckForUpdates }

public sealed record TrayItem(string Label, TrayAction Action, bool Enabled = true, bool Separator = false, bool? Checked = null)
{
    public static readonly TrayItem Line = new("", TrayAction.None, false, true);

    public static TrayItem Note(string label) => new(label, TrayAction.None, false);
}

public static class TrayModel
{
    /// <summary>tray.rs State: what the icon shows.</summary>
    public static TrayState Of(AppModel model)
    {
        if (!model.State.Synced || model.SelfUser is not { } me) return TrayState.Offline;
        if (me.SelfDeaf || me.Deaf) return TrayState.Deafened;
        if (me.SelfMute || me.Mute) return TrayState.Muted;
        if (model.SelfTalking) return TrayState.Talking;
        return TrayState.Idle;
    }

    public static string Words(TrayState s) => s switch
    {
        TrayState.Offline => "not connected",
        TrayState.Idle => "connected",
        TrayState.Talking => "talking",
        TrayState.Muted => "muted",
        _ => "deafened",
    };

    /// <summary>The icon file's name part (desktop/build/app-icons/tray-&lt;name&gt;.png).</summary>
    public static string IconName(TrayState s) => s.ToString().ToLowerInvariant();

    /// <summary>"Mumble Neo: muted (voice.example.com:8443)" (tray.rs tooltip).</summary>
    public static string Tooltip(TrayState s, string? server) =>
        string.IsNullOrEmpty(server) ? $"Mumble Neo: {Words(s)}" : $"Mumble Neo: {Words(s)} ({server})";

    public static string Tooltip(AppModel model) => Tooltip(Of(model), model.State.Synced ? model.Address : null);

    /// <summary>
    /// The status item's menu (StatusItemController.menuNeedsUpdate), with the
    /// close-to-tray choice before Quit, and "Check for Updates…" when this
    /// launch runs the updater (the Mac has it in the app menu).
    /// </summary>
    public static List<TrayItem> Menu(AppModel model, bool closeToTray, bool updates = false)
    {
        var s = model.Settings.Settings;
        var connected = model.State.Synced;
        var me = model.SelfUser;
        List<TrayItem> menu =
        [
            TrayItem.Note(Tooltip(model)),
            TrayItem.Note($"{MicModes.Label(s.MicMode)}: {MicModes.ShortHint(s.MicMode, s.PttKey, s.GlobalPttKey)}"),
            TrayItem.Line,
            new(me?.SelfMute == true ? "Unmute" : "Mute", TrayAction.ToggleMute, connected),
            new(me?.SelfDeaf == true ? "Undeafen" : "Deafen", TrayAction.ToggleDeaf, connected),
            TrayItem.Line,
            new("Show Mumble Neo", TrayAction.Show),
            new("Disconnect", TrayAction.Disconnect, connected),
            TrayItem.Line,
            new("Keep running in the tray when closed", TrayAction.ToggleCloseToTray, Checked: closeToTray),
            new("Quit Mumble Neo", TrayAction.Quit),
        ];
        if (updates) menu.Insert(menu.Count - 2, new TrayItem("Check for Updates…", TrayAction.CheckForUpdates));
        return menu;
    }

    /// <summary>Run a menu pick that only needs the model (the window's own picks are the caller's).</summary>
    public static bool Perform(TrayAction a, AppModel model)
    {
        switch (a)
        {
            case TrayAction.ToggleMute: model.ToggleSelfMute(); return true;
            case TrayAction.ToggleDeaf: model.ToggleSelfDeaf(); return true;
            case TrayAction.Disconnect: model.Disconnect(); return true;
            default: return false;
        }
    }
}

/// <summary>
/// The desktop app's own preferences, kept beside the settings (not in the
/// web schema, as desktop/src/store.ts keeps closeToTray): "mumble-neo:desktop"
/// is desktop.json.
/// </summary>
public sealed class DesktopPrefs(IBlobStorage storage)
{
    private const string Key = "mumble-neo:desktop";

    /// <summary>Closing the main window hides it to the tray and keeps the session (default on, as the desktop app).</summary>
    public bool CloseToTray
    {
        get
        {
            try
            {
                if (storage.Data(Key) is not { } data) return true;
                using var doc = System.Text.Json.JsonDocument.Parse(data);
                return !doc.RootElement.TryGetProperty("closeToTray", out var v) || v.ValueKind != System.Text.Json.JsonValueKind.False;
            }
            catch (Exception e) when (e is System.Text.Json.JsonException or IOException)
            {
                return true;
            }
        }
        set
        {
            try
            {
                storage.Set(Key, System.Text.Encoding.UTF8.GetBytes($"{{\"version\":1,\"closeToTray\":{(value ? "true" : "false")}}}"));
            }
            catch (IOException)
            {
                // Not kept: it applies for this launch through the menu's state only.
            }
        }
    }
}
