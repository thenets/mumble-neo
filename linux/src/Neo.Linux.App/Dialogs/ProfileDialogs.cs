// Comments (the Windows ProfileDialogs.cs, macos/Sources/NeoUI/
// CommentEditor.swift): your own comment in an editor with a Markdown
// preview (long text goes up as a comment blob), someone else's read only
// with Reset comment / Reset avatar for holders of Reset user content. The
// avatar editor is in AvatarEditor.cs; CommentSource is in View.cs.

using Neo.Core;

namespace Neo.Linux.App;

public sealed class OwnCommentBody : LiveDialogBody
{
    private readonly BlobStore _blobs;
    private readonly Gtk.Box _root = Ui.VBox(8);
    private readonly Gtk.TextView _box = Gtk.TextView.New();
    private readonly Gtk.ScrolledWindow _boxScroll;
    private readonly Gtk.Label _placeholder = Ui.Text("A few words about you…", "dim-label");
    private readonly Gtk.Overlay _editor = Gtk.Overlay.New();
    private readonly Gtk.Box _preview = Ui.VBox(0);
    private readonly Adw.ToggleGroup _mode = Adw.ToggleGroup.New();
    private readonly Gtk.Label _count = Ui.Caption("");
    private readonly Gtk.Box _notice = Ui.VBox(0);
    private Gtk.Button? _save;
    private Gtk.Button? _clear;
    private string? _text;
    private bool _busy;
    private bool _syncing;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.State) };

    public OwnCommentBody(AppModel model, BlobStore blobs) : base(model)
    {
        _blobs = blobs;
        _blobs.PhaseChanged += OnPhase;
        _root.Append(Ui.DialogHeader(Icon.Chat, "Your comment", "Everyone on the server can read it."));
        _root.Append(_notice);
        foreach (var (name, label) in new[] { ("write", "Write"), ("preview", "Preview") })
        {
            var t = Adw.Toggle.New();
            t.Name = name;
            t.Label = label;
            _mode.Add(t);
        }
        _mode.ActiveName = "write";
        _mode.Halign = Gtk.Align.Start;
        _mode.OnNotify += (_, e) =>
        {
            if (e.Pspec.GetName() == "active") Refresh();
        };
        _root.Append(_mode);

        _box.WrapMode = Gtk.WrapMode.WordChar;
        _box.AcceptsTab = false;
        _box.Margins(8);
        _boxScroll = Gtk.ScrolledWindow.New();
        _boxScroll.Child = _box;
        _boxScroll.HscrollbarPolicy = Gtk.PolicyType.Never;
        _boxScroll.MinContentHeight = 160;
        _boxScroll.MaxContentHeight = 320;
        _boxScroll.PropagateNaturalHeight = true;
        _boxScroll.HasFrame = true;
        _editor.Child = _boxScroll;
        _placeholder.Halign = Gtk.Align.Start;
        _placeholder.Valign = Gtk.Align.Start;
        _placeholder.Margins(9, 10, 0, 10);
        _placeholder.CanTarget = false;
        _editor.AddOverlay(_placeholder);
        _root.Append(_editor);

        _preview.AddCssClass("card");
        _preview.HeightRequest = 160;
        _root.Append(_preview);

        var hint = Ui.Caption("**bold**  *italic*  `code`  [link](https://…)  - list").Expand();
        _root.Append(Ui.HBox(8, hint, _count));
        _box.Buffer!.OnChanged += (_, _) =>
        {
            if (_syncing) return;
            _text = BufferText();
            Refresh();
        };
        Refresh();
    }

    public override Gtk.Widget Root => _root;

    public override int Width => 520;

    private void OnPhase(object? sender, BlobPhaseChangedEventArgs e) => Mark();

    public override void Dispose()
    {
        _blobs.PhaseChanged -= OnPhase;
        base.Dispose();
    }

    private string BufferText()
    {
        _box.Buffer!.GetBounds(out var s, out var e);
        return _box.Buffer.GetText(s, e, false);
    }

    private string? Current => Model.SelfUser is { } me ? CommentSource.Text(me, _blobs) : null;

    private string CurrentValue => _text ?? Current ?? "";

    private int Max => (int)(Model.State.Config?.MaxCommentLength ?? 0);

    private bool Over => Max > 0 && System.Text.Encoding.UTF8.GetByteCount(CurrentValue) > Max;

    private bool Dirty => _text is not null && _text != (Current ?? "");

    public override void Configure(DialogFrame f)
    {
        f.AddButton("Cancel");
        _clear = f.AddButton("Clear", () =>
        {
            Save("");
            return false;
        });
        _save = f.AddButton("Save", () =>
        {
            Save(CurrentValue);
            return false;
        }, "suggested-action");
        UpdateButtons();
    }

    private async void Save(string v)
    {
        _busy = true;
        UpdateButtons();
        var (_, error) = await ProfileActions.SaveCommentAsync(v, Model, _blobs);
        _busy = false;
        UpdateButtons();
        if (error is null) Model.CloseDialog();
    }

    private void UpdateButtons()
    {
        var me = Model.SelfUser;
        if (_save is not null) _save.Sensitive = !_busy && Dirty && !Over && me is not null;
        if (_clear is not null) _clear.Sensitive = !_busy && me is not null && !((Current ?? "").Length == 0 && CurrentValue.Length == 0);
    }

    protected override void Refresh()
    {
        var me = Model.SelfUser;
        var loaded = me is null || Current is not null;
        Ui.Clear(_notice);
        if (me is null) _notice.Append(Ui.Notice(Icon.Warning, "Not connected.", "neo-warn"));
        var preview = _mode.ActiveName == "preview";
        _editor.Visible = !preview;
        _preview.Visible = preview;
        var value = CurrentValue;
        if (BufferText() != value)
        {
            _syncing = true;
            _box.Buffer!.SetText(value, -1);
            _syncing = false;
        }
        _box.Sensitive = loaded && !_busy;
        _placeholder.SetText(loaded ? "A few words about you…" : "Loading…");
        _placeholder.Visible = value.Length == 0;
        if (Over) _boxScroll.AddCssClass("error");
        else _boxScroll.RemoveCssClass("error");
        if (preview)
        {
            Ui.Clear(_preview);
            var shown = value.Trim().Length == 0 ? Ui.Text("Nothing to preview.", "dim-label") : Ui.Markdown(value);
            shown.Valign = Gtk.Align.Start;
            _preview.Append(shown.Margins(10));
        }
        var bytes = System.Text.Encoding.UTF8.GetByteCount(value);
        _count.SetText(Max > 0 ? $"{bytes} / {Max} bytes" : "");
        if (Over)
        {
            _count.RemoveCssClass("dim-label");
            _count.AddCssClass("neo-danger");
        }
        else
        {
            _count.RemoveCssClass("neo-danger");
            _count.AddCssClass("dim-label");
        }
        UpdateButtons();
    }
}

public sealed class OtherCommentBody : LiveDialogBody
{
    private readonly uint _session;
    private readonly BlobStore _blobs;
    private readonly string _name;
    private readonly Gtk.Box _root = Ui.VBox(10);
    private Gtk.Button? _resetComment;
    private Gtk.Button? _resetAvatar;
    private bool _busy;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.State) };

    public OtherCommentBody(AppModel model, uint session, BlobStore blobs) : base(model)
    {
        _session = session;
        _blobs = blobs;
        _name = model.State.Users.Get(session)?.Name ?? $"session {session}";
        _blobs.PhaseChanged += OnPhase;
        Refresh();
    }

    public override Gtk.Widget Root => _root;

    private void OnPhase(object? sender, BlobPhaseChangedEventArgs e) => Mark();

    public override void Dispose()
    {
        _blobs.PhaseChanged -= OnPhase;
        base.Dispose();
    }

    private bool Can => Model.Can(Neo.Core.Channel.RootId, Perm.ResetUserContent);

    public override void Configure(DialogFrame f)
    {
        if (Can)
        {
            _resetAvatar = f.AddButton("Reset avatar", () =>
            {
                Reset(comment: false);
                return false;
            });
            _resetComment = f.AddButton("Reset comment", () =>
            {
                Reset(comment: true);
                return false;
            }, "destructive-action");
        }
        f.AddButton("Close", css: "suggested-action");
        UpdateButtons();
    }

    private void UpdateButtons()
    {
        var u = Model.State.Users.Get(_session);
        if (_resetComment is not null) _resetComment.Sensitive = !_busy && u is not null && Comments.Has(u);
        if (_resetAvatar is not null) _resetAvatar.Sensitive = !_busy && u?.AvatarHash is { Length: 32 };
    }

    private async void Reset(bool comment)
    {
        _busy = true;
        UpdateButtons();
        ClientCommand cmd = comment
            ? new ClientCommand.UserState(new UserStateChange(Session: _session, Comment: ""))
            : new ClientCommand.UserState(new UserStateChange(Session: _session, ResetAvatar: true));
        var what = comment ? "comment" : "avatar";
        if (await Model.RunAsync(cmd, $"Resetting the {what}") is CommandResult.Success) Model.ShowToast($"Reset {_name}’s {what}.");
        _busy = false;
        UpdateButtons();
    }

    protected override void Refresh()
    {
        var u = Model.State.Users.Get(_session);
        Ui.Clear(_root);
        _root.Append(Ui.DialogHeader(Icon.Chat, $"{_name}’s comment",
            u is null ? $"{_name} has left the server." : "Their own words, as they set them."));
        Gtk.Widget body;
        if (u is not null && Comments.Has(u))
        {
            var text = CommentSource.Text(u, _blobs);
            body = text is not null ? Ui.Markdown(text)
                : CommentSource.Failed(u, _blobs) ? Ui.Text("The comment could not be loaded.", "dim-label")
                : Ui.Text("Loading the comment…", "dim-label");
        }
        else
        {
            body = Ui.Text("No comment.", "dim-label");
        }
        _root.Append(DialogParts.Card(body));
        if (!Can)
            _root.Append(Ui.Caption("Only users with Reset user content can clear someone else’s comment or avatar.", wrap: true));
        UpdateButtons();
    }
}
