using System.Runtime.InteropServices;

namespace Neo.Native;

/// <summary>
/// Raw bindings of libopus 1.5.2 (opus.dll / libopus.dylib, built by
/// windows/scripts/native.sh from macos/Sources/COpus), plus the
/// non-variadic ctl wrappers of windows/scripts/neo_opus_ctl.c. Handles are
/// plain pointers; Neo.Audio owns the safe wrapper.
/// </summary>
public static unsafe partial class Opus
{
    static Opus() => NativeLibraries.EnsureResolver();

    public const int Ok = 0;
    public const int ApplicationVoip = 2048;
    public const int ApplicationAudio = 2049;
    public const int ApplicationRestrictedLowDelay = 2051;

    public const int SetBitrateRequest = 4002;
    public const int GetBitrateRequest = 4003;
    public const int SetInbandFecRequest = 4012;
    public const int SetPacketLossPercRequest = 4014;
    public const int SetDtxRequest = 4016;
    public const int SetSignalRequest = 4024;

    /// <summary>The library's version, e.g. "libopus 1.5.2".</summary>
    public static string Version => Marshal.PtrToStringUTF8(opus_get_version_string()) ?? "";

    /// <summary>The message for an opus error code.</summary>
    public static string StrError(int error) => Marshal.PtrToStringUTF8(opus_strerror(error)) ?? "";

    [LibraryImport(NativeLibraries.Opus)]
    public static partial nint opus_get_version_string();

    [LibraryImport(NativeLibraries.Opus)]
    public static partial nint opus_strerror(int error);

    [LibraryImport(NativeLibraries.Opus)]
    public static partial nint opus_encoder_create(int fs, int channels, int application, out int error);

    [LibraryImport(NativeLibraries.Opus)]
    public static partial void opus_encoder_destroy(nint enc);

    [LibraryImport(NativeLibraries.Opus)]
    public static partial int opus_encode(nint enc, short* pcm, int frameSize, byte* data, int maxDataBytes);

    [LibraryImport(NativeLibraries.Opus)]
    public static partial int opus_encode_float(nint enc, float* pcm, int frameSize, byte* data, int maxDataBytes);

    [LibraryImport(NativeLibraries.Opus)]
    public static partial nint opus_decoder_create(int fs, int channels, out int error);

    [LibraryImport(NativeLibraries.Opus)]
    public static partial void opus_decoder_destroy(nint dec);

    [LibraryImport(NativeLibraries.Opus)]
    public static partial int opus_decode(nint dec, byte* data, int len, short* pcm, int frameSize, int decodeFec);

    [LibraryImport(NativeLibraries.Opus)]
    public static partial int opus_decode_float(nint dec, byte* data, int len, float* pcm, int frameSize, int decodeFec);

    [LibraryImport(NativeLibraries.Opus)]
    public static partial int opus_packet_get_nb_samples(byte* packet, int len, int fs);

    [LibraryImport(NativeLibraries.Opus)]
    public static partial int neo_opus_encoder_set(nint enc, int request, int value);

    [LibraryImport(NativeLibraries.Opus)]
    public static partial int neo_opus_encoder_get(nint enc, int request, out int value);

    [LibraryImport(NativeLibraries.Opus)]
    public static partial int neo_opus_encoder_reset(nint enc);

    [LibraryImport(NativeLibraries.Opus)]
    public static partial int neo_opus_decoder_set(nint dec, int request, int value);

    [LibraryImport(NativeLibraries.Opus)]
    public static partial int neo_opus_decoder_get(nint dec, int request, out int value);

    [LibraryImport(NativeLibraries.Opus)]
    public static partial int neo_opus_decoder_reset(nint dec);
}
