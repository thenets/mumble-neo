// The COM interfaces Neo.Platform calls, as source-generated COM
// ([GeneratedComInterface]; no NAudio, no built-in COM interop). Each
// interface is declared flat, with its base interfaces' methods first, in
// vtable order (from the Windows SDK headers: mmdeviceapi.h, audioclient.h,
// propsys.h, mediaobj.h, shobjidl_core.h). Every method keeps its HRESULT
// ([PreserveSig]).
//
// The real-time paths (IAudioCaptureClient, IAudioRenderClient, the
// padding of IAudioClient, IMediaObject.ProcessOutput) are not called
// through these wrappers but through raw vtable slots (AudioVtbl below), so
// nothing on an audio thread can allocate or take a lock.

using System.Runtime.InteropServices;
using System.Runtime.InteropServices.Marshalling;

namespace Neo.Platform.Interop;

internal enum EDataFlow { Render = 0, Capture = 1, All = 2 }

internal enum ERole { Console = 0, Multimedia = 1, Communications = 2 }

internal static class Clsid
{
    public static readonly Guid MMDeviceEnumerator = new("BCDE0395-E52F-467C-8E3D-C4579291692E");
    public static readonly Guid CWMAudioAEC = new("745057C7-F353-4F2D-A7EE-58434477730E");
    public static readonly Guid TaskbarList = new("56FDF344-FD6D-11d0-958A-006097C9A090");
}

internal static class Iid
{
    public static readonly Guid IAudioClient = new("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
    public static readonly Guid IAudioClient2 = new("726778CD-F60A-4eda-82DE-E47610CD78AA");
    public static readonly Guid IAudioCaptureClient = new("C8ADBD64-E71E-48a0-A4DE-185C395CD317");
    public static readonly Guid IAudioRenderClient = new("F294ACFC-3146-4483-A7BF-ADDCA7C260E2");
    public static readonly Guid IAcousticEchoCancellationControl = new("f4ae25b5-aaa3-437d-b6b3-dbbe2d0e9549");
    public static readonly Guid IAudioEffectsManager = new("4460B3AE-4B44-4527-8676-7548A8ACD260");
    public static readonly Guid IAudioClientDuckingControl = new("C789D381-A28C-4168-B28F-D3A837924DC3");
    public static readonly Guid IMediaObject = new("d8ad0f58-5494-4102-97c5-ec798e59bcf4");
    public static readonly Guid IMediaBuffer = new("59eff8b9-938c-4a26-82f2-95cb84cdc837");
    public static readonly Guid IPropertyStore = new("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99");
    public static readonly Guid IUnknown = new("00000000-0000-0000-C000-000000000046");
}

internal static class PKeys
{
    private static readonly Guid DeviceProps = new("a45c254e-df1c-4efd-8020-67d146a850e0");
    public static readonly PropertyKey FriendlyName = new(DeviceProps, 14);
    public static readonly PropertyKey EnumeratorName = new(DeviceProps, 24);
    public static readonly PropertyKey DeviceFormat = new(new Guid("f19f064d-082c-4e27-bc73-6882a1bb8e4c"), 0);
    /// <summary>PKEY_Devices_AudioDevice_RawProcessingSupported.</summary>
    public static readonly PropertyKey RawProcessingSupported = new(new Guid("8943b373-388c-4395-b557-bc6dbaffafdb"), 2);

    // The Voice Capture DSP (wmcodecdsp.h; PID_FIRST_USABLE = 2).
    private static readonly Guid Aec = new("6f52c567-0360-4bd2-9617-ccbf1421c939");
    public static readonly PropertyKey AecSystemMode = new(Aec, 2);
    public static readonly PropertyKey AecDmoSourceMode = new(Aec, 3);
    public static readonly PropertyKey AecDeviceIndexes = new(Aec, 4);
    public static readonly PropertyKey AecFeatureMode = new(Aec, 5);
    public static readonly PropertyKey AecFeatureNs = new(Aec, 8);
    public static readonly PropertyKey AecFeatureAgc = new(Aec, 9);
}

/// <summary>The AUDIO_EFFECT_TYPE_* ids (ksmedia.h) the effects manager reports.</summary>
internal static class AudioEffectType
{
    public static readonly Guid EchoCancellation = new("6f64adbe-8211-11e2-8c70-2c27d7f001fa");
    public static readonly Guid NoiseSuppression = new("6f64adbf-8211-11e2-8c70-2c27d7f001fa");
    public static readonly Guid AutomaticGainControl = new("6f64adc0-8211-11e2-8c70-2c27d7f001fa");
    public static readonly Guid DeepNoiseSuppression = new("6f64add0-8211-11e2-8c70-2c27d7f001fa");

    public static string Name(Guid g) =>
        g == EchoCancellation ? "AEC" : g == NoiseSuppression ? "NS" : g == AutomaticGainControl ? "AGC"
        : g == DeepNoiseSuppression ? "DeepNS" : g.ToString();
}

[StructLayout(LayoutKind.Sequential)]
internal struct AudioEffect
{
    public Guid Id;
    public int CanSetState;
    public int State;
}

[StructLayout(LayoutKind.Sequential)]
internal struct AudioClientProperties
{
    public uint Size;
    public int IsOffload;
    public int Category;
    public int Options;
}

[GeneratedComInterface(StringMarshalling = StringMarshalling.Utf16)]
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
internal partial interface IMMDeviceEnumerator
{
    [PreserveSig] int EnumAudioEndpoints(EDataFlow dataFlow, uint stateMask, out IMMDeviceCollection devices);
    [PreserveSig] int GetDefaultAudioEndpoint(EDataFlow dataFlow, ERole role, out IMMDevice device);
    [PreserveSig] int GetDevice(string id, out IMMDevice device);
    [PreserveSig] int RegisterEndpointNotificationCallback(IMMNotificationClient client);
    [PreserveSig] int UnregisterEndpointNotificationCallback(IMMNotificationClient client);
}

[GeneratedComInterface]
[Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E")]
internal partial interface IMMDeviceCollection
{
    [PreserveSig] int GetCount(out uint count);
    [PreserveSig] int Item(uint index, out IMMDevice device);
}

[GeneratedComInterface]
[Guid("D666063F-1587-4E43-81F1-B948E807363F")]
internal partial interface IMMDevice
{
    [PreserveSig] int Activate(in Guid iid, uint clsCtx, nint activationParams, out nint ppv);
    [PreserveSig] int OpenPropertyStore(uint access, out IPropertyStore store);
    [PreserveSig] int GetId(out nint id);
    [PreserveSig] int GetState(out uint state);
}

[GeneratedComInterface]
[Guid("1BE09788-6894-4089-8586-9A2A6C265AC5")]
internal partial interface IMMEndpoint
{
    [PreserveSig] int GetDataFlow(out EDataFlow flow);
}

[GeneratedComInterface]
[Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99")]
internal unsafe partial interface IPropertyStore
{
    [PreserveSig] int GetCount(out uint count);
    [PreserveSig] int GetAt(uint index, out PropertyKey key);
    [PreserveSig] int GetValue(in PropertyKey key, PropVariant* value);
    [PreserveSig] int SetValue(in PropertyKey key, PropVariant* value);
    [PreserveSig] int Commit();
}

[GeneratedComInterface(StringMarshalling = StringMarshalling.Utf16)]
[Guid("7991EEC9-7C89-41F3-A8D4-FE57F1A1E40E")]
internal partial interface IMMNotificationClient
{
    [PreserveSig] int OnDeviceStateChanged(string deviceId, uint newState);
    [PreserveSig] int OnDeviceAdded(string deviceId);
    [PreserveSig] int OnDeviceRemoved(string deviceId);
    [PreserveSig] int OnDefaultDeviceChanged(EDataFlow flow, ERole role, string? defaultDeviceId);
    [PreserveSig] int OnPropertyValueChanged(string deviceId, PropertyKey key);
}

/// <summary>IAudioClient2 (IAudioClient's methods first).</summary>
[GeneratedComInterface]
[Guid("726778CD-F60A-4eda-82DE-E47610CD78AA")]
internal unsafe partial interface IAudioClient2
{
    [PreserveSig] int Initialize(int shareMode, uint streamFlags, long bufferDuration, long periodicity, void* format, nint sessionGuid);
    [PreserveSig] int GetBufferSize(out uint frames);
    [PreserveSig] int GetStreamLatency(out long latency);
    [PreserveSig] int GetCurrentPadding(out uint frames);
    [PreserveSig] int IsFormatSupported(int shareMode, void* format, out nint closest);
    [PreserveSig] int GetMixFormat(out nint format);
    [PreserveSig] int GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
    [PreserveSig] int Start();
    [PreserveSig] int Stop();
    [PreserveSig] int Reset();
    [PreserveSig] int SetEventHandle(nint handle);
    [PreserveSig] int GetService(in Guid iid, out nint ppv);
    // IAudioClient2
    [PreserveSig] int IsOffloadCapable(int category, out int capable);
    [PreserveSig] int SetClientProperties(in AudioClientProperties properties);
    [PreserveSig] int GetBufferSizeLimits(void* format, int eventDriven, out long min, out long max);
}

[GeneratedComInterface(StringMarshalling = StringMarshalling.Utf16)]
[Guid("f4ae25b5-aaa3-437d-b6b3-dbbe2d0e9549")]
internal partial interface IAcousticEchoCancellationControl
{
    [PreserveSig] int SetEchoCancellationRenderEndpoint(string? endpointId);
}

[GeneratedComInterface]
[Guid("4460B3AE-4B44-4527-8676-7548A8ACD260")]
internal partial interface IAudioEffectsManager
{
    [PreserveSig] int RegisterAudioEffectsChangedNotificationCallback(nint client);
    [PreserveSig] int UnregisterAudioEffectsChangedNotificationCallback(nint client);
    [PreserveSig] int GetAudioEffects(out nint effects, out uint count);
    [PreserveSig] int SetAudioEffectState(Guid effectId, int state);
}

[GeneratedComInterface]
[Guid("C789D381-A28C-4168-B28F-D3A837924DC3")]
internal partial interface IAudioClientDuckingControl
{
    /// <summary>AUDIO_DUCKING_OPTIONS_DO_NOT_DUCK_OTHER_STREAMS = 1.</summary>
    [PreserveSig] int SetDuckingOptionsForCurrentStream(int options);
}

/// <summary>DMO_MEDIA_TYPE.</summary>
[StructLayout(LayoutKind.Sequential)]
internal struct DmoMediaType
{
    public static readonly Guid MediaTypeAudio = new("73647561-0000-0010-8000-00AA00389B71");
    public static readonly Guid FormatWaveFormatEx = new("05589f81-c356-11ce-bf01-00aa0055595a");

    public Guid MajorType;
    public Guid SubType;
    public int FixedSizeSamples;
    public int TemporalCompression;
    public uint SampleSize;
    public Guid FormatType;
    public nint Unk;
    public uint FormatSize;
    public nint Format;
}

[GeneratedComInterface]
[Guid("d8ad0f58-5494-4102-97c5-ec798e59bcf4")]
internal unsafe partial interface IMediaObject
{
    [PreserveSig] int GetStreamCount(out uint inputs, out uint outputs);
    [PreserveSig] int GetInputStreamInfo(uint index, out uint flags);
    [PreserveSig] int GetOutputStreamInfo(uint index, out uint flags);
    [PreserveSig] int GetInputType(uint index, uint typeIndex, DmoMediaType* type);
    [PreserveSig] int GetOutputType(uint index, uint typeIndex, DmoMediaType* type);
    [PreserveSig] int SetInputType(uint index, DmoMediaType* type, uint flags);
    [PreserveSig] int SetOutputType(uint index, DmoMediaType* type, uint flags);
    [PreserveSig] int GetInputCurrentType(uint index, DmoMediaType* type);
    [PreserveSig] int GetOutputCurrentType(uint index, DmoMediaType* type);
    [PreserveSig] int GetInputSizeInfo(uint index, out uint size, out uint lookahead, out uint alignment);
    [PreserveSig] int GetOutputSizeInfo(uint index, out uint size, out uint alignment);
    [PreserveSig] int GetInputMaxLatency(uint index, out long latency);
    [PreserveSig] int SetInputMaxLatency(uint index, long latency);
    [PreserveSig] int Flush();
    [PreserveSig] int Discontinuity(uint index);
    [PreserveSig] int AllocateStreamingResources();
    [PreserveSig] int FreeStreamingResources();
    [PreserveSig] int GetInputStatus(uint index, out uint flags);
    [PreserveSig] int ProcessInput(uint index, nint buffer, uint flags, long timestamp, long timelength);
    [PreserveSig] int ProcessOutput(uint flags, uint count, void* buffers, out uint status);
    [PreserveSig] int Lock(int @lock);
}

/// <summary>ITaskbarList3 (ITaskbarList and ITaskbarList2 first).</summary>
[GeneratedComInterface(StringMarshalling = StringMarshalling.Utf16)]
[Guid("ea1afb91-9e28-4b86-90e9-9e9f8a5eefaf")]
internal partial interface ITaskbarList3
{
    [PreserveSig] int HrInit();
    [PreserveSig] int AddTab(nint hwnd);
    [PreserveSig] int DeleteTab(nint hwnd);
    [PreserveSig] int ActivateTab(nint hwnd);
    [PreserveSig] int SetActiveAlt(nint hwnd);
    [PreserveSig] int MarkFullscreenWindow(nint hwnd, int fullscreen);
    [PreserveSig] int SetProgressValue(nint hwnd, ulong completed, ulong total);
    [PreserveSig] int SetProgressState(nint hwnd, int flags);
    [PreserveSig] int RegisterTab(nint tab, nint mdi);
    [PreserveSig] int UnregisterTab(nint tab);
    [PreserveSig] int SetTabOrder(nint tab, nint insertBefore);
    [PreserveSig] int SetTabActive(nint tab, nint mdi, uint reserved);
    [PreserveSig] int ThumbBarAddButtons(nint hwnd, uint count, nint buttons);
    [PreserveSig] int ThumbBarUpdateButtons(nint hwnd, uint count, nint buttons);
    [PreserveSig] int ThumbBarSetImageList(nint hwnd, nint imageList);
    [PreserveSig] int SetOverlayIcon(nint hwnd, nint icon, string? description);
    [PreserveSig] int SetThumbnailTooltip(nint hwnd, string? tip);
    [PreserveSig] int SetThumbnailClip(nint hwnd, nint clip);
}

/// <summary>
/// Raw vtable calls for the real-time paths: no wrapper, no marshalling, no
/// allocation. Slot numbers are the vtable order above (IUnknown is 0-2).
/// </summary>
internal static unsafe class AudioVtbl
{
    private static void* Slot(nint p, int i) => (*(void***)p)[i];

    // IAudioClient
    public static int GetCurrentPadding(nint client, uint* frames) =>
        ((delegate* unmanaged<nint, uint*, int>)Slot(client, 6))(client, frames);

    // IAudioCaptureClient
    public static int CaptureGetBuffer(nint c, byte** data, uint* frames, uint* flags) =>
        ((delegate* unmanaged<nint, byte**, uint*, uint*, ulong*, ulong*, int>)Slot(c, 3))(c, data, frames, flags, null, null);

    public static int CaptureReleaseBuffer(nint c, uint frames) =>
        ((delegate* unmanaged<nint, uint, int>)Slot(c, 4))(c, frames);

    public static int CaptureNextPacketSize(nint c, uint* frames) =>
        ((delegate* unmanaged<nint, uint*, int>)Slot(c, 5))(c, frames);

    // IAudioRenderClient
    public static int RenderGetBuffer(nint r, uint frames, byte** data) =>
        ((delegate* unmanaged<nint, uint, byte**, int>)Slot(r, 3))(r, frames, data);

    public static int RenderReleaseBuffer(nint r, uint frames, uint flags) =>
        ((delegate* unmanaged<nint, uint, uint, int>)Slot(r, 4))(r, frames, flags);

    // IMediaObject
    public static int ProcessOutput(nint dmo, uint flags, uint count, void* buffers, uint* status) =>
        ((delegate* unmanaged<nint, uint, uint, void*, uint*, int>)Slot(dmo, 22))(dmo, flags, count, buffers, status);
}

/// <summary>HRESULTs of the audio client (AUDCLNT_E_*).</summary>
internal static class AudClnt
{
    public const int E_DEVICE_INVALIDATED = unchecked((int)0x88890004);
    public const int E_RESOURCES_INVALIDATED = unchecked((int)0x88890026);
    public const int E_UNSUPPORTED_FORMAT = unchecked((int)0x88890008);
    public const int E_ENDPOINT_CREATE_FAILED = unchecked((int)0x8889000F);

    public const uint STREAMFLAGS_EVENTCALLBACK = 0x00040000;
    public const uint STREAMFLAGS_AUTOCONVERTPCM = 0x80000000;
    public const uint STREAMFLAGS_SRC_DEFAULT_QUALITY = 0x08000000;
    public const uint BUFFERFLAGS_SILENT = 0x2;

    public const int CATEGORY_OTHER = 0, CATEGORY_COMMUNICATIONS = 3;
    public const int STREAMOPTIONS_NONE = 0, STREAMOPTIONS_RAW = 1;

    public static bool IsDeviceGone(int hr) => hr == E_DEVICE_INVALIDATED || hr == E_RESOURCES_INVALIDATED;
}
