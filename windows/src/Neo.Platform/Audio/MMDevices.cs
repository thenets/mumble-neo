// MMDevice enumeration: the active endpoints as AudioDeviceInfo (by
// endpoint ID, which is stable across reboots and reconnects), the defaults,
// and IMMNotificationClient for changes. The Mac's Devices.swift over the
// CoreAudio HAL. Nothing here opens a stream.

using System.Runtime.InteropServices;
using System.Runtime.InteropServices.Marshalling;
using Neo.Audio;
using Neo.Platform.Interop;

namespace Neo.Platform.Audio;

internal static class MMDevices
{
    public const uint DEVICE_STATE_ACTIVE = 0x1;

    public static IMMDeviceEnumerator Enumerator() => ComUtil.Create<IMMDeviceEnumerator>(Clsid.MMDeviceEnumerator);

    public static string Id(IMMDevice d)
    {
        Marshal.ThrowExceptionForHR(d.GetId(out var p));
        try
        {
            return Marshal.PtrToStringUni(p) ?? "";
        }
        finally
        {
            Win32.CoTaskMemFree(p);
        }
    }

    public static EDataFlow Flow(IMMDevice d) =>
        d is IMMEndpoint e && e.GetDataFlow(out var f) >= 0 ? f : EDataFlow.All;

    public static string? DefaultId(IMMDeviceEnumerator en, EDataFlow flow, ERole role = ERole.Console)
    {
        if (en.GetDefaultAudioEndpoint(flow, role, out var d) < 0 || d is null) return null;
        try
        {
            return Id(d);
        }
        finally
        {
            ComUtil.Release(d);
        }
    }

    /// <summary>The active endpoint with this ID and flow, or null.</summary>
    public static IMMDevice? Find(IMMDeviceEnumerator en, string id, EDataFlow flow)
    {
        if (en.GetDevice(id, out var d) < 0 || d is null) return null;
        if (d.GetState(out var st) < 0 || st != DEVICE_STATE_ACTIVE || Flow(d) != flow)
        {
            ComUtil.Release(d);
            return null;
        }
        return d;
    }

    public static IMMDevice? Default(IMMDeviceEnumerator en, EDataFlow flow, ERole role = ERole.Console) =>
        en.GetDefaultAudioEndpoint(flow, role, out var d) >= 0 ? d : null;

    public static unsafe string? StringProperty(IPropertyStore store, PropertyKey key)
    {
        PropVariant v = default;
        if (store.GetValue(key, &v) < 0) return null;
        try
        {
            return v.AsString();
        }
        finally
        {
            Win32.PropVariantClear(&v);
        }
    }

    public static unsafe bool? BoolProperty(IPropertyStore store, PropertyKey key)
    {
        PropVariant v = default;
        if (store.GetValue(key, &v) < 0) return null;
        try
        {
            return v.Type switch
            {
                PropVariant.VT_BOOL => v.Bool != 0,
                PropVariant.VT_UI4 or PropVariant.VT_I4 => v.UInt32 != 0,
                _ => null,
            };
        }
        finally
        {
            Win32.PropVariantClear(&v);
        }
    }

    /// <summary>The engine's device format (PKEY_AudioEngine_DeviceFormat), or null.</summary>
    public static unsafe WaveFormatExtensible? DeviceFormat(IPropertyStore store)
    {
        PropVariant v = default;
        if (store.GetValue(PKeys.DeviceFormat, &v) < 0) return null;
        try
        {
            if (v.Type != PropVariant.VT_BLOB || v.BlobData == 0 || v.UInt32 < 18) return null;
            return WaveFormatExtensible.Read(v.BlobData);
        }
        finally
        {
            Win32.PropVariantClear(&v);
        }
    }

    public static AudioDeviceInfo? Describe(IMMDevice d)
    {
        var id = Id(d);
        var flow = Flow(d);
        if (flow == EDataFlow.All) return null;
        string name = id;
        int channels = 2;
        double rate = 48_000;
        var bluetooth = false;
        if (d.OpenPropertyStore(0 /* STGM_READ */, out var store) >= 0 && store is not null)
        {
            try
            {
                name = StringProperty(store, PKeys.FriendlyName) ?? id;
                if (DeviceFormat(store) is { } f)
                {
                    channels = f.Channels;
                    rate = f.SamplesPerSec;
                }
                var en = StringProperty(store, PKeys.EnumeratorName) ?? "";
                bluetooth = en.StartsWith("BTH", StringComparison.OrdinalIgnoreCase);
            }
            finally
            {
                ComUtil.Release(store);
            }
        }
        return flow == EDataFlow.Capture
            ? new AudioDeviceInfo(id, name, channels, 0, rate, bluetooth)
            : new AudioDeviceInfo(id, name, 0, channels, rate, bluetooth);
    }

    public static List<AudioDeviceInfo> All(IMMDeviceEnumerator en)
    {
        var list = new List<AudioDeviceInfo>();
        Marshal.ThrowExceptionForHR(en.EnumAudioEndpoints(EDataFlow.All, DEVICE_STATE_ACTIVE, out var coll));
        try
        {
            coll.GetCount(out var n);
            for (uint i = 0; i < n; i++)
            {
                if (coll.Item(i, out var d) < 0 || d is null) continue;
                try
                {
                    if (Describe(d) is { } info) list.Add(info);
                }
                catch (COMException)
                {
                    // An endpoint going away mid-enumeration: skip it.
                }
                finally
                {
                    ComUtil.Release(d);
                }
            }
        }
        finally
        {
            ComUtil.Release(coll);
        }
        return list;
    }
}

/// <summary>Forwards every endpoint notification to one callback (on a pool thread, never the notifier's).</summary>
[GeneratedComClass]
internal sealed partial class EndpointNotifications(Action<string> onChange) : IMMNotificationClient
{
    private void Raise(string what) => ThreadPool.UnsafeQueueUserWorkItem(static s => s.Item1(s.Item2), (onChange, what), preferLocal: false);

    public int OnDeviceStateChanged(string deviceId, uint newState)
    {
        Raise($"state {deviceId} {newState}");
        return 0;
    }

    public int OnDeviceAdded(string deviceId)
    {
        Raise($"added {deviceId}");
        return 0;
    }

    public int OnDeviceRemoved(string deviceId)
    {
        Raise($"removed {deviceId}");
        return 0;
    }

    public int OnDefaultDeviceChanged(EDataFlow flow, ERole role, string? defaultDeviceId)
    {
        // One per role: report the console role only (the one this app opens by default).
        if (role == ERole.Console) Raise($"default {flow} {defaultDeviceId}");
        return 0;
    }

    // Volume and the like change properties all the time: not a device change.
    public int OnPropertyValueChanged(string deviceId, PropertyKey key) => 0;
}
