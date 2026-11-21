using System.Collections.Concurrent;
using System.Reflection;
using System.Runtime.InteropServices;

namespace Neo.Native;

/// <summary>
/// Finds and loads the native libraries this assembly binds: <c>libneo</c>
/// (the Go protocol core), <c>opus</c> and <c>neovpx</c> (libvpx's VP9 behind
/// dotnet/scripts/neo_vpx.c). Searched in order:
/// <list type="number">
/// <item><c>NEO_NATIVE_DIR</c>, when set;</item>
/// <item>next to the executable (a published app) and its
/// <c>runtimes/&lt;rid&gt;/native/</c>;</item>
/// <item>the nearest <c>native/&lt;rid&gt;/</c> or <c>dotnet/native/&lt;rid&gt;/</c>
/// above the executable (development and tests: what
/// dotnet/scripts/native.sh builds).</item>
/// </list>
/// A library, once loaded, is never freed: the Go runtime inside libneo
/// cannot be unloaded.
/// </summary>
public static class NativeLibraries
{
    public const string LibNeo = "libneo";
    public const string Opus = "opus";
    public const string NeoVpx = "neovpx";

    private static readonly ConcurrentDictionary<string, nint> Loaded = new();
    private static int _registered;

    /// <summary>The runtime identifier the native folders are named after.</summary>
    public static string Rid { get; } = ComputeRid();

    /// <summary>Installs the resolver for this assembly (idempotent).</summary>
    public static void EnsureResolver()
    {
        if (Interlocked.Exchange(ref _registered, 1) == 0)
        {
            NativeLibrary.SetDllImportResolver(typeof(NativeLibraries).Assembly, Resolve);
        }
    }

    private static nint Resolve(string name, Assembly assembly, DllImportSearchPath? searchPath)
    {
        return name is LibNeo or Opus or NeoVpx ? Load(name) : 0;
    }

    /// <summary>Loads (once) and returns the handle of one of the libraries.</summary>
    public static nint Load(string name)
    {
        return Loaded.GetOrAdd(name, static n =>
        {
            var file = FileName(n);
            var tried = new List<string>();
            foreach (var dir in SearchDirectories())
            {
                var path = Path.Combine(dir, file);
                tried.Add(path);
                if (File.Exists(path))
                {
                    return NativeLibrary.Load(path);
                }
            }
            throw new DllNotFoundException(
                $"{file} not found (run `make dotnet-native`, or set NEO_NATIVE_DIR); looked in: {string.Join(", ", tried)}");
        });
    }

    /// <summary>The file name of a library on this platform.</summary>
    public static string FileName(string name)
    {
        if (OperatingSystem.IsWindows())
        {
            return name switch
            {
                Opus => "opus.dll",
                NeoVpx => "neovpx.dll",
                _ => "libneo.dll",
            };
        }
        var ext = OperatingSystem.IsMacOS() ? "dylib" : "so";
        return name switch
        {
            Opus => $"libopus.{ext}",
            NeoVpx => $"libneovpx.{ext}",
            _ => $"libneo.{ext}",
        };
    }

    internal static IEnumerable<string> SearchDirectories()
    {
        var env = Environment.GetEnvironmentVariable("NEO_NATIVE_DIR");
        if (!string.IsNullOrEmpty(env))
        {
            yield return env;
        }
        var baseDir = AppContext.BaseDirectory;
        yield return baseDir;
        yield return Path.Combine(baseDir, "runtimes", Rid, "native");
        for (var dir = new DirectoryInfo(baseDir); dir is not null; dir = dir.Parent)
        {
            yield return Path.Combine(dir.FullName, "native", Rid);
            yield return Path.Combine(dir.FullName, "dotnet", "native", Rid);
        }
    }

    private static string ComputeRid()
    {
        var os = OperatingSystem.IsWindows() ? "win" : OperatingSystem.IsMacOS() ? "osx" : "linux";
        var arch = RuntimeInformation.ProcessArchitecture switch
        {
            Architecture.Arm64 => "arm64",
            Architecture.X64 => "x64",
            Architecture.X86 => "x86",
            var other => other.ToString().ToLowerInvariant(),
        };
        return $"{os}-{arch}";
    }
}
