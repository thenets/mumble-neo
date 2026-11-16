// Flat Win32 imports Neo.Platform uses (LibraryImport, source-generated
// marshalling). COM interfaces are in ComInterfaces.cs.

using System.Runtime.InteropServices;

namespace Neo.Platform.Interop;

internal static partial class Win32
{
    public const int S_OK = 0, S_FALSE = 1;
    public const int RPC_E_CHANGED_MODE = unchecked((int)0x80010106);
    public const int E_NOINTERFACE = unchecked((int)0x80004002);
    public const int E_NOTIMPL = unchecked((int)0x80004001);
    public const int ERROR_NOT_FOUND = 1168;

    public const uint COINIT_MULTITHREADED = 0x0, COINIT_APARTMENTTHREADED = 0x2;
    public const uint CLSCTX_ALL = 0x17, CLSCTX_INPROC_SERVER = 0x1;
    public const uint INFINITE = 0xFFFFFFFF, WAIT_OBJECT_0 = 0, WAIT_TIMEOUT = 0x102;

    // ole32

    [LibraryImport("ole32.dll")]
    public static partial int CoInitializeEx(nint reserved, uint coInit);

    [LibraryImport("ole32.dll")]
    public static partial void CoUninitialize();

    [LibraryImport("ole32.dll")]
    public static partial int CoCreateInstance(in Guid clsid, nint outer, uint clsCtx, in Guid iid, out nint ppv);

    [LibraryImport("ole32.dll")]
    public static partial void CoTaskMemFree(nint p);

    [LibraryImport("ole32.dll")]
    public static unsafe partial int PropVariantClear(PropVariant* pv);

    // kernel32

    [LibraryImport("kernel32.dll", EntryPoint = "CreateEventW", SetLastError = true)]
    public static partial nint CreateEvent(nint attributes, [MarshalAs(UnmanagedType.Bool)] bool manualReset,
        [MarshalAs(UnmanagedType.Bool)] bool initialState, nint name);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool SetEvent(nint handle);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool ResetEvent(nint handle);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool CloseHandle(nint handle);

    [LibraryImport("kernel32.dll")]
    public static partial uint WaitForSingleObject(nint handle, uint ms);

    [LibraryImport("kernel32.dll")]
    public static unsafe partial uint WaitForMultipleObjects(uint count, nint* handles, [MarshalAs(UnmanagedType.Bool)] bool waitAll, uint ms);

    public const uint CREATE_WAITABLE_TIMER_HIGH_RESOLUTION = 0x2, TIMER_ALL_ACCESS = 0x1F0003;

    [LibraryImport("kernel32.dll", EntryPoint = "CreateWaitableTimerExW", SetLastError = true)]
    public static partial nint CreateWaitableTimerEx(nint attributes, nint name, uint flags, uint access);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool SetWaitableTimer(nint timer, in long dueTime, int periodMs, nint completion, nint arg,
        [MarshalAs(UnmanagedType.Bool)] bool resume);

    [LibraryImport("kernel32.dll")]
    public static partial uint GetCurrentThreadId();

    [LibraryImport("kernel32.dll", EntryPoint = "GetModuleHandleW", StringMarshalling = StringMarshalling.Utf16)]
    public static partial nint GetModuleHandle(string? name);

    // avrt (MMCSS)

    [LibraryImport("avrt.dll", EntryPoint = "AvSetMmThreadCharacteristicsW", StringMarshalling = StringMarshalling.Utf16, SetLastError = true)]
    public static partial nint AvSetMmThreadCharacteristics(string task, ref uint taskIndex);

    [LibraryImport("avrt.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool AvRevertMmThreadCharacteristics(nint handle);

    // winmm: the wave device index of an endpoint (the Voice Capture DSP wants indexes).

    public const uint DRV_QUERYFUNCTIONINSTANCEID = 0x0800 + 17, DRV_QUERYFUNCTIONINSTANCEIDSIZE = 0x0800 + 18;

    [LibraryImport("winmm.dll")]
    public static partial uint waveInGetNumDevs();

    [LibraryImport("winmm.dll")]
    public static partial uint waveOutGetNumDevs();

    [LibraryImport("winmm.dll")]
    public static partial uint waveInMessage(nint deviceId, uint msg, nint p1, nint p2);

    [LibraryImport("winmm.dll")]
    public static partial uint waveOutMessage(nint deviceId, uint msg, nint p1, nint p2);
}

/// <summary>PROPERTYKEY.</summary>
[StructLayout(LayoutKind.Sequential)]
internal struct PropertyKey(Guid fmtid, uint pid)
{
    public Guid FormatId = fmtid;
    public uint PropertyId = pid;
}

/// <summary>PROPVARIANT (24 bytes on 64-bit): the type tag and the union's first two words.</summary>
[StructLayout(LayoutKind.Explicit, Size = 24)]
internal struct PropVariant
{
    public const ushort VT_EMPTY = 0, VT_I4 = 3, VT_BOOL = 11, VT_UI4 = 19, VT_LPWSTR = 31, VT_BLOB = 65, VT_UI2 = 18, VT_FILETIME = 64, VT_UI8 = 21;

    [FieldOffset(0)] public ushort Type;
    [FieldOffset(8)] public int Int32;
    [FieldOffset(8)] public uint UInt32;
    [FieldOffset(8)] public long Int64;
    [FieldOffset(8)] public short Bool;
    [FieldOffset(8)] public nint Pointer;
    // VT_BLOB: cbSize at 8, pBlobData at 16.
    [FieldOffset(16)] public nint BlobData;

    public static PropVariant FromInt32(int v) => new() { Type = VT_I4, Int32 = v };
    public static PropVariant FromBool(bool v) => new() { Type = VT_BOOL, Bool = (short)(v ? -1 : 0) };

    public readonly string? AsString() => Type == VT_LPWSTR && Pointer != 0 ? Marshal.PtrToStringUni(Pointer) : null;
}

/// <summary>WAVEFORMATEXTENSIBLE (the first 18 bytes are a WAVEFORMATEX).</summary>
[StructLayout(LayoutKind.Sequential, Pack = 2)]
internal struct WaveFormatExtensible
{
    public const ushort WAVE_FORMAT_PCM = 1, WAVE_FORMAT_IEEE_FLOAT = 3, WAVE_FORMAT_EXTENSIBLE = 0xFFFE;
    public static readonly Guid SubtypePcm = new("00000001-0000-0010-8000-00aa00389b71");
    public static readonly Guid SubtypeFloat = new("00000003-0000-0010-8000-00aa00389b71");

    public ushort FormatTag;
    public ushort Channels;
    public uint SamplesPerSec;
    public uint AvgBytesPerSec;
    public ushort BlockAlign;
    public ushort BitsPerSample;
    public ushort Size;
    public ushort ValidBitsPerSample;
    public uint ChannelMask;
    public Guid SubFormat;

    public static WaveFormatExtensible Float(int channels, int rate) => new()
    {
        FormatTag = WAVE_FORMAT_EXTENSIBLE,
        Channels = (ushort)channels,
        SamplesPerSec = (uint)rate,
        BitsPerSample = 32,
        BlockAlign = (ushort)(4 * channels),
        AvgBytesPerSec = (uint)(4 * channels * rate),
        Size = 22,
        ValidBitsPerSample = 32,
        ChannelMask = channels switch { 1 => 0x4, 2 => 0x3, _ => 0 },
        SubFormat = SubtypeFloat,
    };

    /// <summary>Read a WAVEFORMATEX(TENSIBLE) the OS returned.</summary>
    public static unsafe WaveFormatExtensible Read(nint p)
    {
        var f = new WaveFormatExtensible();
        var b = (byte*)p;
        f.FormatTag = *(ushort*)b;
        f.Channels = *(ushort*)(b + 2);
        f.SamplesPerSec = *(uint*)(b + 4);
        f.AvgBytesPerSec = *(uint*)(b + 8);
        f.BlockAlign = *(ushort*)(b + 12);
        f.BitsPerSample = *(ushort*)(b + 14);
        f.Size = *(ushort*)(b + 16);
        if (f.FormatTag == WAVE_FORMAT_EXTENSIBLE && f.Size >= 22)
        {
            f.ValidBitsPerSample = *(ushort*)(b + 18);
            f.ChannelMask = *(uint*)(b + 20);
            f.SubFormat = *(Guid*)(b + 24);
        }
        return f;
    }

    public readonly bool IsFloat => FormatTag == WAVE_FORMAT_IEEE_FLOAT || (FormatTag == WAVE_FORMAT_EXTENSIBLE && SubFormat == SubtypeFloat);
    public readonly bool IsPcm => FormatTag == WAVE_FORMAT_PCM || (FormatTag == WAVE_FORMAT_EXTENSIBLE && SubFormat == SubtypePcm);

    public override readonly string ToString() =>
        $"{(IsFloat ? "f" : IsPcm ? "s" : "?")}{BitsPerSample}x{Channels}@{SamplesPerSec}";
}

/// <summary>COM helpers.</summary>
internal static class ComUtil
{
    [ThreadStatic] private static bool t_initialized;

    /// <summary>
    /// Make sure COM is usable on this thread: joins the MTA unless the thread
    /// is already in an apartment (a UI thread's STA is fine too).
    /// </summary>
    public static void EnsureInitialized()
    {
        if (t_initialized) return;
        var hr = Win32.CoInitializeEx(0, Win32.COINIT_MULTITHREADED);
        if (hr < 0 && hr != Win32.RPC_E_CHANGED_MODE) Marshal.ThrowExceptionForHR(hr);
        t_initialized = true;
    }

    /// <summary>Wrap a raw interface pointer as T and release the caller's reference.</summary>
    public static unsafe T Wrap<T>(nint p) where T : class
    {
        try
        {
            return System.Runtime.InteropServices.Marshalling.ComInterfaceMarshaller<T>.ConvertToManaged((void*)p)
                ?? throw new InvalidCastException(typeof(T).Name);
        }
        finally
        {
            Marshal.Release(p);
        }
    }

    /// <summary>A raw, AddRef'd pointer to the T interface of a wrapper (Release it).</summary>
    public static unsafe nint Raw<T>(T o) where T : class =>
        (nint)System.Runtime.InteropServices.Marshalling.ComInterfaceMarshaller<T>.ConvertToUnmanaged(o);

    /// <summary>Release a wrapper's COM reference now instead of at finalization.</summary>
    public static void Release(object? o)
    {
        if (o is System.Runtime.InteropServices.Marshalling.ComObject c) c.FinalRelease();
    }

    public static void Release(ref nint p)
    {
        if (p != 0) Marshal.Release(p);
        p = 0;
    }

    public static T Create<T>(Guid clsid) where T : class
    {
        EnsureInitialized();
        var iid = typeof(T).GUID;
        var hr = Win32.CoCreateInstance(clsid, 0, Win32.CLSCTX_ALL, iid, out var p);
        Marshal.ThrowExceptionForHR(hr);
        return Wrap<T>(p);
    }

    public static string Hr(int hr) => $"0x{hr:X8}";
}
