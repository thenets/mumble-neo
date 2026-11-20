// The chat transcript (the Windows Transcript.cs, macos Transcript.swift).
// TranscriptLayout (Neo.Shell, pure) decides day headings, grouping and
// mention highlights; the view is a GtkListView over a GtkStringList of item
// indices (no GObject subclass needed), whose factory builds each row, with
// the Markdown of a message as Pango markup and @mentions styled
// (PangoMarkup.Message).

using Neo.Core;

namespace Neo.Linux.App;

public sealed class TranscriptView
{
    private readonly AppModel _model;
    private readonly Gtk.StringList _store = Gtk.StringList.New(null);
    private readonly Gtk.ListView _list;
    private readonly Gtk.ScrolledWindow _scroll;
    private List<TranscriptItem> _items = [];
    private int? _lastId;
    private object? _lastKey;
    private List<ChatLine>? _shown;
    private object? _signature;

    public Gtk.Widget Root => _scroll;

    /// <summary>What is shown now (test mode).</summary>
    public IReadOnlyList<TranscriptItem> Items => _items;

    public TranscriptView(AppModel model)
    {
        _model = model;
        var factory = Gtk.SignalListItemFactory.New();
        factory.OnSetup += (_, e) =>
        {
            if (e.Object is Gtk.ListItem li)
            {
                li.Activatable = false;
                li.Selectable = false;
                li.Focusable = false;
            }
        };
        factory.OnBind += (_, e) =>
        {
            if (e.Object is not Gtk.ListItem li || li.Item is not Gtk.StringObject so) return;
            if (!int.TryParse(so.String, out var i) || i < 0 || i >= _items.Count) return;
            try
            {
                li.Child = Build(_items[i]);
            }
            catch (Exception ex)
            {
                Log.Error("transcript row", ex);
                li.Child = Ui.Text("");
            }
        };
        factory.OnUnbind += (_, e) =>
        {
            if (e.Object is Gtk.ListItem li) li.Child = null;
        };
        var selection = Gtk.NoSelection.New(_store);
        _list = Gtk.ListView.New(selection, factory);
        _list.AddCssClass("neo-transcript");
        _list.MarginStart = 12;
        _list.MarginEnd = 12;
        _scroll = Ui.Scroll(_list);
    }

    private double TextScale => 1 + 0.1 * _model.Settings.Settings.TextScale;

    /// <summary>Show lines; scrolls to the end when a new line arrives or the conversation changes.</summary>
    public void Show(List<ChatLine> lines, object conversationKey)
    {
        var s = _model.Settings.Settings;
        var signature = (s.GroupMessages, s.HighlightMentions, s.TextScale, _model.SelfUser?.Name, _model.State.Users.Count, Brand.IsDark);
        if (_shown is not null && signature.Equals(_signature) && lines.SequenceEqual(_shown)) return;
        _shown = lines;
        _signature = signature;
        _items = TranscriptLayout.Items(lines, _model.SelfUser?.Name, s.GroupMessages, s.HighlightMentions);
        var keys = Enumerable.Range(0, _items.Count).Select(i => i.ToString(System.Globalization.CultureInfo.InvariantCulture)).ToArray();
        // Every row again: an item's index now may hold a different item.
        _store.Splice(0, _store.GetNItems(), keys);
        var last = lines.Count > 0 ? lines[^1].Id : (int?)null;
        if (last != _lastId || !Equals(conversationKey, _lastKey))
        {
            _lastId = last;
            _lastKey = conversationKey;
            ScrollToEnd();
        }
    }

    private void ScrollToEnd()
    {
        if (_items.Count == 0) return;
        var n = (uint)_items.Count;
        // After the rows are measured (twice: the first layout may still grow).
        GLib.Functions.IdleAdd(GLib.Constants.PRIORITY_LOW, () =>
        {
            if (n <= _items.Count) _list.ScrollTo(n - 1, Gtk.ListScrollFlags.None, null);
            if (_scroll.Vadjustment is { } adj) adj.Value = adj.Upper - adj.PageSize;
            return false;
        });
        GLib.Functions.TimeoutAdd(GLib.Constants.PRIORITY_LOW, 120, () =>
        {
            if (_scroll.Vadjustment is { } adj) adj.Value = adj.Upper - adj.PageSize;
            return false;
        });
    }

    /// <summary>Scale a label's text by the settings' text size.</summary>
    private Gtk.Label Scaled(Gtk.Label l)
    {
        if (Math.Abs(TextScale - 1) > 0.01)
        {
            var attrs = Pango.AttrList.New();
            attrs.Insert(Pango.Functions.AttrScaleNew(TextScale));
            l.SetAttributes(attrs);
        }
        return l;
    }

    private Gtk.Widget Build(TranscriptItem item)
    {
        switch (item)
        {
            case TranscriptItem.Day d:
            {
                var left = Ui.Separator().Expand();
                left.Valign = Gtk.Align.Center;
                var right = Ui.Separator().Expand();
                right.Valign = Gtk.Align.Center;
                return Ui.HBox(10, left, Ui.Text(d.Label, "neo-day"), right).Margins(10, 0, 10, 0);
            }
            case TranscriptItem.System sys:
            {
                var t = Scaled(Ui.Text(sys.Line.Text, "neo-system-line", wrap: true, select: true));
                t.MarginStart = 44;
                t.MarginTop = 3;
                t.MarginBottom = 3;
                return t;
            }
            case TranscriptItem.Message { Line.Welcome: true } w:
                return Welcome(w.Line.Text);
            case TranscriptItem.Message m:
                return MessageRow(m);
        }
        return Ui.Text("");
    }

    private Gtk.Widget Welcome(string text)
    {
        var icon = Ui.Icon(Icon.WaveHand, 20, "neo-accent");
        icon.Valign = Gtk.Align.Start;
        var md = Scaled(Ui.Markdown(text));
        md.Hexpand = true;
        return Ui.HBox(10, icon, md).Css("neo-welcome");
    }

    private Gtk.Widget MessageRow(TranscriptItem.Message m)
    {
        var s = _model.State;
        var line = m.Line;
        var isSelf = line.From == _model.SelfUser?.Name && line.FromSession == s.Session;
        var g = Ui.HBox(8);
        var gutter = Gtk.Box.New(Gtk.Orientation.Vertical, 0);
        gutter.WidthRequest = 38;
        if (m.Header)
        {
            Gtk.Widget avatar = s.Users.Get(line.FromSession) is { } u
                ? AvatarView.For(u, null, 30)
                : Ui.Icon(line.FromSession == 0 ? Icon.Server : Icon.Person, 24, "dim-label");
            avatar.Valign = Gtk.Align.Start;
            avatar.Halign = Gtk.Align.Start;
            gutter.Append(avatar);
        }
        g.Append(gutter);
        var body = Ui.VBox(2);
        body.Hexpand = true;
        if (m.Header)
        {
            var head = Ui.HBox(6, Ui.Text(line.From, isSelf ? "heading neo-accent" : "heading"), Ui.Caption(Ui.Clock(line.At)));
            if (ScopeLabel(line, isSelf) is { } scope) head.Append(Ui.Caption(scope));
            body.Append(head);
        }
        var names = s.Users.Values.Select(u => u.Name).ToList();
        var text = Scaled(Ui.Markup(PangoMarkup.Message(line.Text, names, _model.SelfUser?.Name)));
        body.Append(text);
        if (!line.Attachments.IsEmpty)
        {
            var n = line.Attachments.Count;
            body.Append(Ui.HBox(4, Ui.Icon(Icon.Paperclip, 12, "dim-label"), Ui.Caption($"{n} attachment{(n == 1 ? "" : "s")}")));
        }
        g.Append(body);
        g.Margins(m.Header ? 6 : 1, 6, m.Header ? 4 : 1, 6);
        if (m.Mention) g.AddCssClass("neo-mention");
        return g;
    }

    /// <summary>Where the line went, when not to the channel (the web's "→ you", "→ #name tree").</summary>
    private string? ScopeLabel(ChatLine line, bool isSelf)
    {
        var s = _model.State;
        return line.Scope switch
        {
            ChatScope.Direct when isSelf || line.FromSession == s.Session =>
                "→ @" + (line.TargetId is { } t && s.Users.Get(t) is { } u ? u.Name : "someone"),
            ChatScope.Direct => "→ you",
            ChatScope.Tree => "→ #" + (line.TargetId is { } c && s.Channels.Get(c) is { } ch ? ch.Name : "?") + " tree",
            _ => null,
        };
    }
}
