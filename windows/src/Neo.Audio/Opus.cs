// libopus wrappers for the voice path: 48 kHz mono, 20 ms frames of 960
// samples (docs/protocol.md section 5). Port of
// macos/Sources/NeoAudio/Opus.swift over Neo.Native's binding.
//
// Encoder: VOIP application, constant bitrate (with end-to-end encryption a
// variable bitrate's packet sizes would still say something about what is
// said), in-band FEC on with 10 % expected loss, DTX off (the gate decides
// when to send), bitrate settable (default 40 kbit/s, as the web client).
//
// Decoder: normal decode, FEC (recover a lost frame from the next packet's
// in-band redundancy) and PLC (opus_decode(NULL)).
//
// Neither is thread-safe: one instance belongs to one thread (the TX thread
// owns the encoder, the decode thread one decoder per speaker). The span
// methods do not allocate.

using OpusLib = Neo.Native.Opus;

namespace Neo.Audio;

public sealed class OpusException(string op, int code)
    : Exception($"opus {op} failed: {code} ({OpusLib.StrError(code)})")
{
    public string Operation { get; } = op;
    public int Code { get; } = code;
}

public static class OpusVoice
{
    public const int SampleRate = 48_000;
    public const int FrameSamples = 960;
    public const int DefaultBitrate = 40_000;
    public const int MinBitrate = 6_000;
    public const int MaxBitrate = 128_000;
    /// <summary>The largest Opus packet (RFC 6716).</summary>
    public const int MaxPacket = 1275;
    public const int ExpectedLossPercent = 10;
}

/// <summary>Packet inspectors (no codec state).</summary>
public static unsafe class OpusPacket
{
    /// <summary>Samples per channel in a packet at 48 kHz, or a negative error.</summary>
    public static int Samples(ReadOnlySpan<byte> packet)
    {
        if (packet.IsEmpty) return -1;
        fixed (byte* p = packet) return OpusLib.opus_packet_get_nb_samples(p, packet.Length, OpusVoice.SampleRate);
    }

    /// <summary>Whether the packet carries in-band FEC (SILK LBRR) data.</summary>
    public static bool HasLbrr(ReadOnlySpan<byte> packet)
    {
        if (packet.IsEmpty) return false;
        fixed (byte* p = packet) return OpusLib.opus_packet_has_lbrr(p, packet.Length) == 1;
    }

    /// <summary>Samples per frame (from the TOC byte) at the given rate.</summary>
    public static int SamplesPerFrame(ReadOnlySpan<byte> packet, int rate = OpusVoice.SampleRate)
    {
        if (packet.IsEmpty) return -1;
        fixed (byte* p = packet) return OpusLib.opus_packet_get_samples_per_frame(p, rate);
    }

    /// <summary>Frames in the packet, or a negative error.</summary>
    public static int Frames(ReadOnlySpan<byte> packet)
    {
        if (packet.IsEmpty) return -1;
        fixed (byte* p = packet) return OpusLib.opus_packet_get_nb_frames(p, packet.Length);
    }
}

public sealed unsafe class OpusVoiceEncoder : IDisposable
{
    private nint _enc;

    public int Bitrate { get; private set; }

    public OpusVoiceEncoder(int bitrate = OpusVoice.DefaultBitrate)
    {
        _enc = OpusLib.opus_encoder_create(OpusVoice.SampleRate, 1, OpusLib.ApplicationVoip, out var err);
        if (_enc == 0 || err != OpusLib.Ok) throw new OpusException("encoder_create", err);
        OpusLib.neo_opus_encoder_set(_enc, OpusLib.SetVbrRequest, 0);
        OpusLib.neo_opus_encoder_set(_enc, OpusLib.SetInbandFecRequest, 1);
        OpusLib.neo_opus_encoder_set(_enc, OpusLib.SetPacketLossPercRequest, OpusVoice.ExpectedLossPercent);
        OpusLib.neo_opus_encoder_set(_enc, OpusLib.SetDtxRequest, 0);
        OpusLib.neo_opus_encoder_set(_enc, OpusLib.SetSignalRequest, OpusLib.SignalVoice);
        SetBitrate(bitrate);
    }

    ~OpusVoiceEncoder() => Free();

    public void Dispose()
    {
        Free();
        GC.SuppressFinalize(this);
    }

    private void Free()
    {
        var e = Interlocked.Exchange(ref _enc, 0);
        if (e != 0) OpusLib.opus_encoder_destroy(e);
    }

    private nint Handle => _enc != 0 ? _enc : throw new ObjectDisposedException(nameof(OpusVoiceEncoder));

    /// <summary>Clamped to 6..128 kbit/s.</summary>
    public void SetBitrate(int bps)
    {
        var b = Math.Min(OpusVoice.MaxBitrate, Math.Max(OpusVoice.MinBitrate, bps));
        if (b == Bitrate) return;
        Bitrate = b;
        OpusLib.neo_opus_encoder_set(Handle, OpusLib.SetBitrateRequest, b);
    }

    /// <summary>Read back an encoder setting (an OPUS_GET_*_REQUEST), for tests.</summary>
    public int Get(int request)
    {
        OpusLib.neo_opus_encoder_get(Handle, request, out var v);
        return v;
    }

    public void Reset() => OpusLib.neo_opus_encoder_reset(Handle);

    /// <summary>Encode one 960-sample frame into output (at least MaxPacket bytes); returns the packet length.</summary>
    public int Encode(ReadOnlySpan<float> pcm, Span<byte> output)
    {
        if (pcm.Length < OpusVoice.FrameSamples) throw new ArgumentException("a voice frame is 960 samples", nameof(pcm));
        int n;
        fixed (float* p = pcm)
        fixed (byte* o = output)
        {
            n = OpusLib.opus_encode_float(Handle, p, OpusVoice.FrameSamples, o, output.Length);
        }
        if (n < 0) throw new OpusException("encode", n);
        return n;
    }

    /// <summary>Encode one frame into a new array (tests, loopback).</summary>
    public byte[] Encode(ReadOnlySpan<float> pcm)
    {
        Span<byte> buf = stackalloc byte[OpusVoice.MaxPacket];
        var n = Encode(pcm, buf);
        return buf[..n].ToArray();
    }
}

public sealed unsafe class OpusVoiceDecoder : IDisposable
{
    private nint _dec;

    public OpusVoiceDecoder()
    {
        _dec = OpusLib.opus_decoder_create(OpusVoice.SampleRate, 1, out var err);
        if (_dec == 0 || err != OpusLib.Ok) throw new OpusException("decoder_create", err);
    }

    ~OpusVoiceDecoder() => Free();

    public void Dispose()
    {
        Free();
        GC.SuppressFinalize(this);
    }

    private void Free()
    {
        var d = Interlocked.Exchange(ref _dec, 0);
        if (d != 0) OpusLib.opus_decoder_destroy(d);
    }

    private nint Handle => _dec != 0 ? _dec : throw new ObjectDisposedException(nameof(OpusVoiceDecoder));

    public void Reset() => OpusLib.neo_opus_decoder_reset(Handle);

    /// <summary>Samples per channel in a packet at 48 kHz, or a negative error.</summary>
    public static int Samples(ReadOnlySpan<byte> packet) => OpusPacket.Samples(packet);

    /// <summary>Decode one packet into output[0..960); returns the sample count.</summary>
    public int Decode(ReadOnlySpan<byte> packet, Span<float> output) => Run(packet, output, 0, "decode");

    /// <summary>
    /// Recover the frame lost just before <paramref name="next"/> from its
    /// in-band FEC (a packet without FEC gives Opus PLC instead). Then call Decode(next).
    /// </summary>
    public int DecodeFec(ReadOnlySpan<byte> next, Span<float> output) => Run(next, output, 1, "decode_fec");

    /// <summary>Conceal one lost 20 ms frame (opus_decode(NULL)).</summary>
    public int Conceal(Span<float> output) => Run([], output, 0, "conceal");

    private int Run(ReadOnlySpan<byte> packet, Span<float> output, int fec, string op)
    {
        if (output.Length < OpusVoice.FrameSamples) throw new ArgumentException("room for 960 samples needed", nameof(output));
        int n;
        fixed (byte* p = packet)
        fixed (float* o = output)
        {
            n = OpusLib.opus_decode_float(Handle, packet.IsEmpty ? null : p, packet.Length, o, OpusVoice.FrameSamples, fec);
        }
        if (n < 0) throw new OpusException(op, n);
        return n;
    }

    // Array conveniences (tests, loopback).
    public float[] Decode(ReadOnlySpan<byte> packet)
    {
        var o = new float[OpusVoice.FrameSamples];
        return o[..Decode(packet, o)];
    }

    public float[] DecodeFec(ReadOnlySpan<byte> next)
    {
        var o = new float[OpusVoice.FrameSamples];
        return o[..DecodeFec(next, o)];
    }

    public float[] Conceal()
    {
        var o = new float[OpusVoice.FrameSamples];
        return o[..Conceal(o)];
    }
}
