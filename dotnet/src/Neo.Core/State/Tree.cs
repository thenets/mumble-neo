// The channel tree index. A port of macos/Sources/NeoKit/State/Tree.swift
// (web/src/state/tree.ts). Every walk is guarded against cycles and dangling
// parents: the server never sends a cycle on purpose, but a reordered delta or
// a bug must degrade the sidebar, not hang the app.
//
// The orders (Swift's `(a, b) -> Bool` "less than") are Comparison<T> here.

using System.Globalization;

namespace Neo.Core;

public sealed record TreeNode(
    Channel Channel,
    ValueList<TreeNode> Children,
    /// <summary>Users in this channel, sorted by name.</summary>
    ValueList<User> Users,
    /// <summary>Users listening to this channel (not in it).</summary>
    ValueList<User> Listeners,
    int Depth)
{
    public uint Id => Channel.Id;
}

public sealed record Tree(
    /// <summary>The root channel, or null before sync.</summary>
    TreeNode? Root,
    /// <summary>Channels whose parent is missing or that sit in a cycle, each with its subtree.</summary>
    ValueList<TreeNode> Orphans)
{
    public static readonly Tree Empty = new(null, default);

    /// <summary>Every node, depth first (root, then orphans): what the sidebar lists.</summary>
    public IReadOnlyList<TreeNode> Flattened
    {
        get
        {
            var output = new List<TreeNode>();
            void Walk(TreeNode n)
            {
                output.Add(n);
                foreach (var c in n.Children) Walk(c);
            }
            if (Root is not null) Walk(Root);
            foreach (var o in Orphans) Walk(o);
            return output;
        }
    }

    // ordering

    private static readonly CompareInfo English = CultureInfo.GetCultureInfo("en").CompareInfo;

    /// <summary>Locale-aware, case-insensitive name order (JS localeCompare with sensitivity 'base').</summary>
    internal static int CompareNames(string a, string b) =>
        English.Compare(a, b, CompareOptions.IgnoreCase | CompareOptions.IgnoreNonSpace);

    public static int ChannelOrder(Channel a, Channel b)
    {
        if (a.Position != b.Position) return a.Position.CompareTo(b.Position);
        var n = English.Compare(a.Name, b.Name, CompareOptions.None);
        if (n != 0) return n;
        return a.Id.CompareTo(b.Id);
    }

    public static int UserOrder(User a, User b)
    {
        var n = CompareNames(a.Name, b.Name);
        if (n != 0) return n;
        return a.Session.CompareTo(b.Session);
    }

    /// <summary>The member list's order: everyone by name, then yourself last.</summary>
    public static Comparison<User> MemberOrder(uint? selfSession) => (a, b) =>
    {
        var sa = a.Session == selfSession;
        var sb = b.Session == selfSession;
        if (sa != sb) return sa ? 1 : -1;
        return UserOrder(a, b);
    };

    internal static List<T> Sorted<T>(IEnumerable<T> items, Comparison<T> order) =>
        items.Order(Comparer<T>.Create(order)).ToList();

    // indexes

    /// <summary>Children of every channel, sorted for display.</summary>
    public static Dictionary<uint, List<Channel>> ChildIndex(IReadOnlyDictionary<uint, Channel> channels)
    {
        var byParent = new Dictionary<uint, List<Channel>>();
        foreach (var ch in channels.Values)
        {
            if (ch.Parent is not { } p || p == ch.Id) continue;
            if (!byParent.TryGetValue(p, out var list)) byParent[p] = list = [];
            list.Add(ch);
        }
        foreach (var list in byParent.Values) list.Sort(ChannelOrder);
        return byParent;
    }

    /// <summary>Users grouped by channel, each list sorted by name. Users in unknown channels go to the root.</summary>
    public static Dictionary<uint, List<User>> UsersByChannel(
        IReadOnlyDictionary<uint, User> users, IReadOnlyDictionary<uint, Channel> channels)
    {
        var output = new Dictionary<uint, List<User>>();
        foreach (var u in users.Values)
        {
            var key = channels.ContainsKey(u.Channel) ? u.Channel : Channel.RootId;
            if (!output.TryGetValue(key, out var list)) output[key] = list = [];
            list.Add(u);
        }
        foreach (var list in output.Values) list.Sort(UserOrder);
        return output;
    }

    internal static Dictionary<uint, List<User>> ListenersByChannel(IReadOnlyDictionary<uint, User> users)
    {
        var output = new Dictionary<uint, List<User>>();
        foreach (var u in users.Values)
        {
            foreach (var ch in u.Listening)
            {
                if (ch == u.Channel) continue;
                if (!output.TryGetValue(ch, out var list)) output[ch] = list = [];
                list.Add(u);
            }
        }
        foreach (var list in output.Values) list.Sort(UserOrder);
        return output;
    }

    public static Tree Build(IReadOnlyDictionary<uint, Channel> channels, IReadOnlyDictionary<uint, User> users)
    {
        var kids = ChildIndex(channels);
        var members = UsersByChannel(users, channels);
        var listening = ListenersByChannel(users);
        var seen = new HashSet<uint>();

        TreeNode Node(Channel ch, int depth)
        {
            seen.Add(ch.Id);
            var children = new List<TreeNode>();
            foreach (var child in kids.GetValueOrDefault(ch.Id) ?? [])
            {
                if (!seen.Contains(child.Id)) children.Add(Node(child, depth + 1));
            }
            return new TreeNode(
                ch, children, members.GetValueOrDefault(ch.Id) ?? [], listening.GetValueOrDefault(ch.Id) ?? [], depth);
        }

        var rootCh = channels.GetValueOrDefault(Channel.RootId)
            ?? Sorted(channels.Values, ChannelOrder).FirstOrDefault(c => c.Parent is null);
        var root = rootCh is null ? null : Node(rootCh, 0);

        // Anything not reached from the root: a missing parent, or a cycle.
        // Start each orphan subtree at a channel whose parent is absent when
        // there is one, otherwise anywhere in the cycle.
        var orphans = new List<TreeNode>();
        var rest = Sorted(channels.Values.Where(c => !seen.Contains(c.Id)), ChannelOrder);
        foreach (var ch in rest)
        {
            if (!seen.Contains(ch.Id) && (ch.Parent is not { } p || !channels.ContainsKey(p))) orphans.Add(Node(ch, 0));
        }
        foreach (var ch in rest)
        {
            if (!seen.Contains(ch.Id)) orphans.Add(Node(ch, 0));
        }
        return new Tree(root, orphans);
    }

    // walks

    /// <summary>Ancestors of a channel, nearest first (the channel itself excluded).</summary>
    public static List<uint> Ancestors(IReadOnlyDictionary<uint, Channel> channels, uint id)
    {
        var output = new List<uint>();
        var seen = new HashSet<uint> { id };
        var c = channels.GetValueOrDefault(id);
        while (c is { Parent: { } p })
        {
            if (!seen.Add(p)) break;
            output.Add(p);
            c = channels.GetValueOrDefault(p);
        }
        return output;
    }

    /// <summary>Whether id is ancestor or below it.</summary>
    public static bool IsWithin(IReadOnlyDictionary<uint, Channel> channels, uint id, uint ancestor) =>
        id == ancestor || Ancestors(channels, id).Contains(ancestor);

    /// <summary>The channel and everything below it.</summary>
    public static List<uint> Subtree(IReadOnlyDictionary<uint, Channel> channels, uint id)
    {
        var kids = ChildIndex(channels);
        var output = new List<uint>();
        var seen = new HashSet<uint>();
        var stack = new List<uint> { id };
        while (stack.Count > 0)
        {
            var c = stack[^1];
            stack.RemoveAt(stack.Count - 1);
            if (seen.Contains(c) || !channels.ContainsKey(c)) continue;
            seen.Add(c);
            output.Add(c);
            foreach (var k in kids.GetValueOrDefault(c) ?? []) stack.Add(k.Id);
        }
        return output;
    }

    /// <summary>"Root / Gaming / AFK".</summary>
    public static string ChannelPath(IReadOnlyDictionary<uint, Channel> channels, uint id)
    {
        var chain = new List<uint> { id };
        chain.AddRange(Ancestors(channels, id));
        chain.Reverse();
        return string.Join(" / ", chain.Select(c => channels.GetValueOrDefault(c)?.Name ?? $"#{c}"));
    }

    /// <summary>Whether moving channel under parent is structurally possible.</summary>
    public static bool CanReparent(IReadOnlyDictionary<uint, Channel> channels, uint channel, uint parent)
    {
        if (channels.GetValueOrDefault(channel) is not { Parent: { } current } || !channels.ContainsKey(parent)) return false;
        if (current == parent) return false;
        return !IsWithin(channels, parent, channel);
    }
}
