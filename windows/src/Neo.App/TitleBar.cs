// The custom title bar (the Mac's NSToolbar, ToolbarController.swift and
// ToolbarModel.swift): the app name and the server you are on, then the
// Server and Whisper menus (rebuilt each time they open, so they always show
// the current permissions and targets), a Members toggle and a Settings
// button, left of the system's caption buttons.

using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Neo.Core;

namespace Neo.App;

public sealed class TitleBar : View
{
    private readonly Grid _grid = Ui.Columns("*", "auto", "140");
    private readonly TextBlock _subtitle = Ui.Caption("");
    private readonly DropDownButton _server;
    private readonly DropDownButton _whisper;
    private readonly TextBlock _whisperText = Ui.Text("", 13);
    private readonly FontIcon _whisperIcon = Ui.Icon(Glyph.Wave, 14);
    private readonly ToggleButton _members;
    private bool _syncing;

    /// <summary>The element the window drags by (everything left of the buttons).</summary>
    public FrameworkElement DragRegion { get; }

    /// <summary>The main window's title bar (test mode opens its Whisper menu for a screenshot).</summary>
    public static TitleBar? Current { get; private set; }

    public TitleBar(AppModel model, Action openSettings) : base(model)
    {
        _grid.Height = 48;
        var drag = new Grid { Background = Brand.Transparent };
        var title = Ui.HStack(10,
            Ui.Icon(Glyph.Headphones, 16, Brand.AccentBrush),
            Ui.Text("Mumble Neo", 13, FontWeights.SemiBold),
            _subtitle);
        title.Margin = new Thickness(16, 0, 0, 0);
        title.VerticalAlignment = VerticalAlignment.Center;
        drag.Children.Add(title);
        DragRegion = drag;
        _grid.Children.Add(drag.At(0));

        _server = new DropDownButton
        {
            Content = Ui.HStack(8, Ui.Icon(Glyph.Server, 14), Ui.Text("Server", 13)),
            Flyout = MenuBuilder.Dynamic(
                () => Menus.ServerMenu(Model.State, Model.Address), e => MenuActions.Perform(e.Action!, Model, openSettings)),
        };
        _server.Tip("Server");
        _whisper = new DropDownButton
        {
            Content = Ui.HStack(8, _whisperIcon, _whisperText),
            Flyout = MenuBuilder.Dynamic(
                () => Menus.WhisperMenu(Model.State, Model.Settings.Settings.VoiceTargets, Model.WhisperTarget, Model.SelectedUser),
                e => MenuActions.Perform(e.Action!, Model, openSettings)),
        };
        _members = new ToggleButton { Content = Ui.Icon(Glyph.Members, 14), Padding = new Thickness(10, 6, 10, 6) };
        _members.Tip("Members");
        _members.Click += (_, _) =>
        {
            if (!_syncing) Model.ShowMembers = _members.IsChecked == true;
        };
        var settings = new Button { Content = Ui.Icon(Glyph.Settings, 14), Padding = new Thickness(10, 6, 10, 6) };
        settings.Tip("Settings");
        settings.Click += (_, _) => openSettings();

        var buttons = Ui.HStack(6, _server, _whisper, _members, settings);
        buttons.VerticalAlignment = VerticalAlignment.Center;
        buttons.Margin = new Thickness(8, 0, 8, 0);
        foreach (var b in buttons.Children.OfType<Control>())
        {
            b.Background = Brand.Transparent;
            b.BorderBrush = Brand.Transparent;
            b.Height = 34;
        }
        _grid.Children.Add(buttons.At(1));
        _grid.Loaded += (_, _) => FitCaptionInset();
        Refresh(new HashSet<string>());
        Current = this;
    }

    /// <summary>Open the Whisper menu as a click would (test mode's whisper-menu). False when it is hidden (not connected).</summary>
    public bool OpenWhisperMenu()
    {
        if (_whisper.Visibility != Visibility.Visible || _whisper.XamlRoot is null) return false;
        // Drawn inside the window's own content (not a separate popup window), so PrintWindow sees it.
        _whisper.Flyout.ShouldConstrainToRootBounds = true;
        _whisper.Flyout.ShowAt(_whisper, new FlyoutShowOptions { Placement = FlyoutPlacementMode.BottomEdgeAlignedRight });
        return true;
    }

    public bool WhisperMenuOpen => _whisper.Flyout.IsOpen;

    public void CloseWhisperMenu() => _whisper.Flyout.Hide();

    public override void Dispose()
    {
        if (ReferenceEquals(Current, this)) Current = null;
        base.Dispose();
    }

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string>
    {
        nameof(AppModel.State), nameof(AppModel.WhisperTarget), nameof(AppModel.ShowMembers), nameof(AppModel.Address),
    };

    public override FrameworkElement Root => _grid;

    /// <summary>Leave room for the caption buttons (AppWindow.TitleBar.RightInset, in physical pixels).</summary>
    private void FitCaptionInset()
    {
        if (_grid.XamlRoot is not { } root) return;
        var window = Microsoft.UI.Windowing.AppWindow.GetFromWindowId(root.ContentIslandEnvironment.AppWindowId);
        if (window?.TitleBar.RightInset is int inset && inset > 0)
            _grid.ColumnDefinitions[2].Width = new GridLength(inset / root.RasterizationScale);
    }

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        var s = Model.State;
        var connected = s.Synced;
        _subtitle.Text = connected ? (s.Config?.ServerName is { Length: > 0 } n ? n : Model.Address) : "";
        var vis = connected ? Visibility.Visible : Visibility.Collapsed;
        _server.Visibility = vis;
        _whisper.Visibility = vis;
        _members.Visibility = vis;
        var bindings = Model.Settings.Settings.VoiceTargets;
        var latched = Model.WhisperTarget != 0 ? bindings.FirstOrDefault(b => (uint)b.Id == Model.WhisperTarget) : null;
        _whisperText.Text = Menus.WhisperLabel(latched);
        _whisperIcon.Foreground = latched is null ? Brand.Primary : Brand.AccentBrush;
        _whisperText.Foreground = latched is null ? Brand.Primary : Brand.AccentBrush;
        _whisper.Tip(Menus.WhisperLabel(latched));
        _syncing = true;
        _members.IsChecked = Model.ShowMembers;
        _syncing = false;
    }
}
