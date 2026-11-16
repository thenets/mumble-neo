// Menu entries (Logic/Menus.cs) drawn as WinUI menu items.

using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Neo.Core;

namespace Neo.App;

/// <summary>Menu entries as WinUI menu items.</summary>
public static class MenuBuilder
{
    /// <summary>
    /// Fill a flyout with entries. pick runs a chosen entry (MenuActions.Perform
    /// unless the caller handles some itself, like the local volume popover).
    /// </summary>
    public static void Fill(IList<MenuFlyoutItemBase> items, IEnumerable<MenuEntry> entries, Action<MenuEntry> pick)
    {
        items.Clear();
        MenuEntry? prev = null;
        foreach (var e in entries)
        {
            // No leading, trailing or doubled separators (a filtered menu can leave them).
            if (e.Kind == MenuKind.Separator && (prev is null || prev.Kind == MenuKind.Separator)) continue;
            prev = e;
            items.Add(Item(e, pick));
        }
        if (items.Count > 0 && items[^1] is MenuFlyoutSeparator) items.RemoveAt(items.Count - 1);
    }

    private static MenuFlyoutItemBase Item(MenuEntry e, Action<MenuEntry> pick)
    {
        switch (e.Kind)
        {
            case MenuKind.Separator:
                return new MenuFlyoutSeparator();
            case MenuKind.Note:
                return new MenuFlyoutItem { Text = e.Label, IsEnabled = false, FontSize = 12 };
        }
        MenuFlyoutItem item = e.Kind switch
        {
            MenuKind.Radio => new RadioMenuFlyoutItem { IsChecked = e.Checked, GroupName = "neo" },
            MenuKind.Checkbox => new ToggleMenuFlyoutItem { IsChecked = e.Checked },
            _ => new MenuFlyoutItem(),
        };
        item.Text = e.Hint is null ? e.Label : $"{e.Label}";
        item.IsEnabled = !e.Disabled;
        if (e.Hint is not null) item.KeyboardAcceleratorTextOverride = e.Hint;
        if (e.Danger) item.Foreground = Brand.DangerBrush;
        item.Click += (_, _) =>
        {
            if (e.Action is not null) pick(e);
        };
        return item;
    }

    /// <summary>A flyout whose entries are computed each time it opens.</summary>
    public static MenuFlyout Dynamic(Func<IEnumerable<MenuEntry>> entries, Action<MenuEntry> pick)
    {
        var f = new MenuFlyout();
        f.Opening += (_, _) => Fill(f.Items, entries(), pick);
        return f;
    }

    /// <summary>A plain menu item.</summary>
    public static MenuFlyoutItem Item(string text, Action click, bool enabled = true)
    {
        var i = new MenuFlyoutItem { Text = text, IsEnabled = enabled };
        i.Click += (_, _) => click();
        return i;
    }

    public static MenuFlyoutItem Radio(string text, bool on, Action click, string group, string? hint = null)
    {
        var i = new RadioMenuFlyoutItem { Text = text, IsChecked = on, GroupName = group };
        if (hint is not null) i.KeyboardAcceleratorTextOverride = hint;
        i.Click += (_, _) => click();
        return i;
    }

    public static MenuFlyoutItem Header(string text) => new() { Text = text, IsEnabled = false, FontSize = 12 };
}
