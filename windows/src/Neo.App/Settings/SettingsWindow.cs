// The Settings window (macos/Sources/NeoUI/SettingsView.swift and
// VoiceSettings.swift): the sections of web/src/settings/schema.ts v13 that
// apply natively, in a NavigationView over eleven panes. Every control writes
// the stored Settings (SettingsStore); AppServices pushes audio settings into
// the engine on every change. Fields that do not apply yet stay in storage
// untouched.

using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Neo.Core;

namespace Neo.App;

/// <summary>The panes' icons (SettingsPane, its order and titles: Neo.Shell's SettingsPanes).</summary>
public static class SettingsPaneGlyphs
{
    public static string Glyph(this SettingsPane p) => p switch
    {
        SettingsPane.Profile => global::Neo.App.Glyph.Person,
        SettingsPane.Voice => global::Neo.App.Glyph.Mic,
        SettingsPane.Playback => global::Neo.App.Glyph.Speaker,
        SettingsPane.Video => global::Neo.App.Glyph.Camera,
        SettingsPane.Shortcuts => global::Neo.App.Glyph.Keyboard,
        SettingsPane.Chat => global::Neo.App.Glyph.Chat,
        SettingsPane.Appearance => global::Neo.App.Glyph.Palette,
        SettingsPane.Identity => global::Neo.App.Glyph.Key,
        SettingsPane.Tokens => global::Neo.App.Glyph.Ticket,
        SettingsPane.Connection => global::Neo.App.Glyph.Network,
        _ => global::Neo.App.Glyph.Pulse,
    };
}

public sealed class SettingsWindow : Window
{
    private readonly AppServices _app;
    private readonly AppModel _model;
    private readonly Grid _root = new();
    private readonly NavigationView _nav = new()
    {
        PaneDisplayMode = NavigationViewPaneDisplayMode.Left,
        IsBackButtonVisible = NavigationViewBackButtonVisible.Collapsed,
        IsSettingsVisible = false,
        IsPaneToggleButtonVisible = false,
        OpenPaneLength = 220,
        IsTitleBarAutoPaddingEnabled = false,
    };
    private readonly ScrollViewer _scroll = new() { Padding = new Thickness(28, 8, 28, 28) };
    private SettingsPane _pane;
    private SettingsPaneView? _view;
    private bool _queued;

    public SettingsWindow(AppServices app, SettingsPane pane)
    {
        _app = app;
        _model = app.Model;
        _pane = pane;
        Title = "Mumble Neo Settings";
        SystemBackdrop = new MicaBackdrop();
        AppWindow.Resize(new Windows.Graphics.SizeInt32(900, 640));
        foreach (var p in SettingsPanes.All)
        {
            _nav.MenuItems.Add(new NavigationViewItem
            {
                Content = p.Title(),
                Icon = new FontIcon { Glyph = p.Glyph() },
                Tag = p,
            });
        }
        _nav.SelectionChanged += (_, e) =>
        {
            if (e.SelectedItem is NavigationViewItem { Tag: SettingsPane p } && p != _pane) Show(p);
        };
        _nav.Content = _scroll;
        _root.Children.Add(_nav);
        Content = _root;
        _root.RequestedTheme = Themes.Element(app.Launch.Appearance) ?? Themes.Element(_model.Settings.Settings.Theme);
        // NavigationView's content layer is a shared brush whose colour is a
        // {ThemeResource} resolved for the application's theme: under the other
        // theme it is a grey slab over the pane. Its own per-theme copies follow
        // this window's theme.
        Brand.ThemeBrushes(_nav, ("NavigationViewContentBackground", "LayerFillColorDefault"),
            ("NavigationViewContentGridBorderBrush", "CardStrokeColorDefault"));
        _root.Loaded += (_, _) => Show(_pane);
        _root.ActualThemeChanged += (_, _) => Show(_pane);
        _model.Settings.Changed += OnSettings;
        _model.PropertyChanged += OnModel;
        _app.Devices.Changed += OnDevices;
        _app.Keys.PlanChanged += OnPlan;
        if (App.Current.Updates is { } updates) updates.Changed += OnUpdates;
        Closed += (_, _) =>
        {
            // Closing the window ends the loopback test, as leaving its pane does.
            if (_pane == SettingsPane.Diagnostics) _app.Keys.Keys.SetLoopback(false);
            _view?.Dispose();
            _model.Settings.Changed -= OnSettings;
            _model.PropertyChanged -= OnModel;
            _app.Devices.Changed -= OnDevices;
            _app.Keys.PlanChanged -= OnPlan;
            if (App.Current.Updates is { } u) u.Changed -= OnUpdates;
        };
    }

    /// <summary>The updater's status or preferences changed: the Connection pane's Updates section follows.</summary>
    private void OnUpdates()
    {
        if (_pane != SettingsPane.Connection || _queued) return;
        _queued = true;
        DispatcherQueue.TryEnqueue(() =>
        {
            _queued = false;
            Show(_pane);
        });
    }

    /// <summary>Devices came or went: the panes with device pickers or the engine report are drawn again.</summary>
    private void OnDevices()
    {
        if (_pane is SettingsPane.Voice or SettingsPane.Playback or SettingsPane.Diagnostics) DispatcherQueue.TryEnqueue(() => Show(_pane));
    }

    /// <summary>The global keys' plan or errors changed: the Shortcuts pane's notes follow (no rebuild: a recorder may be listening).</summary>
    private void OnPlan() => _view?.Sync();

    private void OnSettings(object? sender, SettingsChangedEventArgs e)
    {
        if (e.OldValue.Theme != e.NewValue.Theme && _app.Launch.Appearance is null) _root.RequestedTheme = Themes.Element(e.NewValue.Theme);
        // The voice target rows are built per binding: a new list redraws the pane.
        if (_pane == SettingsPane.Shortcuts && e.OldValue.VoiceTargets.Count != e.NewValue.VoiceTargets.Count)
        {
            DispatcherQueue.TryEnqueue(() => Show(_pane));
            return;
        }
        _view?.Sync();
    }

    private void OnModel(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        if (!_pane.IsLive() || _queued) return;
        if (e.PropertyName is not (nameof(AppModel.State) or nameof(AppModel.Stats) or nameof(AppModel.Identity) or nameof(AppModel.Mic)
            or nameof(AppModel.TransmitTarget) or nameof(AppModel.Address))) return;
        _queued = true;
        DispatcherQueue.TryEnqueue(() =>
        {
            _queued = false;
            Show(_pane);
        });
    }

    /// <summary>Scroll the pane to its end (test mode's screenshots).</summary>
    public void ScrollToEnd() => _scroll.ChangeView(null, _scroll.ScrollableHeight, null, true);

    /// <summary>Show a pane (and select it in the list).</summary>
    public void Show(SettingsPane pane)
    {
        Brand.CurrentTheme = _root.ActualTheme == ElementTheme.Dark ? ElementTheme.Dark : ElementTheme.Light;
        Brand.ApplyCaption(this, Brand.IsDark);
        var offset = pane == _pane ? _scroll.VerticalOffset : 0;
        if (pane != _pane && _pane == SettingsPane.Diagnostics) _app.Keys.Keys.SetLoopback(false); // leaving the pane ends the test
        _pane = pane;
        _nav.SelectedItem = _nav.MenuItems.OfType<NavigationViewItem>().First(i => (SettingsPane)i.Tag == pane);
        _view?.Dispose();
        _view = new SettingsPaneView(_app, pane);
        var page = Ui.VStack(0, Ui.Text(pane.Title(), 28, Microsoft.UI.Text.FontWeights.SemiBold), _view.Root);
        page.MaxWidth = 760;
        page.HorizontalAlignment = HorizontalAlignment.Left;
        _scroll.Content = page;
        if (offset > 0) DispatcherQueue.TryEnqueue(() => _scroll.ChangeView(null, offset, null, true));
    }
}
