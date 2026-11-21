using System.Runtime.InteropServices;

namespace Neo.Native;

// The camera video part of libneo.h ("camera video"): the constants, the
// structs (layouts copied from the header; abi_check.c pins the C side and
// CameraAbiTests the C# side) and one LibraryImport per neo_camera_*
// function. LibNeoClient wraps them; docs/libneo.md, "Camera video", is the
// contract.
public static unsafe partial class LibNeo
{
    /// <summary>NEO_EVENT_CAMERA: a <c>libneo.v1.CameraEvent</c> (never dropped).</summary>
    public const int EventCamera = 6;

    // ---- neo_camera_submit flags (NEO_CAMERA_*) ----
    public const byte CameraKeyframe = 0x1;
    public const byte CameraSkipped = 0x2;
    public const byte CameraFailed = 0x4;

    /// <summary>NEO_CAMERA_MAX_LAYERS: simulcast, the top size and half of it.</summary>
    public const int CameraMaxLayers = 2;

    /// <summary>NEO_CAMERA_MAX_WATCHED: a longer wanted set is cut.</summary>
    public const int CameraMaxWatched = 25;

    // ---- libneo.v1.CameraQuality (NEO_CAMERA_QUALITY_*) ----
    public const int CameraQualityAuto = 0;
    public const int CameraQualityHigh = 1;
    public const int CameraQualityMid = 2;
    public const int CameraQualityLow = 3;
    public const int CameraQualityVeryLow = 4;

    /// <summary>Copies cb; null unregisters. Only while no connection runs.</summary>
    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial int neo_camera_set_callbacks(long h, NeoCameraCallbacks* cb);

    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial int neo_camera_start(long h, byte* optsPb, nuint optsLen);

    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial int neo_camera_replace(long h, byte* optsPb, nuint optsLen);

    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial int neo_camera_set_quality(long h, int quality);

    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial int neo_camera_stop(long h);

    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial long neo_camera_frame(long h, ulong captureMonoNs, NeoCameraOrder* order);

    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial int neo_camera_submit(long h, uint token, byte layer, byte flags, byte temporal, byte* data, nuint len);

    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial int neo_camera_watch(long h, byte* setPb, nuint setLen);

    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial int neo_camera_decoder_reset(long h, uint session);
}

/// <summary>
/// <c>neo_video_frame</c>: one received camera frame (or a reset). Every
/// pointer is valid only during the <c>on_camera_frame</c> call. Layout: two
/// uint32, four uint8, two uint16 (16 bytes), then int64, uint64, pointer,
/// size_t.
/// </summary>
[StructLayout(LayoutKind.Sequential)]
public unsafe struct NeoVideoFrame
{
    public uint Sender;
    public uint ShareId;
    public byte Layer;
    public byte Keyframe;
    public byte Temporal;
    public byte Reset;
    public ushort Width;
    public ushort Height;
    public long TimestampUs;
    public ulong PresentMonoNs;
    public byte* Data;
    public nuint Len;
}

/// <summary>
/// <c>neo_camera_callbacks</c>: <see cref="Size"/> first (set it to
/// <c>sizeof(NeoCameraCallbacks)</c>), so the struct can grow.
/// </summary>
[StructLayout(LayoutKind.Sequential)]
public unsafe struct NeoCameraCallbacks
{
    public nuint Size;
    public nint Ctx;
    public delegate* unmanaged[Cdecl]<nint, NeoVideoFrame*, void> OnCameraFrame;
}

/// <summary><c>neo_camera_layer_order</c> (12 bytes: two uint16, uint32, three uint8, padding).</summary>
[StructLayout(LayoutKind.Sequential)]
public struct NeoCameraLayerOrder
{
    public ushort Width;
    public ushort Height;
    public uint Bitrate;
    public byte Encode;
    public byte Keyframe;
    public byte Paused;
}

/// <summary>
/// <c>neo_camera_order</c>: three uint32, a uint16, three uint8, then
/// <see cref="LibNeo.CameraMaxLayers"/> layer orders (C's array, spelled out).
/// </summary>
[StructLayout(LayoutKind.Sequential)]
public struct NeoCameraOrder
{
    public uint Token;
    public uint ShareId;
    public uint ConfigGen;
    public ushort Fps;
    public byte TemporalLayers;
    public byte NLayers;
    public byte Encode;
    public NeoCameraLayerOrder Layer0;
    public NeoCameraLayerOrder Layer1;
}
