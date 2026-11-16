// Comments and the avatar (macos/Sources/NeoUI/CommentEditor.swift and
// AvatarEditor.swift): your own comment in an editor with a Markdown preview
// (long text goes up as a comment blob), someone else's read only with Reset
// comment / Reset avatar for holders of Reset user content, and the avatar
// dialog's shell.

using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Neo.Core;

namespace Neo.App;

/// <summary>A user's comment text, asking the blob store for it when only its hash is known.</summary>
public static class CommentSource
{
    public static string? Text(User u, BlobStore blobs)
    {
        if (ProfileActions.CommentHash(u) is { } h && blobs.Phase(h) is null) blobs.Request(h);
        return ProfileActions.CommentText(u, blobs);
    }

    public static bool Failed(User u, BlobStore blobs) =>
        ProfileActions.CommentHash(u) is { } h && blobs.Phase(h) is BlobPhase.Failed;
}

public sealed class OwnCommentBody : LiveDialogBody
{
    private readonly BlobStore _blobs;
    private readonly StackPanel _root = new() { Spacing = 8 };
    private readonly TextBox _box = new()
    {
        AcceptsReturn = true,
        TextWrapping = TextWrapping.Wrap,
        MinHeight = 160,
        MaxHeight = 320,
        PlaceholderText = "A few words about you…",
    };
    private readonly Border _preview = new() { MinHeight = 160, Padding = new Thickness(10), CornerRadius = new CornerRadius(6) };
    private readonly SelectorBar _mode = new();
    private readonly TextBlock _count = Ui.Caption("");
    private readonly StackPanel _notice = new();
    private string? _text;
    private bool _busy;
    private bool _syncing;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.State) };

    public OwnCommentBody(AppModel model, BlobStore blobs) : base(model)
    {
        _blobs = blobs;
        _blobs.PhaseChanged += OnPhase;
        _root.Children.Add(Ui.DialogHeader(Glyph.Chat, "Your comment", "Everyone on the server can read it."));
        _root.Children.Add(_notice);
        _mode.Items.Add(new SelectorBarItem { Text = "Write", IsSelected = true });
        _mode.Items.Add(new SelectorBarItem { Text = "Preview" });
        _mode.SelectionChanged += (_, _) => Refresh();
        _root.Children.Add(_mode);
        _root.Children.Add(_box);
        _preview.Background = Brand.Subtle;
        _root.Children.Add(_preview);
        var foot = Ui.Columns("*", "auto");
        foot.Children.Add(Ui.Caption("**bold**  *italic*  `code`  [link](https://…)  - list").At(0));
        foot.Children.Add(_count.At(1));
        _root.Children.Add(foot);
        _box.TextChanged += (_, _) =>
        {
            if (_syncing) return;
            _text = _box.Text.Replace("\r", "\n");
            Refresh();
        };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(_box, "Comment");
        Refresh();
    }

    public override FrameworkElement Root => _root;

    public override double Width => 520;

    private void OnPhase(object? sender, BlobPhaseChangedEventArgs e) => Mark();

    public override void Dispose()
    {
        _blobs.PhaseChanged -= OnPhase;
        base.Dispose();
    }

    private string? Current => Model.SelfUser is { } me ? CommentSource.Text(me, _blobs) : null;

    private string Value => _text ?? Current ?? "";

    private int Max => (int)(Model.State.Config?.MaxCommentLength ?? 0);

    private bool Over => Max > 0 && System.Text.Encoding.UTF8.GetByteCount(Value) > Max;

    private bool Dirty => _text is not null && _text != (Current ?? "");

    public override void Configure(ContentDialog d)
    {
        d.PrimaryButtonText = "Save";
        d.SecondaryButtonText = "Clear";
        d.CloseButtonText = "Cancel";
        d.DefaultButton = ContentDialogButton.Primary;
        d.PrimaryButtonClick += (_, e) =>
        {
            e.Cancel = true;
            Save(Value);
        };
        d.SecondaryButtonClick += (_, e) =>
        {
            e.Cancel = true;
            Save("");
        };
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
        if (Dialog is not { } d) return;
        var me = Model.SelfUser;
        d.IsPrimaryButtonEnabled = !_busy && Dirty && !Over && me is not null;
        d.IsSecondaryButtonEnabled = !_busy && me is not null && !((Current ?? "").Length == 0 && Value.Length == 0);
    }

    protected override void Refresh()
    {
        var me = Model.SelfUser;
        var loaded = me is null || Current is not null;
        _notice.Children.Clear();
        if (me is null) _notice.Children.Add(Ui.Notice(Glyph.Warning, "Not connected.", Brand.WarnBrush));
        var preview = _mode.SelectedItem == _mode.Items[1];
        _box.Visibility = preview ? Visibility.Collapsed : Visibility.Visible;
        _preview.Visibility = preview ? Visibility.Visible : Visibility.Collapsed;
        if (_box.Text.Replace("\r", "\n") != Value)
        {
            _syncing = true;
            _box.Text = Value;
            _syncing = false;
        }
        _box.IsEnabled = loaded && !_busy;
        _box.PlaceholderText = loaded ? "A few words about you…" : "Loading…";
        if (Over) _box.BorderBrush = Brand.DangerBrush;
        else _box.ClearValue(Control.BorderBrushProperty);
        if (preview)
        {
            _preview.Child = Value.Trim().Length == 0
                ? Ui.Text("Nothing to preview.", 14, color: Brand.Secondary)
                : Ui.Markdown(Value);
        }
        var bytes = System.Text.Encoding.UTF8.GetByteCount(Value);
        _count.Text = Max > 0 ? $"{bytes} / {Max} bytes" : "";
        _count.Foreground = Over ? Brand.DangerBrush : Brand.Secondary;
        UpdateButtons();
    }
}

public sealed class OtherCommentBody : LiveDialogBody
{
    private readonly uint _session;
    private readonly BlobStore _blobs;
    private readonly string _name;
    private readonly StackPanel _root = new() { Spacing = 10 };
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

    public override FrameworkElement Root => _root;

    private void OnPhase(object? sender, BlobPhaseChangedEventArgs e) => Mark();

    public override void Dispose()
    {
        _blobs.PhaseChanged -= OnPhase;
        base.Dispose();
    }

    private bool Can => Model.Can(Neo.Core.Channel.RootId, Perm.ResetUserContent);

    public override void Configure(ContentDialog d)
    {
        d.CloseButtonText = "Close";
        d.DefaultButton = ContentDialogButton.Close;
        if (!Can) return;
        d.PrimaryButtonText = "Reset comment";
        d.SecondaryButtonText = "Reset avatar";
        d.PrimaryButtonClick += (_, e) =>
        {
            e.Cancel = true;
            Reset(comment: true);
        };
        d.SecondaryButtonClick += (_, e) =>
        {
            e.Cancel = true;
            Reset(comment: false);
        };
        UpdateButtons();
    }

    private void UpdateButtons()
    {
        if (Dialog is not { } d) return;
        var u = Model.State.Users.Get(_session);
        d.IsPrimaryButtonEnabled = !_busy && u is not null && Comments.Has(u);
        d.IsSecondaryButtonEnabled = !_busy && u?.AvatarHash is { Length: 32 };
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
        _root.Children.Clear();
        _root.Children.Add(Ui.DialogHeader(Glyph.Chat, $"{_name}’s comment",
            u is null ? $"{_name} has left the server." : "Their own words, as they set them."));
        FrameworkElement body;
        if (u is not null && Comments.Has(u))
        {
            var text = CommentSource.Text(u, _blobs);
            body = text is not null ? Ui.Markdown(text)
                : CommentSource.Failed(u, _blobs) ? Ui.Text("The comment could not be loaded.", 14, color: Brand.Secondary)
                : Ui.Text("Loading the comment…", 14, color: Brand.Secondary);
        }
        else
        {
            body = Ui.Text("No comment.", 14, color: Brand.Secondary);
        }
        _root.Children.Add(Ui.Card(body, 12));
        if (!Can)
            _root.Children.Add(Ui.Caption("Only users with Reset user content can clear someone else’s comment or avatar.", wrap: true));
        UpdateButtons();
    }
}

/// <summary>
/// Your avatar: the picture everyone sees next to your name, or initials.
/// The shell of the Mac's AvatarEditor: Remove works; choosing, cropping and
/// fitting a picture need the image codec.
/// TODO(Phase 3, avatars): a WIC IImageCodec, the file picker and drop, the
/// round crop with drag and zoom (AvatarImage.Crop), and Upload through
/// ProfileActions.UploadAvatarAsync.
/// </summary>
public sealed class AvatarBody : LiveDialogBody
{
    private readonly BlobStore _blobs;
    private readonly StackPanel _root = new() { Spacing = 12 };
    private bool _busy;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.State) };

    public AvatarBody(AppModel model, BlobStore blobs) : base(model)
    {
        _blobs = blobs;
        Refresh();
    }

    public override FrameworkElement Root => _root;

    public override double Width => 500;

    public override void Configure(ContentDialog d)
    {
        d.PrimaryButtonText = "Upload";
        d.SecondaryButtonText = "Remove";
        d.CloseButtonText = "Cancel";
        d.IsPrimaryButtonEnabled = false;
        d.SecondaryButtonClick += async (_, e) =>
        {
            e.Cancel = true;
            _busy = true;
            UpdateButtons();
            if (await ProfileActions.RemoveAvatarAsync(Model) is CommandResult.Success) Model.CloseDialog();
            _busy = false;
            UpdateButtons();
        };
        UpdateButtons();
    }

    private void UpdateButtons()
    {
        if (Dialog is not { } d) return;
        d.IsSecondaryButtonEnabled = !_busy && Model.SelfUser?.AvatarHash is { Length: 32 };
    }

    protected override void Refresh()
    {
        _ = _blobs;
        _root.Children.Clear();
        _root.Children.Add(Ui.DialogHeader(Glyph.Avatar, "Change Avatar", "A picture everyone on the server sees next to your name."));
        var crop = new Border
        {
            Width = 220,
            Height = 220,
            CornerRadius = new CornerRadius(8),
            Background = Brand.Subtle,
            Child = Ui.VStack(8,
                Ui.Icon(Glyph.Avatar, 40, Brand.Secondary),
                Ui.Text("No picture chosen", 13, color: Brand.Secondary)),
        };
        ((StackPanel)crop.Child).HorizontalAlignment = HorizontalAlignment.Center;
        ((StackPanel)crop.Child).VerticalAlignment = VerticalAlignment.Center;
        var side = Ui.VStack(12);
        if (Model.SelfUser is { } me)
        {
            side.Children.Add(Ui.HStack(10, AvatarView.For(me, null, 52),
                Ui.VStack(0, Ui.Caption("Now"), Ui.Text(me.Name, 15, FontWeights.SemiBold))));
        }
        var choose = Ui.Button("Choose Image…", () => { }, enabled: false);
        side.Children.Add(choose);
        side.Children.Add(Ui.Caption("PNG, JPEG, BMP, GIF or TIFF. Choosing a picture comes with the Windows image codec in the next update.", wrap: true));
        side.Width = 200;
        var g = Ui.Columns("auto", "*");
        g.ColumnSpacing = 16;
        g.Children.Add(crop.At(0));
        g.Children.Add(side.At(1));
        _root.Children.Add(g);
        UpdateButtons();
    }
}
