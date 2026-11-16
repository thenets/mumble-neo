// Classic Mumble clients (User.Bridged) connect through a bridge in the
// server, which does end-to-end encryption on their behalf, so the server can
// hear every stream whose audience contains one (docs/e2ee.md section 1). A
// port of macos/Sources/NeoKit/State/Classic.swift (web/src/state/classic.ts).

namespace Neo.Core;

/// <summary>How a classic user reaches your channel's audience.</summary>
public enum ClassicVia { Here, Linked, Listening }

public static class Classic
{
    /// <summary>Tooltip on the Classic badge.</summary>
    public const string Tooltip = "Uses a classic Mumble client. The server can hear what this person says and hears.";

    /// <summary>The channel warning while a classic user is in your audience.</summary>
    public const string Warning =
        "Not end-to-end encrypted: someone here uses a classic Mumble client, so the server can hear this channel.";

    /// <summary>The transitive link closure of a channel, itself included (links are undirected).</summary>
    public static HashSet<uint> LinkClosure(IReadOnlyDictionary<uint, Channel> channels, uint start)
    {
        var output = new HashSet<uint> { start };
        var queue = new Queue<uint>();
        queue.Enqueue(start);
        while (queue.Count > 0)
        {
            var c = queue.Dequeue();
            var next = new HashSet<uint>(channels.GetValueOrDefault(c)?.Links ?? default);
            // A link listed only on the other end counts too.
            foreach (var ch in channels.Values)
            {
                if (ch.Links.Contains(c)) next.Add(ch.Id);
            }
            foreach (var l in next)
            {
                if (!output.Contains(l) && channels.ContainsKey(l))
                {
                    output.Add(l);
                    queue.Enqueue(l);
                }
            }
        }
        return output;
    }

    /// <summary>Why u is in the audience of a channel whose link closure is closure, or null.</summary>
    public static ClassicVia? Via(User u, uint here, IReadOnlySet<uint> closure)
    {
        if (u.Channel == here) return ClassicVia.Here;
        if (closure.Contains(u.Channel)) return ClassicVia.Linked;
        if (u.Listening.Any(closure.Contains)) return ClassicVia.Listening;
        return null;
    }

    /// <summary>The classic users in your channel's audience, sorted by name; empty before sync.</summary>
    public static List<User> Audience(AppState s)
    {
        if (s.SelfUser is not { } me) return [];
        if (!s.Users.Values.Any(u => u.Bridged && u.Session != me.Session)) return [];
        var closure = LinkClosure(s.Channels, me.Channel);
        return Tree.Sorted(
            s.Users.Values.Where(u => u.Session != me.Session && u.Bridged && Via(u, me.Channel, closure) is not null),
            Tree.UserOrder);
    }

    /// <summary>Every classic user on the server, sorted by name.</summary>
    public static List<User> Users(AppState s) => Tree.Sorted(s.Users.Values.Where(u => u.Bridged), Tree.UserOrder);
}
