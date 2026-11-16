// Keyboard control of the transmit path, a port of
// macos/Sources/NeoKit/Input/TransmitKeys.swift (web/src/input/hotkeys.ts):
//   - the push-to-talk key (in the PTT modes) holds the gate open;
//   - a voice-target binding, held, transmits to VoiceTarget id (whisper /
//     shout) in any mic mode; the most recently pressed held binding wins;
//   - M toggles mute, D toggles deafen.
// Keys pressed while typing in a text box are ignored (a key already held is
// still released). The window's keys are released when it is deactivated,
// because the matching key-up will never arrive and a stuck PTT is an open
// microphone.
//
// Two more sources reach it from outside the window, through the global
// keyboard hook (Neo.Platform): the global push-to-talk key, and the
// voice-target keys that do not type text. They work while the app is in
// the background, so losing focus leaves them alone; a disconnect releases
// them with everything else. The mic is open while any source holds it, and
// a change goes out only when the result changes, so the sources never fight.

using System.ComponentModel;

namespace Neo.Core;

public sealed class TransmitKeys : INotifyPropertyChanged
{
    public sealed record Binding(uint Id, string Key);

    public sealed record Config(MicMode MicMode, string PttKey, ValueList<Binding> Bindings = default)
    {
        /// <summary>The settings' part this reads (bindings without a key are left out).</summary>
        public static Config From(Settings s) => new(
            s.MicMode, s.PttKey, s.VoiceTargets.Where(b => b.Key.Length > 0).Select(b => new Binding((uint)b.Id, b.Key)).ToValueList());
    }

    public sealed record Actions(
        /// <summary>The gate's push-to-talk input.</summary>
        Action<bool> SetPushToTalk,
        /// <summary>Voice to this target while held (1...30 a binding, 31 the loopback test); 0 gives it back to the Whisper menu's choice.</summary>
        Action<uint> TransmitTo,
        Action ToggleMute,
        Action ToggleDeaf,
        /// <summary>Whether the window's keys apply now (connected, no dialog open).</summary>
        Func<bool> Enabled,
        /// <summary>Whether the global keys may open the mic (connected).</summary>
        Func<bool> GlobalEnabled);

    public const uint LoopbackTarget = 31;

    private readonly record struct Held(string Code, bool Global);

    private readonly Actions _actions;
    private readonly List<Held> _held = [];
    private bool _globalDown;
    private bool _recording;

    public TransmitKeys(Actions actions, Config config)
    {
        _actions = actions;
        CurrentConfig = config;
    }

    public event PropertyChangedEventHandler? PropertyChanged;

    private void Changed(string name) => PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(name));

    public Config CurrentConfig { get; private set; }

    /// <summary>What is being sent now: the push-to-talk input and the held target (0: none).</summary>
    public bool PttDown { get; private set; }

    public uint Target { get; private set; }

    /// <summary>The audio diagnostics' loopback test is on.</summary>
    public bool Loopback { get; private set; }

    /// <summary>
    /// The key recorder in Settings is listening: no key does anything, and
    /// the global hot keys are unregistered so the recorder sees them.
    /// </summary>
    public bool Recording
    {
        get => _recording;
        set
        {
            var was = _recording;
            _recording = value;
            if (value && !was) ReleaseAll();
            if (value != was) Changed(nameof(Recording));
        }
    }

    /// <summary>
    /// Why a global key could not be registered, by what it is for ("ptt",
    /// "target-&lt;id&gt;"); set by the platform side, shown in Settings.
    /// </summary>
    public IReadOnlyDictionary<string, string> RegistrationErrors { get; set; } = new Dictionary<string, string>();

    public void Configure(Config config)
    {
        if (config == CurrentConfig) return;
        CurrentConfig = config;
        // A key that stopped being a transmit key must not stay held.
        _held.RemoveAll(h => !IsTransmitKey(h.Code));
        if (config.MicMode == MicMode.Vad) _globalDown = false;
        Flush();
    }

    /// <summary>
    /// A key press in the window. characters decides M and D (the layout's
    /// letters); typing is a text box having focus. True when the key was used
    /// (the event is handled).
    /// </summary>
    public bool KeyDown(string code, string? characters = null, KeyModifiers modifiers = KeyModifiers.None, bool isRepeat = false, bool typing = false)
    {
        if (_recording || !_actions.Enabled()) return false;
        if (IsTransmitKey(code))
        {
            if (_held.Any(h => h.Code == code)) return true;
            if (typing) return false;
            _held.Add(new Held(code, false));
            Flush();
            return true;
        }
        if (isRepeat || typing || (modifiers & (KeyModifiers.Control | KeyModifiers.Win | KeyModifiers.Alt)) != 0) return false;
        var letter = characters?.ToLowerInvariant() ?? (code == "KeyM" ? "m" : code == "KeyD" ? "d" : null);
        switch (letter)
        {
            case "m": _actions.ToggleMute(); break;
            case "d": _actions.ToggleDeaf(); break;
            default: return false;
        }
        return true;
    }

    /// <summary>A key release in the window.</summary>
    public bool KeyUp(string code)
    {
        var i = _held.FindIndex(h => h.Code == code && !h.Global);
        if (i < 0) return false;
        _held.RemoveAt(i);
        Flush();
        return true;
    }

    /// <summary>The global push-to-talk key went down or up. Ignored in voice activity and, when pressed, while GlobalEnabled() says no.</summary>
    public void PushToTalk(bool down)
    {
        if (down && (_recording || CurrentConfig.MicMode == MicMode.Vad || !_actions.GlobalEnabled())) return;
        if (down == _globalDown) return;
        _globalDown = down;
        Flush();
    }

    /// <summary>A global voice-target key (a binding's code) went down or up.</summary>
    public void GlobalBinding(string code, bool down)
    {
        if (down)
        {
            if (_recording || !_actions.GlobalEnabled() || BindingFor(code) is null || _held.Any(h => h.Code == code)) return;
            _held.Add(new Held(code, true));
        }
        else
        {
            var i = _held.FindIndex(h => h.Code == code && h.Global);
            if (i < 0) return;
            _held.RemoveAt(i);
        }
        Flush();
    }

    /// <summary>The loopback test: your voice to target 31 (the server sends it back), mic open.</summary>
    public void SetLoopback(bool on)
    {
        if (on == Loopback) return;
        Loopback = on;
        Changed(nameof(Loopback));
        Flush();
    }

    /// <summary>Release the keys held in the window (it was deactivated); the global keys stay.</summary>
    public void ReleaseKeys()
    {
        _held.RemoveAll(h => !h.Global);
        Flush();
    }

    /// <summary>Release everything held, the global keys and the loopback test too (disconnect).</summary>
    public void ReleaseAll()
    {
        _held.Clear();
        _globalDown = false;
        if (Loopback)
        {
            Loopback = false;
            Changed(nameof(Loopback));
        }
        Flush();
    }

    /// <summary>Whether a code is a key the window's handler must look at.</summary>
    public bool IsTransmitKey(string code) => code.Length > 0 && (BindingFor(code) is not null || IsPtt(code));

    private Binding? BindingFor(string code) => code.Length == 0 ? null : CurrentConfig.Bindings.FirstOrDefault(b => b.Key == code);

    private bool IsPtt(string code) => CurrentConfig.MicMode != MicMode.Vad && code == CurrentConfig.PttKey;

    private void Flush()
    {
        uint t = 0;
        for (var i = _held.Count - 1; i >= 0; i--)
        {
            if (BindingFor(_held[i].Code) is { } b)
            {
                t = b.Id;
                break;
            }
        }
        if (Loopback && t == 0) t = LoopbackTarget;
        // A held binding transmits like push-to-talk, whatever the mic mode.
        var down = t != 0 || _held.Any(h => IsPtt(h.Code)) || (_globalDown && CurrentConfig.MicMode != MicMode.Vad);
        if (t != Target)
        {
            Target = t;
            Changed(nameof(Target));
            _actions.TransmitTo(t);
        }
        if (down != PttDown)
        {
            PttDown = down;
            Changed(nameof(PttDown));
            _actions.SetPushToTalk(down);
        }
    }
}
