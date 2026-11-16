// The chat composer (the Windows Composer.cs, macos Composer.swift): a
// GtkTextView with what a plain one lacks: a placeholder, Enter vs
// Ctrl+Enter as the settings say, a completion popover for @mentions, and
// Up/Down through what you sent before (ComposerHistory, ComposerKeys).

using Neo.Core;

namespace Neo.Linux.App;

public sealed class Composer
{
    // GDK keyvals the composer handles.
    private const uint KeyReturn = 0xff0d, KeyKpEnter = 0xff8d, KeyUp = 0xff52, KeyDown = 0xff54, KeyTab = 0xff09, KeyEscape = 0xff1b;

    private readonly AppModel _model;
    private readonly Gtk.TextView _view = Gtk.TextView.New();
    private readonly Gtk.Label _placeholder = Ui.Text("", "dim-label");
    private readonly Gtk.Overlay _overlay = Gtk.Overlay.New();
    private readonly Gtk.ScrolledWindow _scroll = Gtk.ScrolledWindow.New();
    private readonly Gtk.Popover _popover = Gtk.Popover.New();
    private readonly Gtk.ListBox _list = Gtk.ListBox.New();
    private readonly ComposerHistory _history = new();
    private List<string> _candidates = [];
    private TextRange? _partial;
    private bool _setting;

    public Func<string, Task<bool>>? OnSend { get; set; }

    public Gtk.Widget Root => _overlay;

    public Composer(AppModel model)
    {
        _model = model;
        _view.WrapMode = Gtk.WrapMode.WordChar;
        _view.AcceptsTab = false;
        _view.TopMargin = 8;
        _view.BottomMargin = 8;
        _view.LeftMargin = 10;
        _view.RightMargin = 10;
        _view.Name = "composer";
        _scroll.Child = _view;
        _scroll.HscrollbarPolicy = Gtk.PolicyType.Never;
        _scroll.VscrollbarPolicy = Gtk.PolicyType.Automatic;
        _scroll.PropagateNaturalHeight = true;
        _scroll.MaxContentHeight = 140;
        _scroll.MinContentHeight = 36;
        _overlay.Child = _scroll;
        _placeholder.CanTarget = false;
        _placeholder.Halign = Gtk.Align.Start;
        _placeholder.Valign = Gtk.Align.Start;
        _placeholder.MarginStart = 11;
        _placeholder.MarginTop = 8;
        _overlay.AddOverlay(_placeholder);
        _overlay.AddCssClass("neo-composer");
        _overlay.Overflow = Gtk.Overflow.Hidden;

        _list.SelectionMode = Gtk.SelectionMode.Single;
        _list.AddCssClass("navigation-sidebar");
        _list.OnRowActivated += (_, e) => Complete(e.Row.GetIndex());
        _popover.Child = _list;
        _popover.Autohide = false;
        _popover.HasArrow = false;
        _popover.Position = Gtk.PositionType.Top;
        _popover.Halign = Gtk.Align.Start;
        _popover.SetParent(_overlay);
        _popover.WidthRequest = 220;

        var keys = Gtk.EventControllerKey.New();
        keys.PropagationPhase = Gtk.PropagationPhase.Capture;
        keys.OnKeyPressed += (_, e) => KeyPressed(e.Keyval, (uint)e.State);
        _view.AddController(keys);
        _view.Buffer!.OnChanged += (_, _) =>
        {
            _placeholder.Visible = Text.Length == 0;
            if (!_setting) UpdateCompletions();
        };
        _view.Buffer.OnMarkSet += (_, _) =>
        {
            if (!_setting && _popover.Visible) UpdateCompletions();
        };
        var focus = Gtk.EventControllerFocus.New();
        focus.OnLeave += (_, _) => _popover.Popdown();
        _view.AddController(focus);
    }

    public string Placeholder
    {
        set
        {
            _placeholder.SetText(value);
            _view.TooltipText = null;
        }
    }

    public void Focus() => _view.GrabFocus();

    /// <summary>The text typed so far (test mode).</summary>
    public string Text
    {
        get
        {
            var b = _view.Buffer!;
            b.GetBounds(out var start, out var end);
            return b.GetText(start, end, false);
        }
    }

    private int Cursor
    {
        get
        {
            var b = _view.Buffer!;
            b.GetIterAtMark(out var it, b.GetInsert());
            return it.GetOffset();
        }
    }

    private bool HasSelection => _view.Buffer!.GetSelectionBounds(out _, out _);

    private bool KeyPressed(uint keyval, uint state)
    {
        var shift = (state & GdkKeys.ShiftMask) != 0;
        var control = (state & GdkKeys.ControlMask) != 0;
        if (_popover.Visible)
        {
            switch (keyval)
            {
                case KeyDown:
                    Select(Math.Min(_candidates.Count - 1, SelectedIndex + 1));
                    return true;
                case KeyUp:
                    Select(Math.Max(0, SelectedIndex - 1));
                    return true;
                case KeyTab:
                case KeyReturn or KeyKpEnter when !shift && !control:
                    Complete(SelectedIndex);
                    return true;
                case KeyEscape:
                    _popover.Popdown();
                    return true;
            }
        }
        switch (keyval)
        {
            case KeyReturn or KeyKpEnter:
                if (ComposerKeys.ReturnAction(_model.Settings.Settings.SendKey, shift, control) == ComposerKeys.Action.Send) Send();
                else _view.Buffer!.InsertAtCursor("\n", -1);
                return true;
            case KeyUp:
                if (Cursor == 0 || !Text.Contains('\n'))
                {
                    if (_history.Previous(Text) is { } prev)
                    {
                        Set(prev);
                        return true;
                    }
                }
                break;
            case KeyDown:
                if (!Text.Contains('\n') || Cursor == Text.Length)
                {
                    if (_history.Next() is { } next)
                    {
                        Set(next);
                        return true;
                    }
                }
                break;
            case KeyTab:
                if (Mentions.Partial(Text, Cursor) is not null)
                {
                    UpdateCompletions(force: true);
                    if (_popover.Visible) Complete(SelectedIndex);
                    return true;
                }
                break;
        }
        return false;
    }

    private void Set(string s)
    {
        _setting = true;
        _view.Buffer!.SetText(s, -1);
        _view.Buffer.GetEndIter(out var end);
        _view.Buffer.PlaceCursor(end);
        _setting = false;
        _placeholder.Visible = s.Length == 0;
        _popover.Popdown();
    }

    private async void Send()
    {
        var t = Text.Trim();
        if (t.Length == 0) return;
        _history.Record(t);
        Set("");
        if (OnSend is { } send) await send(t);
    }

    private List<string> Names() =>
        _model.State.Users.Values.Where(u => u.Session != _model.State.Session).Select(u => u.Name).ToList();

    private int SelectedIndex => _list.GetSelectedRow()?.GetIndex() ?? 0;

    private void Select(int i)
    {
        if (_list.GetRowAtIndex(i) is { } row) _list.SelectRow(row);
    }

    /// <summary>Offer completions while an @word is being typed.</summary>
    private void UpdateCompletions(bool force = false)
    {
        var text = Text;
        var p = !HasSelection ? Mentions.Partial(text, Cursor) : null;
        var candidates = p is { } pp && (pp.Prefix.Length > 0 || force) ? Mentions.Candidates(pp.Prefix, Names()) : [];
        if (p is null || candidates.Count == 0)
        {
            _popover.Popdown();
            _partial = null;
            return;
        }
        _partial = p.Value.Range;
        _candidates = candidates.Select(c => "@" + c).ToList();
        _list.RemoveAll();
        foreach (var c in _candidates) _list.Append(Ui.Text(c).Margins(2, 6, 2, 6));
        Select(0);
        if (!_popover.Visible)
        {
            // Above the composer, at its left edge.
            _popover.PointingTo = Ui.Point(12, 0);
            _popover.Popup();
        }
    }

    /// <summary>Replace the @word with the pick, ending it with a space, ready for the message.</summary>
    private void Complete(int index)
    {
        _popover.Popdown();
        if (index < 0 || index >= _candidates.Count || _partial is not { } r) return;
        var word = _candidates[index];
        var b = _view.Buffer!;
        _setting = true;
        b.GetIterAtOffset(out var start, r.Start);
        b.GetIterAtOffset(out var end, r.Start + r.Length);
        b.Delete(start, end);
        b.GetIterAtOffset(out var at, r.Start);
        b.Insert(at, word + " ", -1);
        b.GetIterAtOffset(out var cursor, r.Start + word.Length + 1);
        b.PlaceCursor(cursor);
        _setting = false;
        _partial = null;
        _view.GrabFocus();
    }
}
