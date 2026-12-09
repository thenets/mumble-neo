// Settings (the Windows Settings/SettingsWindow.cs, macos SettingsView.swift):
// an AdwPreferencesDialog with the eleven panes of Neo.Shell SettingsPanes, each
// an AdwPreferencesPage whose groups SettingsPaneView builds
// (SettingsPages.cs). Every control writes the stored Settings; AppServices
// pushes audio settings into the engine on every change, and NeoApp applies
// the theme.
//
// Controls follow the settings in place (Sync). A pane is built again when
// what it lists changes: the live panes (Identity, Tokens, Connection,
// Diagnostics) on model changes, Connection also on the updater's, the device pickers when devices come or go,
// Shortcuts when the voice targets change, Tokens when the tokens or the
// server do. Only the page on screen is rebuilt at once (coalesced, keeping
// its scroll); another is marked and rebuilt when it is shown.

using System.ComponentModel;
using Neo.Core;

namespace Neo.Linux.App;

public sealed class SettingsDialog
{
    private readonly AppServices _app;
    private readonly AppModel _model;
    private readonly Adw.PreferencesDialog _dialog = Adw.PreferencesDialog.New();
    private readonly Dictionary<SettingsPane, Adw.PreferencesPage> _pages = [];
    private readonly Dictionary<SettingsPane, SettingsPaneView> _views = [];
    private readonly HashSet<SettingsPane> _dirty = [];
    private readonly SynchronizationContext? _context = SynchronizationContext.Current;
    private SettingsPane _visible;
    private bool _queued;
    private bool _closed;
    private UpdateUi? _updates;

    /// <summary>The dialog closed.</summary>
    public event Action? Closed;

    public Adw.PreferencesDialog Dialog => _dialog;

    public SettingsDialog(AppServices app, SettingsPane pane)
    {
        _app = app;
        _model = app.Model;
        _dialog.Title = "Settings";
        _dialog.ContentWidth = 760;
        _dialog.ContentHeight = 640;
        _app.Devices.Refresh();
        foreach (var p in SettingsPanes.All)
        {
            var page = Adw.PreferencesPage.New();
            page.Title = p.Title();
            page.Name = p.ToString();
            page.IconName = SettingsPaneView.IconOf(p);
            _pages[p] = page;
            Build(p);
            _dialog.Add(page);
        }
        _visible = pane;
        Show(pane);
        _dialog.OnNotify += OnDialogNotify;
        _model.Settings.Changed += OnSettings;
        _model.PropertyChanged += OnModel;
        _app.Devices.Changed += OnDevices;
        _app.Keys.PlanChanged += OnPlan;
        _app.Keys.Keys.PropertyChanged += OnKeys;
        _updates = NeoApp.Current?.Updates;
        if (_updates is not null) _updates.Changed += OnUpdates;
        _dialog.OnClosed += (_, _) => OnClosed();
    }

    public void Present(Gtk.Widget parent) => _dialog.Present(parent);

    public void Show(SettingsPane pane) => _dialog.VisiblePageName = pane.ToString();

    public void Close() => _dialog.Close();

    /// <summary>Scroll the pane on screen to its end (test mode's "open-settings &lt;pane&gt; end").</summary>
    public void ScrollToEnd()
    {
        if (_dialog.GetVisiblePage() is not { } page) return;
        foreach (var w in WindowShot.Tree(page))
        {
            if (w is Gtk.ScrolledWindow { Vadjustment: { } adj })
            {
                adj.Value = Math.Max(0, adj.Upper - adj.PageSize);
                return;
            }
        }
    }

    private void OnClosed()
    {
        if (_closed) return;
        _closed = true;
        // Closing ends the loopback test, as leaving its pane does.
        if (_visible == SettingsPane.Diagnostics) _app.Keys.Keys.SetLoopback(false);
        _dialog.OnNotify -= OnDialogNotify;
        _model.Settings.Changed -= OnSettings;
        _model.PropertyChanged -= OnModel;
        _app.Devices.Changed -= OnDevices;
        _app.Keys.PlanChanged -= OnPlan;
        _app.Keys.Keys.PropertyChanged -= OnKeys;
        if (_updates is not null) _updates.Changed -= OnUpdates;
        foreach (var v in _views.Values) v.Dispose();
        _views.Clear();
        Closed?.Invoke();
    }

    /// <summary>Build a pane's groups (again), keeping the page's scroll.</summary>
    private void Build(SettingsPane pane)
    {
        _dirty.Remove(pane);
        var page = _pages[pane];
        var scroll = FindScroll(page);
        var offset = scroll?.Vadjustment?.Value ?? 0;
        if (_views.Remove(pane, out var old))
        {
            foreach (var g in old.Groups) page.Remove(g);
            old.Dispose();
            foreach (var g in old.Groups) GirLifetime.Release(g);
        }
        SettingsPaneView view;
        try
        {
            view = new SettingsPaneView(_app, pane);
        }
        catch (Exception e)
        {
            // A pane that cannot draw this state stays empty; the rest of Settings goes on.
            Log.Error($"Settings {pane}", e);
            return;
        }
        _views[pane] = view;
        foreach (var g in view.Groups) page.Add(g);
        if (offset > 0 && scroll?.Vadjustment is { } adj)
        {
            GLib.Functions.IdleAdd(GLib.Constants.PRIORITY_DEFAULT_IDLE, () =>
            {
                adj.Value = Math.Min(offset, Math.Max(0, adj.Upper - adj.PageSize));
                return false;
            });
        }
    }

    private static Gtk.ScrolledWindow? FindScroll(Gtk.Widget w)
    {
        for (var c = w.GetFirstChild(); c is not null; c = c.GetNextSibling())
        {
            if (c is Gtk.ScrolledWindow s) return s;
            if (FindScroll(c) is { } found) return found;
        }
        return null;
    }

    /// <summary>A pane's content is stale: rebuilt on the next turn if it is on screen, else when it is shown.</summary>
    private void Invalidate(params SettingsPane[] panes)
    {
        if (_closed) return;
        foreach (var p in panes) _dirty.Add(p);
        if (!_dirty.Contains(_visible) || _queued) return;
        _queued = true;
        void Run(object? _)
        {
            _queued = false;
            if (!_closed && _dirty.Contains(_visible)) Build(_visible);
        }
        if (_context is { } c) c.Post(Run, null);
        else Run(null);
    }

    private void OnDialogNotify(GObject.Object sender, GObject.Object.NotifySignalArgs e)
    {
        if (e.Pspec.GetName() is not ("visible-page-name" or "visible-page")) return;
        var name = _dialog.VisiblePageName;
        if (!Enum.TryParse<SettingsPane>(name, out var pane) || pane == _visible) return;
        // Leaving Diagnostics ends the loopback test.
        if (_visible == SettingsPane.Diagnostics) _app.Keys.Keys.SetLoopback(false);
        _visible = pane;
        if (pane is SettingsPane.Voice or SettingsPane.Playback) _app.Devices.Refresh();
        if (_dirty.Contains(pane)) Build(pane);
    }

    /// <summary>The updater's status or preferences changed: the Connection pane's Updates section follows.</summary>
    private void OnUpdates() => Invalidate(SettingsPane.Connection);

    /// <summary>Devices came or went: the panes with device pickers or the engine report are built again.</summary>
    private void OnDevices() => Invalidate(SettingsPane.Voice, SettingsPane.Playback, SettingsPane.Diagnostics);

    /// <summary>The global keys' plan or errors changed: the Shortcuts notes follow (no rebuild: a recorder may be listening).</summary>
    private void OnPlan()
    {
        if (_views.TryGetValue(SettingsPane.Shortcuts, out var v)) v.Sync();
    }

    /// <summary>
    /// A key recorder listens: the dialog's type-to-search (a key controller
    /// on the dialog, ahead of the recorder) is off meanwhile, so a letter is
    /// recorded rather than searched for.
    /// </summary>
    private void OnKeys(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(TransmitKeys.Recording) && !_closed) _dialog.SearchEnabled = !_app.Keys.Keys.Recording;
    }

    private void OnSettings(object? sender, SettingsChangedEventArgs e)
    {
        var (o, n) = (e.OldValue, e.NewValue);
        // The voice target rows are built per binding: a new list redraws the pane.
        if (o.VoiceTargets.Count != n.VoiceTargets.Count || !o.VoiceTargets.Select(t => (t.Id, t.Label)).SequenceEqual(n.VoiceTargets.Select(t => (t.Id, t.Label))))
            Invalidate(SettingsPane.Shortcuts);
        if (!Equals(o.AccessTokens, n.AccessTokens) || o.DefaultAddress != n.DefaultAddress) Invalidate(SettingsPane.Tokens);
        foreach (var v in _views.Values) v.Sync();
    }

    private void OnModel(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is not (nameof(AppModel.State) or nameof(AppModel.Stats) or nameof(AppModel.Identity) or nameof(AppModel.Mic)
            or nameof(AppModel.TransmitTarget) or nameof(AppModel.Address))) return;
        Invalidate(SettingsPane.Identity, SettingsPane.Tokens, SettingsPane.Connection, SettingsPane.Diagnostics);
    }
}
