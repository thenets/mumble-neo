// The main window (the Windows MainWindow.cs, the Mac's RootView/MainView):
// an AdwApplicationWindow with a header bar carrying the Server and Whisper
// menus, Members and Settings (TitleBar.cs), then the join view until a sync
// and the workspace after it: channel tree | chat | member panel (two
// AdwOverlaySplitViews), the voice dock under the chat, the connection banner
// and toasts on top, the update bar (Updates.cs) under the header bar, and
// the dialogs (DialogPresenter).

using Neo.Core;

namespace Neo.Linux.App;

public sealed class MainWindow : IDisposable
{
    private readonly AppServices _app;
    private readonly AppModel _model;
    private readonly Adw.ApplicationWindow _window;
    private readonly Gtk.Box _body = Ui.VBox(0);
    private readonly TitleBar _titleBar;
    private readonly ToastStack _toasts;
    private readonly DialogPresenter _dialogs;
    private readonly WindowKeys _keys;
    private readonly List<View> _views = [];
    private bool? _showingWorkspace;

    public Adw.ApplicationWindow Window => _window;

    /// <summary>The workspace while joined (test mode finds rows there).</summary>
    public Workspace? Workspace { get; private set; }

    public TitleBar TitleBar => _titleBar;

    /// <summary>The window's key handling (test mode's sendkey).</summary>
    public WindowKeys Keys => _keys;

    /// <summary>The DialogRoute dialogs (test mode reads the open one).</summary>
    public DialogPresenter Dialogs => _dialogs;

    private bool? _focusOverride;

    /// <summary>Test mode's "focus on|off" (ChatDesktop): overrides the real focus while set.</summary>
    public bool? FocusOverride
    {
        get => _focusOverride;
        set
        {
            _focusOverride = value;
            UpdateFocus();
        }
    }

    /// <param name="banner">The update bar (UpdateUi), under the header bar.</param>
    public MainWindow(Adw.Application application, AppServices app, Action openSettings, Gtk.Widget? banner = null)
    {
        _app = app;
        _model = app.Model;
        _window = Adw.ApplicationWindow.New(application);
        _window.Title = "Mumble Neo";
        var (w, h) = app.Launch.Frame is { } f ? (f.W, f.H) : app.Launch.Size ?? (1100, 720);
        _window.SetDefaultSize(w, h);
        _window.WidthRequest = 360;
        _window.HeightRequest = 400;

        _titleBar = new TitleBar(_model, openSettings);
        var toolbar = Adw.ToolbarView.New();
        toolbar.AddTopBar(_titleBar.Root);
        if (banner is not null) toolbar.AddTopBar(banner);
        _body.Vexpand = true;
        _body.Hexpand = true;
        var overlay = Gtk.Overlay.New();
        overlay.Child = _body;
        _toasts = new ToastStack(_model);
        overlay.AddOverlay(_toasts.Root);
        toolbar.Content = overlay;
        _window.Content = toolbar;

        _dialogs = new DialogPresenter(app, () => _window);
        _model.PropertyChanged += OnModelChanged;
        // AppModel.WindowFocused (the chat's read state): the window is active.
        _window.OnNotify += (_, e) =>
        {
            var name = e.Pspec.GetName();
            if (name is "is-active" or "visible") UpdateFocus();
            // Camera pictures stop arriving a while after the window is hidden or minimised (AppModel.WindowHidden).
            if (name is "visible" or "suspended") UpdateHidden();
            // Fold the panels into overlays when the window is too narrow for three columns.
            if (name is "default-width" or "maximized" or "fullscreened") FitWorkspace();
        };
        // M, D, the push-to-talk and voice-target keys (KeyRouter).
        _keys = new WindowKeys(app.Keys, _window);
        ShowBody();
        UpdateFocus();
    }

    public void Present() => _window.Present();

    private void OnModelChanged(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(AppModel.State) && _showingWorkspace != _model.State.Synced) ShowBody();
    }

    private void UpdateHidden()
    {
        var hidden = !_window.Visible || _window.Suspended;
        if (_model.WindowHidden != hidden) _model.WindowHidden = hidden;
    }

    private void UpdateFocus()
    {
        var focused = ChatDesktopLogic.Focused(_focusOverride, _window.IsActive, _window.Visible, minimized: false);
        if (_model.WindowFocused != focused) _model.WindowFocused = focused;
    }

    /// <summary>The join view until a sync, then the workspace.</summary>
    private void ShowBody()
    {
        var synced = _model.State.Synced;
        if (_showingWorkspace == synced) return;
        _showingWorkspace = synced;
        foreach (var v in _views) v.Dispose();
        _views.Clear();
        Workspace = null;
        Ui.Clear(_body);
        View main = synced ? (Workspace = new Workspace(_app)) : new JoinView(_app);
        _views.Add(main);
        main.Root.Vexpand = true;
        _body.Append(main.Root);
        FitWorkspace();
    }

    private void FitWorkspace()
    {
        var width = _window.GetWidth() > 0 && (_window.Maximized || _window.Fullscreened) ? _window.GetWidth() : _window.DefaultWidth;
        Workspace?.Fit(width);
    }

    public void Dispose()
    {
        _model.PropertyChanged -= OnModelChanged;
        _keys.Dispose();
        _dialogs.Dispose();
        _toasts.Dispose();
        _titleBar.Dispose();
        foreach (var v in _views) v.Dispose();
        _views.Clear();
    }
}

/// <summary>
/// The signed-in layout: channel tree | chat (connection banner, chat, voice
/// dock) | member panel, which the Members button collapses. Two
/// AdwOverlaySplitViews: they fold into overlays on a narrow window.
/// </summary>
public sealed class Workspace : View
{
    private readonly Adw.OverlaySplitView _outer = Adw.OverlaySplitView.New();
    private readonly Adw.OverlaySplitView _inner = Adw.OverlaySplitView.New();
    private readonly List<View> _children = [];
    private readonly AppServices _app;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.ShowMembers) };

    public ChannelSidebar Sidebar { get; }
    public ChatView Chat { get; }
    public MemberPanel Members { get; }
    public VoiceDock Dock { get; }
    public CameraGridView Cameras { get; }

    private readonly Gtk.Paned _split = Gtk.Paned.New(Gtk.Orientation.Vertical);
    private bool _fitPending;

    public Workspace(AppServices app) : base(app.Model)
    {
        _app = app;
        Sidebar = Add(new ChannelSidebar(app));
        _outer.Sidebar = Sidebar.Root;
        _outer.MinSidebarWidth = 220;
        _outer.MaxSidebarWidth = 280;
        _outer.SidebarWidthFraction = 0.24;
        _outer.EnableHideGesture = true;
        _outer.EnableShowGesture = true;

        var center = Ui.VBox(0);
        var banner = Add(new ConnectionBanner(app.Model));
        center.Append(banner.Root);
        Chat = Add(new ChatView(app));
        Chat.Root.Vexpand = true;
        // The camera grid above the chat while it has tiles; the handle resizes it.
        Cameras = Add(new CameraGridView(app));
        _split.StartChild = Cameras.Root;
        _split.EndChild = Chat.Root;
        _split.ShrinkStartChild = true;
        _split.ShrinkEndChild = false;
        _split.Vexpand = true;
        Cameras.Changed += FitCameras;
        FitCameras();
        center.Append(_split);
        Dock = Add(new VoiceDock(app));
        center.Append(Dock.Root);

        Members = Add(new MemberPanel(app));
        _inner.Sidebar = Members.Root;
        _inner.SidebarPosition = Gtk.PackType.End;
        _inner.MinSidebarWidth = 230;
        _inner.MaxSidebarWidth = 290;
        _inner.SidebarWidthFraction = 0.26;
        _inner.Content = center;
        _outer.Content = _inner;
        _outer.Vexpand = true;
        Refresh(new HashSet<string>());
    }

    private T Add<T>(T v) where T : View
    {
        _children.Add(v);
        return v;
    }

    public override Gtk.Widget Root => _outer;

    private int _lastWidth;

    /// <summary>Collapse the split views on a narrow window (no AdwBreakpoint needed: called from the size allocation).</summary>
    public void Fit(int width)
    {
        if (width == _lastWidth || width <= 0) return;
        _lastWidth = width;
        var narrowMembers = width < 900;
        var narrowTree = width < 640;
        if (_inner.Collapsed != narrowMembers)
        {
            _inner.Collapsed = narrowMembers;
            if (narrowMembers) Model.ShowMembers = false;
        }
        if (_outer.Collapsed != narrowTree) _outer.Collapsed = narrowTree;
    }

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        _inner.ShowSidebar = Model.ShowMembers;
    }

    /// <summary>Give the camera grid its share of the column (on new tiles, an enlarged one or none).</summary>
    private void FitCameras()
    {
        if (!Cameras.HasTiles) return;
        var h = _split.GetHeight();
        if (h <= 0 || !_split.GetMapped())
        {
            // Not allocated yet: try again shortly.
            if (_fitPending) return;
            _fitPending = true;
            AppServices.After(50, () =>
            {
                _fitPending = false;
                if (!Disposed) FitCameras();
            });
            return;
        }
        _fitPending = false;
        _split.Position = CameraPixels.GridHeight(h, Cameras.Focused);
    }

    /// <summary>Show or hide the channel tree (the header's sidebar button, when folded).</summary>
    public void ToggleTree() => _outer.ShowSidebar = !_outer.ShowSidebar;

    public override void Dispose()
    {
        base.Dispose();
        foreach (var c in _children) c.Dispose();
    }
}

/// <summary>While the session is lost: reconnecting in n s, with Retry now (MainView.swift ConnectionBanner).</summary>
public sealed class ConnectionBanner : View
{
    private readonly Adw.Banner _banner = Adw.Banner.New("Connection lost.");
    private uint _tick;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.State) };

    public ConnectionBanner(AppModel model) : base(model)
    {
        _banner.ButtonLabel = "Retry Now";
        _banner.OnButtonClicked += (_, _) => Model.RetryNow();
        Refresh(new HashSet<string>());
    }

    public override Gtk.Widget Root => _banner;

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        if (Model.State.Status is ConnectionStatus.Reconnecting(var attempt, var retryAt, var lastError))
        {
            var secs = Math.Max(0, (int)Math.Ceiling(retryAt / 1000 - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() / 1000.0));
            _banner.Title = Ui.Escape($"Connection lost. Reconnecting{(secs > 0 ? $" in {secs} s" : "…")} · {lastError.Message} Attempt {attempt}.");
            _banner.Revealed = true;
            if (_tick == 0)
            {
                _tick = GLib.Functions.TimeoutAdd(GLib.Constants.PRIORITY_DEFAULT, 1000, () =>
                {
                    if (Disposed) return false;
                    Mark("tick");
                    return true;
                });
            }
        }
        else
        {
            _banner.Revealed = false;
            StopTick();
        }
    }

    private void StopTick()
    {
        if (_tick != 0) GLib.Functions.SourceRemove(_tick);
        _tick = 0;
    }

    public override void Dispose()
    {
        StopTick();
        base.Dispose();
    }
}

/// <summary>The toasts, top centre, at most four (MainView.swift ToastStack); the model times them out.</summary>
public sealed class ToastStack : View
{
    private readonly Gtk.Box _panel = Ui.VBox(6);

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.Toasts) };

    public ToastStack(AppModel model) : base(model)
    {
        _panel.Halign = Gtk.Align.Center;
        _panel.Valign = Gtk.Align.Start;
        Refresh(new HashSet<string>());
    }

    public override Gtk.Widget Root => _panel;

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        GirLifetime.Clear(_panel);
        foreach (var t in Model.Toasts)
        {
            var error = t.Kind == ToastKind.Error;
            var id = t.Id;
            var text = Ui.Text(t.Message, wrap: true);
            text.MaxWidthChars = 60;
            var row = Ui.HBox(10,
                Ui.Icon(error ? Icon.Warning : Icon.Info, 16, error ? "neo-danger" : "neo-accent"),
                text,
                Ui.IconButton(Icon.Close, "Dismiss", () => Model.DismissToast(id), "flat circular"));
            row.AddCssClass("osd");
            row.AddCssClass("neo-toast");
            _panel.Append(row);
        }
        _panel.Visible = Model.Toasts.Count > 0;
    }
}
