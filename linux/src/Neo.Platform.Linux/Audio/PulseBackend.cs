// Neo.Audio's IAudioBackend over libpulse: the Linux counterpart of
// Windows' WasapiBackend (windows/src/Neo.Platform/Audio). PulseAudio's API
// is what PipeWire (pipewire-pulse), PulseAudio itself and a Flatpak's
// --socket=pulseaudio all speak.
//
//   - Devices: the sinks (outputs) and sources (inputs) by name, which is
//     stable across reboots and replugs, so settings store it; monitor
//     sources (a sink's loopback) are not listed as inputs.
//   - Open: PulseDevice, a record + playback stream pair on its own
//     connection, with the WebRTC audio processing module (libneo_apm.so)
//     on the capture side when echo cancellation or noise suppression is on.
//   - Observe: devices that come or go, and a default sink or source that
//     changes (the AudioController then rebuilds, which follows the new
//     default or finds a chosen device again by name). Changes of volume and
//     the like are not reported. A sound server that goes away is reported,
//     and reconnected to every two seconds.
//
// NEO_AUDIO_PROCESSING=off turns the module off (processing reported
// unavailable); NEO_PULSE_LATENCY_MS sets the playback target (default 20).

using Neo.Audio;

namespace Neo.Platform.Linux.Audio;

public sealed record PulseOptions
{
    /// <summary>Use the WebRTC module for voice processing when it is available.</summary>
    public bool UseApm { get; init; } = true;

    /// <summary>Playback latency target (ms): the server keeps about this much queued.</summary>
    public int PlaybackLatencyMs { get; init; } = 20;

    /// <summary>Capture fragment (ms): how often the record stream delivers.</summary>
    public int CaptureFragmentMs { get; init; } = 10;

    public static PulseOptions FromEnvironment(IReadOnlyDictionary<string, string>? env = null)
    {
        string? Get(string k) => env is null ? Environment.GetEnvironmentVariable(k) : env.GetValueOrDefault(k);
        var o = new PulseOptions();
        if (Get("NEO_AUDIO_PROCESSING")?.ToLowerInvariant() is "off" or "none" or "0") o = o with { UseApm = false };
        if (int.TryParse(Get("NEO_PULSE_LATENCY_MS"), out var ms) && ms is >= 5 and <= 500) o = o with { PlaybackLatencyMs = ms };
        return o;
    }
}

public sealed class PulseBackend(PulseOptions? options = null) : IAudioBackend, IDisposable
{
    private readonly PulseOptions _options = options ?? PulseOptions.FromEnvironment();
    private readonly object _gate = new();
    private PulseConnection? _conn;

    /// <summary>The sound server's name and version ("PulseAudio (on PipeWire 1.4.2) 15.0.0"), null when unreachable.</summary>
    public string? ServerDescription()
    {
        try
        {
            return Query(c =>
            {
                var s = c.Server();
                return $"{s.Name} {s.Version}";
            });
        }
        catch (AudioDeviceException)
        {
            return null;
        }
    }

    public IReadOnlyList<AudioDeviceInfo> Devices()
    {
        try
        {
            return Query(c =>
            {
                var list = new List<AudioDeviceInfo>();
                foreach (var s in c.Sinks())
                    list.Add(new AudioDeviceInfo(s.Name, s.Description, 0, s.Channels, s.Rate, s.IsBluetooth));
                foreach (var s in c.Sources())
                {
                    if (s.IsMonitor) continue;
                    list.Add(new AudioDeviceInfo(s.Name, s.Description, s.Channels, 0, s.Rate, s.IsBluetooth));
                }
                return (IReadOnlyList<AudioDeviceInfo>)list;
            });
        }
        catch (AudioDeviceException e)
        {
            Neo.Shell.Log.Error("audio devices", e);
            return [];
        }
    }

    /// <summary>The default sink's (output) or source's (input) name, or null.</summary>
    public string? DefaultDeviceId(bool input)
    {
        try
        {
            return Query(c =>
            {
                var s = c.Server();
                return input ? s.Source : s.Sink;
            });
        }
        catch (AudioDeviceException)
        {
            return null;
        }
    }

    public IAudioDevice Open(AudioEngineConfig config) => new PulseDevice(config, _options);

    public IDisposable Observe(Action onChange) => new PulseObservation(onChange);

    /// <summary>Run a query on the backend's connection (made, or made again after a failure, on demand).</summary>
    private T Query<T>(Func<PulseConnection, T> query)
    {
        lock (_gate)
        {
            if (_conn is { Ready: false })
            {
                _conn.Dispose();
                _conn = null;
            }
            _conn ??= PulseConnection.Connect();
            using (_conn.Lock()) return query(_conn);
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            _conn?.Dispose();
            _conn = null;
        }
    }
}
