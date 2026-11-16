// The two WASAPI shared-mode streams of a device pair, each event-driven on
// its own thread: the render thread pulls the mixer straight into the
// endpoint buffer, the capture thread hands every packet to the capture sink.
//
// Real-time rules (Neo.Audio's RealTime.cs) on those threads: buffers are
// allocated when the stream is opened; the loops call the audio client
// through raw vtable slots (AudioVtbl), never through a COM wrapper; the only
// waits are the endpoint's event and the stop event. The threads join the
// MMCSS "Pro Audio" task.

using System.Runtime.InteropServices;
using Neo.Audio;
using Neo.Platform.Interop;

namespace Neo.Platform.Audio;

/// <summary>A dedicated audio thread: MTA, MMCSS "Pro Audio", highest priority.</summary>
internal static class AudioThread
{
    public static Thread Start(string name, Action body, Action<Exception> onCrash)
    {
        var t = new Thread(() =>
        {
            Win32.CoInitializeEx(0, Win32.COINIT_MULTITHREADED);
            uint task = 0;
            var mmcss = Win32.AvSetMmThreadCharacteristics("Pro Audio", ref task);
            try
            {
                body();
            }
            catch (Exception e)
            {
                onCrash(e);
            }
            finally
            {
                if (mmcss != 0) Win32.AvRevertMmThreadCharacteristics(mmcss);
                Win32.CoUninitialize();
            }
        })
        { Name = name, IsBackground = true, Priority = ThreadPriority.Highest };
        t.Start();
        return t;
    }

    /// <summary>Whether a thread can join MMCSS "Pro Audio" (diagnostics).</summary>
    public static bool MmcssAvailable()
    {
        uint task = 0;
        var h = Win32.AvSetMmThreadCharacteristics("Pro Audio", ref task);
        if (h == 0) return false;
        Win32.AvRevertMmThreadCharacteristics(h);
        return true;
    }
}

/// <summary>What a stream reports up when its device went away.</summary>
internal sealed class LossSignal(Action raise)
{
    private int _raised;

    public void Raise()
    {
        if (Interlocked.Exchange(ref _raised, 1) == 0) ThreadPool.UnsafeQueueUserWorkItem(static r => r(), raise, preferLocal: false);
    }
}

/// <summary>One opened shared-mode IAudioClient (render or capture), not started.</summary>
internal abstract class WasapiStream : IDisposable
{
    protected readonly IAudioClient2 Client;
    protected nint RawClient;
    protected nint Service;
    protected readonly nint Event;
    protected readonly nint StopEvent;
    protected readonly SampleKind Kind;
    protected readonly int BlockAlign;
    private Thread? _thread;
    protected volatile IAudioCallbacks? Callbacks;
    protected readonly LossSignal Loss;

    public string DeviceId { get; }
    public int Rate { get; }
    public int Channels { get; }
    public int BufferFrames { get; }
    public int PeriodFrames { get; }
    public WaveFormatExtensible Format { get; }
    public bool Running => _thread is not null;

    /// <param name="category">AudioCategory_* (null: leave the default, no SetClientProperties).</param>
    protected WasapiStream(IMMDevice device, string deviceId, bool capture, int? category, int options, LossSignal loss, List<string> notes)
    {
        DeviceId = deviceId;
        Loss = loss;
        var hr = device.Activate(Iid.IAudioClient2, Win32.CLSCTX_ALL, 0, out var p);
        if (hr < 0) throw new AudioDeviceException($"cannot open {(capture ? "input" : "output")} {deviceId}: {ComUtil.Hr(hr)}");
        Client = ComUtil.Wrap<IAudioClient2>(p);
        try
        {
            if (category is { } cat)
            {
                var props = new AudioClientProperties { Size = 16, Category = cat, Options = options };
                hr = Client.SetClientProperties(props);
                if (hr < 0 && options != 0)
                {
                    notes.Add($"raw mode refused ({ComUtil.Hr(hr)})");
                    props.Options = 0;
                    hr = Client.SetClientProperties(props);
                }
                if (hr < 0) notes.Add($"stream category {cat} refused ({ComUtil.Hr(hr)})");
            }

            Marshal.ThrowExceptionForHR(Client.GetMixFormat(out var mixPtr));
            var mix = WaveFormatExtensible.Read(mixPtr);
            var format = WaveFormatExtensible.Float(mix.Channels, (int)mix.SamplesPerSec);
            const long bufferHns = 200_000; // 20 ms; events still come once per period
            unsafe
            {
                hr = Client.Initialize(0, AudClnt.STREAMFLAGS_EVENTCALLBACK | AudClnt.STREAMFLAGS_AUTOCONVERTPCM | AudClnt.STREAMFLAGS_SRC_DEFAULT_QUALITY,
                    bufferHns, 0, &format, 0);
                if (hr < 0)
                {
                    // The mix format exactly as the engine has it (integer PCM gets converted here).
                    format = mix;
                    hr = Client.Initialize(0, AudClnt.STREAMFLAGS_EVENTCALLBACK, bufferHns, 0, (void*)mixPtr, 0);
                }
            }
            Win32.CoTaskMemFree(mixPtr);
            if (hr < 0) throw new AudioDeviceException($"cannot initialize {(capture ? "input" : "output")} {deviceId}: {ComUtil.Hr(hr)}");
            Kind = SampleConvert.KindOf(format) ?? throw new AudioDeviceException($"unsupported sample format {format}");
            Format = format;
            Rate = (int)format.SamplesPerSec;
            Channels = format.Channels;
            BlockAlign = format.BlockAlign;

            Marshal.ThrowExceptionForHR(Client.GetBufferSize(out var frames));
            BufferFrames = (int)frames;
            Client.GetDevicePeriod(out var period, out _);
            PeriodFrames = (int)Math.Ceiling(Math.Max(period, 30_000) * Rate / 10_000_000.0);

            Event = Win32.CreateEvent(0, false, false, 0);
            StopEvent = Win32.CreateEvent(0, true, false, 0);
            Marshal.ThrowExceptionForHR(Client.SetEventHandle(Event));
            Marshal.ThrowExceptionForHR(Client.GetService(capture ? Iid.IAudioCaptureClient : Iid.IAudioRenderClient, out Service));
            RawClient = ComUtil.Raw(Client);
        }
        catch
        {
            ReleaseCom();
            throw;
        }
    }

    /// <summary>A service of the client (GetService), wrapped; null when it does not offer it.</summary>
    public T? GetService<T>(Guid iid, out int hr) where T : class
    {
        hr = Client.GetService(iid, out var p);
        return hr >= 0 && p != 0 ? ComUtil.Wrap<T>(p) : null;
    }

    public void Start(IAudioCallbacks callbacks, int maxFrames, string threadName)
    {
        if (_thread is not null) return;
        Callbacks = callbacks;
        Prepare(maxFrames);
        Win32.ResetEvent(StopEvent);
        var hr = Client.Start();
        if (hr < 0) throw new AudioDeviceException($"cannot start {DeviceId}: {ComUtil.Hr(hr)}");
        _thread = AudioThread.Start(threadName, Loop, _ => Loss.Raise());
    }

    public void Stop()
    {
        if (_thread is null) return;
        Win32.SetEvent(StopEvent);
        _thread.Join();
        _thread = null;
        Client.Stop();
        Client.Reset();
        Callbacks = null;
    }

    protected abstract void Prepare(int maxFrames);

    protected abstract void Loop();

    /// <summary>Wait for the endpoint's event; false when stopping.</summary>
    protected unsafe bool WaitForPeriod()
    {
        var handles = stackalloc nint[2];
        handles[0] = StopEvent;
        handles[1] = Event;
        // A timeout means the device stalled (unplugged without an error yet): go round and ask it.
        var r = Win32.WaitForMultipleObjects(2, handles, false, 500);
        return r != Win32.WAIT_OBJECT_0;
    }

    private void ReleaseCom()
    {
        ComUtil.Release(ref Service);
        ComUtil.Release(ref RawClient);
        ComUtil.Release(Client);
    }

    public void Dispose()
    {
        Stop();
        ReleaseCom();
        if (Event != 0) Win32.CloseHandle(Event);
        if (StopEvent != 0) Win32.CloseHandle(StopEvent);
    }
}

internal sealed class RenderStream(IMMDevice device, string deviceId, LossSignal loss, List<string> notes)
    : WasapiStream(device, deviceId, capture: false, category: null, options: 0, loss, notes)
{
    private float[] _scratch = [];
    private int _maxFrames;

    protected override unsafe void Prepare(int maxFrames)
    {
        _maxFrames = maxFrames;
        _scratch = new float[maxFrames * Channels];
        // Start on a buffer of silence, as WASAPI's render samples do.
        byte* data;
        if (AudioVtbl.RenderGetBuffer(Service, (uint)BufferFrames, &data) >= 0)
            AudioVtbl.RenderReleaseBuffer(Service, (uint)BufferFrames, AudClnt.BUFFERFLAGS_SILENT);
    }

    protected override unsafe void Loop()
    {
        var ch = Channels;
        while (WaitForPeriod())
        {
            var cb = Callbacks;
            if (cb is null) continue;
            uint padding;
            var hr = AudioVtbl.GetCurrentPadding(RawClient, &padding);
            if (hr < 0)
            {
                if (AudClnt.IsDeviceGone(hr)) Loss.Raise();
                return;
            }
            var avail = (uint)BufferFrames - padding;
            if (avail == 0) continue;
            byte* data;
            hr = AudioVtbl.RenderGetBuffer(Service, avail, &data);
            if (hr < 0)
            {
                if (AudClnt.IsDeviceGone(hr)) Loss.Raise();
                return;
            }
            var done = 0;
            while (done < avail)
            {
                var n = Math.Min((int)avail - done, _maxFrames);
                var dst = data + done * BlockAlign;
                if (Kind == SampleKind.Float32)
                {
                    cb.Render(new Span<float>(dst, n * ch), n, ch);
                }
                else
                {
                    var s = _scratch.AsSpan(0, n * ch);
                    cb.Render(s, n, ch);
                    SampleConvert.FromFloat(s, dst, Kind);
                }
                done += n;
            }
            AudioVtbl.RenderReleaseBuffer(Service, avail, 0);
        }
    }
}

internal sealed class CaptureStream(IMMDevice device, string deviceId, int category, int options, LossSignal loss, List<string> notes)
    : WasapiStream(device, deviceId, capture: true, category, options, loss, notes), ICaptureSide
{
    private float[] _scratch = [];
    private int _maxFrames;

    void ICaptureSide.Start(IAudioCallbacks callbacks, int maxFrames) => Start(callbacks, maxFrames, "neo.audio.capture");

    protected override void Prepare(int maxFrames)
    {
        _maxFrames = maxFrames;
        _scratch = new float[maxFrames * Channels];
    }

    protected override unsafe void Loop()
    {
        var ch = Channels;
        while (WaitForPeriod())
        {
            var cb = Callbacks;
            while (true)
            {
                uint next;
                var hr = AudioVtbl.CaptureNextPacketSize(Service, &next);
                if (hr < 0)
                {
                    if (AudClnt.IsDeviceGone(hr)) Loss.Raise();
                    return;
                }
                if (next == 0) break;
                byte* data;
                uint frames, flags;
                hr = AudioVtbl.CaptureGetBuffer(Service, &data, &frames, &flags);
                if (hr < 0)
                {
                    if (AudClnt.IsDeviceGone(hr)) Loss.Raise();
                    return;
                }
                if (cb is not null)
                {
                    var silent = (flags & AudClnt.BUFFERFLAGS_SILENT) != 0;
                    var done = 0;
                    while (done < frames)
                    {
                        var n = Math.Min((int)frames - done, _maxFrames);
                        if (silent)
                        {
                            var s = _scratch.AsSpan(0, n * ch);
                            s.Clear();
                            cb.Capture(s, n, ch);
                        }
                        else if (Kind == SampleKind.Float32)
                        {
                            cb.Capture(new ReadOnlySpan<float>(data + done * BlockAlign, n * ch), n, ch);
                        }
                        else
                        {
                            var s = _scratch.AsSpan(0, n * ch);
                            SampleConvert.ToFloat(data + done * BlockAlign, s, Kind);
                            cb.Capture(s, n, ch);
                        }
                        done += n;
                    }
                }
                AudioVtbl.CaptureReleaseBuffer(Service, frames);
            }
        }
    }
}

/// <summary>The capture half of a device: a WASAPI stream, or the Voice Capture DSP.</summary>
internal interface ICaptureSide : IDisposable
{
    string DeviceId { get; }
    int Rate { get; }
    int Channels { get; }
    int PeriodFrames { get; }
    void Start(IAudioCallbacks callbacks, int maxFrames);
    void Stop();
}
