// The header bar (the Windows TitleBar.cs, the Mac's toolbar): the app name
// and the server you are on, then the Server and Whisper menus (rebuilt each
// time they open, so they always show the current permissions and targets),
// a Members toggle and a Settings button.

using Neo.Core;

namespace Neo.Linux.App;

public sealed class TitleBar : View
{
    private readonly Adw.HeaderBar _bar = Adw.HeaderBar.New();
    private readonly Adw.WindowTitle _title = Adw.WindowTitle.New("Mumble Neo", "");
    private readonly Gtk.MenuButton _server = Gtk.MenuButton.New();
    private readonly Gtk.MenuButton _whisper = Gtk.MenuButton.New();
    private readonly Adw.ButtonContent _whisperContent = Adw.ButtonContent.New();
    private readonly Gtk.ToggleButton _members = Gtk.ToggleButton.New();
    private readonly Gtk.Button _tree;
    private bool _syncing;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string>
    {
        nameof(AppModel.State), nameof(AppModel.WhisperTarget), nameof(AppModel.ShowMembers), nameof(AppModel.Address),
    };

    public TitleBar(AppModel model, Action openSettings) : base(model)
    {
        _bar.TitleWidget = _title;

        _tree = Ui.IconButton("sidebar-show-symbolic", "Channels", () => NeoApp.Current?.Window?.Workspace?.ToggleTree());
        _bar.PackStart(_tree);

        var serverContent = Adw.ButtonContent.New();
        serverContent.IconName = Icon.Server;
        serverContent.Label = "Server";
        _server.Child = serverContent;
        _server.TooltipText = "Server";
        _server.Popover = MenuPopover.Dynamic(() => Menus.ServerMenu(Model.State, Model.Address), e => MenuActions.Perform(e.Action!, Model, openSettings));

        _whisperContent.IconName = Icon.Wave;
        _whisper.Child = _whisperContent;
        _whisper.Popover = MenuPopover.Dynamic(
            () => Menus.WhisperMenu(Model.State, Model.Settings.Settings.VoiceTargets, Model.WhisperTarget, Model.SelectedUser),
            e => MenuActions.Perform(e.Action!, Model, openSettings));

        _members.IconName = Icon.Members;
        _members.TooltipText = "Members";
        _members.OnToggled += (_, _) =>
        {
            if (!_syncing) Model.ShowMembers = _members.Active;
        };

        var settings = Ui.IconButton(Icon.Settings, "Settings", openSettings);
        _bar.PackEnd(settings);
        _bar.PackEnd(_members);
        _bar.PackEnd(_whisper);
        _bar.PackEnd(_server);
        Refresh(new HashSet<string>());
    }

    public override Gtk.Widget Root => _bar;

    /// <summary>Open the Whisper menu as a click would (test mode's whisper-menu). False when it is hidden (not connected).</summary>
    public bool OpenWhisperMenu()
    {
        if (!_whisper.Visible) return false;
        _whisper.Popup();
        return true;
    }

    public void CloseWhisperMenu() => _whisper.Popdown();

    /// <summary>Whether the Whisper menu is on screen (test mode).</summary>
    public bool WhisperMenuOpen => _whisper.Popover?.GetMapped() == true;

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        var s = Model.State;
        var connected = s.Synced;
        _title.Subtitle = connected ? (s.Config?.ServerName is { Length: > 0 } n ? n : Model.Address) : "";
        _server.Visible = connected;
        _whisper.Visible = connected;
        _members.Visible = connected;
        _tree.Visible = connected;
        var bindings = Model.Settings.Settings.VoiceTargets;
        var latched = Model.WhisperTarget != 0 ? bindings.FirstOrDefault(b => (uint)b.Id == Model.WhisperTarget) : null;
        _whisperContent.Label = Menus.WhisperLabel(latched);
        if (latched is null) _whisper.RemoveCssClass("neo-accent");
        else _whisper.AddCssClass("neo-accent");
        _whisper.TooltipText = Menus.WhisperLabel(latched);
        _syncing = true;
        _members.Active = Model.ShowMembers;
        _syncing = false;
    }
}
