// The fallback voice processing: the Voice Capture DSP (CLSID_CWMAudioAEC,
// wmcodecdsp.h) as a DMO in source mode, for an input whose driver has no
// communications APO doing echo cancellation. In source mode the DSP opens
// the microphone itself and takes the echo reference from a loopback of the
// output device (both named by wave device index); it hands out processed
// 16 kHz mono, pulled with IMediaObject.ProcessOutput every 10 ms.
//
// The DMO lives entirely on its own thread (created, configured, run and
// released there), so its apartment rules never meet the caller's. The pull
// loop calls ProcessOutput through its raw vtable slot, into an IMediaBuffer
// that is a plain native struct with a static vtable (NativeMediaBuffer):
// nothing on that thread allocates.

using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using Neo.Audio;
using Neo.Platform.Interop;

namespace Neo.Platform.Audio;

internal sealed class VoiceCaptureDsp : ICaptureSide
{
    public const int OutputRate = 16_000;
    private const int TickMs = 10;

    private readonly nint _stop = Win32.CreateEvent(0, true, false, 0);
    private readonly nint _start = Win32.CreateEvent(0, true, false, 0);
    private readonly ManualResetEventSlim _ready = new();
    private readonly Thread _thread;
    private readonly LossSignal _loss;
    private readonly int _micIndex, _speakerIndex;
    private readonly bool _aec, _ns, _agc;
    private Exception? _openError;
    private volatile IAudioCallbacks? _callbacks;
    private float[] _scratch = [];
    private int _maxFrames;
    private bool _started;
    private SampleKind _kind;

    public string DeviceId { get; }
    public int Rate => OutputRate;
    public int Channels => 1;
    public int PeriodFrames => OutputRate * TickMs / 1000;

    /// <summary>What was configured, for the report.</summary>
    public string Description => $"dsp: AEC {(_aec ? "on" : "off")}, NS {(_ns ? "on" : "off")}, AGC {(_agc ? "on" : "off")}, mic #{_micIndex}, speaker #{_speakerIndex}";

    public VoiceCaptureDsp(string inputId, string outputId, bool aec, bool ns, bool agc, LossSignal loss)
    {
        DeviceId = inputId;
        _loss = loss;
        _aec = aec;
        _ns = ns;
        _agc = agc;
        _micIndex = WaveIndex.Of(inputId, capture: true)
            ?? throw new AudioDeviceException($"the Voice Capture DSP cannot find a wave input for {inputId}");
        _speakerIndex = WaveIndex.Of(outputId, capture: false)
            ?? throw new AudioDeviceException($"the Voice Capture DSP cannot find a wave output for {outputId}");
        _thread = AudioThread.Start("neo.audio.dsp", Run, e =>
        {
            _openError ??= e;
            _ready.Set();
            _loss.Raise();
        });
        _ready.Wait();
        if (_openError is { } err)
        {
            Dispose();
            throw err as AudioDeviceException ?? new AudioDeviceException("the Voice Capture DSP failed: " + err.Message, err);
        }
    }

    public void Start(IAudioCallbacks callbacks, int maxFrames)
    {
        if (_started) return;
        _started = true;
        _maxFrames = maxFrames;
        _scratch = new float[Math.Max(maxFrames, OutputRate)];
        _callbacks = callbacks;
        Win32.SetEvent(_start);
    }

    public void Stop()
    {
        Win32.SetEvent(_stop);
        if (_thread.IsAlive && Thread.CurrentThread != _thread) _thread.Join();
        _callbacks = null;
    }

    public void Dispose()
    {
        Stop();
        Win32.CloseHandle(_stop);
        Win32.CloseHandle(_start);
        _ready.Dispose();
    }

    private unsafe void Run()
    {
        IMediaObject? dmo = null;
        nint raw = 0;
        NativeMediaBuffer* buffer = null;
        nint timer = 0;
        try
        {
            try
            {
                dmo = ComUtil.Create<IMediaObject>(Clsid.CWMAudioAEC);
                Configure(dmo);
                raw = ComUtil.Raw(dmo);
                buffer = NativeMediaBuffer.Create(OutputRate * 4); // one second of float mono
            }
            catch (Exception e)
            {
                _openError = e;
                return;
            }
            finally
            {
                _ready.Set();
            }

            var handles = stackalloc nint[2];
            handles[0] = _stop;
            handles[1] = _start;
            if (Win32.WaitForMultipleObjects(2, handles, false, Win32.INFINITE) == Win32.WAIT_OBJECT_0) return;

            var hr = dmo.AllocateStreamingResources();
            if (hr < 0)
            {
                _loss.Raise();
                return;
            }
            timer = Win32.CreateWaitableTimerEx(0, 0, Win32.CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, Win32.TIMER_ALL_ACCESS);
            if (timer == 0) timer = Win32.CreateWaitableTimerEx(0, 0, 0, Win32.TIMER_ALL_ACCESS);
            long due = -TickMs * 10_000L;
            Win32.SetWaitableTimer(timer, due, TickMs, 0, 0, false);
            handles[1] = timer;
            var output = new DmoOutputDataBuffer { Buffer = (nint)buffer };
            var bytesPerFrame = SampleConvert.BytesPerSample(_kind);
            while (Win32.WaitForMultipleObjects(2, handles, false, 200) != Win32.WAIT_OBJECT_0)
            {
                while (true)
                {
                    buffer->Length = 0;
                    output.Status = 0;
                    uint status;
                    hr = AudioVtbl.ProcessOutput(raw, 0, 1, &output, &status);
                    if (hr < 0)
                    {
                        _loss.Raise();
                        return;
                    }
                    var frames = (int)(buffer->Length / (uint)bytesPerFrame);
                    if (frames > 0) Deliver(buffer->Data, frames, bytesPerFrame);
                    if ((output.Status & DmoOutputDataBuffer.Incomplete) == 0) break;
                }
            }
            dmo.FreeStreamingResources();
        }
        finally
        {
            if (timer != 0) Win32.CloseHandle(timer);
            ComUtil.Release(ref raw);
            ComUtil.Release(dmo);
            if (buffer is not null) NativeMediaBuffer.Free(buffer);
        }
    }

    private unsafe void Deliver(byte* data, int frames, int bytesPerFrame)
    {
        var cb = _callbacks;
        if (cb is null) return;
        var done = 0;
        while (done < frames)
        {
            var n = Math.Min(frames - done, _maxFrames);
            var s = _scratch.AsSpan(0, n);
            SampleConvert.ToFloat(data + done * bytesPerFrame, s, _kind);
            cb.Capture(s, n, 1);
            done += n;
        }
    }

    private unsafe void Configure(IMediaObject dmo)
    {
        var store = (IPropertyStore)dmo;
        void Set(PropertyKey key, PropVariant v, string what)
        {
            var hr = store.SetValue(key, &v);
            if (hr < 0) throw new AudioDeviceException($"Voice Capture DSP: cannot set {what} ({ComUtil.Hr(hr)})");
        }
        // SINGLE_CHANNEL_AEC (0), or SINGLE_CHANNEL_NSAGC (5) for noise suppression without AEC.
        Set(PKeys.AecSystemMode, PropVariant.FromInt32(_aec ? 0 : 5), "the system mode");
        Set(PKeys.AecDmoSourceMode, PropVariant.FromBool(true), "source mode");
        // Low word: the microphone; high word: the loudspeaker (the echo reference).
        Set(PKeys.AecDeviceIndexes, PropVariant.FromInt32((_speakerIndex << 16) | (_micIndex & 0xFFFF)), "the devices");
        Set(PKeys.AecFeatureMode, PropVariant.FromBool(true), "feature mode");
        Set(PKeys.AecFeatureNs, PropVariant.FromInt32(_ns ? 1 : 0), "noise suppression");
        Set(PKeys.AecFeatureAgc, PropVariant.FromBool(_agc), "AGC");

        // 16 kHz mono: float if it takes it, else 16-bit.
        int hr = 0;
        foreach (var (kind, tag, bits) in new[] { (SampleKind.Float32, WaveFormatExtensible.WAVE_FORMAT_IEEE_FLOAT, 32), (SampleKind.Int16, WaveFormatExtensible.WAVE_FORMAT_PCM, 16) })
        {
            var wf = new WaveFormatExtensible
            {
                FormatTag = tag,
                Channels = 1,
                SamplesPerSec = OutputRate,
                BitsPerSample = (ushort)bits,
                BlockAlign = (ushort)(bits / 8),
                AvgBytesPerSec = (uint)(OutputRate * bits / 8),
                Size = 0,
            };
            var mt = new DmoMediaType
            {
                MajorType = DmoMediaType.MediaTypeAudio,
                SubType = kind == SampleKind.Float32 ? WaveFormatExtensible.SubtypeFloat : WaveFormatExtensible.SubtypePcm,
                FixedSizeSamples = 1,
                SampleSize = (uint)(bits / 8),
                FormatType = DmoMediaType.FormatWaveFormatEx,
                FormatSize = 18,
                Format = (nint)(&wf),
            };
            hr = dmo.SetOutputType(0, &mt, 0);
            if (hr >= 0)
            {
                _kind = kind;
                return;
            }
        }
        throw new AudioDeviceException($"Voice Capture DSP: no 16 kHz output format ({ComUtil.Hr(hr)})");
    }
}

/// <summary>DMO_OUTPUT_DATA_BUFFER.</summary>
[StructLayout(LayoutKind.Sequential)]
internal struct DmoOutputDataBuffer
{
    public const uint Incomplete = 0x01000000;

    public nint Buffer;
    public uint Status;
    public long Timestamp;
    public long Timelength;
}

/// <summary>
/// An IMediaBuffer as a native struct with a static vtable: the DMO writes
/// into it on the DSP thread without any managed object or allocation.
/// The owner frees it; COM reference counting is only kept for the DMO's sake.
/// </summary>
[StructLayout(LayoutKind.Sequential)]
internal unsafe struct NativeMediaBuffer
{
    public void** Vtbl;
    public byte* Data;
    public uint Length;
    public uint MaxLength;
    public int Refs;

    private static readonly void** s_vtbl = BuildVtbl();

    public static NativeMediaBuffer* Create(int bytes)
    {
        var b = (NativeMediaBuffer*)NativeMemory.AllocZeroed((nuint)sizeof(NativeMediaBuffer));
        b->Vtbl = s_vtbl;
        b->Data = (byte*)NativeMemory.AllocZeroed((nuint)bytes);
        b->MaxLength = (uint)bytes;
        b->Refs = 1;
        return b;
    }

    public static void Free(NativeMediaBuffer* b)
    {
        NativeMemory.Free(b->Data);
        NativeMemory.Free(b);
    }

    private static void** BuildVtbl()
    {
        var v = (void**)NativeMemory.Alloc((nuint)(6 * sizeof(void*)));
        v[0] = (delegate* unmanaged<NativeMediaBuffer*, Guid*, void**, int>)&QueryInterface;
        v[1] = (delegate* unmanaged<NativeMediaBuffer*, uint>)&AddRef;
        v[2] = (delegate* unmanaged<NativeMediaBuffer*, uint>)&Release;
        v[3] = (delegate* unmanaged<NativeMediaBuffer*, uint, int>)&SetLength;
        v[4] = (delegate* unmanaged<NativeMediaBuffer*, uint*, int>)&GetMaxLength;
        v[5] = (delegate* unmanaged<NativeMediaBuffer*, byte**, uint*, int>)&GetBufferAndLength;
        return v;
    }

    [UnmanagedCallersOnly]
    private static int QueryInterface(NativeMediaBuffer* self, Guid* iid, void** ppv)
    {
        if (*iid == Iid.IUnknown || *iid == Iid.IMediaBuffer)
        {
            *ppv = self;
            Interlocked.Increment(ref self->Refs);
            return 0;
        }
        *ppv = null;
        return Win32.E_NOINTERFACE;
    }

    [UnmanagedCallersOnly]
    private static uint AddRef(NativeMediaBuffer* self) => (uint)Interlocked.Increment(ref self->Refs);

    [UnmanagedCallersOnly]
    private static uint Release(NativeMediaBuffer* self) => (uint)Math.Max(0, Interlocked.Decrement(ref self->Refs));

    [UnmanagedCallersOnly]
    private static int SetLength(NativeMediaBuffer* self, uint length)
    {
        if (length > self->MaxLength) return unchecked((int)0x80070057); // E_INVALIDARG
        self->Length = length;
        return 0;
    }

    [UnmanagedCallersOnly]
    private static int GetMaxLength(NativeMediaBuffer* self, uint* max)
    {
        if (max is null) return unchecked((int)0x80004003); // E_POINTER
        *max = self->MaxLength;
        return 0;
    }

    [UnmanagedCallersOnly]
    private static int GetBufferAndLength(NativeMediaBuffer* self, byte** data, uint* length)
    {
        if (data is null && length is null) return unchecked((int)0x80004003);
        if (data is not null) *data = self->Data;
        if (length is not null) *length = self->Length;
        return 0;
    }
}

/// <summary>The waveIn/waveOut index of an endpoint (DRV_QUERYFUNCTIONINSTANCEID gives each one's endpoint ID).</summary>
internal static class WaveIndex
{
    public static unsafe int? Of(string endpointId, bool capture)
    {
        var count = capture ? Win32.waveInGetNumDevs() : Win32.waveOutGetNumDevs();
        var buf = stackalloc char[2049];
        for (uint i = 0; i < count; i++)
        {
            uint size = 0;
            var r = capture
                ? Win32.waveInMessage((nint)i, Win32.DRV_QUERYFUNCTIONINSTANCEIDSIZE, (nint)(&size), 0)
                : Win32.waveOutMessage((nint)i, Win32.DRV_QUERYFUNCTIONINSTANCEIDSIZE, (nint)(&size), 0);
            if (r != 0 || size == 0 || size > 4096) continue;
            new Span<char>(buf, 2049).Clear();
            r = capture
                ? Win32.waveInMessage((nint)i, Win32.DRV_QUERYFUNCTIONINSTANCEID, (nint)buf, (nint)size)
                : Win32.waveOutMessage((nint)i, Win32.DRV_QUERYFUNCTIONINSTANCEID, (nint)buf, (nint)size);
            if (r != 0) continue;
            var id = new string(buf).TrimEnd('\0');
            if (string.Equals(id, endpointId, StringComparison.OrdinalIgnoreCase)) return (int)i;
        }
        return null;
    }
}
