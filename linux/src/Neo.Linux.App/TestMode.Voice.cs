// Test mode's voice-control words (lane 3.2), the Linux part (the Windows
// TestMode.Voice.cs). The Mac's words (ptt, mode, loopback) and the key
// router's, devices' and audio engine's (key, globalkey, keys, hotkeys,
// devices, device, processing, audio-report, theme) are Neo.Shell's
// TestModeCore.Voice.cs.
//
//   sendkey down|up|tap <code>...
//                           key events into the main window's key handling
//                           (WindowKeys.Inject: GTK 4 cannot synthesise input, and
//                           Wayland lets no client inject it), the path a real key
//                           takes from the window's controller on: neotest sendkey
//                           codes= down= sent=0|1 window=1. Global keys (the
//                           GlobalShortcuts portal) are not reached this way.
//   tray                    neotest tray state=<offline|idle|talking|muted|deafened> tooltip= created=0|1
//                           (created=0 until the StatusNotifierItem tray lands)
//   tray-menu, tray-pick    the tray's menu (an error without a tray)
//   window close|show|hide  close the main window as its X button does, show it,
//                           hide it: neotest window visible=0|1
//   open-settings <pane> [end], close-settings   the Settings dialog (screenshots)
//   dock-menu input|output|off   open the voice dock's microphone or output menu

using Neo.Core;

namespace Neo.Linux.App;

public sealed partial class TestMode
{
    partial void RegisterVoiceControls()
    {
        Command("sendkey", SendKeyCommand);
        Command("tray", _ => SayTray());
        Command("tray-menu", _ => Error("no tray icon"));
        Command("tray-pick", _ => Error("no tray icon"));
        Command("window", WindowCommand);
        Command("open-settings", arg =>
        {
            var a = arg.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            var name = a.Length > 0 ? a[0] : "";
            var pane = SettingsPanes.All.Cast<SettingsPane?>().FirstOrDefault(p =>
                p!.Value.ToString().Equals(name, StringComparison.OrdinalIgnoreCase) || p.Value.Title().Equals(name, StringComparison.OrdinalIgnoreCase));
            if (pane is null)
            {
                Error($"no settings pane {arg}");
                return;
            }
            _host.OpenSettings(pane);
            if (a.Length > 1 && a[1] == "end") AppServices.After(800, () => _host.Settings?.ScrollToEnd());
            Say("settings", ("pane", pane.Value.ToString()));
        });
        Command("close-settings", _ => _host.CloseSettings());
        Command("dock-menu", arg =>
        {
            if (VoiceDock.Current is not { } dock)
            {
                Error("no voice dock (not connected)");
                return;
            }
            if (arg == "off")
            {
                dock.CloseMenus();
                Say("dock-menu", ("open", arg));
                return;
            }
            _host.ShowWindow();
            dock.OpenMenu(arg != "output");
            AppServices.After(500, () => Say("dock-menu", ("open", arg), ("shown", dock.MenuOpen ? "1" : "0")));
        });
    }

    private void SendKeyCommand(string arg)
    {
        var a = arg.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (a.Length < 2 || a[0] is not ("down" or "up" or "tap"))
        {
            Error("usage: sendkey down|up|tap <code>...");
            return;
        }
        if (Main is not { } main)
        {
            Error("sendkey: no window");
            return;
        }
        var codes = a[1..];
        var ok = true;
        if (a[0] is "down" or "tap") foreach (var c in codes) ok &= main.Keys.Inject(c, true);
        if (a[0] is "up" or "tap") foreach (var c in Enumerable.Reverse(codes)) ok &= main.Keys.Inject(c, false);
        Say("sendkey", ("codes", string.Join(",", codes)), ("down", a[0]), ("sent", ok ? "1" : "0"), ("window", "1"));
    }

    private void SayTray()
    {
        var st = TrayModel.Of(_model);
        Say("tray", ("state", TrayModel.IconName(st)), ("tooltip", TrayModel.Tooltip(_model)), ("created", "0"));
    }

    private void WindowCommand(string arg)
    {
        switch (arg)
        {
            case "close": Main?.Window.Close(); break;
            case "show": _host.ShowWindow(); break;
            case "hide": _host.HideWindow(); break;
            default:
                Error("usage: window close|show|hide");
                return;
        }
        AppServices.After(300, () => Say("window", ("visible", _host.WindowVisible ? "1" : "0")));
    }
}
