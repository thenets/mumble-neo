// Test mode's voice-control words (lane 3.2), the Windows part: what the
// Windows suite and its screenshots need of real key events, the tray, the
// window, Settings and the voice dock. The Mac's words (ptt, mode, loopback)
// and the key router's, devices' and audio engine's (key, globalkey, keys,
// hotkeys, devices, device, processing, audio-report, theme) are Neo.Shell's
// TestModeCore.Voice.cs.
//
//   sendkey down|up|tap <code>...
//                           real key events through SendInput, which the
//                           WH_KEYBOARD_LL hook sees (and the window, when in
//                           front): neotest sendkey codes= down= sent=0|1; the
//                           outcome shows as neotest keys ...
//   tray                    neotest tray state=<offline|idle|talking|muted|deafened> tooltip= created=0|1
//                           (also said whenever the state changes)
//   tray-menu [x y]         open the tray's menu at a screen point (default: the
//                           bottom right corner): neotest tray-menu items=<labels>
//   tray-pick <action>      run a tray menu item (mute, deafen, show, disconnect, keep, quit)
//   window close|show|hide  close the main window as its X button does (to the tray
//                           when "Keep running in the tray" is on), show it, hide it:
//                           neotest window visible=0|1
//   open-settings <pane>, close-settings   the Settings window (screenshots)
//   dock-menu input|output|off   open the voice dock's microphone or output menu

using System.Runtime.InteropServices;
using Neo.Core;

namespace Neo.App;

public sealed partial class TestMode
{
    /// <summary>The application (the App property is the services).</summary>
    private static global::Neo.App.App Host =>global::Neo.App.App.Current;

    /// <summary>The WH_KEYBOARD_LL hook is up (neotest hotkeys hook=).</summary>
    protected override bool GlobalKeysInstalled => Host.GlobalKeys is not null;

    partial void RegisterVoiceControls()
    {
        Command("sendkey", SendKeyCommand);
        Command("tray", _ => SayTray());
        Command("tray-menu", TrayMenu);
        Command("tray-pick", TrayPick);
        Command("window", WindowCommand);
        Command("open-settings", arg =>
        {
            // "open-settings Diagnostics end": scrolled to the end.
            var a = arg.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            var name = a.Length > 0 ? a[0] : "";
            var pane = SettingsPanes.All.Cast<SettingsPane?>().FirstOrDefault(p =>
                p!.Value.ToString().Equals(name, StringComparison.OrdinalIgnoreCase) || p.Value.Title().Equals(name, StringComparison.OrdinalIgnoreCase));
            if (pane is null)
            {
                Error($"no settings pane {arg}");
                return;
            }
            Host.OpenSettings(pane);
            if (a.Length > 1 && a[1] == "end") AppServices.After(800, () => Host.Settings?.ScrollToEnd());
            Say("settings", ("pane", pane.Value.ToString()));
        });
        Command("close-settings", _ => Host.CloseSettings());
        Command("dock-menu", arg =>
        {
            if (VoiceDock.Current is not { } dock)
            {
                Error("no voice dock (not connected)");
                return;
            }
            if (arg == "off") dock.CloseMenus();
            else
            {
                // A flyout light-dismisses in an inactive window: bring it to the front first.
                Host.ShowWindow();
                AppServices.After(400, () =>
                {
                    dock.OpenMenu(arg != "output");
                    AppServices.After(500, () => Say("dock-menu", ("open", arg), ("shown", dock.MenuOpen ? "1" : "0")));
                });
                return;
            }
            Say("dock-menu", ("open", arg));
        });

        if (Host.Tray is { } tray) tray.StateChanged += _ => SayTray();
    }

    private void SendKeyCommand(string arg)
    {
        var a = arg.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (a.Length < 2 || a[0] is not ("down" or "up" or "tap"))
        {
            Error("usage: sendkey down|up|tap <code>...");
            return;
        }
        var codes = a[1..];
        var keys = new List<(int Vk, bool Extended)>();
        foreach (var c in codes)
        {
            if (KeyCodes.Key(c) is not { } vk)
            {
                Error($"no virtual key for {c}");
                return;
            }
            // The extended flag tells NumpadEnter from Enter, the arrows from the numpad's.
            keys.Add((vk, KeyCodes.Code(vk, true) == c && KeyCodes.Code(vk, false) != c));
        }
        var ok = true;
        if (a[0] is "down" or "tap") foreach (var (vk, ext) in keys) ok &= Neo.Platform.Input.InputInjection.SendKey(vk, true, ext);
        if (a[0] is "up" or "tap")
            foreach (var (vk, ext) in Enumerable.Reverse(keys)) ok &= Neo.Platform.Input.InputInjection.SendKey(vk, false, ext);
        Say("sendkey", ("codes", string.Join(",", codes)), ("down", a[0]), ("sent", ok ? "1" : "0"));
    }

    private void SayTray()
    {
        var t = Host.Tray;
        var st = t?.State ?? TrayModel.Of(_model);
        Say("tray", ("state", TrayModel.IconName(st)), ("tooltip", t?.Tooltip ?? TrayModel.Tooltip(_model)), ("created", t is null ? "0" : "1"));
    }

    private void TrayMenu(string arg)
    {
        if (Host.Tray is not { } t)
        {
            Error("no tray icon");
            return;
        }
        t.Refresh();
        var a = arg.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        int x, y;
        if (a.Length == 2 && int.TryParse(a[0], out var px) && int.TryParse(a[1], out var py)) (x, y) = (px, py);
        else (x, y) = (GetSystemMetrics(0) - 40, GetSystemMetrics(1) - 60); // SM_CXSCREEN, SM_CYSCREEN
        var items = string.Join("|", t.MenuItems.Where(i => !i.Separator).Select(i => (i.Checked == true ? "[x]" : "") + i.Label + (i.Enabled ? "" : "(off)")));
        Say("tray-menu", ("items", items), ("x", x.ToString()), ("y", y.ToString()));
        // The popup menu runs its own modal loop: after this line is out.
        AppServices.After(50, () => t.ShowMenu(x, y));
    }

    private void TrayPick(string arg)
    {
        if (Host.Tray is not { } t)
        {
            Error("no tray icon");
            return;
        }
        TrayAction? a = arg switch
        {
            "mute" => TrayAction.ToggleMute,
            "deafen" or "deaf" => TrayAction.ToggleDeaf,
            "show" => TrayAction.Show,
            "disconnect" => TrayAction.Disconnect,
            "keep" => TrayAction.ToggleCloseToTray,
            "quit" => TrayAction.Quit,
            _ => null,
        };
        if (a is not { } action)
        {
            Error($"no tray action {arg}");
            return;
        }
        Say("tray-pick", ("action", arg));
        if (action == TrayAction.Quit) Say("quit");
        t.Perform(action);
    }

    private void WindowCommand(string arg)
    {
        switch (arg)
        {
            case "close": PostMessageW(_hwnd, 0x0010 /* WM_CLOSE */, 0, 0); break;
            case "show": Host.ShowWindow(); break;
            case "hide": Host.HideWindow(); break;
            default:
                Error("usage: window close|show|hide");
                return;
        }
        AppServices.After(300, () => Say("window", ("visible", Host.WindowVisible ? "1" : "0")));
    }


    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool PostMessageW(nint hwnd, uint msg, nint wParam, nint lParam);
}
