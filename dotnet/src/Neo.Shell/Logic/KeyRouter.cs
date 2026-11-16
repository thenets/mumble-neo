// The keyboard's way into the transmit path: every key the app acts on goes
// through here (the Mac's AppContext.makeTransmitKeys in Hotkeys.swift, its
// KeyMonitor.swift and CarbonHotkeys' sync, in one place).
//
//   - In-window keys (WindowKeys.cs feeds them from the main window): M and D
//     (mute, deafen), the push-to-talk key and the voice-target keys, which
//     Neo.Core's TransmitKeys decides; Ctrl+Shift+M and Ctrl+Shift+D (the
//     Mac's Voice menu shortcuts, which work while typing too). A key that is
//     pressed while a text box has focus is left to it.
//   - Global keys (Neo.Platform's WH_KEYBOARD_LL hook, behind
//     IGlobalKeySource): the plan comes from GlobalKeyPlan.Wanted and is made
//     again whenever the settings change or the key recorder starts or stops
//     listening; what cannot be watched is reported in
//     TransmitKeys.RegistrationErrors, which the Shortcuts pane shows.
//   - TransmitKeys' actions are bound to AppModel: push-to-talk, the held
//     voice target (StartWhisper / StopWhisper, one at a time), the loopback
//     test (target 31), mute and deafen. A disconnect lets go of everything.
//
// For the whisper/target lane: Keys.IsTransmitKey, WindowKeyDown/Up (a target
// key held in the window), GlobalKey (a target key from the hook) and
// Keys.Target are the API; TransmitKeys owns the semantics. Pure (no WinUI),
// so dotnet/tests/Neo.Shell.Tests runs it on any OS.

using System.ComponentModel;
using Neo.Core;

namespace Neo.Shell;

/// <summary>A source of global key events that watches a GlobalKeyPlan (Neo.Platform's GlobalKeyHook in the app, a fake in tests).</summary>
public interface IGlobalKeySource
{
    /// <summary>Watch these keys from now on; a held key that is no longer wanted goes up.</summary>
    void SetPlan(IReadOnlyList<GlobalKeyPlan.Registration> plan);

    /// <summary>A watched key went down (on the UI thread).</summary>
    event Action<GlobalKeyPlan.Registration>? KeyDown;

    /// <summary>A watched key that went down came up (on the UI thread).</summary>
    event Action<GlobalKeyPlan.Registration>? KeyUp;
}

public sealed class KeyRouter : IDisposable
{
    private readonly AppModel _model;
    private IGlobalKeySource? _global;
    private string? _globalFailure;
    private uint _heldTarget;
    private bool _disposed;

    public KeyRouter(AppModel model)
    {
        _model = model;
        Keys = new TransmitKeys(new TransmitKeys.Actions(
            SetPushToTalk: model.SetPushToTalk,
            TransmitTo: TransmitTo,
            ToggleMute: model.ToggleSelfMute,
            ToggleDeaf: model.ToggleSelfDeaf,
            Enabled: () => model.State.Synced && model.Dialog is null,
            GlobalEnabled: () => model.State.Synced),
            TransmitKeys.Config.From(model.Settings.Settings));
        model.Settings.Changed += OnSettings;
        model.PropertyChanged += OnModel;
        Keys.PropertyChanged += OnKeys;
    }

    /// <summary>What decides the transmit path (PttDown, Target, Loopback, Recording, RegistrationErrors).</summary>
    public TransmitKeys Keys { get; }

    /// <summary>The global keys watched now (empty without a hook, in voice activity with no global target, or while recording).</summary>
    public IReadOnlyList<GlobalKeyPlan.Registration> GlobalPlan { get; private set; } = [];

    /// <summary>Why there is no global keyboard hook (null: there is one, or none was asked for yet).</summary>
    public string? GlobalFailure => _globalFailure;

    /// <summary>The global plan or its errors changed.</summary>
    public event Action? PlanChanged;

    /// <summary>
    /// Where the global keys come from: the hook, or null with why there is
    /// none (it could not be installed). Plans at once.
    /// </summary>
    public void AttachGlobal(IGlobalKeySource? source, string? failure = null)
    {
        if (_global is { } old)
        {
            old.KeyDown -= OnGlobalDown;
            old.KeyUp -= OnGlobalUp;
        }
        _global = source;
        _globalFailure = source is null ? failure : null;
        if (source is not null)
        {
            source.KeyDown += OnGlobalDown;
            source.KeyUp += OnGlobalUp;
        }
        Plan();
    }

    // In-window keys

    /// <summary>
    /// A key went down in the main window. code: a KeyboardEvent.code;
    /// characters: the layout's letter when known (null: taken from the code);
    /// typing: a text box has focus. True when the key was used (handle the event).
    /// </summary>
    public bool WindowKeyDown(string? code, KeyModifiers modifiers = KeyModifiers.None, bool isRepeat = false, bool typing = false,
        string? characters = null)
    {
        if (_disposed || code is null) return false;
        // Ctrl+Shift+M / Ctrl+Shift+D: the Mac's ⇧⌘M and ⇧⌘D (Voice menu), typing or not.
        const KeyModifiers chord = KeyModifiers.Control | KeyModifiers.Shift;
        if ((modifiers & (chord | KeyModifiers.Alt | KeyModifiers.Win)) == chord && code is "KeyM" or "KeyD")
        {
            if (isRepeat || Keys.Recording || !_model.State.Synced) return true;
            if (code == "KeyM") _model.ToggleSelfMute();
            else _model.ToggleSelfDeaf();
            return true;
        }
        return Keys.KeyDown(code, characters ?? LetterOf(code), modifiers, isRepeat, typing);
    }

    /// <summary>A key came up in the main window (always passed on: it only lets go of what is held).</summary>
    public bool WindowKeyUp(string? code) => !_disposed && code is not null && Keys.KeyUp(code);

    /// <summary>The main window lost activation: its keys are let go (their key-up will not come); global keys stay.</summary>
    public void WindowDeactivated() => Keys.ReleaseKeys();

    /// <summary>The letter a code types on a US layout ("KeyM" -> "m"), for M and D when the event has no characters.</summary>
    public static string? LetterOf(string code) =>
        code.Length == 4 && code.StartsWith("Key", StringComparison.Ordinal) ? code[3..].ToLowerInvariant() : null;

    // Global keys

    /// <summary>A global key event (the hook's, or test mode's), as GlobalKeyPlan registered it.</summary>
    public void GlobalKey(GlobalKeyPlan.Registration r, bool down)
    {
        if (_disposed) return;
        switch (r.Action)
        {
            case GlobalKeyPlan.HotKeyAction.PushToTalk: Keys.PushToTalk(down); break;
            case GlobalKeyPlan.HotKeyAction.Binding b: Keys.GlobalBinding(b.Code, down); break;
        }
    }

    private void OnGlobalDown(GlobalKeyPlan.Registration r) => GlobalKey(r, true);
    private void OnGlobalUp(GlobalKeyPlan.Registration r) => GlobalKey(r, false);

    /// <summary>Plan the global keys for the settings now (GlobalKeyPlan.Wanted), and report what cannot be watched.</summary>
    private void Plan()
    {
        var (want, errors) = GlobalKeyPlan.Wanted(_model.Settings.Settings, Keys.Recording);
        if (_global is null)
        {
            // No hook: every global key it asked for is off, and says why.
            if (_globalFailure is { } why)
                foreach (var r in want) errors[r.Slot] = $"“{r.Label}” cannot work outside the window: {why}";
            want = [];
        }
        var changed = !want.SequenceEqual(GlobalPlan);
        if (changed)
        {
            // Keys held on the old plan that are gone are let go by the source (SetPlan).
            GlobalPlan = want;
            _global?.SetPlan(want);
        }
        var errorsChanged = !SameErrors(errors, Keys.RegistrationErrors);
        if (errorsChanged) Keys.RegistrationErrors = errors;
        if (changed || errorsChanged) PlanChanged?.Invoke();
    }

    private static bool SameErrors(IReadOnlyDictionary<string, string> a, IReadOnlyDictionary<string, string> b) =>
        a.Count == b.Count && a.All(kv => b.TryGetValue(kv.Key, out var v) && v == kv.Value);

    // TransmitKeys -> AppModel (Hotkeys.swift makeTransmitKeys)

    private void TransmitTo(uint target)
    {
        // One held target at a time: release the previous one first. The
        // loopback test (31) is the arbiter's own input, so a push-to-talk
        // change can't override it.
        var old = _heldTarget;
        _heldTarget = target;
        if (old == TransmitKeys.LoopbackTarget) _model.SetLoopback(false);
        else if (old != 0) _model.StopWhisper(old);
        if (target == TransmitKeys.LoopbackTarget) _model.SetLoopback(true);
        else if (target != 0) _model.StartWhisper(target);
    }

    private void OnSettings(object? sender, SettingsChangedEventArgs e)
    {
        Keys.Configure(TransmitKeys.Config.From(e.NewValue));
        Plan();
    }

    private void OnModel(object? sender, PropertyChangedEventArgs e)
    {
        // A disconnect (or a reconnect) lets go of everything: no stuck PTT into the next session.
        if (e.PropertyName == nameof(AppModel.State) && !_model.State.Synced) Keys.ReleaseAll();
    }

    private void OnKeys(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(TransmitKeys.Recording)) Plan();
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        Keys.ReleaseAll();
        AttachGlobal(null);
        _model.Settings.Changed -= OnSettings;
        _model.PropertyChanged -= OnModel;
        Keys.PropertyChanged -= OnKeys;
    }
}
