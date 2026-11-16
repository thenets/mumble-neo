using System.Runtime.InteropServices;

namespace Neo.Native;

/// <summary>
/// Bindings of server/cmd/libneo/libneo.h. Phase 0: the version only; the
/// client, voice and blob functions come with the full binding.
/// </summary>
public static partial class LibNeo
{
    static LibNeo() => NativeLibraries.EnsureResolver();

    /// <summary>
    /// The library's version line, e.g. "v1.2.3 (protocol 2, go1.24 windows/arm64)".
    /// The string is owned by libneo and lives for the whole process.
    /// </summary>
    public static string Version => Marshal.PtrToStringUTF8(neo_version()) ?? "";

    [LibraryImport(NativeLibraries.LibNeo)]
    private static partial nint neo_version();
}
