// One running device pair wired to the capture sink and the mixer: the
// platform-neutral half of macos/Sources/NeoAudio/AudioEngine.swift. The
// device's two callbacks call straight into CaptureSink and MixerCore and
// nothing else (RealTime.cs rules). Any change of device or configuration
// rebuilds the whole engine (AudioController does).

namespace Neo.Audio;

public sealed class AudioEngine : IDisposable
{
    private readonly IAudioDevice _device;
    private readonly Callbacks _callbacks;

    /// <summary>Wrap an opened device; Start begins the callbacks.</summary>
    public AudioEngine(IAudioDevice device, CaptureStorage capture, MixerStorage mixer)
    {
        _device = device;
        Mixer = mixer;
        _callbacks = new Callbacks(capture.Sink, mixer.Core, device.Report.CaptureFirstChannelOnly);
        _device.ConfigurationChanged += OnChanged;
    }

    public IAudioDevice Device => _device;
    public MixerStorage Mixer { get; }
    public AudioEngineReport Report => _device.Report;
    public double InputRate => Report.InputRate;
    public double OutputRate => Report.OutputRate > 0 ? Report.OutputRate : 48_000;
    public bool Running { get; private set; }

    /// <summary>The device's configuration changed (any thread): the owner rebuilds.</summary>
    public event Action? ConfigurationChanged;

    public void Start()
    {
        if (Running) return;
        Mixer.SetOutputRate(OutputRate);
        _device.Start(_callbacks);
        Running = true;
    }

    public void Stop()
    {
        if (!Running) return;
        _device.Stop();
        Running = false;
    }

    public void Dispose()
    {
        Stop();
        _device.ConfigurationChanged -= OnChanged;
        _device.Dispose();
    }

    private void OnChanged() => ConfigurationChanged?.Invoke();

    private sealed class Callbacks(CaptureSink sink, MixerCore mixer, bool firstChannelOnly) : IAudioCallbacks
    {
        public void Capture(ReadOnlySpan<float> interleaved, int frames, int channels) =>
            sink.WriteInterleaved(interleaved, frames, channels, firstChannelOnly);

        public void Render(Span<float> interleaved, int frames, int channels) =>
            mixer.RenderInterleaved(interleaved, frames, channels);
    }
}
