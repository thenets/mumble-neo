// The chat composer (macos/Sources/NeoUI/Composer.swift): a TextBox with what
// a plain one lacks: Enter vs Ctrl+Enter as the settings say, a completion
// list for @mentions, and Up/Down through what you sent before.

using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Neo.Core;
using Windows.System;
using Windows.UI.Core;

namespace Neo.App;

/// <summary>Sent-message history for the composer (Up/Down).</summary>
public sealed class ComposerHistory
{
    private readonly List<string> _entries = [];
    private string _draft = "";

    public const int Limit = 50;

    public IReadOnlyList<string> Entries => _entries;

    /// <summary>The position while browsing: Entries.Count = the draft.</summary>
    public int Cursor { get; private set; }

    public void Record(string text)
    {
        if (_entries.Count == 0 || _entries[^1] != text) _entries.Add(text);
        if (_entries.Count > Limit) _entries.RemoveRange(0, _entries.Count - Limit);
        Cursor = _entries.Count;
        _draft = "";
    }

    /// <summary>The previous entry (Up), keeping the current text as the draft; null at the top.</summary>
    public string? Previous(string current)
    {
        if (Cursor <= 0) return null;
        if (Cursor == _entries.Count) _draft = current;
        Cursor -= 1;
        return _entries[Cursor];
    }

    /// <summary>The next entry (Down), or the draft back at the end; null when not browsing.</summary>
    public string? Next()
    {
        if (Cursor >= _entries.Count) return null;
        Cursor += 1;
        return Cursor == _entries.Count ? _draft : _entries[Cursor];
    }
}

/// <summary>Which keys send: the settings' sendKey (web settings: 'enter' | 'ctrl-enter').</summary>
public static class ComposerKeys
{
    public enum Action { Send, Newline }

    /// <summary>
    /// What Enter does with these modifiers. "enter": Enter sends, Shift+Enter
    /// or Ctrl+Enter is a new line; "ctrl-enter": Ctrl+Enter sends, Enter is a
    /// new line.
    /// </summary>
    public static Action ReturnAction(SendKey sendKey, bool shift, bool control) => sendKey switch
    {
        SendKey.Enter => shift || control ? Action.Newline : Action.Send,
        _ => control ? Action.Send : Action.Newline,
    };
}

public sealed class Composer
{
    private readonly AppModel _model;
    private readonly TextBox _box = new()
    {
        AcceptsReturn = true,
        TextWrapping = TextWrapping.Wrap,
        MaxHeight = 140,
        MinHeight = 36,
        BorderThickness = new Thickness(0),
        Background = Brand.Transparent,
        VerticalAlignment = VerticalAlignment.Center,
        Padding = new Thickness(8, 7, 8, 7),
    };
    private readonly Popup _popup = new() { IsLightDismissEnabled = true };
    private readonly ListView _list = new() { SelectionMode = ListViewSelectionMode.Single, MaxHeight = 220, MinWidth = 200 };
    private readonly ComposerHistory _history = new();
    private TextRange? _partial;
    private bool _setting;

    public Func<string, Task<bool>>? OnSend { get; set; }

    public FrameworkElement Root => _box;

    public Composer(AppModel model)
    {
        _model = model;
        _popup.Child = new Border
        {
            Child = _list,
            Background = Brand.Res("AcrylicInAppFillColorDefaultBrush"),
            BorderBrush = Brand.CardStroke,
            BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(8),
            Padding = new Thickness(2),
        };
        _box.PreviewKeyDown += OnPreviewKeyDown;
        _box.TextChanged += (_, _) =>
        {
            if (!_setting) UpdateCompletions();
        };
        _box.SelectionChanged += (_, _) =>
        {
            if (!_setting && _popup.IsOpen) UpdateCompletions();
        };
        _list.IsItemClickEnabled = true;
        _list.ItemClick += (_, e) => Complete(e.ClickedItem as string);
        _box.Loaded += (_, _) => _popup.XamlRoot = _box.XamlRoot;
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(_box, "composer");
    }

    public string Placeholder
    {
        set
        {
            _box.PlaceholderText = value;
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(_box, value);
        }
    }

    public void Focus() => _box.Focus(FocusState.Programmatic);

    private static bool Down(VirtualKey k) =>
        InputKeyboardSource.GetKeyStateForCurrentThread(k).HasFlag(CoreVirtualKeyStates.Down);

    private void OnPreviewKeyDown(object sender, KeyRoutedEventArgs e)
    {
        var shift = Down(VirtualKey.Shift);
        var control = Down(VirtualKey.Control);
        if (_popup.IsOpen)
        {
            switch (e.Key)
            {
                case VirtualKey.Down:
                    _list.SelectedIndex = Math.Min(_list.Items.Count - 1, _list.SelectedIndex + 1);
                    e.Handled = true;
                    return;
                case VirtualKey.Up:
                    _list.SelectedIndex = Math.Max(0, _list.SelectedIndex - 1);
                    e.Handled = true;
                    return;
                case VirtualKey.Tab:
                case VirtualKey.Enter when !shift && !control:
                    Complete(_list.SelectedItem as string);
                    e.Handled = true;
                    return;
                case VirtualKey.Escape:
                    _popup.IsOpen = false;
                    e.Handled = true;
                    return;
            }
        }
        switch (e.Key)
        {
            case VirtualKey.Enter:
                if (ComposerKeys.ReturnAction(_model.Settings.Settings.SendKey, shift, control) == ComposerKeys.Action.Send) Send();
                else Insert("\r");
                e.Handled = true;
                break;
            case VirtualKey.Up:
                if (_box.SelectionStart == 0 || !_box.Text.Contains('\r'))
                {
                    if (_history.Previous(_box.Text) is { } prev)
                    {
                        Set(prev);
                        e.Handled = true;
                    }
                }
                break;
            case VirtualKey.Down:
                if (!_box.Text.Contains('\r') || _box.SelectionStart == _box.Text.Length)
                {
                    if (_history.Next() is { } next)
                    {
                        Set(next);
                        e.Handled = true;
                    }
                }
                break;
            case VirtualKey.Tab:
                if (Mentions.Partial(_box.Text, _box.SelectionStart) is not null)
                {
                    UpdateCompletions(force: true);
                    if (_popup.IsOpen) Complete(_list.SelectedItem as string);
                    e.Handled = true;
                }
                break;
        }
    }

    private void Insert(string s)
    {
        var at = _box.SelectionStart;
        var text = _box.Text.Remove(at, _box.SelectionLength).Insert(at, s);
        _setting = true;
        _box.Text = text;
        _box.SelectionStart = at + s.Length;
        _setting = false;
    }

    private void Set(string s)
    {
        _setting = true;
        _box.Text = s;
        _box.SelectionStart = s.Length;
        _setting = false;
        _popup.IsOpen = false;
    }

    private async void Send()
    {
        var t = _box.Text.Replace('\r', '\n').Trim();
        if (t.Length == 0) return;
        _history.Record(t);
        Set("");
        if (OnSend is { } send) await send(t);
    }

    private List<string> Names() =>
        _model.State.Users.Values.Where(u => u.Session != _model.State.Session).Select(u => u.Name).ToList();

    /// <summary>Offer completions while an @word is being typed.</summary>
    private void UpdateCompletions(bool force = false)
    {
        var p = _box.SelectionLength == 0 ? Mentions.Partial(_box.Text, _box.SelectionStart) : null;
        var candidates = p is { } pp && (pp.Prefix.Length > 0 || force) ? Mentions.Candidates(pp.Prefix, Names()) : [];
        if (p is null || candidates.Count == 0)
        {
            _popup.IsOpen = false;
            _partial = null;
            return;
        }
        _partial = p.Value.Range;
        _list.Items.Clear();
        foreach (var c in candidates) _list.Items.Add("@" + c);
        _list.SelectedIndex = 0;
        if (!_popup.IsOpen)
        {
            // Above the composer, at its left edge.
            _popup.HorizontalOffset = 0;
            _popup.VerticalOffset = -4;
            _popup.PlacementTarget = _box;
            _popup.DesiredPlacement = PopupPlacementMode.TopEdgeAlignedLeft;
            _popup.IsOpen = true;
        }
    }

    /// <summary>Replace the @word with the pick, ending it with a space, ready for the message.</summary>
    private void Complete(string? word)
    {
        _popup.IsOpen = false;
        if (word is null || _partial is not { } r) return;
        var text = _box.Text.Remove(r.Start, r.Length).Insert(r.Start, word + " ");
        _setting = true;
        _box.Text = text;
        _box.SelectionStart = r.Start + word.Length + 1;
        _setting = false;
        _partial = null;
    }
}
