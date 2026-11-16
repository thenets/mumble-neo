// What the encryption details dialog says: a port of
// macos/Sources/NeoKit/Info/EncryptionInfo.swift (web EncryptionDialog.tsx):
// whether voice in your channel is end-to-end encrypted, every classic
// Mumble client on the server (those in your audience first, with how they
// reach it), and the texts.

namespace Neo.Core;

public static class EncryptionInfo
{
    /// <summary>The notice while your audience has no classic client.</summary>
    public const string E2eeNotice =
        "End-to-end encrypted (AES-256-GCM): the server relays voice without being able to listen. The keys go to the people in your channel, in channels linked to it, listening to it or whispered to; compare fingerprints to be sure who they are.";

    /// <summary>The notice while it has one (after Classic.Warning).</summary>
    public const string ClassicNotice =
        "What you say here, and what you hear from here, can be heard by the server process, its host and its operator.";

    /// <summary>Under "Classic Mumble clients".</summary>
    public const string ClassicHint =
        "A classic Mumble client cannot encrypt end to end, so the server does it on their behalf: it can hear what they say and what they hear, and everything said where they can hear it.";

    public const string NoClassic = "Nobody on this server uses a classic Mumble client right now.";

    /// <summary>The "Text and files" row.</summary>
    public const string TextAndFiles =
        "Chat, comments, avatars and screen share video are not end-to-end encrypted, whoever is here.";

    /// <summary>The dialog's one-line description.</summary>
    public static string Description(AppState s) =>
        Classic.Audience(s).Count == 0
            ? "Voice in this channel is end-to-end encrypted."
            : "Voice in this channel is not end-to-end encrypted.";

    /// <summary>A classic user, how they reach your channel's audience (null: elsewhere on the server) and where they are, in words.</summary>
    public sealed record ClassicRow(User User, ClassicVia? Via, string WhereText)
    {
        public uint Id => User.Session;

        /// <summary>The row's tag.</summary>
        public string Tag => Via is null ? "not in your audience" : "can hear you";
    }

    /// <summary>Every classic user but yourself: your audience first, then the rest, each part sorted by name.</summary>
    public static List<ClassicRow> Rows(AppState s)
    {
        var me = s.SelfUser;
        var closure = me is not null ? Classic.LinkClosure(s.Channels, me.Channel) : [];
        string PathOf(uint c) => Tree.ChannelPath(s.Channels, c);
        var all = Classic.Users(s).Where(u => u.Session != me?.Session).Select(u =>
        {
            var via = me is not null ? Classic.Via(u, me.Channel, closure) : null;
            uint? listened = u.Listening.Any(closure.Contains) ? u.Listening.First(closure.Contains) : null;
            var text = via switch
            {
                ClassicVia.Here => "In this channel",
                ClassicVia.Linked => $"In {PathOf(u.Channel)}, linked to this channel",
                ClassicVia.Listening when listened is { } l => $"Listening to {PathOf(l)}",
                _ => $"In {PathOf(u.Channel)}",
            };
            return new ClassicRow(u, via, text);
        }).ToList();
        return [.. all.Where(r => r.Via is not null), .. all.Where(r => r.Via is null)];
    }
}
