using System.Runtime.InteropServices;

namespace Neo.Native;

/// <summary>
/// Raw bindings of core/neo-ffi/include/libneo.h, one <c>LibraryImport</c> per
/// function, plus its constants and structs. <see cref="LibNeoClient"/> is the
/// safe wrapper; use these directly only in tests.
/// </summary>
/// <remarks>
/// Buffer ownership (docs/libneo.md, "Rules"): every input buffer is copied by
/// the core before the call returns, so a pinned span (<c>fixed</c>) is enough and
/// nothing is ever freed on the C# side; a buffer passed to a callback is
/// valid only during that call. libneo hands out no memory to free: there is
/// no <c>neo_free</c>. <see cref="neo_version"/> is static storage.
/// </remarks>
public static unsafe partial class LibNeo
{
    static LibNeo() => NativeLibraries.EnsureResolver();

    // ---- result codes (NEO_*) ----
    public const int Ok = 0;
    public const int EInval = -1;
    public const int EBadHandle = -2;
    public const int ENotImpl = -3;
    public const int EWait = -4;
    public const int ENotSynced = -5;
    public const int EState = -6;
    public const int EPanic = -7;
    public const int EClosed = -8;

    // ---- events (NEO_EVENT_*) ----
    public const int EventStatus = 1;
    public const int EventServerMessage = 2;
    public const int EventStats = 3;
    public const int EventBlob = 4;
    public const int EventLog = 5;

    // ---- voice (NEO_VOICE_*, NEO_TARGET_*, NEO_CONTEXT_*) ----
    public const byte VoiceTerminator = 0x1;
    public const byte VoicePositional = 0x2;
    public const byte TargetChannel = 0;
    public const byte TargetLoopback = 31;
    public const byte ContextNormal = 0;
    public const byte ContextShout = 1;
    public const byte ContextWhisper = 2;
    public const byte ContextListen = 3;
    public const byte ContextLoopback = 31;

    /// <summary>
    /// The library's version line, e.g. "libneo 0.1.0 (protocol 2, Rust windows/aarch64)".
    /// The string is owned by libneo and lives for the whole process.
    /// </summary>
    public static string Version => Marshal.PtrToStringUTF8(neo_version()) ?? "";

    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial nint neo_version();

    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial long neo_client_new(byte* cfgPb, nuint cfgLen, NeoCallbacks* cb);

    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial int neo_connect(long h, byte* optsPb, nuint optsLen);

    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial int neo_disconnect(long h);

    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial int neo_retry_now(long h);

    /// <summary>Waits for callbacks in flight. Never call it from a callback.</summary>
    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial int neo_client_free(long h);

    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial long neo_send(long h, byte* clientMsgPb, nuint len);

    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial int neo_send_voice(long h, byte target, ushort seq, byte flags, float* pos, byte* opus, nuint opusLen);

    /// <summary><paramref name="hash"/> points at 32 bytes.</summary>
    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial long neo_blob_get(long h, byte* hash);

    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial long neo_blob_put(long h, byte* putPb, nuint putLen, byte* bytes, nuint bytesLen);

    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial int neo_blob_cancel(long h, long transferId);

    [LibraryImport(NativeLibraries.LibNeo)]
    public static partial int neo_set_log_level(long h, int level);

    [LibraryImport(NativeLibraries.LibNeo, StringMarshalling = StringMarshalling.Utf8)]
    public static partial int neo_debug_echo(long h, string text);
}

/// <summary>
/// <c>neo_callbacks</c>. Copied by <c>neo_client_new</c>; <see cref="Ctx"/>
/// must stay valid until <c>neo_client_free</c> returns. The function pointers
/// are <c>[UnmanagedCallersOnly]</c> statics (C calling convention, which is
/// the only one on win-x64, win-arm64 and the Unix hosts).
/// </summary>
[StructLayout(LayoutKind.Sequential)]
public unsafe struct NeoCallbacks
{
    public nint Ctx;
    public delegate* unmanaged[Cdecl]<nint, int, byte*, nuint, void> OnEvent;
    public delegate* unmanaged[Cdecl]<nint, NeoVoiceFrame*, void> OnVoice;
    public delegate* unmanaged[Cdecl]<nint, byte*, nuint, byte*, int> Sign;
}

/// <summary>
/// <c>neo_voice_frame</c>: one received, decrypted frame. Every pointer is
/// valid only during the <c>on_voice</c> call. The layout is C's (uint32, three
/// uint8, uint16, then pointers at offset 16).
/// </summary>
[StructLayout(LayoutKind.Sequential)]
public unsafe struct NeoVoiceFrame
{
    public uint Sender;
    public byte Context;
    public byte Flags;
    public byte ViaStream;
    public ushort Seq;
    public float* Pos;
    public byte* Opus;
    public nuint OpusLen;
    public ulong RecvMonoNs;
}
