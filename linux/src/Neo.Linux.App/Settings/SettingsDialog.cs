// Settings (the Windows Settings/SettingsWindow.cs, macos SettingsView.swift):
// an AdwPreferencesDialog with the ten panes of Neo.Shell SettingsPanes.

using Neo.Core;

namespace Neo.Linux.App;

public sealed class SettingsDialog
{
    private readonly AppServices _app;
    private readonly Adw.PreferencesDialog _dialog = Adw.PreferencesDialog.New();
    private readonly Dictionary<SettingsPane, Adw.PreferencesPage> _pages = [];

    /// <summary>The dialog closed.</summary>
    public event Action? Closed;

    public Adw.PreferencesDialog Dialog => _dialog;

    public SettingsDialog(AppServices app, SettingsPane pane)
    {
        _app = app;
        foreach (var p in SettingsPanes.All)
        {
            var page = Adw.PreferencesPage.New();
            page.Title = p.Title();
            page.Name = p.ToString();
            _pages[p] = page;
            _dialog.Add(page);
        }
        _dialog.OnClosed += (_, _) => Closed?.Invoke();
        Show(pane);
    }

    public void Present(Gtk.Widget parent) => _dialog.Present(parent);

    public void Show(SettingsPane pane) => _dialog.VisiblePageName = pane.ToString();

    public void Close() => _dialog.Close();
}
