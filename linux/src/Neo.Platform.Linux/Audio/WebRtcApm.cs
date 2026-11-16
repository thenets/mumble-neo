// The C# side of libneo_apm.so (linux/native/neo_apm.cc): WebRTC's audio
// processing module (echo cancellation AEC3, noise suppression, gain
// control) on mono float32 10 ms blocks. The PulseAudio backend feeds it the
// mix it plays as the far end and runs the microphone through it.
//
// The library is optional. It is looked for in, in order:
//   - NEO_APM_LIB (a file path);
//   - next to the executable, and its runtimes/<rid>/native/;
//   - the nearest linux/native/out/<rid>/ above the executable (what
//     linux/native/build.sh builds; development and tests);
//   - the loader's own search for libneo_apm.so (LD_LIBRARY_PATH, the
//     system's library path, /app/lib inside a Flatpak).
// When none loads, Available is false and Why says why: the backend then
// reports processing as unavailable, as Windows does with no APO or DSP.

using System.Runtime.InteropServices;
using Neo.Native;

namespace Neo.Platform.Linux.Audio;

public sealed unsafe class WebRtcApm : IDisposable
{
    public const string FileName = "libneo_apm.so";
    private const int Abi = 1;

    private static readonly Lazy<Exports?> Lib = new(Load);
    private static string _why = "not loaded";
    private static string? _path;

    private nint _handle;

    /// <summary>Whether libneo_apm.so loaded (and has the expected ABI).</summary>
    public static bool Available => Lib.Value is not null;

    /// <summary>Why it is not available (or "loaded from ..." when it is).</summary>
    public static string Why
    {
        get
        {
            _ = Lib.Value;
            return _why;
        }
    }

    /// <summary>The file it was loaded from.</summary>
    public static string? LoadedFrom
    {
        get
        {
            _ = Lib.Value;
            return _path;
        }
    }

    public int Rate { get; }
    public int Frames { get; }
    public bool EchoCancellation { get; }
    public bool NoiseSuppression { get; }
    public bool Agc { get; }

    /// <summary>Throws InvalidOperationException when the library is missing or refuses the configuration.</summary>
    public WebRtcApm(int rate, bool echoCancellation, bool noiseSuppression, bool agc)
    {
        var lib = Lib.Value ?? throw new InvalidOperationException($"{FileName}: {_why}");
        _handle = lib.Create(rate, echoCancellation ? 1 : 0, noiseSuppression ? 1 : 0, agc ? 1 : 0);
        if (_handle == 0) throw new InvalidOperationException($"{FileName} refused rate {rate}");
        Rate = rate;
        Frames = lib.FramesOf(_handle);
        EchoCancellation = echoCancellation;
        NoiseSuppression = noiseSuppression;
        Agc = agc;
    }

    /// <summary>"AEC on, NS on, AGC off" (for AudioEngineReport.Processing).</summary>
    public string Describe() =>
        $"AEC {(EchoCancellation ? "on" : "off")}, NS {(NoiseSuppression ? "on" : "off")}, AGC {(Agc ? "on" : "off")}";

    /// <summary>One 10 ms block (Frames samples) of the far end. Real-time safe.</summary>
    public int ProcessReverse(ReadOnlySpan<float> block)
    {
        if (_handle == 0 || block.Length != Frames) return -1000;
        fixed (float* p = block) return Lib.Value!.Reverse(_handle, p, block.Length);
    }

    /// <summary>One 10 ms block (Frames samples) of the near end, in place. Real-time safe.</summary>
    public int ProcessCapture(Span<float> block, int delayMs)
    {
        if (_handle == 0 || block.Length != Frames) return -1000;
        fixed (float* p = block) return Lib.Value!.Capture(_handle, p, block.Length, delayMs);
    }

    public readonly record struct Statistics(double? EchoReturnLoss, double? EchoReturnLossEnhancement, int? DelayMs);

    public Statistics Stats()
    {
        if (_handle == 0) return default;
        double erl = 0, erle = 0;
        var delay = 0;
        var m = Lib.Value!.Stats(_handle, &erl, &erle, &delay);
        return new Statistics((m & 1) != 0 ? erl : null, (m & 2) != 0 ? erle : null, (m & 4) != 0 ? delay : null);
    }

    public void Dispose()
    {
        var h = Interlocked.Exchange(ref _handle, 0);
        if (h != 0) Lib.Value!.Destroy(h);
    }

    private sealed class Exports
    {
        public delegate* unmanaged<int, int, int, int, nint> Create;
        public delegate* unmanaged<nint, void> DestroyFn;
        public delegate* unmanaged<nint, int> FramesFn;
        public delegate* unmanaged<nint, float*, int, int> ReverseFn;
        public delegate* unmanaged<nint, float*, int, int, int> CaptureFn;
        public delegate* unmanaged<nint, double*, double*, int*, int> StatsFn;

        public void Destroy(nint h) => DestroyFn(h);
        public int FramesOf(nint h) => FramesFn(h);
        public int Reverse(nint h, float* p, int n) => ReverseFn(h, p, n);
        public int Capture(nint h, float* p, int n, int d) => CaptureFn(h, p, n, d);
        public int Stats(nint h, double* a, double* b, int* c) => StatsFn(h, a, b, c);
    }

    /// <summary>The candidate files, in search order (the last is the bare name for the loader).</summary>
    public static IEnumerable<string> SearchPaths()
    {
        var env = Environment.GetEnvironmentVariable("NEO_APM_LIB");
        if (!string.IsNullOrEmpty(env)) yield return env;
        var baseDir = AppContext.BaseDirectory;
        yield return Path.Combine(baseDir, FileName);
        yield return Path.Combine(baseDir, "runtimes", NativeLibraries.Rid, "native", FileName);
        for (var dir = new DirectoryInfo(baseDir); dir is not null; dir = dir.Parent)
            yield return Path.Combine(dir.FullName, "linux", "native", "out", NativeLibraries.Rid, FileName);
        yield return FileName;
    }

    private static Exports? Load()
    {
        if (!OperatingSystem.IsLinux())
        {
            _why = "not on Linux";
            return null;
        }
        var errors = new List<string>();
        foreach (var path in SearchPaths())
        {
            var bare = path == FileName;
            if (!bare && !File.Exists(path)) continue;
            if (!NativeLibrary.TryLoad(path, out var h))
            {
                if (!bare) errors.Add($"{path} does not load");
                continue;
            }
            try
            {
                var abi = ((delegate* unmanaged<int>)NativeLibrary.GetExport(h, "neo_apm_abi"))();
                if (abi != Abi)
                {
                    errors.Add($"{path} has ABI {abi}, not {Abi}");
                    continue;
                }
                var e = new Exports
                {
                    Create = (delegate* unmanaged<int, int, int, int, nint>)NativeLibrary.GetExport(h, "neo_apm_create"),
                    DestroyFn = (delegate* unmanaged<nint, void>)NativeLibrary.GetExport(h, "neo_apm_destroy"),
                    FramesFn = (delegate* unmanaged<nint, int>)NativeLibrary.GetExport(h, "neo_apm_frames"),
                    ReverseFn = (delegate* unmanaged<nint, float*, int, int>)NativeLibrary.GetExport(h, "neo_apm_process_reverse"),
                    CaptureFn = (delegate* unmanaged<nint, float*, int, int, int>)NativeLibrary.GetExport(h, "neo_apm_process_capture"),
                    StatsFn = (delegate* unmanaged<nint, double*, double*, int*, int>)NativeLibrary.GetExport(h, "neo_apm_stats"),
                };
                _path = path;
                _why = $"loaded from {path}";
                return e;
            }
            catch (EntryPointNotFoundException x)
            {
                errors.Add($"{path}: {x.Message}");
            }
        }
        _why = errors.Count == 0
            ? $"{FileName} not found (linux/native/build.sh builds it; NEO_APM_LIB names it)"
            : string.Join("; ", errors);
        return null;
    }
}
