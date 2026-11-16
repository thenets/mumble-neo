// Test mode's voice-control words (lane 3.2): the Mac's ptt, mode and loopback
// (macos/Sources/NeoApp/TestMode.swift voiceControl), plus what the Windows
// suite and its screenshots need of the key router, the devices, the audio
// engine, the tray and the window.
//
//   ptt down|up             the global push-to-talk key, as the hook reports it
//                           (TransmitKeys.PushToTalk): neotest ptt down=0|1 target=<n>
//   mode vad|ptt|ptt-mute   the mic mode: neotest mode mode=<mode>
//   loopback on|off         the loopback test (target 31): neotest loopback on=0|1
//   key down|up <code> [typing]
//                           a key in the main window, through KeyRouter (typing:
//                           as if a text box had focus): neotest key code= down= used=0|1
//   sendkey down|up|tap <code>...
//                           real key events through SendInput, which the
//                           WH_KEYBOARD_LL hook sees (and the window, when in
//                           front): neotest sendkey codes= down= sent=0|1; the
//                           outcome shows as neotest keys ...
//   globalkey <accelerator>|off   the global push-to-talk key (settings globalPttKey)
//   keys                    neotest keys ptt=0|1 target=<n> loopback=0|1 recording=0|1
//                           (also said whenever one of them changes)
//                           neotest hotkeys plan=<slots|-> hook=0|1 errors=<slot:why;…|->
//                           (at start and whenever the plan or its errors change)
//   devices                 neotest device kind=input|output id= name= (each), then
//                           neotest devices inputs=<n> outputs=<n> input=<id|default> output=<id|default>
//   device input|output <id>|default   pick one (settings inputDeviceId / outputDeviceId)
//   processing [ec=on|off] [ns=on|off] [agc=on|off]   echo cancellation, noise suppression, AGC
//   audio-report            neotest audio-report running=0|1 vp= agc= processing= in= out= rate_in= rate_out= notes= error=
//   tray                    neotest tray state=<offline|idle|talking|muted|deafened> tooltip= created=0|1
//                           (also said whenever the state changes)
//   tray-menu [x y]         open the tray's menu at a screen point (default: the
//                           bottom right corner): neotest tray-menu items=<labels>
//   tray-pick <action>      run a tray menu item (mute, deafen, show, disconnect, keep, quit)
//   window close|show|hide  close the main window as its X button does (to the tray
//                           when "Keep running in the tray" is on), show it, hide it:
//                           neotest window visible=0|1
//   open-settings <pane>, close-settings   the Settings window (screenshots)
//   theme system|light|dark the Appearance setting, as its picker sets it (the
//                           windows re-theme while running): neotest theme value=<t>
//   dock-menu input|output|off   open the voice dock's microphone or output menu

using System.Runtime.InteropServices;
using Neo.Core;

namespace Neo.App;

public sealed partial class TestMode
{
    private string? _lastKeys;
    private string? _lastHotkeys;

    /// <summary>The application (the App property is the services).</summary>
    private static global::Neo.App.App Host =>global::Neo.App.App.Current;

    partial void RegisterVoiceControls()
    {
        var router = _app.Keys;
        var keys = router.Keys;
        Command("ptt", arg =>
        {
            keys.PushToTalk(arg == "down");
            Say("ptt", ("down", keys.PttDown ? "1" : "0"), ("target", keys.Target.ToString()));
        });
        Command("mode", arg =>
        {
            if (SettingsEnums.FromRaw<MicMode>(arg) is not { } mode)
            {
                Error($"no mic mode {arg}");
                return;
            }
            _model.Settings.Update(s => s with { MicMode = mode });
            _model.ApplyAudioSettings();
            keys.Configure(TransmitKeys.Config.From(_model.Settings.Settings));
            Say("mode", ("mode", mode.RawValue()));
        });
        Command("loopback", arg =>
        {
            keys.SetLoopback(arg != "off");
            Say("loopback", ("on", keys.Loopback ? "1" : "0"));
        });
        Command("key", KeyCommand);
        Command("sendkey", SendKeyCommand);
        Command("globalkey", arg => _model.Settings.Update(s => s with { GlobalPttKey = arg is "off" or "" ? "" : arg }));
        Command("keys", _ => SayKeys(force: true));
        Command("devices", _ => Devices());
        Command("device", DeviceCommand);
        Command("processing", Processing);
        Command("audio-report", _ => AudioReport());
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
        Command("theme", arg =>
        {
            if (!Enum.TryParse<ThemeChoice>(arg, ignoreCase: true, out var t))
            {
                Error($"no theme {arg}");
                return;
            }
            _model.Settings.Update(s => s with { Theme = t });
            Say("theme", ("value", t.ToString().ToLowerInvariant()));
        });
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

        keys.PropertyChanged += (_, e) =>
        {
            if (e.PropertyName is nameof(TransmitKeys.PttDown) or nameof(TransmitKeys.Target) or nameof(TransmitKeys.Loopback)
                or nameof(TransmitKeys.Recording)) SayKeys();
        };
        router.PlanChanged += SayHotkeys;
        SayHotkeys();
        if (Host.Tray is { } tray) tray.StateChanged += _ => SayTray();
    }

    private void SayKeys(bool force = false)
    {
        var k = _app.Keys.Keys;
        var line = NeoTest.Line("keys", ("ptt", k.PttDown ? "1" : "0"), ("target", k.Target.ToString()), ("loopback", k.Loopback ? "1" : "0"),
            ("recording", k.Recording ? "1" : "0"));
        if (!force && line == _lastKeys) return;
        _lastKeys = line;
        _io.Say(line);
    }

    private void SayHotkeys()
    {
        var r = _app.Keys;
        var plan = r.GlobalPlan.Count == 0 ? "-" : string.Join(",", r.GlobalPlan.Select(p => p.Slot));
        var errors = r.Keys.RegistrationErrors.Count == 0 ? "-" : string.Join(";", r.Keys.RegistrationErrors.Select(kv => $"{kv.Key}:{kv.Value}"));
        var line = NeoTest.Line("hotkeys", ("plan", plan), ("hook", Host.GlobalKeys is null ? "0" : "1"), ("errors", errors));
        if (line == _lastHotkeys) return;
        _lastHotkeys = line;
        _io.Say(line);
    }

    private void KeyCommand(string arg)
    {
        var a = arg.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (a.Length < 2 || a[0] is not ("down" or "up"))
        {
            Error("usage: key down|up <code> [typing]");
            return;
        }
        var down = a[0] == "down";
        var typing = a.Length > 2 && a[2] == "typing";
        var mods = KeyModifiers.None;
        var code = a[1];
        // "Ctrl+Shift+KeyM": modifiers held for this one key.
        var parts = code.Split('+');
        if (parts.Length > 1)
        {
            code = parts[^1];
            foreach (var m in parts[..^1])
            {
                mods |= m.ToLowerInvariant() switch
                {
                    "ctrl" or "control" => KeyModifiers.Control,
                    "shift" => KeyModifiers.Shift,
                    "alt" => KeyModifiers.Alt,
                    "win" or "super" => KeyModifiers.Win,
                    _ => KeyModifiers.None,
                };
            }
        }
        var used = down ? _app.Keys.WindowKeyDown(code, mods, typing: typing) : _app.Keys.WindowKeyUp(code);
        Say("key", ("code", a[1]), ("down", down ? "1" : "0"), ("used", used ? "1" : "0"));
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

    private void Devices()
    {
        var d = _app.Devices;
        d.Refresh();
        foreach (var i in d.Inputs) Say("device", ("kind", "input"), ("id", i.Id), ("name", i.Name));
        foreach (var o in d.Outputs) Say("device", ("kind", "output"), ("id", o.Id), ("name", o.Name));
        var s = _model.Settings.Settings;
        Say("devices", ("inputs", d.Inputs.Count.ToString()), ("outputs", d.Outputs.Count.ToString()),
            ("input", s.InputDeviceId.Length == 0 ? "default" : s.InputDeviceId), ("output", s.OutputDeviceId.Length == 0 ? "default" : s.OutputDeviceId));
    }

    private void DeviceCommand(string arg)
    {
        var a = arg.Split(' ', 2, StringSplitOptions.RemoveEmptyEntries);
        if (a.Length != 2 || a[0] is not ("input" or "output"))
        {
            Error("usage: device input|output <id>|default");
            return;
        }
        var id = a[1] == "default" ? "" : a[1];
        if (a[0] == "input") _model.Settings.Update(s => s with { InputDeviceId = id });
        else _model.Settings.Update(s => s with { OutputDeviceId = id });
        Devices();
    }

    private void Processing(string arg)
    {
        foreach (var kv in arg.Split(' ', StringSplitOptions.RemoveEmptyEntries))
        {
            var p = kv.Split('=', 2);
            if (p.Length != 2) continue;
            var on = p[1] != "off";
            switch (p[0])
            {
                case "ec": _model.Settings.Update(s => s with { EchoCancellation = on }); break;
                case "ns": _model.Settings.Update(s => s with { NoiseSuppression = on ? NoiseSuppression.Rnnoise : NoiseSuppression.Off }); break;
                case "agc": _model.Settings.Update(s => s with { AutoGain = on }); break;
                default: Error($"no processing setting {p[0]}"); return;
            }
        }
        AudioReport();
    }

    private void AudioReport()
    {
        var c = _app.Live?.Audio.Controller;
        var r = c?.EngineReport;
        Say("audio-report", ("running", c?.Running == true ? "1" : "0"), ("vp", r?.VoiceProcessing == true ? "1" : "0"), ("agc", r?.Agc == true ? "1" : "0"),
            ("processing", r?.Processing ?? "-"), ("in", r?.InputDeviceId ?? "-"), ("out", r?.OutputDeviceId ?? "-"),
            ("rate_in", (r?.InputRate ?? 0).ToString(System.Globalization.CultureInfo.InvariantCulture)),
            ("rate_out", (r?.OutputRate ?? 0).ToString(System.Globalization.CultureInfo.InvariantCulture)),
            ("notes", r is null || r.Notes.Count == 0 ? "-" : string.Join(";", r.Notes)), ("error", c?.LastError ?? "-"));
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
