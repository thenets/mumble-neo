// A port of macos/Tests/NeoKitTests/ChatInboxTests.swift, and the
// `mentions` case of FakeEngineTests.swift's "Talking and mentions" suite
// (Lane A ported the talking half).

using System.Text;
using Neo.Core;

namespace Neo.Core.Tests;

public class MentionTests
{
    [Fact]
    public void RangesIncludeTheAtSign()
    {
        var t = "hi @Zed and zed";
        var r = Mentions.Ranges("zed", t);
        Assert.Equal(["@Zed", "zed"], r.Select(x => x.Of(t)));
        Assert.Single(Mentions.Ranges("zed", "zedd zed_x")); // "_" is a boundary, as on the web
        Assert.Empty(Mentions.Ranges(" ", "a b"));
    }

    [Fact]
    public void HighlightsYourNameBareAndOthersWithTheAt()
    {
        var t = "Zed: ask @Ann Lee, not Ann";
        var h = Mentions.Highlights(t, ["Ann", "Ann Lee", "Bob"], "Zed");
        Assert.Equal(["Zed", "@Ann Lee"], h.Select(x => x.Range.Of(t)));
        Assert.Equal([MentionKind.You, MentionKind.Someone], h.Select(x => x.Kind));
    }

    // FakeEngineTests.swift, "Talking and mentions": mentions.
    [Fact]
    public void MentionsFollowTheWebRule()
    {
        Assert.True(Mentions.Contains("hey @alex, look", "Alex"));
        Assert.False(Mentions.Contains("hey @alexander", "alex"));
        // The web's rule: the "@" is optional, word boundaries are letters and numbers.
        Assert.True(Mentions.Contains("hey alex", "alex"));
        Assert.False(Mentions.Contains("alexa, play", "alex"));
        Assert.False(Mentions.Contains("hi 2alex", "alex"));
        Assert.Equal("al", Mentions.Partial("hi @al", 6)?.Prefix);
        Assert.Equal(new TextRange(3, 3), Mentions.Partial("hi @al", 6)?.Range);
        Assert.Null(Mentions.Partial("a@b", 3));
        Assert.Null(Mentions.Partial("hi al", 5));
        Assert.Equal(["Alex", "alice"], Mentions.Candidates("a", ["Bob", "alice", "Alex"]));
    }
}

public class ChatInboxTests
{
    private const uint Me = 1;
    private int _seq;

    private ChatLine Line(uint from, string text, ChatScope scope = ChatScope.Channel, uint? target = 1, string? peer = null)
    {
        _seq += 1;
        return new ChatLine(from == Me ? "Zed" : $"P{from}", from, text, scope, 0, Id: _seq, TargetId: target, Peer: peer);
    }

    private static ChatInbox.Context Ctx(List<ChatLine> chat, bool focused, Conversation? active = null, bool useActive = false, bool sound = true) =>
        new(chat, Me, "Zed", useActive ? active : Conversation.Room, focused, sound);

    [Fact]
    public void CountsWhileAwayAndClearsWhatComesOnScreen()
    {
        var inbox = new ChatInbox();
        var chat = new List<ChatLine> { Line(0, "welcome", ChatScope.System), Line(Me, "mine"), Line(2, "hello") };
        Assert.Empty(inbox.Update(Ctx(chat, true)));
        Assert.Equal(0, inbox.Unread.Total);

        chat.AddRange([Line(2, "one", target: 1), Line(3, "two", target: 5), Line(4, "psst", ChatScope.Direct, target: 4, peer: "fp:44")]);
        var effects = inbox.Update(Ctx(chat, false));
        Assert.Equal(2, inbox.Unread.Count(Conversation.Room));
        Assert.Equal(new Dictionary<uint, int> { [1] = 1, [5] = 1 }, (ValueMap<uint, int>)inbox.Unread.Channels);
        Assert.Equal(1, inbox.Unread.Count(Conversation.Direct("fp:44")));
        Assert.Equal(3, inbox.Unread.Total);
        // One notification (the direct line), one sound for the batch.
        Assert.Equal(2, effects.Count);
        var n = Assert.IsType<ChatEffect.Notify>(effects[0]).Notice;
        Assert.True(n.Kind == ChatNoticeKind.Direct && n.From == "P4" && n.Conversation == Conversation.Direct("fp:44"));
        Assert.Equal(new ChatEffect.Sound(ChatSound.Message), effects[1]);

        // Focus back on the channel: its lines are read, the direct one is not.
        Assert.Empty(inbox.Update(Ctx(chat, true)));
        Assert.Equal(1, inbox.Unread.Total);
        Assert.True(inbox.Unread.Channels.IsEmpty);
        // Opening the direct conversation reads it.
        inbox.Update(Ctx(chat, true, Conversation.Direct("fp:44"), useActive: true));
        Assert.Equal(0, inbox.Unread.Total);
    }

    [Fact]
    public void MentionsNotifyAndMark()
    {
        var inbox = new ChatInbox();
        var chat = new List<ChatLine> { Line(2, "hey zed, look"), Line(2, "unrelated"), Line(Me, "@Zed talking to myself") };
        var effects = inbox.Update(Ctx(chat, false, sound: false));
        Assert.Single(effects);
        var n = Assert.IsType<ChatEffect.Notify>(effects[0]).Notice;
        Assert.True(n.Kind == ChatNoticeKind.Mention && n.LineId == 1);
        Assert.True(inbox.Unread.Mentioned.SetEquals([Conversation.Room]));
        Assert.Equal(2, inbox.Unread.Count(Conversation.Room));
    }

    [Fact]
    public void FocusedSaysNothingAndOldLinesNeverRingAgain()
    {
        var inbox = new ChatInbox();
        var chat = new List<ChatLine> { Line(2, "a", ChatScope.Direct, peer: "fp:2") };
        Assert.Empty(inbox.Update(Ctx(chat, true))); // focused: no notification, though unread
        Assert.Equal(1, inbox.Unread.Total);
        Assert.Empty(inbox.Update(Ctx(chat, false))); // losing focus does not replay it
        chat.Add(Line(Me, "reply", ChatScope.Direct, peer: "fp:2"));
        Assert.Empty(inbox.Update(Ctx(chat, false))); // your own line
    }

    [Fact]
    public void ResetForgetsEverything()
    {
        var inbox = new ChatInbox();
        var chat = new List<ChatLine> { Line(2, "a"), Line(3, "b") };
        inbox.Update(Ctx(chat, false));
        Assert.Equal(2, inbox.Unread.Total);
        inbox.Reset(_seq);
        Assert.Equal(0, inbox.Unread.Total);
        // The chat was cleared with it; new lines count from here.
        var next = new List<ChatLine> { Line(2, "c") };
        inbox.Update(Ctx(next, false, null, useActive: true));
        Assert.Equal(1, inbox.Unread.Total);
    }
}

public class PresenceAndSoundTests
{
    private static AppState State((uint Session, uint Channel)[] users, bool synced = true) => new()
    {
        Synced = synced,
        Session = 1,
        Users = users.ToValueMap(u => u.Session, u => new User(u.Session, $"u{u.Session}", u.Channel)),
    };

    [Fact]
    public void Cues()
    {
        var b = State([(1, 0), (2, 3)]);
        Assert.Equal(ChatSound.Join, Presence.Cue(b, State([(1, 0), (2, 0)])));
        Assert.Equal(ChatSound.Leave, Presence.Cue(State([(1, 0), (2, 0)]), b));
        Assert.Equal(ChatSound.Leave, Presence.Cue(State([(1, 0), (2, 0)]), State([(1, 0)]))); // disconnected
        Assert.Null(Presence.Cue(b, State([(1, 3), (2, 3)]))); // you moved
        Assert.Null(Presence.Cue(State([(1, 0)], synced: false), State([(1, 0), (2, 0)])));
        Assert.Equal(ChatSound.Join, Presence.Cue(State([(1, 0), (3, 0)]), State([(1, 0), (2, 0)]))); // join wins
    }

    [Fact]
    public void SoundsMatchTheWebTones()
    {
        const double rate = 44_100.0;
        var beep = ChatSounds.Samples(ChatSound.Message, rate);
        Assert.Equal((int)(0.2 * rate), beep.Length);
        var peak = beep.Max(Math.Abs);
        Assert.True(peak > 0.07 && peak <= 0.08);
        // Faded out by the end of its step.
        Assert.True(beep.TakeLast(200).Max(Math.Abs) < 0.001);
        var join = ChatSounds.Samples(ChatSound.Join, rate);
        Assert.Equal(2 * (int)Math.Round(0.11 * rate), join.Length);
        Assert.Equal([587.0, 880.0], ChatSounds.TonesOf(ChatSound.Join).Freqs);
        Assert.Equal([880.0, 587.0], ChatSounds.TonesOf(ChatSound.Leave).Freqs);

        var wav = ChatSounds.Wav(beep);
        Assert.Equal(44 + beep.Length * 2, wav.Length);
        Assert.Equal("RIFF", Encoding.ASCII.GetString(wav, 0, 4));
        Assert.Equal("WAVEfmt ", Encoding.ASCII.GetString(wav, 8, 8));
    }
}

public class ChatModelTests
{
    [Fact]
    public void DirectLinesFollowThePersonAcrossARenumberingReconnect()
    {
        var (model, engine, _) = ModelRig.Connected();
        var alice = model.State.Users[2];
        engine.Inject(new ServerEvent.Text(new TextMessage(2, "hi Zed", Sessions: new[] { FakeEngine.SelfSession })));
        model.ChatTarget = ChatTarget.User(2);
        Assert.Equal(["hi Zed"], model.VisibleChat.Select(l => l.Text));

        // The server comes back with new session numbers; Alice is 20 now.
        var users = model.State.Users.Values.Select(u => u with { Session = u.Session == 2 ? 20 : u.Session + 30 })
            .Where(u => u.Session != 33).ToValueList();
        engine.Inject(new ServerEvent.Sync(new SyncSnapshot(
            FakeEngine.SelfSession + 30, "", 0, model.State.Config ?? new ServerConfig(), model.State.Channels.Values.ToValueList(), users, 1)));
        Assert.Equal(alice.Fingerprint, model.State.Users.Get(20u)?.Fingerprint);
        Assert.Equal(ChatTarget.User(20), model.ChatTarget);
        Assert.Equal(["hi Zed"], model.VisibleChat.Select(l => l.Text));
        Assert.Contains(model.State.Chat, l => l.Text == "Reconnected.");
    }

    [Fact]
    public void UnreadEffectsAndPresence()
    {
        var (model, engine, _) = ModelRig.Connected();
        var effects = new List<ChatEffect>();
        model.ChatEffectRaised += effects.Add;
        model.WindowFocused = false;
        engine.Inject(new ServerEvent.Text(new TextMessage(3, "psst", Sessions: new[] { FakeEngine.SelfSession })));
        engine.Inject(new ServerEvent.Text(new TextMessage(2, "@Zed you there?", Channels: new uint[] { 1 })));
        Assert.Equal(2, model.Inbox.Unread.Total);
        Assert.Equal(1, model.UnreadDirect(3));
        Assert.Equal(["Bob"], model.DirectPeople.Select(u => u.Name));
        var kinds = effects.OfType<ChatEffect.Notify>().Select(n => n.Notice.Kind);
        Assert.Equal([ChatNoticeKind.Direct, ChatNoticeKind.Mention], kinds);
        Assert.Equal(2, effects.Count(e => e == new ChatEffect.Sound(ChatSound.Message)));

        // Back in the window: the channel chat on screen is read.
        model.WindowFocused = true;
        Assert.Equal(1, model.Inbox.Unread.Total);
        model.ChatTarget = ChatTarget.User(3);
        Assert.Equal(0, model.Inbox.Unread.Total);

        // Carol (channel 2) comes into yours: the join cue.
        effects.Clear();
        engine.Inject(new ServerEvent.UserState(new UserDelta(4, Channel: 1), 4, 50));
        Assert.Equal([new ChatEffect.Sound(ChatSound.Join)], effects);
        model.Settings.Update(s => s with { PresenceSound = false });
        engine.Inject(new ServerEvent.UserState(new UserDelta(4, Channel: 2), 4, 51));
        Assert.Equal([new ChatEffect.Sound(ChatSound.Join)], effects);
    }

    [Fact]
    public async Task YourOwnLinesStayReadAfterARenumberingReconnect()
    {
        var (model, engine, _) = ModelRig.Connected();
        Assert.True(await model.SendChat("mine", ChatTarget.Channel));
        Assert.True(await model.SendChat("mine too", ChatTarget.User(2)));
        model.WindowFocused = false;
        var users = model.State.Users.Values.Select(u => u with { Session = u.Session + 40 }).ToValueList();
        engine.Inject(new ServerEvent.Sync(new SyncSnapshot(
            FakeEngine.SelfSession + 40, "", 0, model.State.Config ?? new ServerConfig(), model.State.Channels.Values.ToValueList(), users, 1)));
        Assert.Equal(0, model.Inbox.Unread.Total);
    }

    [Fact]
    public async Task SendingADirectMessageFilesItUnderThePerson()
    {
        var (model, _, _) = ModelRig.Connected();
        Assert.True(await model.SendChat("hello Bob", ChatTarget.User(3)));
        var l = model.State.Chat[^1];
        Assert.True(l.Scope == ChatScope.Direct && l.Peer == ChatPeer.Key(model.State.Users[3]));
        model.ChatTarget = ChatTarget.User(3);
        Assert.Equal(["hello Bob"], model.VisibleChat.Select(x => x.Text));
        Assert.Equal(0, model.Inbox.Unread.Total);
        model.Disconnect();
        Assert.True(model.State.Chat.IsEmpty && model.Inbox.Unread.Total == 0);
    }
}
