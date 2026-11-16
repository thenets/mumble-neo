// Neo.Audio's IAudioBackend over WASAPI (shared mode, event-driven) and
// MMDevice: the Windows counterpart of the Mac's AudioEngine.swift /
// Devices.swift. Neo.Audio's AudioController owns it.
//
// Opening a device pair (WasapiDevice):
//   - the output: the chosen endpoint, or the default console endpoint (a
//     chosen one that is gone falls back to the default, with a note);
//   - the input, by the configuration's processing:
//       voice processing (EC or NS on) -> a capture stream in
//         AudioCategory_Communications, so the driver's communications APO
//         (AEC/NS/AGC) runs; on Windows 11 its echo reference is pointed at
//         our output (IAcousticEchoCancellationControl), and the effects the
//         APO reports (IAudioEffectsManager) are switched to match EC/NS/AGC.
//         An input whose APO reports no echo cancellation (no effects
//         manager, or no AEC effect) gets the Voice Capture DSP instead
//         (VoiceCaptureDsp: CLSID_CWMAudioAEC in source mode);
//       no voice processing -> RAW mode (no APOs) when the endpoint supports
//         it, else the default processing;
//     AudioEngineReport.Processing says which ("apo: ...", "dsp: ...",
//     "raw", "default", "communications: ..."), Notes say what fell back.
//   - both streams float32 at the endpoint's mix rate and channels (the
//     engine resamples); the DSP gives 16 kHz mono.
//
// NEO_AUDIO_PROCESSING=apo|dsp forces a voice-processing path (tests, and
// a way out on a driver whose APO misbehaves).

using System.Runtime;
using Neo.Audio;
using Neo.Platform.Interop;

namespace Neo.Platform.Audio;

public enum VoiceProcessingPath
{
    /// <summary>The APO when it does echo cancellation, else the DSP.</summary>
    Auto,
    /// <summary>Always the communications APO (even one without AEC).</summary>
    SystemApo,
    /// <summary>Always the Voice Capture DSP.</summary>
    VoiceCaptureDsp,
}

public sealed record WasapiOptions
{
    public VoiceProcessingPath Path { get; init; } = VoiceProcessingPath.Auto;

    public static WasapiOptions FromEnvironment(IReadOnlyDictionary<string, string>? env = null)
    {
        var v = env is null ? Environment.GetEnvironmentVariable("NEO_AUDIO_PROCESSING") : env.GetValueOrDefault("NEO_AUDIO_PROCESSING");
        return new WasapiOptions
        {
            Path = v?.ToLowerInvariant() switch
            {
                "apo" => VoiceProcessingPath.SystemApo,
                "dsp" => VoiceProcessingPath.VoiceCaptureDsp,
                _ => VoiceProcessingPath.Auto,
            },
        };
    }
}

public sealed class WasapiBackend(WasapiOptions? options = null) : IAudioBackend
{
    private readonly WasapiOptions _options = options ?? WasapiOptions.FromEnvironment();

    public IReadOnlyList<AudioDeviceInfo> Devices()
    {
        ComUtil.EnsureInitialized();
        var en = MMDevices.Enumerator();
        try
        {
            return MMDevices.All(en);
        }
        finally
        {
            ComUtil.Release(en);
        }
    }

    /// <summary>The default console endpoint's ID (input or output), or null when there is none.</summary>
    public string? DefaultDeviceId(bool input)
    {
        ComUtil.EnsureInitialized();
        var en = MMDevices.Enumerator();
        try
        {
            return MMDevices.DefaultId(en, input ? EDataFlow.Capture : EDataFlow.Render);
        }
        finally
        {
            ComUtil.Release(en);
        }
    }

    public IAudioDevice Open(AudioEngineConfig config)
    {
        ComUtil.EnsureInitialized();
        return new WasapiDevice(config, _options);
    }

    public IDisposable Observe(Action onChange)
    {
        ComUtil.EnsureInitialized();
        return new Observation(onChange);
    }

    private sealed class Observation : IDisposable
    {
        private readonly IMMDeviceEnumerator _en = MMDevices.Enumerator();
        private readonly EndpointNotifications _client;
        private int _disposed;

        public Observation(Action onChange)
        {
            _client = new EndpointNotifications(_ =>
            {
                if (Volatile.Read(ref _disposed) == 0) onChange();
            });
            var hr = _en.RegisterEndpointNotificationCallback(_client);
            if (hr < 0) throw new AudioDeviceException($"cannot watch audio devices: {ComUtil.Hr(hr)}");
        }

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
            ComUtil.EnsureInitialized();
            _en.UnregisterEndpointNotificationCallback(_client);
            ComUtil.Release(_en);
        }
    }
}

/// <summary>One opened render + capture pair.</summary>
internal sealed class WasapiDevice : IAudioDevice
{
    private readonly RenderStream _render;
    private readonly ICaptureSide? _capture;
    private readonly IAudioEffectsManager? _effects;
    private bool _running;

    public AudioEngineReport Report { get; }
    public int MaxFramesPerCallback { get; }
    public event Action? ConfigurationChanged;

    public WasapiDevice(AudioEngineConfig config, WasapiOptions options)
    {
        var notes = new List<string>();
        var loss = new LossSignal(() => ConfigurationChanged?.Invoke());
        var en = MMDevices.Enumerator();
        IMMDevice? outDev = null, inDev = null;
        try
        {
            outDev = Resolve(en, config.OutputId, EDataFlow.Render, notes)
                ?? throw new AudioDeviceException("no audio output device");
            var outId = MMDevices.Id(outDev);
            _render = new RenderStream(outDev, outId, loss, notes);

            var processing = "none";
            var vp = false;
            var agc = false;
            var firstChannel = false;
            if (config.CaptureEnabled)
            {
                try
                {
                    inDev = Resolve(en, config.InputId, EDataFlow.Capture, notes)
                        ?? throw new AudioDeviceException("no audio input device");
                    var inId = MMDevices.Id(inDev);
                    if (!config.VoiceProcessing)
                    {
                        var raw = RawSupported(inDev);
                        _capture = new CaptureStream(inDev, inId, AudClnt.CATEGORY_OTHER,
                            raw ? AudClnt.STREAMOPTIONS_RAW : AudClnt.STREAMOPTIONS_NONE, loss, notes);
                        processing = raw ? "raw" : "default";
                    }
                    else
                    {
                        (_capture, _effects, processing, vp, agc) = OpenVoiceProcessing(config, options, inDev, inId, outId, loss, notes);
                    }
                    firstChannel = vp && _capture.Channels > 1;
                }
                catch
                {
                    _render.Dispose();
                    throw;
                }
            }

            var maxRate = Math.Max(_render.Rate, _capture?.Rate ?? 0);
            MaxFramesPerCallback = Math.Max(_render.PeriodFrames, _capture?.PeriodFrames ?? 0);
            MaxFramesPerCallback = Math.Max(MaxFramesPerCallback, maxRate / 100);
            Report = new AudioEngineReport
            {
                VoiceProcessing = vp,
                Agc = agc,
                InputDeviceId = _capture?.DeviceId,
                OutputDeviceId = outId,
                InputRate = _capture?.Rate ?? 0,
                InputChannels = _capture?.Channels ?? 0,
                OutputRate = _render.Rate,
                OutputChannels = _render.Channels,
                CaptureFirstChannelOnly = firstChannel,
                Processing = processing,
                Notes = notes,
            };
        }
        finally
        {
            ComUtil.Release(outDev);
            ComUtil.Release(inDev);
            ComUtil.Release(en);
        }
    }

    private static (ICaptureSide, IAudioEffectsManager?, string, bool Vp, bool Agc) OpenVoiceProcessing(
        AudioEngineConfig config, WasapiOptions options, IMMDevice inDev, string inId, string outId, LossSignal loss, List<string> notes)
    {
        if (options.Path == VoiceProcessingPath.VoiceCaptureDsp)
        {
            var dsp = new VoiceCaptureDsp(inId, outId, config.EchoCancellation, config.NoiseSuppression, config.Agc, loss);
            return (dsp, null, dsp.Description, true, config.Agc);
        }

        var stream = new CaptureStream(inDev, inId, AudClnt.CATEGORY_COMMUNICATIONS, AudClnt.STREAMOPTIONS_NONE, loss, notes);
        var detail = new List<string>();
        try
        {
            // Our output is the echo reference (Windows 11 22H2+; older systems use the default output).
            var aecRef = false;
            if (stream.GetService<IAcousticEchoCancellationControl>(Iid.IAcousticEchoCancellationControl, out var hr) is { } aec)
            {
                hr = aec.SetEchoCancellationRenderEndpoint(outId);
                aecRef = hr >= 0;
                if (!aecRef) notes.Add($"cannot point echo cancellation at the output ({ComUtil.Hr(hr)})");
                ComUtil.Release(aec);
            }
            // Ours is not a call app's ring: do not duck everything else.
            if (stream.GetService<IAudioClientDuckingControl>(Iid.IAudioClientDuckingControl, out _) is { } duck)
            {
                duck.SetDuckingOptionsForCurrentStream(1);
                ComUtil.Release(duck);
            }

            var effects = stream.GetService<IAudioEffectsManager>(Iid.IAudioEffectsManager, out hr);
            var list = effects is null ? null : Effects(effects);
            bool Has(Guid g) => list?.Any(e => e.Id == g) == true;
            var apoDoesIt = config.EchoCancellation ? Has(AudioEffectType.EchoCancellation)
                : Has(AudioEffectType.NoiseSuppression) || Has(AudioEffectType.DeepNoiseSuppression);

            if (!apoDoesIt && options.Path == VoiceProcessingPath.Auto)
            {
                var why = effects is null ? $"no effects manager ({ComUtil.Hr(hr)})" : $"the APO reports {Describe(list!)}";
                try
                {
                    var dsp = new VoiceCaptureDsp(inId, outId, config.EchoCancellation, config.NoiseSuppression, config.Agc, loss);
                    ComUtil.Release(effects);
                    stream.Dispose();
                    return (dsp, null, dsp.Description + $" (fallback: {why})", true, config.Agc);
                }
                catch (AudioDeviceException e)
                {
                    notes.Add($"no echo cancellation: {why}, and {e.Message}");
                    return (stream, effects, $"communications: {why}", false, false);
                }
            }

            // The APO path: switch its effects to what the settings say.
            if (effects is not null && list is not null)
            {
                Want(effects, list, AudioEffectType.EchoCancellation, config.EchoCancellation, notes);
                Want(effects, list, AudioEffectType.NoiseSuppression, config.NoiseSuppression, notes);
                Want(effects, list, AudioEffectType.AutomaticGainControl, config.Agc, notes);
                list = Effects(effects);
            }
            var agcOn = list?.Any(e => e.Id == AudioEffectType.AutomaticGainControl && e.State != 0) == true;
            detail.Add(list is null ? "effects unknown" : Describe(list));
            detail.Add(aecRef ? "reference=output" : "reference=default");
            return (stream, effects, "apo: " + string.Join(", ", detail), true, agcOn);
        }
        catch
        {
            stream.Dispose();
            throw;
        }
    }

    private static unsafe List<AudioEffect> Effects(IAudioEffectsManager m)
    {
        var list = new List<AudioEffect>();
        if (m.GetAudioEffects(out var p, out var n) < 0 || p == 0) return list;
        try
        {
            for (var i = 0; i < n; i++) list.Add(((AudioEffect*)p)[i]);
        }
        finally
        {
            Win32.CoTaskMemFree(p);
        }
        return list;
    }

    private static string Describe(List<AudioEffect> list) =>
        list.Count == 0 ? "no effects" : string.Join(", ", list.Select(e => $"{AudioEffectType.Name(e.Id)} {(e.State != 0 ? "on" : "off")}{(e.CanSetState != 0 ? "" : " (fixed)")}"));

    private static void Want(IAudioEffectsManager m, List<AudioEffect> list, Guid id, bool on, List<string> notes)
    {
        foreach (var e in list)
        {
            if (e.Id != id || (e.State != 0) == on) continue;
            if (e.CanSetState == 0)
            {
                notes.Add($"{AudioEffectType.Name(id)} is fixed {(e.State != 0 ? "on" : "off")} by the driver");
                continue;
            }
            var hr = m.SetAudioEffectState(id, on ? 1 : 0);
            if (hr < 0) notes.Add($"cannot turn {AudioEffectType.Name(id)} {(on ? "on" : "off")} ({ComUtil.Hr(hr)})");
        }
    }

    private static bool RawSupported(IMMDevice d)
    {
        if (d.OpenPropertyStore(0, out var store) < 0 || store is null) return false;
        try
        {
            return MMDevices.BoolProperty(store, PKeys.RawProcessingSupported) == true;
        }
        finally
        {
            ComUtil.Release(store);
        }
    }

    private static IMMDevice? Resolve(IMMDeviceEnumerator en, string? id, EDataFlow flow, List<string> notes)
    {
        if (id is { Length: > 0 })
        {
            if (MMDevices.Find(en, id, flow) is { } d) return d;
            notes.Add($"{(flow == EDataFlow.Capture ? "input" : "output")} {id} is not available; using the default");
        }
        return MMDevices.Default(en, flow);
    }

    public void Start(IAudioCallbacks callbacks)
    {
        if (_running) return;
        // The audio threads must not meet a blocking gen2 collection.
        GCSettings.LatencyMode = GCLatencyMode.SustainedLowLatency;
        _render.Start(callbacks, MaxFramesPerCallback, "neo.audio.render");
        try
        {
            _capture?.Start(callbacks, MaxFramesPerCallback);
        }
        catch
        {
            _render.Stop();
            throw;
        }
        _running = true;
    }

    public void Stop()
    {
        if (!_running) return;
        _capture?.Stop();
        _render.Stop();
        _running = false;
    }

    public void Dispose()
    {
        Stop();
        _capture?.Dispose();
        _render.Dispose();
        ComUtil.Release(_effects);
    }
}
