// The codec seam over libvpx (neovpx: dotnet/scripts/neo_vpx.c), the
// portable VP9 every native client can use: Neon on arm64, portable C on
// x64 (dotnet/scripts/native.sh).

using Neo.Core;
using Neo.Native;

namespace Neo.Video;

public sealed class VpxCodecFactory : IVideoCodecFactory
{
    private readonly Lazy<string?> _problem = new(Probe);

    /// <summary>libvpx cpu-used for the encoders (0: neo_vpx's default, 8).</summary>
    public int Speed { get; init; }

    public bool Available => _problem.Value is null;
    public string? Reason => _problem.Value;
    public int TemporalLayers => 3;

    /// <summary>libvpx's version, or null when neovpx does not load.</summary>
    public string? Version => Available ? Vpx.Version : null;

    private static string? Probe()
    {
        try
        {
            NativeLibraries.Load(NativeLibraries.NeoVpx);
            return Vpx.Version.Length > 0 ? null : "The VP9 codec did not answer.";
        }
        catch (Exception e) when (e is DllNotFoundException or BadImageFormatException or EntryPointNotFoundException)
        {
            return $"The VP9 codec is missing ({e.Message}).";
        }
    }

    public IVideoEncoder CreateEncoder(VideoEncoderConfig config) => new VpxEncoder(config, Speed);

    public IVideoDecoder CreateDecoder() => new VpxDecoder();
}

public sealed unsafe class VpxEncoder : IVideoEncoder
{
    private nint _enc;

    /// <exception cref="CameraException">libvpx refused the configuration.</exception>
    public VpxEncoder(VideoEncoderConfig config, int speed = 0)
    {
        Config = config;
        var cfg = new NeoVpxEncConfig
        {
            Size = (uint)sizeof(NeoVpxEncConfig),
            Width = (uint)config.Width,
            Height = (uint)config.Height,
            Fps = (uint)Math.Max(1, config.Fps),
            BitrateBps = Math.Max(1000, config.BitrateBps),
            TemporalLayers = (uint)Math.Clamp(config.TemporalLayers, 1, 3),
            Speed = speed,
        };
        int err;
        _enc = Vpx.neo_vpx_enc_new(&cfg, &err);
        if (_enc == 0) throw new CameraException($"The VP9 encoder could not start ({Vpx.StrError(err)}).");
    }

    public VideoEncoderConfig Config { get; private set; }

    public void Reconfigure(uint bitrateBps, int fps)
    {
        if (_enc == 0) return;
        if (Vpx.neo_vpx_enc_reconfigure(_enc, Math.Max(1000, bitrateBps), (uint)Math.Max(1, fps)) == Vpx.Ok)
            Config = Config with { BitrateBps = bitrateBps, Fps = fps };
    }

    public EncodedFrame Encode(VideoFrame frame, long ptsUs, bool keyframe)
    {
        if (_enc == 0 || frame.Width != Config.Width || frame.Height != Config.Height) return EncodedFrame.Fail;
        var planes = frame.Data;
        byte* data;
        uint flags, temporal;
        int n;
        fixed (byte* p = planes)
        {
            var y = p;
            var u = p + frame.StrideY * frame.Height;
            var v = u + frame.StrideUV * frame.ChromaHeight;
            n = Vpx.neo_vpx_enc_encode(_enc, y, frame.StrideY, u, frame.StrideUV, v, frame.StrideUV, ptsUs, keyframe ? 1u : 0u,
                &data, &flags, &temporal);
        }
        if (n < 0) return EncodedFrame.Fail;
        if (n == 0) return EncodedFrame.Skip;
        var key = (flags & Vpx.FrameKeyframe) != 0;
        return new EncodedFrame(EncodeStatus.Encoded, key, key ? 0 : (int)temporal, new ReadOnlySpan<byte>(data, n));
    }

    public void Dispose()
    {
        var e = Interlocked.Exchange(ref _enc, 0);
        if (e != 0) Vpx.neo_vpx_enc_free(e);
    }
}

public sealed unsafe class VpxDecoder : IVideoDecoder
{
    private nint _dec;

    /// <exception cref="CameraException">libvpx could not start a decoder.</exception>
    public VpxDecoder(int threads = 1)
    {
        int err;
        _dec = Vpx.neo_vpx_dec_new((uint)Math.Max(1, threads), &err);
        if (_dec == 0) throw new CameraException($"The VP9 decoder could not start ({Vpx.StrError(err)}).");
    }

    public DecodeStatus Decode(ReadOnlySpan<byte> data, out VideoFrame? picture)
    {
        picture = null;
        if (_dec == 0 || data.IsEmpty) return DecodeStatus.Failed;
        NeoVpxImage img;
        int rc;
        fixed (byte* d = data)
        {
            rc = Vpx.neo_vpx_dec_decode(_dec, d, (nuint)data.Length, &img);
        }
        if (rc < 0) return DecodeStatus.Failed;
        if (rc == 0 || img.Width == 0 || img.Height == 0) return DecodeStatus.NoPicture;
        var w = (int)img.Width;
        var h = (int)img.Height;
        var cw = (w + 1) / 2;
        var ch = (h + 1) / 2;
        var f = new VideoFrame(w, h);
        f.CopyFrom(
            new ReadOnlySpan<byte>(img.PlaneY, img.StrideY * (h - 1) + w), img.StrideY,
            new ReadOnlySpan<byte>(img.PlaneU, img.StrideU * (ch - 1) + cw), img.StrideU,
            new ReadOnlySpan<byte>(img.PlaneV, img.StrideV * (ch - 1) + cw), img.StrideV);
        picture = f;
        return DecodeStatus.Picture;
    }

    public void Reset()
    {
        if (_dec != 0) Vpx.neo_vpx_dec_reset(_dec);
    }

    public void Dispose()
    {
        var d = Interlocked.Exchange(ref _dec, 0);
        if (d != 0) Vpx.neo_vpx_dec_free(d);
    }
}
