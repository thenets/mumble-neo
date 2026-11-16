// Port of macos/Tests/NeoAudioTests/TalkingTests.swift: the store (web/src/state/talking.test.ts),
// the tracker (web/src/engine/core.ts talkOn/talkOff) and the lock-free board between them.
namespace Neo.Audio.Tests;

public class TalkingStoreTests
{
    [Fact]
    public void NotifiesOnlyTheSessionThatChangedAndOnlyOnARealEdge()
    {
        var t = new TalkingStore();
        int two = 0, three = 0, any = 0;
        t.Subscribe(2, () => two++);
        t.Subscribe(3, () => three++);
        t.SubscribeAll(() => any++);
        Assert.True(t.Set(2, true));
        Assert.False(t.Set(2, true));
        Assert.Equal(1, two);
        Assert.Equal(0, three);
        Assert.Equal(1, any);
        Assert.Equal(VoiceContext.Normal, t.Get(2));
        t.Set(2, true, VoiceContext.Whisper);
        Assert.Equal(2, two);
        Assert.Equal(VoiceContext.Whisper, t.Get(2));
        t.Set(3, false);
        Assert.Equal(0, three);
        t.Set(2, false);
        Assert.Null(t.Get(2));
        Assert.Equal(3, two);
    }

    [Fact]
    public void ABurstOfEdgesForOneSpeakerNeverTouchesAnotherSubscriber()
    {
        var t = new TalkingStore();
        var other = 0;
        t.Subscribe(9, () => other++);
        for (var i = 0; i < 500; i++) t.Set(4, i % 2 == 0);
        Assert.Equal(0, other);
    }

    [Fact]
    public void AllIsASnapshotAndClearNotifiesEachTalker()
    {
        var t = new TalkingStore();
        t.Set(1, true);
        t.Set(2, true, VoiceContext.Shout);
        var snap = t.All;
        Assert.Equal(new Dictionary<uint, VoiceContext> { [1] = VoiceContext.Normal, [2] = VoiceContext.Shout }, snap);
        var one = 0;
        t.Subscribe(1, () => one++);
        t.Clear();
        Assert.Equal(1, one);
        Assert.Empty(t.All);
        Assert.Equal(2, snap.Count);
    }

    [Fact]
    public void UnsubscribeStopsNotifications()
    {
        var t = new TalkingStore();
        var f = 0;
        var off = t.Subscribe(1, () => f++);
        off();
        t.Set(1, true);
        Assert.Equal(0, f);
    }

    [Fact]
    public void ApplyTurnsASnapshotIntoEdges()
    {
        var t = new TalkingStore();
        var e = t.Apply(new Dictionary<uint, VoiceContext> { [5] = VoiceContext.Normal, [6] = VoiceContext.Whisper });
        Assert.Equal(new HashSet<uint> { 5, 6 }, e.Select(x => x.Session).ToHashSet());
        Assert.Empty(t.Apply(new Dictionary<uint, VoiceContext> { [5] = VoiceContext.Normal, [6] = VoiceContext.Whisper }));
        e = t.Apply(new Dictionary<uint, VoiceContext> { [6] = VoiceContext.Shout });
        Assert.Contains(new TalkingEdge(5, false, VoiceContext.Normal), e);
        Assert.Contains(new TalkingEdge(6, true, VoiceContext.Shout), e);
    }
}

public class TalkingTrackerTests
{
    [Fact]
    public void EdgesWithContextEndOnTerminatorOrTimeout()
    {
        var edges = new List<TalkingEdge>();
        var t = new TalkingTracker(edges.Add);
        t.Frame(50, VoiceContext.Whisper, 10, false, 0);
        t.Frame(50, VoiceContext.Whisper, 12, false, 20);
        Assert.Equal([new TalkingEdge(50, true, VoiceContext.Whisper)], edges);
        t.Frame(50, VoiceContext.Whisper, 14, true, 40);
        Assert.Equal(new TalkingEdge(50, false, VoiceContext.Whisper), edges[^1]);
        t.Frame(51, VoiceContext.Normal, 1, false, 100);
        Assert.Equal(new TalkingEdge(51, true, VoiceContext.Normal), edges[^1]);
        t.Tick(349);
        Assert.True(edges[^1].On);
        t.Tick(351); // > 250 ms without a frame
        Assert.Equal(new TalkingEdge(51, false, VoiceContext.Normal), edges[^1]);
    }

    [Fact]
    public void AStragglerAfterTheTerminatorDoesNotLightItAgain()
    {
        var edges = new List<TalkingEdge>();
        var t = new TalkingTracker(edges.Add);
        t.Frame(50, VoiceContext.Normal, 10, false, 0);
        t.Frame(50, VoiceContext.Normal, 14, true, 10);
        t.Frame(50, VoiceContext.Normal, 12, false, 15);
        Assert.Equal(new TalkingEdge(50, false, VoiceContext.Normal), edges[^1]);
        t.Frame(50, VoiceContext.Normal, 300, false, 30);
        Assert.Equal(new TalkingEdge(50, true, VoiceContext.Normal), edges[^1]);
    }

    [Fact]
    public void ClearPutsEveryoneOut()
    {
        var edges = new List<TalkingEdge>();
        var t = new TalkingTracker(edges.Add);
        t.Frame(1, VoiceContext.Normal, 0, false, 0);
        t.Frame(2, VoiceContext.Normal, 0, false, 0);
        t.Clear();
        Assert.Equal(2, edges.Count(e => !e.On));
    }

    [Fact]
    public void BoardSnapshot()
    {
        var board = new TalkingBoard(8);
        board.Set(3, 77, true, VoiceContext.Shout);
        board.Set(5, 78, true, VoiceContext.Normal);
        Assert.Equal(new Dictionary<uint, VoiceContext> { [77] = VoiceContext.Shout, [78] = VoiceContext.Normal }, board.Snapshot());
        board.Set(3, 77, false, VoiceContext.Shout);
        Assert.Equal(new Dictionary<uint, VoiceContext> { [78] = VoiceContext.Normal }, board.Snapshot());
        board.ClearAll();
        Assert.Empty(board.Snapshot());
    }
}
