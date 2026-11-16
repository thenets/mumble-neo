// What the audio tests share: whether a sound server answers (they run in
// the Linux VM against PipeWire's pipewire-pulse; elsewhere they skip, unless
// NEO_REQUIRE_PULSE=1, which `make linux-test` sets, makes them run and fail),
// pactl to make throwaway null sinks, and a recording IAudioCallbacks.

using System.Diagnostics;
using Neo.Audio;
using Neo.Platform.Linux.Audio;

namespace Neo.Platform.Linux.Tests.Audio;

/// <summary>A fact that needs a sound server (and pactl).</summary>
public sealed class PulseFactAttribute : FactAttribute
{
    public PulseFactAttribute()
    {
        if (!Pulse.Available && Environment.GetEnvironmentVariable("NEO_REQUIRE_PULSE") != "1")
            Skip = $"no sound server: {Pulse.Why}";
    }
}

/// <summary>A fact that needs a sound server and libneo_apm.so.</summary>
public sealed class ApmFactAttribute : FactAttribute
{
    public ApmFactAttribute()
    {
        if (Environment.GetEnvironmentVariable("NEO_REQUIRE_PULSE") == "1") return;
        if (!WebRtcApm.Available) Skip = $"no libneo_apm.so: {WebRtcApm.Why}";
    }
}

public static class Pulse
{
    private static readonly Lazy<string?> Problem = new(() =>
    {
        if (!OperatingSystem.IsLinux()) return "not Linux";
        try
        {
            using var c = PulseConnection.Connect();
        }
        catch (Exception e)
        {
            return e.Message;
        }
        try
        {
            Pactl("info");
        }
        catch (Exception e)
        {
            return $"pactl: {e.Message}";
        }
        return null;
    });

    public static bool Available => Problem.Value is null;
    public static string Why => Problem.Value ?? "available";

    public static string Pactl(params string[] args)
    {
        var psi = new ProcessStartInfo("pactl") { RedirectStandardOutput = true, RedirectStandardError = true };
        foreach (var a in args) psi.ArgumentList.Add(a);
        using var p = Process.Start(psi) ?? throw new InvalidOperationException("cannot start pactl");
        var stdout = p.StandardOutput.ReadToEnd();
        var stderr = p.StandardError.ReadToEnd();
        p.WaitForExit();
        if (p.ExitCode != 0) throw new InvalidOperationException($"pactl {string.Join(' ', args)}: {stderr.Trim()}");
        return stdout.Trim();
    }

    /// <summary>A unique name for a throwaway device.</summary>
    public static string Name(string what) => $"neo_test_{what}_{Environment.ProcessId}_{Random.Shared.Next(100_000)}";

    public static void Until(Func<bool> condition, int ms = 5000, string what = "condition")
    {
        var sw = Stopwatch.StartNew();
        while (!condition())
        {
            if (sw.ElapsedMilliseconds > ms) throw new TimeoutException($"timed out waiting for {what}");
            Thread.Sleep(20);
        }
    }
}

/// <summary>A null sink (and its monitor source) for the length of a test; unloaded on Dispose.</summary>
public sealed class NullSink : IDisposable
{
    private readonly List<string> _modules = [];

    public string Name { get; }
    public string Monitor => Name + ".monitor";

    public NullSink(string what = "sink", int channels = 2, string? description = null)
    {
        Name = Pulse.Name(what);
        var desc = (description ?? $"Neo test {what}").Replace(' ', '_');
        _modules.Add(Pulse.Pactl("load-module", "module-null-sink", $"sink_name={Name}", $"channels={channels}", "rate=48000",
            $"sink_properties=device.description={desc}"));
        Pulse.Until(() => Pulse.Pactl("list", "short", "sinks").Contains(Name), what: $"sink {Name}");
    }

    /// <summary>A regular (non-monitor) source fed by this sink's monitor: a stand-in microphone.</summary>
    public string AddRemapSource()
    {
        var name = Name + "_mic";
        _modules.Add(Pulse.Pactl("load-module", "module-remap-source", $"master={Monitor}", $"source_name={name}", "channels=1",
            "source_properties=device.description=Neo_test_microphone"));
        Pulse.Until(() => Pulse.Pactl("list", "short", "sources").Split('\n').Any(l => l.Split('\t').ElementAtOrDefault(1) == name),
            what: $"source {name}");
        return name;
    }

    public void Dispose()
    {
        for (var i = _modules.Count - 1; i >= 0; i--)
        {
            try
            {
                Pulse.Pactl("unload-module", _modules[i]);
            }
            catch (InvalidOperationException)
            {
                // Already gone (a test unloaded it).
            }
        }
        _modules.Clear();
    }

    /// <summary>Unload now (device-loss tests).</summary>
    public void Unload() => Dispose();
}

/// <summary>Renders a signal (all channels alike) and records the capture, mono.</summary>
public sealed class Recorder(Func<long, float> signal, int maxSeconds = 20) : IAudioCallbacks
{
    private readonly float[] _captured = new float[48_000 * maxSeconds];
    private long _rendered;
    private int _count;

    public int MaxCaptureBlock;
    public int MaxRenderBlock;
    public long RenderedFrames => Interlocked.Read(ref _rendered);
    public int CapturedFrames => Volatile.Read(ref _count);

    public float[] Captured() => _captured.AsSpan(0, CapturedFrames).ToArray();

    public void Capture(ReadOnlySpan<float> interleaved, int frames, int channels)
    {
        MaxCaptureBlock = Math.Max(MaxCaptureBlock, frames);
        var n = Math.Min(frames, _captured.Length - _count);
        for (var i = 0; i < n; i++) _captured[_count + i] = interleaved[i * channels];
        Volatile.Write(ref _count, _count + n);
    }

    public void Render(Span<float> interleaved, int frames, int channels)
    {
        MaxRenderBlock = Math.Max(MaxRenderBlock, frames);
        for (var i = 0; i < frames; i++)
        {
            var v = signal(_rendered + i);
            for (var c = 0; c < channels; c++) interleaved[i * channels + c] = v;
        }
        Interlocked.Add(ref _rendered, frames);
    }
}

public static class Signal
{
    public static double Rms(ReadOnlySpan<float> x)
    {
        if (x.Length == 0) return 0;
        double s = 0;
        foreach (var v in x) s += v * (double)v;
        return Math.Sqrt(s / x.Length);
    }

    /// <summary>The power of one frequency (Goertzel), normalised so a full-scale sine is about 0.5.</summary>
    public static double Tone(ReadOnlySpan<float> x, double hz, double rate = 48_000)
    {
        var w = 2 * Math.PI * hz / rate;
        var k = 2 * Math.Cos(w);
        double s1 = 0, s2 = 0;
        foreach (var v in x)
        {
            var s0 = v + k * s1 - s2;
            s2 = s1;
            s1 = s0;
        }
        var power = s1 * s1 + s2 * s2 - k * s1 * s2;
        return 2 * power / ((double)x.Length * x.Length);
    }

    /// <summary>A deterministic pink-ish noise with a speech-like on/off envelope (sample index -> value).</summary>
    public static Func<long, float> SpeechLikeNoise(float rms = 0.1f, int seed = 7)
    {
        var rng = new Random(seed);
        var table = new float[48_000 * 4];
        double lp = 0;
        for (var i = 0; i < table.Length; i++)
        {
            var white = rng.NextDouble() * 2 - 1;
            lp = 0.7 * lp + 0.3 * white;
            // 400 ms of "talk", 150 ms of pause, with 10 ms ramps.
            var t = i % 26_400;
            var env = t < 19_200 ? Math.Min(1, Math.Min(t, 19_200 - t) / 480.0) : 0;
            table[i] = (float)(lp * env);
        }
        var scale = rms / Rms(table);
        for (var i = 0; i < table.Length; i++) table[i] *= (float)scale;
        return n => table[n % table.Length];
    }
}
