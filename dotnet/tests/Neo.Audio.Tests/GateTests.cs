// Port of macos/Tests/NeoAudioTests/GateTests.swift (itself web/src/audio/gate.test.ts).
// Frames are tagged by their fill value.
namespace Neo.Audio.Tests;

public class GateHelperTests
{
    [Fact]
    public void ConvertsRmsToDbfsWithAFloor()
    {
        Assert.Equal(0, GateLevels.DbFromRms(1));
        Assert.True(Math.Abs(GateLevels.DbFromRms(0.1) - -20) < 1e-9);
        Assert.Equal(GateLevels.FloorDb, GateLevels.DbFromRms(0));
        Assert.Equal(GateLevels.FloorDb, GateLevels.DbFromRms(1e-9));
    }

    [Fact]
    public void MapsTheMeterScaleBothWays()
    {
        Assert.Equal(0, GateLevels.DbToFraction(GateLevels.LevelMinDb));
        Assert.Equal(1, GateLevels.DbToFraction(GateLevels.LevelMaxDb));
        Assert.True(Math.Abs(GateLevels.FractionToDb(0.5) - (GateLevels.LevelMinDb + GateLevels.LevelMaxDb) / 2) < 1e-9);
        Assert.True(Math.Abs(GateLevels.FractionToDb(GateLevels.DbToFraction(-33)) - -33) < 1e-9);
    }

    [Fact]
    public void MeasuresAFrame()
    {
        Assert.True(Math.Abs(GateLevels.FrameDb(Signals.Dc(0.5f)) - -6.02) < 0.05);
        Assert.Equal(GateLevels.FloorDb, GateLevels.FrameDb([]));
    }
}

internal static class GateHelpers
{
    public static float[] Frame(float tag = 0) => Signals.Dc(tag);

    public static Gate Vad(Func<GateOptions, GateOptions>? change = null)
    {
        var o = new GateOptions(GateMode.Vad, -40, 100, 2);
        return new Gate(change is null ? o : change(o));
    }

    /// <summary>The tags (first sample) of the frames the last push sends.</summary>
    public static float[] Tags(Gate g, GateDecision d) => Enumerable.Range(0, d.SendCount).Select(i => g.Sent(i)[0]).ToArray();
}

public class GateVadTests
{
    private static float[] F(float tag = 0) => GateHelpers.Frame(tag);

    [Fact]
    public void RequireVoicedLoudUnvoicedFramesNeitherOpenNorHold()
    {
        var g = GateHelpers.Vad(o => o with { RequireVoiced = true, ReleaseMs = 60 });
        for (var i = 0; i < 10; i++) Assert.False(g.Push(F(), -10, false).Open);
        Assert.True(g.Push(F(), -30, true).Open);
        // Typing right after: inside the threshold, but not voiced, so the release runs out (60 ms = 3 frames).
        for (var i = 0; i < 3; i++) Assert.True(g.Push(F(), -20, false).Open);
        Assert.True(g.Push(F(), -20, false).Closed);
        // Without the option, voicing is ignored.
        Assert.True(GateHelpers.Vad().Push(F(), -10, false).Open);
    }

    [Fact]
    public void OpensAtTheThresholdAndFlushesThePreRollOldestFirst()
    {
        var g = GateHelpers.Vad();
        var f = new[] { 1, 2, 3, 4, 5 }.Select(i => F(i)).ToArray();
        Assert.Equal(0, g.Push(f[0], -60).SendCount);
        Assert.Equal(0, g.Push(f[1], -60).SendCount);
        Assert.Equal(0, g.Push(f[2], -60).SendCount);
        var d = g.Push(f[3], -40);
        Assert.True(d.Open);
        Assert.False(d.Closed);
        Assert.Equal([2f, 3f, 4f], GateHelpers.Tags(g, d));
        var s = g.Push(f[4], -30);
        Assert.Equal([5f], GateHelpers.Tags(g, s));
    }

    [Fact]
    public void HoldsThroughTheHysteresisBandAndClosesAfterTheRelease()
    {
        var g = GateHelpers.Vad(o => o with { ReleaseMs = 100 });
        g.Push(F(), -30);
        for (var i = 0; i < 20; i++) Assert.True(g.Push(F(), -40 - GateLevels.CloseMarginDb + 1).Open);
        // Below the band: 100 ms = 5 frames of release, closing on the 6th.
        for (var i = 0; i < 5; i++)
        {
            var dd = g.Push(F(), -60);
            Assert.True(dd.Open);
            Assert.Equal(1, dd.SendCount);
        }
        var d = g.Push(F(), -60);
        Assert.False(d.Open);
        Assert.True(d.Closed);
        Assert.Equal(0, d.SendCount);
        Assert.False(g.Push(F(), -60).Closed); // one close edge only
    }

    [Fact]
    public void ALoudFrameRestartsTheReleaseClock()
    {
        var g = GateHelpers.Vad(o => o with { ReleaseMs = 60 });
        g.Push(F(), -30);
        g.Push(F(), -60);
        g.Push(F(), -60);
        g.Push(F(), -30);
        for (var i = 0; i < 3; i++) Assert.True(g.Push(F(), -60).Open);
        Assert.True(g.Push(F(), -60).Closed);
    }

    [Fact]
    public void ReleaseZeroClosesOnTheFirstQuietFrame()
    {
        var g = GateHelpers.Vad(o => o with { ReleaseMs = 0 });
        g.Push(F(), -30);
        Assert.True(g.Push(F(), -60).Closed);
    }

    [Fact]
    public void DoesNotOpenInTheHysteresisBand() => Assert.False(GateHelpers.Vad().Push(F(), -42).Open);

    [Fact]
    public void MuteOverridesAndClearsThePreRoll()
    {
        var g = GateHelpers.Vad();
        g.Push(F(), -60);
        g.Push(F(), -30);
        g.SetManual(muted: true);
        var d = g.Push(F(), -20);
        Assert.True(d.Closed);
        Assert.False(d.Open);
        g.Push(F(), -20);
        g.SetManual(muted: false);
        var o = g.Push(F(9), -20);
        Assert.Equal([9f], GateHelpers.Tags(g, o)); // nothing captured while muted leaks out
    }

    [Fact]
    public void ConfigureRetunesWithoutLosingState()
    {
        var g = GateHelpers.Vad();
        g.Push(F(), -30);
        g.Configure(o => o with { ThresholdDb = -20 });
        Assert.True(g.Open);
        Assert.True(g.Push(F(), -22).Open); // inside the new band
    }
}

public class GatePttTests
{
    private static float[] F(float tag = 0) => GateHelpers.Frame(tag);

    [Fact]
    public void PttTransmitsWhileHeldWithPreRoll()
    {
        var g = new Gate(new GateOptions(GateMode.Ptt, -40, 300, 2));
        g.Push(F(1), -10);
        g.Push(F(2), -10);
        Assert.False(g.Open);
        g.SetManual(pttDown: true);
        Assert.Equal(3, g.Push(F(3), -80).SendCount);
        g.SetManual(pttDown: false);
        Assert.True(g.Push(F(), -10).Closed);
    }

    [Fact]
    public void PttMuteSendsNoPreRoll()
    {
        var g = new Gate(new GateOptions(GateMode.PttMute, -40, 300, 2));
        g.Push(F(1), -10);
        g.Push(F(2), -10);
        g.SetManual(pttDown: true);
        Assert.Equal(1, g.Push(F(3), -10).SendCount);
    }

    [Fact]
    public void SwitchingFromVadToPttClosesAnOpenGate()
    {
        var g = GateHelpers.Vad();
        g.Push(F(), -30);
        g.Configure(o => o with { Mode = GateMode.Ptt });
        Assert.True(g.Push(F(), -30).Closed);
    }

    // Beyond the Swift suite: the C# gate keeps its pre-roll in preallocated
    // slots, so check the ring keeps the right frames across many pushes and
    // a pre-roll that grows on Configure.
    [Fact]
    public void PreRollSlotsSurviveLongRunsAndGrowing()
    {
        var g = GateHelpers.Vad();
        for (var i = 0; i < 50; i++) g.Push(F(i), -60);
        var d = g.Push(F(100), -30);
        Assert.Equal([48f, 49f, 100f], GateHelpers.Tags(g, d));
        g.Push(F(), -60); // release 100 ms: still open
        g.Reset();
        g.Configure(o => o with { PreRollFrames = 4 });
        for (var i = 0; i < 6; i++) g.Push(F(i), -60);
        d = g.Push(F(7), -30);
        Assert.Equal([2f, 3f, 4f, 5f, 7f], GateHelpers.Tags(g, d));
    }
}
