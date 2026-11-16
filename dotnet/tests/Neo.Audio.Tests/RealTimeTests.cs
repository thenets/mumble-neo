// Port of macos/Tests/NeoAudioTests/RealTimeTests.swift: the SPSC ring under
// two threads, the mixer's gain, duck, soft clip and deafen, the capture
// sink's downmix, and the concealer.
namespace Neo.Audio.Tests;

public class SpscRingTests
{
    [Fact]
    public void WrapsAndCounts()
    {
        var r = new SpscRing(8);
        Assert.Equal(8, r.Capacity);
        var o = new float[8];
        for (var round = 0; round < 10; round++)
        {
            var v = Enumerable.Range(0, 5).Select(i => (float)(round * 10 + i)).ToArray();
            Assert.Equal(5, r.Write(v));
            Assert.Equal(5, r.AvailableToRead());
            Assert.Equal(3, r.AvailableToWrite());
            Assert.Equal(5, r.Read(o));
            Assert.Equal(v, o[..5]);
        }
        // Full: the producer gets only what fits.
        Assert.Equal(8, r.Write(Signals.Dc(1, 9)));
        Assert.Equal(0, r.WriteZeros(1));
        Assert.Equal(3, r.Skip(3));
        Assert.Equal(5, r.AvailableToRead());
    }

    /// <summary>
    /// One producer and one consumer thread hammer a small ring with odd
    /// chunk sizes; the consumer must see the exact sequence 0, 1, 2, ...
    /// </summary>
    [Fact]
    public void TwoThreadStress()
    {
        var ring = new SpscRing(1024);
        const int total = 2_000_000;
        var mismatches = 0;
        var producer = new Thread(() =>
        {
            var next = 0;
            var chunk = new float[777];
            var size = 1;
            while (next < total)
            {
                size = size % 777 + 1;
                var n = Math.Min(size, total - next);
                for (var i = 0; i < n; i++) chunk[i] = next + i;
                var off = 0;
                while (off < n) off += ring.Write(chunk.AsSpan(off, n - off));
                next += n;
            }
        });
        var consumer = new Thread(() =>
        {
            var expect = 0;
            var buf = new float[513];
            var size = 3;
            while (expect < total)
            {
                size = size % 513 + 1;
                var got = ring.Read(buf.AsSpan(0, size));
                for (var i = 0; i < got; i++)
                {
                    if (buf[i] != expect + i) mismatches++;
                }
                expect += got;
            }
        });
        producer.Start();
        consumer.Start();
        Assert.True(producer.Join(TimeSpan.FromSeconds(60)));
        Assert.True(consumer.Join(TimeSpan.FromSeconds(60)));
        Assert.Equal(0, mismatches);
        Assert.Equal(0, ring.AvailableToRead());
    }
}

public class MixerTests
{
    /// <summary>Fill slot s with n samples of DC v.</summary>
    private static void Feed(MixerStorage m, int s, float v, int n) => m.Core.Ring(s).Write(Signals.Dc(v, n));

    private static float[] Render(MixerStorage m, int n)
    {
        var o = Signals.Dc(9, n);
        m.Core.Render(o);
        return o;
    }

    [Fact]
    public void SpeakerGainMatchesTheWebGraph()
    {
        Assert.Equal(0.8f, MixerTuning.SpeakerGain(0.8f, false, false, false));
        Assert.Equal(0f, MixerTuning.SpeakerGain(0.8f, true, false, false));
        Assert.Equal(MixerTuning.DuckGain, MixerTuning.SpeakerGain(1, false, true, false));
        Assert.Equal(1f, MixerTuning.SpeakerGain(1, false, true, true));
        Assert.Equal(0f, MixerTuning.SpeakerGain(-1, false, false, false));
    }

    [Fact]
    public void MixesActiveSlotsWithTheirGain()
    {
        var m = new MixerStorage(4);
        m.Activate(0, 0.5f);
        m.Activate(2, 0.25f);
        Feed(m, 0, 0.4f, 256);
        Feed(m, 1, 0.9f, 256); // inactive: ignored
        Feed(m, 2, 0.4f, 256);
        var o = Render(m, 256);
        // The first render snaps to the target gain: 0.4*0.5 + 0.4*0.25 = 0.3, under the limiter's knee.
        Assert.True(Math.Abs(o[0] - 0.3) < 1e-6);
        Assert.True(Math.Abs(o[255] - 0.3) < 1e-6);
        // An empty ring is silence, not stale data.
        Assert.All(Render(m, 64), v => Assert.Equal(0f, v));
    }

    [Fact]
    public void GainChangesGlideAndDuckReachesTheTarget()
    {
        var m = new MixerStorage(2);
        m.SetOutputRate(48_000);
        m.Activate(0, 1);
        Feed(m, 0, 0.5f, 4800);
        Render(m, 480);
        m.SetGain(0, MixerTuning.DuckGain);
        var ramp = Render(m, 4320);
        // No step: the first sample after the change has barely moved...
        Assert.True(ramp[0] > 0.49);
        // ...after 15 ms (one time constant) it is ~63 % of the way...
        var expected15 = 0.5f * (MixerTuning.DuckGain + (1 - MixerTuning.DuckGain) * (float)Math.Exp(-1.0));
        Assert.True(Math.Abs(ramp[720] - expected15) < 0.01);
        // ...and after 90 ms it sits at the ducked level.
        Assert.True(Math.Abs(ramp[4319] - 0.5 * MixerTuning.DuckGain) < 1e-3);
    }

    [Fact]
    public void OutputVolumeAndSoftClip()
    {
        var m = new MixerStorage(3);
        for (var s = 0; s < 3; s++)
        {
            m.Activate(s, 1);
            Feed(m, s, 0.6f, 128);
        }
        m.SetOutputVolume(1);
        var hot = Render(m, 128);
        // 1.8 would clip: the limiter bends it under -1 dBFS.
        Assert.True(hot[0] < (float)AutoLevelTuning.LimitCeiling);
        Assert.True(hot[0] > 0.85);
        for (var s = 0; s < 3; s++) Feed(m, s, 0.2f, 128);
        m.SetOutputVolume(0.5f);
        var quiet = Render(m, 128);
        Assert.True(Math.Abs(quiet[0] - 0.3) < 1e-6); // under the knee: untouched
        // Even far over full scale the output stays at the ceiling (float tanh saturates to it).
        Assert.True(SoftClip.Limit(-5f) >= -(float)AutoLevelTuning.LimitCeiling);
        Assert.True(SoftClip.Limit(1.2f) < (float)AutoLevelTuning.LimitCeiling);
        Assert.Equal(0.5f, SoftClip.Limit(0.5f));
    }

    [Fact]
    public void DeafenGivesSilenceAndStillDrainsTheSlots()
    {
        var m = new MixerStorage(1);
        m.Activate(0, 1);
        Feed(m, 0, 0.3f, 512);
        m.SetDeafened(true);
        Assert.All(Render(m, 256), v => Assert.Equal(0f, v));
        Assert.Equal(256, m.Core.Ring(0).AvailableToRead());
        m.SetDeafened(false);
        Assert.True(Math.Abs(Render(m, 256)[0] - 0.3) < 1e-6);
    }

    [Fact]
    public void RendersIntoAnInterleavedStereoBuffer()
    {
        var m = new MixerStorage(1);
        m.Activate(0, 1);
        Feed(m, 0, 0.25f, 64);
        var samples = new float[128];
        m.Core.RenderInterleaved(samples, 64, 2);
        Assert.All(samples, v => Assert.True(Math.Abs(v - 0.25) < 1e-6));
    }

    [Fact]
    public void RecordsTheMix()
    {
        var m = new MixerStorage(1);
        var rec = m.EnableRecording(1024);
        m.Activate(0, 1);
        Feed(m, 0, 0.1f, 100);
        Render(m, 100);
        Assert.Equal(100, rec.AvailableToRead());
    }
}

public class CaptureSinkTests
{
    [Fact]
    public void DownmixesNonInterleavedChannels()
    {
        var c = new CaptureStorage(1024);
        var planar = Signals.Dc(0.2f, 32).Concat(Signals.Dc(0.6f, 32)).ToArray();
        c.Sink.WritePlanar(planar, 32, 2);
        var o = new float[64];
        var n = c.Ring.Read(o);
        Assert.Equal(32, n);
        Assert.True(Math.Abs(o[0] - 0.4) < 1e-6);
    }

    // The interleaved form WASAPI delivers (beyond the Swift suite, which
    // covers it through AudioBufferList inside its stereo render test).
    [Fact]
    public void DownmixesInterleavedChannelsOrTakesTheFirst()
    {
        var c = new CaptureStorage(1024);
        var il = Enumerable.Range(0, 64).Select(i => i % 2 == 0 ? 0.2f : 0.6f).ToArray();
        c.Sink.WriteInterleaved(il, 32, 2);
        c.Sink.WriteInterleaved(il, 32, 2, firstChannelOnly: true);
        var o = new float[64];
        Assert.Equal(64, c.Ring.Read(o));
        Assert.True(Math.Abs(o[0] - 0.4) < 1e-6);
        Assert.True(Math.Abs(o[32] - 0.2) < 1e-6);
    }

    [Fact]
    public void CountsOverruns()
    {
        var c = new CaptureStorage(16);
        c.Sink.WriteInterleaved(Signals.Dc(0.1f, 40), 40, 1);
        Assert.Equal(24, c.Overruns);
    }
}

public class ConcealerTests
{
    [Fact]
    public void RepeatsWholePitchPeriodsWithADecayThenSilence()
    {
        var c = new Concealer();
        // 200 Hz: a 240-sample period (10 ms).
        var tone = Enumerable.Range(0, 1920).Select(i => (float)(0.3 * Math.Sin(2 * Math.PI * 200 * i / 48000))).ToArray();
        c.Remember(tone.AsSpan(0, 960));
        c.Remember(tone.AsSpan(960, 960));
        c.Begin();
        Assert.True(c.Concealing);
        var o = new float[2880];
        c.Fill(o);
        // Continues the waveform: the first concealed samples follow the tone.
        for (var i = 0; i < 48; i++)
        {
            var ideal = (float)(0.3 * Math.Sin(2 * Math.PI * 200 * (1920 + i) / 48000));
            Assert.True(Math.Abs(o[i] - ideal) < 0.02);
        }
        Assert.True(Signals.Rms(o, 0, 480) > Signals.Rms(o, 1920, 2400));
        Assert.True(Signals.Rms(o, 2400, 2880) < 0.05);
        Assert.True(c.Exhausted);
        Assert.Equal(0f, c.Next()); // past 60 ms: silence
        // A real frame ends the concealment.
        c.Remember(tone.AsSpan(0, 960));
        Assert.False(c.Concealing);
    }

    [Fact]
    public void WithoutHistoryItIsSilent()
    {
        var c = new Concealer();
        c.Begin();
        Assert.Equal(0f, c.Next());
    }
}
