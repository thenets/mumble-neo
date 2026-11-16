// Voice-target bindings -> VoiceTargetSet, the editor's helpers and the
// transmit arbiter. A port of macos/Sources/NeoKit/State/VoiceTargets.swift
// (web/src/state/bind.ts, components/dialogs/voiceTargets.ts,
// input/hotkeys.ts flush). The stored bindings name users by fingerprint
// (sessions change on every reconnect) and channels by id or "the one you are
// in", so they are resolved against the roster and re-sent whenever the
// result changes and after every sync (the server forgets targets with the
// session). VoiceTargetSync is the only code that sends VoiceTargetSet; the
// editor just writes settings. AppModel's whisper and shout actions are in
// AppModel.Whisper.cs.

namespace Neo.Core;

public static class VoiceTargets
{
    /// <summary>The VoiceTarget commands for the stored bindings, now.</summary>
    public static List<(uint Id, ValueList<VoiceTargetEntry> Targets)> Resolve(IEnumerable<VoiceTargetBinding> bindings, AppState s)
    {
        var byFingerprint = new Dictionary<string, uint>();
        foreach (var u in s.Users.Values)
        {
            if (u.Session != s.Session && u.Fingerprint is { } fp) byFingerprint[fp] = u.Session;
        }
        var me = s.SelfUser;
        var output = new List<(uint, ValueList<VoiceTargetEntry>)>();
        foreach (var b in bindings)
        {
            if (b.Id < 1 || b.Id > 30) continue;
            var targets = new List<VoiceTargetEntry>();
            foreach (var t in b.Targets)
            {
                if (t.Fingerprints is { } fps)
                {
                    var sessions = fps.Where(byFingerprint.ContainsKey).Select(f => byFingerprint[f]).ToValueList();
                    if (!sessions.IsEmpty) targets.Add(new VoiceTargetEntry(Sessions: sessions));
                }
                var channel = t.CurrentChannel ? me?.Channel : t.Channel;
                if (channel is { } ch && s.Channels.ContainsKey(ch))
                    targets.Add(new VoiceTargetEntry(Channel: ch, Group: t.Group ?? "", Links: t.Links, Children: t.Children));
            }
            output.Add(((uint)b.Id, targets.ToValueList()));
        }
        return output;
    }
}

/// <summary>What has been sent, so only changes go out (bind.ts syncTargets).</summary>
public sealed class VoiceTargetSync
{
    private readonly Dictionary<uint, ValueList<VoiceTargetEntry>> _sent = [];

    /// <summary>The session ended or a new one synced: the server holds nothing.</summary>
    public void Reset() => _sent.Clear();

    /// <summary>
    /// The commands to send now (clears for bindings that went away, then
    /// every target whose resolution changed).
    /// </summary>
    public List<ClientCommand> Changes(IEnumerable<VoiceTargetBinding> bindings, AppState s)
    {
        if (s.Status is not ConnectionStatus.Connected || s.Session is null) return [];
        var now = VoiceTargets.Resolve(bindings, s);
        var ids = now.Select(n => n.Id).ToHashSet();
        var output = new List<ClientCommand>();
        foreach (var id in _sent.Keys.Order().ToList())
        {
            if (ids.Contains(id)) continue;
            _sent.Remove(id);
            output.Add(new ClientCommand.VoiceTarget(id, default));
        }
        foreach (var (id, targets) in now)
        {
            if (_sent.TryGetValue(id, out var prev) && prev == targets) continue;
            _sent[id] = targets;
            output.Add(new ClientCommand.VoiceTarget(id, targets));
        }
        return output;
    }

    /// <summary>A send was refused: try again on the next change.</summary>
    public void Failed(uint id) => _sent.Remove(id);
}

/// <summary>
/// Pure helpers for the voice targets editor: the stored model keeps people
/// by fingerprint and "your current channel" as a flag, so a target survives
/// reconnects; the editor shows each entry as either people or a channel.
/// </summary>
public static class VoiceTargetEditing
{
    public const int MinTarget = 1;
    public const int MaxTarget = 30;

    /// <summary>The id of another target already bound to key, if any.</summary>
    public static int? KeyConflict(IEnumerable<VoiceTargetBinding> targets, int id, string key) =>
        key.Length == 0 ? null : targets.FirstOrDefault(t => t.Id != id && t.Key == key)?.Id;

    public static int? NextFreeTargetId(IEnumerable<VoiceTargetBinding> targets)
    {
        var used = targets.Select(t => t.Id).ToHashSet();
        for (var id = MinTarget; id <= MaxTarget; id++)
        {
            if (!used.Contains(id)) return id;
        }
        return null;
    }

    /// <summary>Whether an entry names people (fingerprints) rather than a channel.</summary>
    public static bool IsPeople(StoredVoiceTarget t) => t.Fingerprints is not null && t.Channel is null && !t.CurrentChannel;

    /// <summary>Split stored entries so each one is either people or a channel.</summary>
    public static ValueList<StoredVoiceTarget> SplitEntries(IEnumerable<StoredVoiceTarget> targets)
    {
        var output = new List<StoredVoiceTarget>();
        foreach (var t in targets)
        {
            if (t.Fingerprints is { } fps) output.Add(new StoredVoiceTarget(Fingerprints: fps));
            if (t.Channel is not null || t.CurrentChannel) output.Add(t with { Fingerprints = null });
        }
        return output.ToValueList();
    }

    /// <summary>Normalise an entry for storage; null when it names nobody.</summary>
    public static StoredVoiceTarget? CleanEntry(StoredVoiceTarget t)
    {
        if (t.Channel is not null || t.CurrentChannel)
        {
            var output = t.CurrentChannel ? new StoredVoiceTarget(CurrentChannel: true) : new StoredVoiceTarget(Channel: t.Channel);
            if (t.Group?.Trim(' ', '\t') is { Length: > 0 } g) output = output with { Group = g };
            return output with { Links = t.Links, Children = t.Children };
        }
        var fps = (t.Fingerprints ?? default).Distinct().ToValueList();
        return fps.IsEmpty ? null : new StoredVoiceTarget(Fingerprints: fps);
    }

    /// <summary>What Save stores: sorted, labelled, entries cleaned.</summary>
    public static ValueList<VoiceTargetBinding> CleanBindings(IEnumerable<VoiceTargetBinding> list) =>
        list.Select(b =>
            {
                var label = b.Label.Trim(' ', '\t');
                if (label.Length > 64) label = label[..64];
                return new VoiceTargetBinding(
                    b.Id, label.Length == 0 ? $"Target {b.Id}" : label, b.Key,
                    b.Targets.Select(CleanEntry).OfType<StoredVoiceTarget>().ToValueList());
            })
            .OrderBy(b => b.Id).ToValueList();

    /// <summary>"people", "shout" or both: what a binding reaches (CommandBar.tsx targetKind).</summary>
    public static string Kind(VoiceTargetBinding b)
    {
        var people = b.Targets.Any(t => t.Fingerprints is { IsEmpty: false });
        var channel = b.Targets.Any(t => t.Channel is not null || t.CurrentChannel);
        return people && channel ? "people + shout" : channel ? "shout" : "people";
    }

    /// <summary>
    /// The binding that talks to exactly this one entry: an existing one, or
    /// a new binding (first free id, the given label, no key). The bindings
    /// to store (unchanged when it existed) and the id; null when all 30 ids
    /// are taken. CommandBar.tsx whisperBinding, for channels too.
    /// </summary>
    public static (ValueList<VoiceTargetBinding> Bindings, int Id)? Binding(
        ValueList<VoiceTargetBinding> bindings, StoredVoiceTarget entry, string label)
    {
        if (bindings.FirstOrDefault(b => b.Targets.Count == 1 && b.Targets[0] == entry) is { } found) return (bindings, found.Id);
        if (NextFreeTargetId(bindings) is not { } id) return null;
        return (bindings.Add(new VoiceTargetBinding(id, label, Targets: [entry])).OrderBy(b => b.Id).ToValueList(), id);
    }
}

/// <summary>
/// What decides the transmit state: voice-target keys held (whisper and
/// shout through a hotkey, the most recently pressed wins and transmits like
/// push to talk in any mic mode), the push-to-talk key, and the target
/// latched in the Whisper menu (it takes your voice in your normal mic mode
/// while no target key is held). Swift's mutating struct: changed in place.
/// </summary>
public sealed record TransmitArbiter
{
    public readonly record struct Output(bool PttDown, uint Target);

    public const uint LoopbackTarget = 31;

    /// <summary>Voice-target ids held, in press order.</summary>
    public ValueList<uint> Held { get; private set; }

    /// <summary>The push-to-talk key is down (ignored in the vad mode).</summary>
    public bool Ptt { get; set; }

    /// <summary>The Whisper menu's target (0: your channel).</summary>
    public uint Latched { get; set; }

    /// <summary>
    /// The audio diagnostics' loopback test: voice to target 31 (the server
    /// sends it back), mic open, while no voice-target key is held.
    /// </summary>
    public bool Loopback { get; set; }

    /// <summary>What was last sent to the engine.</summary>
    public Output Sent { get; set; } = new(false, 0);

    public void Press(uint target) => Held = Held.RemoveAll(t => t == target).Add(target);

    /// <summary>Release one held target, or all of them (null).</summary>
    public void Release(uint? target) => Held = target is { } t ? Held.RemoveAll(h => h == t) : default;

    /// <summary>Keep only the held targets still bound (a deleted binding must not stay held).</summary>
    public void Keep(IReadOnlySet<uint> ids) => Held = Held.RemoveAll(h => !ids.Contains(h));

    /// <summary>Release everything: the session ended.</summary>
    public void ReleaseAll()
    {
        Held = default;
        Ptt = false;
        Loopback = false;
    }

    public Output OutputFor(MicMode micMode)
    {
        var target = Held.IsEmpty ? (Loopback ? LoopbackTarget : 0) : Held[^1];
        var pttDown = target != 0 || (Ptt && micMode != MicMode.Vad);
        return new Output(pttDown, target != 0 ? target : Latched);
    }
}
