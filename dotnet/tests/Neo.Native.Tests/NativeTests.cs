namespace Neo.Native.Tests;

public class NativeTests
{
    [Fact]
    public void NeoVersionLoadsLibNeo()
    {
        var v = LibNeo.Version;
        Assert.Contains("protocol 2", v);
        Assert.Matches(@"go1\.|Rust ", v);
    }

    [Fact]
    public void ResolverSearchesTheDevNativeFolder()
    {
        Assert.Contains(NativeLibraries.SearchDirectories(),
            d => d.EndsWith(Path.Combine("dotnet", "native", NativeLibraries.Rid), StringComparison.Ordinal));
        // Loading twice gives the same handle: never reloaded, never freed.
        Assert.Equal(NativeLibraries.Load(NativeLibraries.LibNeo), NativeLibraries.Load(NativeLibraries.LibNeo));
    }

    [Fact]
    public void OpusVersionIs152() => Assert.Equal("libopus 1.5.2", Opus.Version);

    // One 20 ms frame of a 440 Hz tone through the encoder and back: the
    // decoder gives a full frame with most of the energy, and the ctl
    // wrappers set and read the bitrate.
    [Fact]
    public unsafe void OpusRoundTripsOneFrame()
    {
        const int rate = 48_000, frame = 960;
        var enc = Opus.opus_encoder_create(rate, 1, Opus.ApplicationVoip, out var err);
        Assert.Equal(Opus.Ok, err);
        Assert.NotEqual(0, enc);
        var dec = Opus.opus_decoder_create(rate, 1, out err);
        Assert.Equal(Opus.Ok, err);
        try
        {
            Assert.Equal(Opus.Ok, Opus.neo_opus_encoder_set(enc, Opus.SetBitrateRequest, 32_000));
            Assert.Equal(Opus.Ok, Opus.neo_opus_encoder_get(enc, Opus.GetBitrateRequest, out var bitrate));
            Assert.Equal(32_000, bitrate);

            var pcm = new short[frame];
            var packet = new byte[1500];
            var output = new short[frame];
            double inEnergy = 0, outEnergy = 0;
            // A few frames so the codec's look-ahead fills; measure the last.
            for (var f = 0; f < 5; f++)
            {
                for (var i = 0; i < frame; i++)
                {
                    pcm[i] = (short)(8000 * Math.Sin(2 * Math.PI * 440 * (f * frame + i) / rate));
                }
                int len, got;
                fixed (short* p = pcm)
                fixed (byte* d = packet)
                fixed (short* o = output)
                {
                    len = Opus.opus_encode(enc, p, frame, d, packet.Length);
                    Assert.True(len > 0, $"opus_encode: {Opus.StrError(len)}");
                    Assert.Equal(frame, Opus.opus_packet_get_nb_samples(d, len, rate));
                    got = Opus.opus_decode(dec, d, len, o, frame, 0);
                }
                Assert.Equal(frame, got);
                inEnergy = pcm.Sum(s => (double)s * s);
                outEnergy = output.Sum(s => (double)s * s);
            }
            Assert.InRange(outEnergy / inEnergy, 0.5, 2.0);
        }
        finally
        {
            Opus.opus_encoder_destroy(enc);
            Opus.opus_decoder_destroy(dec);
        }
    }
}
