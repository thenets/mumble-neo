using System.Runtime.InteropServices;

namespace Neo.Native;

/// <summary>
/// Raw bindings of neovpx (neovpx.dll / libneovpx.so / libneovpx.dylib, built
/// by dotnet/scripts/native.sh): libvpx's VP9 behind the small non-variadic
/// shim dotnet/scripts/neo_vpx.c (header neo_vpx.h). Handles are plain
/// pointers; Neo.Video's VpxEncoder / VpxDecoder are the safe wrappers.
/// </summary>
public static unsafe partial class Vpx
{
    static Vpx() => NativeLibraries.EnsureResolver();

    // ---- result codes (neo_vpx.h) ----
    public const int Ok = 0;
    public const int EInval = -1;
    public const int ENoMem = -2;
    public const int EInit = -3;
    public const int EEncode = -4;
    public const int EDecode = -5;
    public const int EUnsupported = -6;

    /// <summary>neo_vpx_enc_encode's out_flags: the frame is a keyframe.</summary>
    public const uint FrameKeyframe = 0x1;

    /// <summary>libvpx's version, e.g. "v1.15.2".</summary>
    public static string Version => Marshal.PtrToStringUTF8(neo_vpx_version()) ?? "";

    /// <summary>The message for a negative code.</summary>
    public static string StrError(int code) => Marshal.PtrToStringUTF8(neo_vpx_strerror(code)) ?? $"neovpx error {code}";

    [LibraryImport(NativeLibraries.NeoVpx)]
    public static partial nint neo_vpx_version();

    [LibraryImport(NativeLibraries.NeoVpx)]
    public static partial nint neo_vpx_strerror(int code);

    [LibraryImport(NativeLibraries.NeoVpx)]
    public static partial nint neo_vpx_enc_new(NeoVpxEncConfig* cfg, int* err);

    [LibraryImport(NativeLibraries.NeoVpx)]
    public static partial int neo_vpx_enc_reconfigure(nint enc, uint bitrateBps, uint fps);

    [LibraryImport(NativeLibraries.NeoVpx)]
    public static partial int neo_vpx_enc_encode(nint enc, byte* y, int yStride, byte* u, int uStride, byte* v, int vStride,
        long ptsUs, uint forceKeyframe, byte** outData, uint* outFlags, uint* outTemporal);

    [LibraryImport(NativeLibraries.NeoVpx)]
    public static partial void neo_vpx_enc_free(nint enc);

    [LibraryImport(NativeLibraries.NeoVpx)]
    public static partial nint neo_vpx_dec_new(uint threads, int* err);

    [LibraryImport(NativeLibraries.NeoVpx)]
    public static partial int neo_vpx_dec_decode(nint dec, byte* data, nuint len, NeoVpxImage* image);

    [LibraryImport(NativeLibraries.NeoVpx)]
    public static partial int neo_vpx_dec_reset(nint dec);

    [LibraryImport(NativeLibraries.NeoVpx)]
    public static partial void neo_vpx_dec_free(nint dec);
}

/// <summary><c>neo_vpx_enc_config</c>; set <see cref="Size"/> to its sizeof.</summary>
[StructLayout(LayoutKind.Sequential)]
public struct NeoVpxEncConfig
{
    public uint Size;
    public uint Width;
    public uint Height;
    public uint Fps;
    public uint BitrateBps;
    /// <summary>1, 2 or 3 (L1T1, L1T2, L1T3).</summary>
    public uint TemporalLayers;
    /// <summary>libvpx cpu-used (realtime); 0 = the shim's default.</summary>
    public int Speed;
    /// <summary>0 = picked from the size.</summary>
    public uint Threads;
}

/// <summary><c>neo_vpx_image</c>: one decoded I420 picture, valid until the next call on its decoder.</summary>
[StructLayout(LayoutKind.Sequential)]
public unsafe struct NeoVpxImage
{
    public uint Width;
    public uint Height;
    public byte* PlaneY;
    public byte* PlaneU;
    public byte* PlaneV;
    public int StrideY;
    public int StrideU;
    public int StrideV;
}
