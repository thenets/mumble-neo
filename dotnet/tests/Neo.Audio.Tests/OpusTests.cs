// Port of macos/Tests/NeoAudioTests/OpusCodecTests.swift and OpusRoundTripTests.swift:
// the voice codec wrappers (round trip quality, FEC recovery of one lost
// frame, Opus PLC) and the vendored libopus itself.
using Neo.Native;

namespace Neo.Audio.Tests;

public class OpusCodecTests
{
    /// <summary>The encoder's lookahead in samples (the decoder output's delay).</summary>
    private static int Lookahead()
    {
        using var e = new OpusVoiceEncoder();
        return e.Get(Opus.GetLookaheadRequest);
    }

    [Fact]
    public void EncoderIsConfiguredForVoice()
    {
        using var enc = new OpusVoiceEncoder();
        Assert.Equal(40_000, enc.Get(Opus.GetBitrateRequest));
        Assert.Equal(0, enc.Get(Opus.GetVbrRequest));
        Assert.Equal(1, enc.Get(Opus.GetInbandFecRequest));
        Assert.Equal(10, enc.Get(Opus.GetPacketLossPercRequest));
        Assert.Equal(0, enc.Get(Opus.GetDtxRequest));
        Assert.Equal(Opus.ApplicationVoip, enc.Get(Opus.GetApplicationRequest));
        enc.SetBitrate(24_000);
        Assert.Equal(24_000, enc.Get(Opus.GetBitrateRequest));
        enc.SetBitrate(1_000);
        Assert.Equal(OpusVoice.MinBitrate, enc.Bitrate);
    }

    [Fact]
    public void ConstantBitrateGivesEqualPacketSizes()
    {
        using var enc = new OpusVoiceEncoder();
        var x = Signals.VoiceLike(50);
        var sizes = Enumerable.Range(10, 40).Select(k => enc.Encode(Signals.Frame(x, k)).Length).ToList();
        // 40 kbit/s = 100 bytes per 20 ms frame.
        Assert.Single(sizes.Distinct());
        Assert.Equal(100, sizes[0]);
    }

    /// <summary>A 440 Hz tone at 40 kbit/s keeps its waveform (SNR measured at the codec's own delay, the encoder lookahead).</summary>
    [Fact]
    public void RoundTripSnr()
    {
        using var enc = new OpusVoiceEncoder();
        using var dec = new OpusVoiceDecoder();
        var src = new SineSource(440, 0.3f);
        var x = src.Next(100 * 960);
        var y = new List<float>();
        for (var k = 0; k < 100; k++) y.AddRange(dec.Decode(enc.Encode(Signals.Frame(x, k))));
        Assert.Equal(x.Length, y.Count);
        var lookahead = Lookahead();
        Assert.Equal(312, lookahead); // 6.5 ms
        var r = Signals.Snr(x, y.Skip(lookahead - 48).ToArray(), 97, 20 * 960);
        Assert.True(r.Db > 20, $"SNR {r.Db} dB at lag {lookahead - 48 + r.Lag}");
    }

    /// <summary>
    /// Speech goes through SILK, which keeps the spectrum rather than the
    /// waveform: the level survives (waveform SNR is only ~5 dB, by design).
    /// </summary>
    [Fact]
    public void RoundTripKeepsAVoiceLevel()
    {
        using var enc = new OpusVoiceEncoder();
        using var dec = new OpusVoiceDecoder();
        var x = Signals.VoiceLike(100);
        var y = new List<float>();
        for (var k = 0; k < 100; k++) y.AddRange(dec.Decode(enc.Encode(Signals.Frame(x, k))));
        var ratio = Signals.RmsOf(y.Skip(20 * 960).ToArray()) / Signals.RmsOf(x.AsSpan(20 * 960));
        Assert.True(ratio > 0.7 && ratio < 1.3, $"level ratio {ratio}");
    }

    [Fact]
    public void FecRecoversOneLostFrame()
    {
        using var enc = new OpusVoiceEncoder();
        var x = Signals.VoiceLike(60);
        var packets = Enumerable.Range(0, 60).Select(k => enc.Encode(Signals.Frame(x, k))).ToArray();
        const int lost = 40;
        // The packet after the loss carries LBRR (in-band FEC) data.
        Assert.True(OpusPacket.HasLbrr(packets[lost + 1]));

        // Reference: everything decoded.
        using var reference = new OpusVoiceDecoder();
        var clean = packets.Select(p => reference.Decode(p)).ToArray();

        // FEC: frame 40 lost, recovered from 41's redundancy.
        using var a = new OpusVoiceDecoder();
        for (var k = 0; k < lost; k++) a.Decode(packets[k]);
        var fec = a.DecodeFec(packets[lost + 1]);
        var after = a.Decode(packets[lost + 1]);

        // PLC only, for comparison.
        using var b = new OpusVoiceDecoder();
        for (var k = 0; k < lost; k++) b.Decode(packets[k]);
        var plc = b.Conceal();

        Assert.Equal(960, fec.Length);
        var fecSnr = Signals.Snr(clean[lost], fec, 1, 0).Db;
        var plcSnr = Signals.Snr(clean[lost], plc, 1, 0).Db;
        Assert.True(Signals.RmsOf(fec) > 0.5 * Signals.RmsOf(clean[lost]));
        Assert.True(fecSnr > plcSnr, $"FEC {fecSnr} dB vs PLC {plcSnr} dB against the clean decode");
        Assert.True(fecSnr > 3, $"FEC {fecSnr} dB");
        // Decoding resumes normally after the recovered frame.
        Assert.True(Signals.Snr(clean[lost + 1], after, 1, 0).Db > 3);
    }

    [Fact]
    public void PlcIsNonSilentAndDecays()
    {
        using var enc = new OpusVoiceEncoder();
        using var dec = new OpusVoiceDecoder();
        var x = Signals.VoiceLike(30);
        for (var k = 0; k < 30; k++) dec.Decode(enc.Encode(Signals.Frame(x, k)));
        var levels = Enumerable.Range(0, 12).Select(_ => Signals.RmsOf(dec.Conceal())).ToArray();
        Assert.True(levels[0] > 0.03, $"first concealed frame RMS {levels[0]}");
        Assert.True(levels[11] < 0.5 * levels[0], $"levels {string.Join(", ", levels)}");
        Assert.True(levels[^1] < levels[0]);
    }

    [Fact]
    public unsafe void APacketOfTheWrongDurationIsReported()
    {
        // A 10 ms packet, built by a raw encoder at 480 samples.
        var enc = Opus.opus_encoder_create(48_000, 1, Opus.ApplicationVoip, out var err);
        Assert.NotEqual(0, enc);
        try
        {
            var pcm = Signals.Dc(0.1f, 480);
            var o = new byte[1275];
            int n;
            fixed (float* p = pcm)
            fixed (byte* d = o)
            {
                n = Opus.opus_encode_float(enc, p, 480, d, 1275);
            }
            Assert.True(n > 0);
            Assert.Equal(480, OpusVoiceDecoder.Samples(o.AsSpan(0, n)));
        }
        finally
        {
            Opus.opus_encoder_destroy(enc);
        }
    }
}

public class OpusRoundTripTests
{
    [Fact]
    public void VersionIsTheVendoredRelease() => Assert.StartsWith("libopus 1.5.2", OpusInfo.Version);

    /// <summary>
    /// One 20 ms, 48 kHz mono frame of a 440 Hz tone through
    /// opus_encode_float and opus_decode_float, as the voice path will use them.
    /// </summary>
    [Fact]
    public unsafe void TwentyMillisecondFrameRoundTrips()
    {
        const int rate = OpusInfo.SampleRate;
        const int n = OpusInfo.FrameSamples;
        var enc = Opus.opus_encoder_create(rate, 1, Opus.ApplicationVoip, out var err);
        Assert.NotEqual(0, enc);
        Assert.Equal(Opus.Ok, err);
        var dec = Opus.opus_decoder_create(rate, 1, out err);
        Assert.NotEqual(0, dec);
        Assert.Equal(Opus.Ok, err);
        try
        {
            // A few frames, so the encoder settles past its first-frame ramp.
            var o = new float[n];
            var lastPacket = 0;
            var phase = 0.0;
            for (var f = 0; f < 10; f++)
            {
                var pcm = new float[n];
                for (var i = 0; i < n; i++)
                {
                    pcm[i] = (float)(Math.Sin(phase) * 0.5);
                    phase += 2 * Math.PI * 440 / rate;
                }
                var packet = new byte[1275];
                int bytes, samples;
                fixed (float* p = pcm)
                fixed (byte* pk = packet)
                fixed (float* po = o)
                {
                    bytes = Opus.opus_encode_float(enc, p, n, pk, packet.Length);
                    Assert.True(bytes > 0);
                    // The packet's TOC says 20 ms, which the protocol requires.
                    Assert.Equal(n, Opus.opus_packet_get_samples_per_frame(pk, rate) * Opus.opus_packet_get_nb_frames(pk, bytes));
                    samples = Opus.opus_decode_float(dec, pk, bytes, po, n, 0);
                }
                lastPacket = bytes;
                Assert.Equal(n, samples);
            }
            Assert.True(lastPacket > 10);
            // The decoded tone has about the energy of the input (RMS 0.354).
            var rms = Signals.RmsOf(o);
            Assert.True(rms > 0.2 && rms < 0.5, $"decoded RMS {rms}");
        }
        finally
        {
            Opus.opus_encoder_destroy(enc);
            Opus.opus_decoder_destroy(dec);
        }
    }

    [Fact]
    public unsafe void PacketLossConcealmentFillsAFrame()
    {
        var dec = Opus.opus_decoder_create(OpusInfo.SampleRate, 1, out _);
        Assert.NotEqual(0, dec);
        try
        {
            var o = Signals.Dc(1, OpusInfo.FrameSamples);
            int samples;
            // A NULL packet asks for concealment of one lost frame.
            fixed (float* po = o) samples = Opus.opus_decode_float(dec, null, 0, po, OpusInfo.FrameSamples, 0);
            Assert.Equal(OpusInfo.FrameSamples, samples);
        }
        finally
        {
            Opus.opus_decoder_destroy(dec);
        }
    }
}
