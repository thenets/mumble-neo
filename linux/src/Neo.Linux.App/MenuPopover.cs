// Menu entries (Neo.Shell Menus) drawn as a GTK popover (the Windows
// MenuBuilder.cs). Not a GtkPopoverMenu: its GMenu model cannot show a hint
// on the right of an item ("normal talk", "F5"), a danger colour or a
// heading note, and its actions would need registering per entry. A column
// of flat buttons in a popover looks the same and does all of it.

using Neo.Core;

namespace Neo.Linux.App;

public static class MenuPopover
{
    /// <summary>A popover whose entries are computed each time it opens.</summary>
    public static Gtk.Popover Dynamic(Func<IEnumerable<MenuEntry>> entries, Action<MenuEntry> pick)
    {
        var p = Gtk.Popover.New();
        p.AddCssClass("menu");
        p.HasArrow = false;
        p.OnShow += (_, _) => Fill(p, entries(), pick);
        return p;
    }

    /// <summary>A popover of local items (a label and what it does), computed each time it opens.</summary>
    public static Gtk.Popover Dynamic(Func<IEnumerable<(MenuEntry Entry, Action? Run)>> items)
    {
        List<(MenuEntry Entry, Action? Run)> shown = [];
        return Dynamic(() =>
        {
            shown = items().ToList();
            return shown.Select(i => i.Entry);
        }, e => shown.FirstOrDefault(i => ReferenceEquals(i.Entry, e)).Run?.Invoke());
    }

    /// <summary>A local item: a radio when on is given.</summary>
    public static (MenuEntry, Action?) Local(string label, Action run, bool? on = null, string? hint = null, bool enabled = true) =>
        (new MenuEntry(label, null, Hint: hint, Disabled: !enabled, Kind: on is null ? MenuKind.Item : MenuKind.Radio, Checked: on == true), run);

    /// <summary>A heading or a separator among local items.</summary>
    public static (MenuEntry, Action?) Note(string text) => (MenuEntry.Note(text), null);

    public static (MenuEntry, Action?) Separator() => (MenuEntry.Separator, null);

    /// <summary>Fill a popover with entries; pick runs a chosen one (MenuActions.Perform unless the caller handles some itself).</summary>
    public static void Fill(Gtk.Popover p, IEnumerable<MenuEntry> entries, Action<MenuEntry> pick)
    {
        var box = Ui.VBox(0);
        box.MarginTop = 4;
        box.MarginBottom = 4;
        box.MarginStart = 4;
        box.MarginEnd = 4;
        MenuEntry? prev = null;
        var items = new List<MenuEntry>();
        foreach (var e in entries)
        {
            // No leading, trailing or doubled separators (a filtered menu can leave them).
            if (e.Kind == MenuKind.Separator && (prev is null || prev.Kind == MenuKind.Separator)) continue;
            prev = e;
            items.Add(e);
        }
        while (items.Count > 0 && items[^1].Kind == MenuKind.Separator) items.RemoveAt(items.Count - 1);
        var hasChecks = items.Any(e => e.Kind is MenuKind.Radio or MenuKind.Checkbox);
        foreach (var e in items) box.Append(Item(p, e, pick, hasChecks));
        // The previous entries' buttons are dropped: release them (GirLifetime).
        var old = p.Child;
        p.Child = box;
        if (old is not null) GirLifetime.Release(old);
    }

    private static Gtk.Widget Item(Gtk.Popover p, MenuEntry e, Action<MenuEntry> pick, bool checkColumn)
    {
        switch (e.Kind)
        {
            case MenuKind.Separator:
            {
                var s = Ui.Separator();
                s.MarginTop = 4;
                s.MarginBottom = 4;
                return s;
            }
            case MenuKind.Note:
                return Ui.Text(e.Label, "neo-menu-note", wrap: true);
        }
        var row = Ui.HBox(8);
        if (checkColumn)
        {
            var check = Ui.Icon(Icon.Check, 16);
            check.Opacity = e.Checked ? 1 : 0;
            row.Append(check);
        }
        var label = Ui.Text(e.Label).Expand();
        if (e.Danger) label.AddCssClass("error");
        row.Append(label);
        if (e.Hint is { } hint) row.Append(Ui.Text(hint, "hint"));
        var b = Gtk.Button.New();
        b.Child = row;
        b.AddCssClass("flat");
        b.AddCssClass("neo-menu-item");
        b.Sensitive = !e.Disabled;
        b.OnClicked += (_, _) =>
        {
            p.Popdown();
            pick(e);
        };
        return b;
    }

    /// <summary>A heading inside a menu ("Microphone", "Send to").</summary>
    public static MenuEntry Header(string text) => MenuEntry.Note(text);

    /// <summary>Show a menu at (x, y) of a widget: a context menu, parented to a widget that outlives a refresh.</summary>
    public static Gtk.Popover ShowAt(Gtk.Widget parent, double x, double y, IEnumerable<MenuEntry> entries, Action<MenuEntry> pick)
    {
        var p = Gtk.Popover.New();
        p.AddCssClass("menu");
        p.HasArrow = false;
        p.Position = Gtk.PositionType.Bottom;
        p.Halign = Gtk.Align.Start;
        Fill(p, entries, pick);
        p.SetParent(parent);
        p.PointingTo = Ui.Point(x, y);
        // Unparented and released once closed (on the next turn: closed fires inside popdown).
        p.OnClosed += (_, _) => SynchronizationContext.Current?.Post(_ =>
        {
            p.Unparent();
            GirLifetime.Release(p);
        }, null);
        p.Popup();
        return p;
    }
}
