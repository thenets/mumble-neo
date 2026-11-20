// The tray menu as com.canonical.dbusmenu sees it, from Neo.Shell's
// TrayModel.Menu: a root (id 0, "children-display": "submenu") whose
// children are the TrayItems in order, ids 1..n. Pure data, no D-Bus, so the
// host tests check it; DbusMenuObject serves it.
//
// Properties follow the dbusmenu spec, and only values that differ from its
// defaults are sent (as libdbusmenu does): "label" (an underscore is a
// mnemonic marker, so a literal one is doubled), "enabled": false,
// "type": "separator", and for a checkable item "toggle-type": "checkmark"
// with "toggle-state" 0 or 1.

using Neo.Shell;

namespace Neo.Platform.Linux.Desktop;

/// <summary>One dbusmenu item: its id, its non-default properties (string, bool or int values) and its children.</summary>
public sealed record DbusMenuNode(int Id, IReadOnlyDictionary<string, object> Properties, IReadOnlyList<DbusMenuNode> Children, TrayAction Action = TrayAction.None)
{
    /// <summary>This node or a descendant with this id.</summary>
    public DbusMenuNode? Find(int id)
    {
        if (Id == id) return this;
        foreach (var c in Children)
            if (c.Find(id) is { } n) return n;
        return null;
    }

    /// <summary>Every node, depth first, this one first.</summary>
    public IEnumerable<DbusMenuNode> All()
    {
        yield return this;
        foreach (var c in Children)
            foreach (var n in c.All()) yield return n;
    }
}

public static class DbusMenuModel
{
    public const int RootId = 0;

    /// <summary>The menu's tree for these items.</summary>
    public static DbusMenuNode Build(IReadOnlyList<TrayItem> items)
    {
        var children = new List<DbusMenuNode>(items.Count);
        for (var i = 0; i < items.Count; i++)
            children.Add(new DbusMenuNode(i + 1, Properties(items[i]), [], items[i].Action));
        return new DbusMenuNode(RootId, new Dictionary<string, object> { ["children-display"] = "submenu" }, children);
    }

    public static Dictionary<string, object> Properties(TrayItem item)
    {
        var p = new Dictionary<string, object>();
        if (item.Separator)
        {
            p["type"] = "separator";
            return p;
        }
        p["label"] = Label(item.Label);
        if (!item.Enabled) p["enabled"] = false;
        if (item.Checked is { } on)
        {
            p["toggle-type"] = "checkmark";
            p["toggle-state"] = on ? 1 : 0;
        }
        return p;
    }

    /// <summary>A label with its underscores doubled (a single one marks the mnemonic).</summary>
    public static string Label(string text) => text.Replace("_", "__", StringComparison.Ordinal);

    /// <summary>Only the properties asked for (all of them when none are named), as GetLayout and GetGroupProperties filter.</summary>
    public static IReadOnlyDictionary<string, object> Filter(IReadOnlyDictionary<string, object> props, IReadOnlyCollection<string> names)
    {
        if (names.Count == 0) return props;
        return props.Where(p => names.Contains(p.Key)).ToDictionary(p => p.Key, p => p.Value);
    }

    /// <summary>
    /// The items whose properties differ between two menus with the same shape
    /// (ItemsPropertiesUpdated); null when the shape changed (ids, types or
    /// count), which needs LayoutUpdated instead.
    /// </summary>
    public static List<DbusMenuNode>? ChangedProperties(DbusMenuNode before, DbusMenuNode after)
    {
        if (before.Children.Count != after.Children.Count) return null;
        var changed = new List<DbusMenuNode>();
        for (var i = 0; i < after.Children.Count; i++)
        {
            DbusMenuNode a = before.Children[i], b = after.Children[i];
            if (a.Id != b.Id || a.Children.Count != 0 || b.Children.Count != 0) return null;
            if (Kind(a) != Kind(b)) return null;
            if (!Same(a.Properties, b.Properties) || a.Action != b.Action) changed.Add(b);
        }
        return changed;
    }

    private static string Kind(DbusMenuNode n) => n.Properties.TryGetValue("type", out var t) ? (string)t : "standard";

    private static bool Same(IReadOnlyDictionary<string, object> a, IReadOnlyDictionary<string, object> b) =>
        a.Count == b.Count && a.All(kv => b.TryGetValue(kv.Key, out var v) && Equals(v, kv.Value));
}
