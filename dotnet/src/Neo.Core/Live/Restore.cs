// Re-applying your own state after a sync, as the web client's engine does
// (web/src/engine/core.ts reapply and restoreListens). A port of
// macos/Sources/NeoKit/Live/Restore.swift. Session ids change on a reconnect
// and the server forgets self mute and deafen, listening channels, voice
// targets and (for unregistered users) the comment, so after every sync the
// engine compares what you want with what the snapshot says and sends what
// differs. Each part is its own request: the server refuses a
// UserStateChange as a whole, so one denied listen must not also drop the
// self-mute.
//
// Voice targets are not here: AppModel's VoiceTargetSync resolves the stored
// bindings against the new roster and re-sends them after every sync
// (web/src/state/bind.ts syncTargets).

namespace Neo.Core;

/// <summary>
/// A channel's identity across a reconnect: ids are stable on one server, but
/// a restarted server may reuse an id for another channel.
/// </summary>
public sealed record ChannelKey(string Name, uint? Parent)
{
    public static ChannelKey Of(Channel c) => new(c.Name, c.Parent);
}

/// <summary>What you asked for, kept across reconnects by LiveEngine.</summary>
public sealed record RestoreWants
{
    public bool SelfMute { get; init; }
    public bool SelfDeaf { get; init; }

    /// <summary>
    /// Listening channels, each with the name and parent it had, so a channel
    /// id that now names another channel is not re-joined.
    /// </summary>
    public ValueMap<uint, ChannelKey> Listening { get; init; }

    /// <summary>The channel you were last in (or the join's LastChannel).</summary>
    public uint? LastChannel { get; init; }

    /// <summary>A comment you set this session (null: never set here).</summary>
    public string? Comment { get; init; }
}

public enum RestoreKind { SelfState, Listening, Channel, Comment }

public sealed record RestoreStep(
    RestoreKind Kind,
    /// <summary>For the "&lt;what&gt; failed" toast.</summary>
    string What,
    ClientCommand Command);

public static class Restore
{
    /// <summary>
    /// The listening channels still worth asking for: the same id with the
    /// same name and parent in the new snapshot.
    /// </summary>
    public static ValueMap<uint, ChannelKey> Surviving(ValueMap<uint, ChannelKey> listening, SyncSnapshot snap)
    {
        var byId = new Dictionary<uint, Channel>();
        foreach (var c in snap.Channels) byId[c.Id] = c;
        return listening
            .Where(p => byId.TryGetValue(p.Key, out var c) && ChannelKey.Of(c) == p.Value)
            .ToValueMap();
    }

    /// <summary>The requests that bring the server in line with wants.</summary>
    public static IReadOnlyList<RestoreStep> Plan(RestoreWants wants, SyncSnapshot snap)
    {
        var me = snap.Users.FirstOrDefault(u => u.Session == snap.Session);
        if (me is null) return [];
        var steps = new List<RestoreStep>();
        if (me.SelfMute != wants.SelfMute || me.SelfDeaf != wants.SelfDeaf)
        {
            steps.Add(new RestoreStep(RestoreKind.SelfState, "Restoring your mute/deafen state",
                new ClientCommand.UserState(new UserStateChange(SelfMute: wants.SelfMute, SelfDeaf: wants.SelfDeaf))));
        }
        var add = Surviving(wants.Listening, snap).Keys.Where(k => !me.Listening.Contains(k)).Order().ToValueList();
        if (!add.IsEmpty)
        {
            steps.Add(new RestoreStep(RestoreKind.Listening, "Listening to channels again",
                new ClientCommand.UserState(new UserStateChange(ListeningAdd: add))));
        }
        if (wants.Comment is { } comment && (me.Comment ?? "") != comment && (me.CommentHash is null || comment.Length == 0))
        {
            steps.Add(new RestoreStep(RestoreKind.Comment, "Restoring your comment",
                new ClientCommand.UserState(new UserStateChange(Comment: comment))));
        }
        if (wants.LastChannel is { } last && last != me.Channel && snap.Channels.Any(c => c.Id == last))
        {
            steps.Add(new RestoreStep(RestoreKind.Channel, "Rejoining your last channel",
                new ClientCommand.UserState(new UserStateChange(Channel: last))));
        }
        return steps;
    }
}
