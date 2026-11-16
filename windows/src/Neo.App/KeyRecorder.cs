// Records one key (VoiceSettings.swift KeyRecorder, VoiceTargetsEditor.swift
// KeyCaptureField): a KeyboardEvent.code (Code: the in-window keys, modifier
// keys included), an Electron accelerator (Accelerator: the global key,
// modifiers plus a key), or a voice target's key (Binding: Delete clears,
// modifier keys alone are not a binding). Esc cancels.
// TODO(Phase 3, voice controls): set TransmitKeys.Recording while listening,
// so the hot keys are off and one of them can be recorded.

using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Neo.Core;
using Windows.System;
using Windows.UI.Core;

namespace Neo.App;

public sealed partial class KeyRecorder
{
    private readonly Kind _kind;
    private readonly bool _allowsNone;
    private readonly Button _button = new() { MinWidth = 140 };
    private readonly Button _clear;
    private readonly TextBlock _hint = Ui.Caption("");
    private string _value;
    private bool _listening;
    private string? _pendingModifier;

    public StackPanel Root { get; }

    /// <summary>The recorded value changed (the new value).</summary>
    public event Action<string>? Changed;

    public KeyRecorder(Kind kind, string value, bool allowsNone, bool showHint = false)
    {
        _kind = kind;
        _value = value;
        _allowsNone = allowsNone;
        _clear = Ui.IconButton(Glyph.Close, "No key", () => Set(""), 10);
        _button.Click += (_, _) =>
        {
            if (_listening) Stop();
            else Start();
        };
        _button.PreviewKeyDown += OnKeyDown;
        _button.PreviewKeyUp += OnKeyUp;
        _button.LostFocus += (_, _) => Stop();
        var row = Ui.HStack(6, _button, _clear);
        Root = Ui.VStack(4, row);
        if (showHint) Root.Children.Add(_hint);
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

    private string Label => _value.Length == 0
        ? (_kind == Kind.Binding ? "Not bound" : "None")
        : _kind == Kind.Accelerator ? Accelerator.Label(_value) : KeyCodes.Label(_value);

    private void Update()
    {
        _button.Content = _listening
            ? (_kind == Kind.Accelerator ? "Press keys… (Esc cancels)" : "Press a key… (Esc cancels)")
            : Label;
        _clear.Visibility = (_allowsNone && _value.Length > 0 && !_listening) ? Visibility.Visible : Visibility.Collapsed;
        _hint.Text = _listening ? "Escape cancels, Delete clears." : "Click, then press the key to hold while talking.";
        if (_listening) _button.Style = (Style)Application.Current.Resources["AccentButtonStyle"];
        else _button.ClearValue(FrameworkElement.StyleProperty);
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(_button, _listening ? "Recording a key" : $"Key: {Label}. Click to record another");
    }

    private void Start()
    {
        _listening = true;
        _pendingModifier = null;
        Update();
    }

    private void Stop()
    {
        if (!_listening) return;
        _listening = false;
        Update();
    }

    private void Set(string v)
    {
        _value = v;
        Stop();
        Update();
        Changed?.Invoke(v);
    }

    private static bool Down(VirtualKey k) => InputKeyboardSource.GetKeyStateForCurrentThread(k).HasFlag(CoreVirtualKeyStates.Down);

    private static KeyModifiers Modifiers()
    {
        var m = KeyModifiers.None;
        if (Down(VirtualKey.Shift)) m |= KeyModifiers.Shift;
        if (Down(VirtualKey.Control)) m |= KeyModifiers.Control;
        if (Down(VirtualKey.Menu)) m |= KeyModifiers.Alt;
        if (Down(VirtualKey.LeftWindows) || Down(VirtualKey.RightWindows)) m |= KeyModifiers.Win;
        return m;
    }

    /// <summary>The code of a WinUI key event, telling left from right where the VK does not.</summary>
    public static string? CodeOf(KeyRoutedEventArgs e)
    {
        var vk = (int)e.Key;
        if (e.Key == VirtualKey.Shift) return e.KeyStatus.ScanCode == 0x36 ? "ShiftRight" : "ShiftLeft";
        return KeyCodes.Code(vk, e.KeyStatus.IsExtendedKey);
    }

    private void OnKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (!_listening) return;
        e.Handled = true;
        var code = CodeOf(e);
        var outcome = Record(code, isKeyDown: true, Modifiers(), _kind);
        if (code is not null && KeyCodes.Modifier(code) is not null) _pendingModifier = code;
        else _pendingModifier = null;
        Apply(outcome);
    }

    private void OnKeyUp(object sender, KeyRoutedEventArgs e)
    {
        if (!_listening) return;
        e.Handled = true;
        var code = CodeOf(e);
        // A modifier pressed and released on its own (Left Shift as push to talk).
        if (code is not null && code == _pendingModifier) Apply(Record(code, isKeyDown: false, Modifiers() | KeyCodes.Modifier(code)!.Value, _kind));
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
