// Test mode's voice-control words (lane 3.2), the AppModel part: the Mac's
// ptt, mode and loopback (macos/Sources/NeoTestMode/TestMode.swift voiceControl),
// plus what the suites need of the key router, the devices and the audio
// engine. The OS's part (real key events, the tray, the window, Settings,
// the dock's menus) is the shell's (Windows: TestMode.Voice.cs).
//
//   ptt down|up             the global push-to-talk key, as the hook reports it
//                           (TransmitKeys.PushToTalk): neotest ptt down=0|1 target=<n>
//   mode vad|ptt|ptt-mute   the mic mode: neotest mode mode=<mode>
//   loopback on|off         the loopback test (target 31): neotest loopback on=0|1
//   key down|up <code> [typing]
//                           a key in the main window, through KeyRouter (typing:
//                           as if a text box had focus): neotest key code= down= used=0|1
//   globalkey <accelerator>|off   the global push-to-talk key (settings globalPttKey)
//   keys                    neotest keys ptt=0|1 target=<n> loopback=0|1 recording=0|1
//                           (also said whenever one of them changes; the identity
//                           lane's "keys" word replaces this one)
//                           neotest hotkeys plan=<slots|-> hook=0|1 errors=<slot:why;…|->
//                           [bound=<slot:trigger,…|->] (at start and whenever the plan,
//                           its errors or, where the desktop binds them (the Linux
//                           portal), what it bound change)
//   devices                 neotest device kind=input|output id= name= (each), then
//                           neotest devices inputs=<n> outputs=<n> input=<id|default> output=<id|default>
//   device input|output <id>|default   pick one (settings inputDeviceId / outputDeviceId)
//   processing [ec=on|off] [ns=on|off] [agc=on|off]   echo cancellation, noise suppression, AGC
//   audio-report            neotest audio-report running=0|1 vp= agc= processing= in= out= rate_in= rate_out= notes= error=
//   theme system|light|dark the Appearance setting, as its picker sets it (the
//                           windows re-theme while running): neotest theme value=<t>

using Neo.Core;

namespace Neo.Shell;

public abstract partial class TestModeCore
{
    private string? _lastKeys;
    private string? _lastHotkeys;

    private void RegisterVoiceCore()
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
        Command("globalkey", arg => _model.Settings.Update(s => s with { GlobalPttKey = arg is "off" or "" ? "" : arg }));
        Command("keys", _ => SayKeys(force: true));
        Command("devices", _ => Devices());
        Command("device", DeviceCommand);
        Command("processing", Processing);
        Command("audio-report", _ => AudioReport());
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

        keys.PropertyChanged += (_, e) =>
        {
            if (e.PropertyName is nameof(TransmitKeys.PttDown) or nameof(TransmitKeys.Target) or nameof(TransmitKeys.Loopback)
                or nameof(TransmitKeys.Recording)) SayKeys();
        };
        router.PlanChanged += SayHotkeys;
        SayHotkeys();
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

    /// <summary>Say neotest hotkeys if it changed (the plan, the hook, the errors, what the desktop bound).</summary>
    protected void SayHotkeys()
    {
        var r = _app.Keys;
        var plan = r.GlobalPlan.Count == 0 ? "-" : string.Join(",", r.GlobalPlan.Select(p => p.Slot));
        var errors = r.Keys.RegistrationErrors.Count == 0 ? "-" : string.Join(";", r.Keys.RegistrationErrors.Select(kv => $"{kv.Key}:{kv.Value}"));
        var fields = new List<(string, string)> { ("plan", plan), ("hook", GlobalKeysInstalled ? "1" : "0"), ("errors", errors) };
        if (GlobalKeysBound is { } bound) fields.Add(("bound", bound));
        var line = NeoTest.Line("hotkeys", [.. fields]);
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
}
