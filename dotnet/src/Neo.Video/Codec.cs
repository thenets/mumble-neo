// The codec seam: what the camera pipeline needs of a VP9 encoder and
// decoder (docs/libneo.md, "What the host must implement", items 2-10).
// VpxCodecs (libvpx, through neovpx) is the portable implementation; a
// platform may plug in its own (a hardware encoder) through
// IVideoCodecFactory, as long as it keeps the contract below.

using Neo.Core;

namespace Neo.Video;

/// <summary>What an encoder is created with (one per simulcast layer).</summary>
public readonly record struct VideoEncoderConfig(int Width, int Height, int Fps, uint BitrateBps, int TemporalLayers);

public enum EncodeStatus
{
    /// <summary>A frame came out: submit it.</summary>
    Encoded,

    /// <summary>The encoder produced nothing (its rate control dropped the frame); its bitstream is intact.</summary>
    Skipped,

    /// <summary>The encoder failed: recreate it (the next frame of the layer is ordered as a keyframe).</summary>
    Failed,
}

/// <summary>
/// One encode's result. Data is the encoder's buffer: valid until the next
/// call on that encoder.
/// </summary>
public readonly ref struct EncodedFrame
{
    public EncodedFrame(EncodeStatus status, bool keyframe, int temporal, ReadOnlySpan<byte> data)
    {
        Status = status;
        Keyframe = keyframe;
        Temporal = temporal;
        Data = data;
    }

    public EncodeStatus Status { get; }
    public bool Keyframe { get; }

    /// <summary>The frame's temporal layer id (0 on a keyframe).</summary>
    public int Temporal { get; }

    /// <summary>One VP9 frame (a superframe for L1T3 counts as one).</summary>
    public ReadOnlySpan<byte> Data { get; }

    public static EncodedFrame Skip => new(EncodeStatus.Skipped, false, 0, default);
    public static EncodedFrame Fail => new(EncodeStatus.Failed, false, 0, default);
}

/// <summary>
/// A VP9 profile 0 (8-bit 4:2:0) real-time encoder of one size: L1T3 when
/// <see cref="VideoEncoderConfig.TemporalLayers"/> is 3, one temporal layer
/// when 1. Keyframes only when asked (libneo orders them). Used from one
/// thread at a time.
/// </summary>
public interface IVideoEncoder : IDisposable
{
    VideoEncoderConfig Config { get; }

    /// <summary>A new bitrate and frame rate (libneo's order, on a new config_gen).</summary>
    void Reconfigure(uint bitrateBps, int fps);

    /// <summary>Encode one I420 frame of <see cref="Config"/>'s size.</summary>
    EncodedFrame Encode(VideoFrame frame, long ptsUs, bool keyframe);
}

public enum DecodeStatus
{
    /// <summary>A picture came out.</summary>
    Picture,

    /// <summary>The frame decoded to nothing visible.</summary>
    NoPicture,

    /// <summary>The frame did not decode: reset the decoder and tell libneo (neo_camera_decoder_reset).</summary>
    Failed,
}

/// <summary>A VP9 decoder for one sender; follows size changes at keyframes. Used from one thread at a time.</summary>
public interface IVideoDecoder : IDisposable
{
    /// <summary>Decode one frame; on <see cref="DecodeStatus.Picture"/>, picture is a new frame the caller owns.</summary>
    DecodeStatus Decode(ReadOnlySpan<byte> data, out VideoFrame? picture);

    /// <summary>Drop all state: the next frame must be a keyframe.</summary>
    void Reset();
}

/// <summary>Makes encoders and decoders (the platform's choice of codec).</summary>
public interface IVideoCodecFactory
{
    /// <summary>Whether this codec works here (the native library loads); Reason says why not.</summary>
    bool Available { get; }

    string? Reason { get; }

    /// <summary>The temporal layers its encoders do (3 for L1T3, 1).</summary>
    int TemporalLayers { get; }

    IVideoEncoder CreateEncoder(VideoEncoderConfig config);

    IVideoDecoder CreateDecoder();
}
