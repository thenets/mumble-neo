// Records one key (the Windows KeyRecorder.cs, VoiceSettings.swift
// KeyRecorder): a KeyboardEvent.code (Code: the in-window keys, modifier keys
// included), an accelerator (Accelerator: the global key, modifiers plus a
// key), or a voice target's key (Binding: Delete clears, modifier keys alone
// are not a binding). Esc cancels. What a key means is Neo.Shell's
// KeyRecording; codes come from the hardware keycode (GdkKeys), so the
// layout does not matter.
//
// A button shows the key; clicked, it listens with a key controller in the
// capture phase on itself, which takes every key while it has focus (Space
// does not press it again, Escape does not close the dialog). While it
// listens, TransmitKeys.Recording is on: no key acts in the main window and
// the global keys are not watched, so one of them can be recorded. Losing
// focus or leaving the screen (a pane rebuilt, the dialog closed) stops it.

using Neo.Core;
using static Neo.Shell.KeyRecording;

namespace Neo.Linux.App;

public sealed class KeyRecorder
{
    private readonly Kind _kind;
    private readonly bool _allowsNone;
    private readonly TransmitKeys? _keys;
    private readonly Gtk.Button _button = Gtk.Button.New();
    private readonly Gtk.Button _clear;
    private string _value;
    private bool _listening;
    private string? _pendingModifier;

    public Gtk.Box Root { get; }

    /// <summary>The recorded value changed (the new value).</summary>
    public event Action<string>? Changed;

    /// <param name="keys">The app's TransmitKeys, whose Recording is on while this listens.</param>
    public KeyRecorder(Kind kind, string value, bool allowsNone, TransmitKeys? keys)
    {
        _kind = kind;
        _value = value;
        _allowsNone = allowsNone;
        _keys = keys;
        _button.WidthRequest = 140;
        _button.Valign = Gtk.Align.Center;
        _button.OnClicked += (_, _) =>
        {
            if (_listening) Stop();
            else Start();
        };
        var keyController = Gtk.EventControllerKey.New();
        keyController.PropagationPhase = Gtk.PropagationPhase.Capture;
        keyController.OnKeyPressed += (_, e) => KeyDown(e.Keycode, (uint)e.State);
        keyController.OnKeyReleased += (_, e) => KeyUp(e.Keycode, (uint)e.State);
        _button.AddController(keyController);
        var focus = Gtk.EventControllerFocus.New();
        focus.OnLeave += (_, _) => Stop();
        _button.AddController(focus);
        // A pane rebuilt or the dialog closed while listening must not leave the keys off.
        _button.OnUnmap += (_, _) => Stop();
        _clear = Ui.IconButton(Icon.Close, "No key", () => Set(""));
        _clear.Valign = Gtk.Align.Center;
        Root = Ui.HBox(6, _button, _clear);
        Root.Valign = Gtk.Align.Center;
        Update();
    }

    public string Value
    {
        get => _value;
        set
        {
            _value = value;
            Update();
        }
    }

    public bool Listening => _listening;

    private void Update()
    {
        var label = SettingsLogic.RecorderLabel(_kind, _value);
        _button.Label = _listening ? SettingsLogic.ListeningLabel(_kind) : label;
        _button.TooltipText = _listening ? "Recording a key: press it now" : $"Key: {label}. Click to record another";
        if (_listening) _button.AddCssClass("suggested-action");
        else _button.RemoveCssClass("suggested-action");
        _clear.Visible = _allowsNone && _value.Length > 0 && !_listening;
    }

    private void Start()
    {
        _listening = true;
        _pendingModifier = null;
        _button.GrabFocus();
        SetRecording(true);
        Update();
    }

    private void Stop()
    {
        if (!_listening) return;
        _listening = false;
        _pendingModifier = null;
        SetRecording(false);
        Update();
    }

    private void SetRecording(bool on)
    {
        if (_keys is not null) _keys.Recording = on;
    }

    private void Set(string v)
    {
        _value = v;
        Stop();
        Update();
        Changed?.Invoke(v);
    }

    private bool KeyDown(uint keycode, uint state)
    {
        if (!_listening) return false;
        var code = GdkKeys.Code(keycode);
        var outcome = Record(code, isKeyDown: true, GdkKeys.After(code, state, true), _kind);
        _pendingModifier = code is not null && KeyCodes.Modifier(code) is not null ? code : null;
        Apply(outcome);
        return true;
    }

    private void KeyUp(uint keycode, uint state)
    {
        if (!_listening) return;
        var code = GdkKeys.Code(keycode);
        // A modifier pressed and released on its own (Left Shift as push to talk):
        // GDK's state is from before the release, so the key is still in it.
        if (code is not null && code == _pendingModifier && KeyCodes.Modifier(code) is { } own)
            Apply(Record(code, isKeyDown: false, GdkKeys.Modifiers(state) | own, _kind));
    }

    private void Apply(Outcome o)
    {
        switch (o)
        {
            case Outcome.Value(var v): Set(v); break;
            case Outcome.Clear: Set(""); break;
            case Outcome.Cancel: Stop(); break;
        }
    }
}
