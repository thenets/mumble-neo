// Port of macos/Tests/NeoAudioTests/AutoLevelTests.swift (itself web/src/audio/autoLevel.test.ts).
using T = Neo.Audio.AutoLevelTuning;

namespace Neo.Audio.Tests;

internal static class AutoLevelHelpers
{
    public const int Fps = 50;
    /// <summary>A speech frame's crest: peak this far above RMS.</summary>
    public const double Crest = 12.0;

    /// <summary>Feed n frames of (db, p); the peak is Crest over the RMS.</summary>
    public static List<AutoLevelState> Feed(AutoLevel a, int n, Func<int, double> db, double? p)
    {
        var o = new List<AutoLevelState>(n);
        for (var i = 0; i < n; i++)
        {
            var d = db(i);
            o.Add(a.Analyse(d, p, d + Crest));
        }
        return o;
    }

    public static List<AutoLevelState> Feed(AutoLevel a, int n, double db, double? p) => Feed(a, n, _ => db, p);

    /// <summary>Speech as RNNoise sees it: p high, the level wobbling a few dB per syllable.</summary>
    public static Func<int, double> Speech(double db) => i => db + 3 * Math.Sin(i / 3.0);
}

public class AutoLevelNoSpeechTests
{
    private const int Fps = AutoLevelHelpers.Fps;

    [Theory]
    [InlineData(-70.0)]
    [InlineData(-60.0)]
    [InlineData(-45.0)]
    [InlineData(-30.0)]
    [InlineData(-15.0)]
    public void SteadyNoiseWithSpeechProbabilityHoldsTheGain(double level)
    {
        var a = new AutoLevel(0);
        var states = AutoLevelHelpers.Feed(a, 60 * Fps, level, 0.05);
        Assert.True(states.Max(s => s.GainDb) <= 0);
    }

    [Theory]
    [InlineData(-70.0)]
    [InlineData(-60.0)]
    [InlineData(-45.0)]
    [InlineData(-30.0)]
    [InlineData(-15.0)]
    public void SteadyNoiseWithoutSpeechProbabilityHoldsTheGain(double level)
    {
        var a = new AutoLevel(0);
        var states = new List<AutoLevelState>();
        for (var i = 0; i < 60 * Fps; i++) states.Add(a.Analyse(level, null, level + 11));
        Assert.True(states.Max(s => s.GainDb) <= 0);
        Assert.DoesNotContain(states, s => s.Attempt);
    }

    [Fact]
    public void SilenceAfterQuietSpeechHoldsTheLearnedGain()
    {
        var a = new AutoLevel(0);
        AutoLevelHelpers.Feed(a, 2 * Fps, -70, 0.01);
        AutoLevelHelpers.Feed(a, 6 * Fps, AutoLevelHelpers.Speech(-42), 0.9);
        var after = a.GainDb;
        Assert.True(after > 0);
        var quiet = AutoLevelHelpers.Feed(a, 30 * Fps, -70, 0.01);
        Assert.True(Math.Abs(quiet.Max(s => s.GainDb) - after) < 1e-6);
    }
}

public class AutoLevelQuietSpeechTests
{
    private const int Fps = AutoLevelHelpers.Fps;

    [Fact]
    public void RaisesTowardTheTargetSlowlyAndOnlyAfterOneSecond()
    {
        var a = new AutoLevel(0);
        AutoLevelHelpers.Feed(a, 2 * Fps, -70, 0.02);
        var states = AutoLevelHelpers.Feed(a, 15 * Fps, AutoLevelHelpers.Speech(-31), 0.9);
        var firstRaise = states.FindIndex(s => s.GainDb > 0);
        Assert.True(firstRaise >= Fps);
        for (var i = 1; i < states.Count; i++)
        {
            Assert.True(states[i].GainDb - states[i - 1].GainDb <= T.GainUpDbPerS / Fps + 1e-9);
        }
        var last = states[^1];
        Assert.True(last.SpeechDb!.Value > T.TargetDb - T.TargetBandDb);
        Assert.True(last.SpeechDb!.Value <= T.TargetDb);
    }

    [Fact]
    public void BelowTheMeterFloorANearSilentRoomDoesNotHoldAQuietTalkerBack()
    {
        var a = new AutoLevel(0);
        AutoLevelHelpers.Feed(a, 2 * Fps, -110, 0.01);
        AutoLevelHelpers.Feed(a, 20 * Fps, AutoLevelHelpers.Speech(-46), 0.9);
        Assert.True(Math.Abs(a.GainDb - T.GainMaxDb) < 1e-6);
    }

    [Fact]
    public void NeverBoostsTheRoomPastMinus50()
    {
        var a = new AutoLevel(0);
        AutoLevelHelpers.Feed(a, 2 * Fps, -58, 0.02);
        AutoLevelHelpers.Feed(a, 20 * Fps, AutoLevelHelpers.Speech(-45), 0.9);
        Assert.True(a.GainDb <= 8 + 1e-9);
        Assert.True(a.State().NoiseDb <= -50 + 1e-9);
    }

    [Fact]
    public void ShortVoicedBlipsAreNotAnAttempt()
    {
        var a = new AutoLevel(0);
        AutoLevelHelpers.Feed(a, 2 * Fps, -65, 0.02);
        for (var k = 0; k < 100; k++)
        {
            var blip = AutoLevelHelpers.Feed(a, 7, -40, 0.9);
            Assert.DoesNotContain(blip, s => s.Attempt);
            AutoLevelHelpers.Feed(a, 20, -65, 0.02);
        }
        Assert.Equal(0, a.GainDb);
        Assert.Null(a.State().SpeechDb);
    }

    [Fact]
    public void SpeechThatIsTooLoudComesDown()
    {
        var a = new AutoLevel(0);
        AutoLevelHelpers.Feed(a, Fps, -65, 0.02);
        AutoLevelHelpers.Feed(a, 10 * Fps, AutoLevelHelpers.Speech(-8), 0.9);
        Assert.True(a.State().SpeechDb!.Value <= T.TargetDb + T.TargetBandDb);
        Assert.True(a.GainDb < -6);
    }
}

public class AutoLevelClipTests
{
    [Fact]
    public void CutsTheGainBy3dBAtOnceInAnyState()
    {
        var a = new AutoLevel(10);
        a.Analyse(-70, 0.01, -70);
        var s = a.Analyse(-30, 0.0, -0.5);
        Assert.Equal(7, s.GainDb);
        Assert.Equal(-3, new AutoLevel(0).Analyse(-30, null, -40, clip: true).GainDb);
    }
}

public class AutoLevelThresholdTests
{
    private const int Fps = AutoLevelHelpers.Fps;

    [Fact]
    public void StaysBetweenFloorAndSpeechAndFollowsARisingFloor()
    {
        var a = new AutoLevel(0);
        AutoLevelHelpers.Feed(a, 2 * Fps, -65, 0.02);
        AutoLevelHelpers.Feed(a, 3 * Fps, AutoLevelHelpers.Speech(-20), 0.9);
        var s = a.State();
        Assert.True(s.ThresholdDb >= s.NoiseDb + 8);
        Assert.True(s.ThresholdDb <= s.SpeechDb!.Value - 6);
        var before = s.ThresholdDb;
        AutoLevelHelpers.Feed(a, 25 * Fps, -45, 0.05);
        s = a.State();
        Assert.True(Math.Abs(s.NoiseDb - -45) < 0.05);
        Assert.True(s.ThresholdDb > before);
        Assert.True(s.ThresholdDb >= s.NoiseDb + 8 - 1e-9);
        Assert.True(s.ThresholdDb <= s.SpeechDb!.Value - 6 + 1e-9);
    }

    [Fact]
    public void BeforeAnySpeechSits12dBOverTheFloorNeverAboveMinus40()
    {
        var a = new AutoLevel(0);
        Assert.True(Math.Abs(AutoLevelHelpers.Feed(a, Fps, -66, 0.02)[^1].ThresholdDb - -54) < 1e-6);
        var b = new AutoLevel(0);
        Assert.Equal(-40, AutoLevelHelpers.Feed(b, Fps, -45, 0.02)[^1].ThresholdDb);
    }

    [Fact]
    public void StaysOnTheMeterScaleInANearSilentRoom() =>
        Assert.Equal(-60, AutoLevelHelpers.Feed(new AutoLevel(0), Fps, -110, 0.01)[^1].ThresholdDb);

    [Fact]
    public void SpeechNeverDragsTheFloorUp()
    {
        var a = new AutoLevel(0);
        AutoLevelHelpers.Feed(a, 2 * Fps, -65, 0.02);
        AutoLevelHelpers.Feed(a, 20 * Fps, AutoLevelHelpers.Speech(-25), 0.95);
        Assert.True(Math.Abs(a.State().NoiseDb - (-65 + a.GainDb)) < 1e-6);
    }
}

public class AutoLevelGateTests
{
    private const int Fps = AutoLevelHelpers.Fps;

    [Fact]
    public void KeyboardBurstsDoNotOpenTheGateSpeechDoes()
    {
        var a = new AutoLevel(0);
        var gate = new Gate(new GateOptions(GateMode.Vad, -40, 400, 2, RequireVoiced: true));
        var empty = new float[960];
        GateDecision Step(double db, double p)
        {
            var s = a.Analyse(db, p, db + AutoLevelHelpers.Crest);
            gate.Configure(gate.CurrentOptions with { ThresholdDb = s.ThresholdDb });
            return gate.Push(empty, db + s.GainDb, s.Voiced);
        }
        for (var i = 0; i < 2 * Fps; i++) Step(-65, 0.02);
        for (var i = 0; i < 5 * Fps; i++) Assert.False(Step(i % 7 < 2 ? -15 : -65, 0.1).Open);
        var opened = false;
        for (var i = 0; i < Fps; i++) opened = Step(AutoLevelHelpers.Speech(-30)(i), 0.9).Open || opened;
        Assert.True(opened);
    }
}

public class ApplyGainTests
{
    [Fact]
    public void ScalesRampsAndNeverReachesTheCeiling()
    {
        var pcm = Signals.Dc(0.1f);
        AutoLevel.ApplyGain(pcm, 6);
        Assert.True(Math.Abs(pcm[500] - 0.1 * Math.Pow(10, 6.0 / 20)) < 1e-6);
        var ramp = Signals.Dc(0.1f);
        AutoLevel.ApplyGain(ramp, 6, 0);
        Assert.True(ramp[0] < ramp[959]);
        Assert.True(Math.Abs(ramp[959] - 0.1 * Math.Pow(10, 6.0 / 20)) < 1e-6);
        var hot = Enumerable.Range(0, 960).Select(i => i % 2 == 1 ? 0.9f : -0.9f).ToArray();
        AutoLevel.ApplyGain(hot, 24);
        Assert.True(AutoLevel.FramePeakDb(hot) < -1);
        Assert.True(hot.Max(MathF.Abs) < T.LimitCeiling);
    }

    [Fact]
    public void IsANoOpAtZero()
    {
        float[] pcm = [0.5f, -0.95f];
        AutoLevel.ApplyGain(pcm, 0);
        Assert.Equal([0.5f, -0.95f], pcm);
    }
}

public class AutoLevelQuietStretchTests
{
    private const int Fps = AutoLevelHelpers.Fps;

    [Theory]
    [InlineData(60)]
    [InlineData(240)]
    [InlineData(400)]
    public void QuietWithAMurmurEverySecondKeepsTheGain(int ms)
    {
        var a = new AutoLevel(0);
        AutoLevelHelpers.Feed(a, 3 * Fps, AutoLevelHelpers.Speech(-20), 0.9);
        var before = a.GainDb;
        var n = ms / 20;
        for (var k = 0; k < 60; k++)
        {
            AutoLevelHelpers.Feed(a, Fps - n, -62, 0.1);
            AutoLevelHelpers.Feed(a, n, AutoLevelHelpers.Speech(-48), 0.75);
        }
        Assert.True(a.GainDb <= before + 0.5);
    }

    [Fact]
    public void TheBoostIsCappedAt12dB()
    {
        var a = new AutoLevel(0);
        for (var k = 0; k < 30; k++)
        {
            AutoLevelHelpers.Feed(a, 40, AutoLevelHelpers.Speech(-60), 0.9);
            AutoLevelHelpers.Feed(a, 10, -100, 0.05);
        }
        Assert.True(a.GainDb <= 12);
    }

    [Fact]
    public void LoudSpeechAfterABoostLosesItOnItsFirstFrame()
    {
        var a = new AutoLevel(12);
        var st = a.Analyse(-8, 0.9, -8 + AutoLevelHelpers.Crest);
        Assert.True(-8 + st.GainDb <= -8);
    }
}
