// The few GLib / GObject / GIO calls the desktop services share (libsecret
// and GdkPixbuf hand out GErrors, GHashTables and GObjects), by P/Invoke on
// the system libraries: nothing here depends on Gir.Core, so the platform
// library stays free of any UI toolkit.
//
// Library names are the SONAMEs every distribution ships (and the GNOME
// Flatpak runtime has); a missing one surfaces as DllNotFoundException at the
// first call, which each service turns into "unavailable".

using System.Runtime.InteropServices;
using System.Runtime.Versioning;

namespace Neo.Platform.Linux.Desktop.Native;

[SupportedOSPlatform("linux")]
internal static partial class GLib
{
    public const string Lib = "libglib-2.0.so.0";
    public const string GObjectLib = "libgobject-2.0.so.0";
    public const string GioLib = "libgio-2.0.so.0";

    /// <summary>GError: domain (a GQuark), code, message (UTF-8).</summary>
    [StructLayout(LayoutKind.Sequential)]
    public struct GError
    {
        public uint Domain;
        public int Code;
        public nint Message;
    }

    /// <summary>The message of a GError* and free it (null when there was none).</summary>
    public static unsafe string? TakeError(nint error)
    {
        if (error == 0) return null;
        var e = (GError*)error;
        var text = Marshal.PtrToStringUTF8(e->Message) ?? "unknown error";
        var domain = Marshal.PtrToStringUTF8(g_quark_to_string(e->Domain)) ?? "?";
        var code = e->Code;
        g_error_free(error);
        return $"{text} ({domain} {code})";
    }

    /// <summary>A UTF-8 string GLib allocated, freed with g_free.</summary>
    public static string? TakeString(nint p)
    {
        if (p == 0) return null;
        try
        {
            return Marshal.PtrToStringUTF8(p);
        }
        finally
        {
            g_free(p);
        }
    }

    [LibraryImport(Lib)]
    public static partial void g_free(nint p);

    [LibraryImport(Lib)]
    public static partial void g_error_free(nint error);

    [LibraryImport(Lib)]
    public static partial nint g_quark_to_string(uint quark);

    [LibraryImport(Lib)]
    public static partial nint g_hash_table_new_full(nint hash, nint equal, nint keyDestroy, nint valueDestroy);

    [LibraryImport(Lib)]
    [return: MarshalAs(UnmanagedType.I4)]
    public static partial int g_hash_table_insert(nint table, nint key, nint value);

    [LibraryImport(Lib)]
    public static partial void g_hash_table_unref(nint table);

    [LibraryImport(Lib)]
    public static partial nint g_bytes_new(nint data, nuint size);

    [LibraryImport(Lib)]
    public static partial void g_bytes_unref(nint bytes);

    [LibraryImport(GObjectLib)]
    public static partial void g_object_unref(nint obj);

    [LibraryImport(GObjectLib, StringMarshalling = StringMarshalling.Utf8)]
    public static partial ulong g_signal_connect_data(nint instance, string signal, nint handler, nint data, nint destroy, int flags);

    [LibraryImport(GioLib)]
    public static partial nint g_cancellable_new();

    [LibraryImport(GioLib)]
    public static partial void g_cancellable_cancel(nint cancellable);

    private static nint s_strHash, s_strEqual;

    /// <summary>g_str_hash and g_str_equal, for string-keyed hash tables.</summary>
    public static (nint Hash, nint Equal) StringFunctions()
    {
        if (s_strHash == 0)
        {
            var lib = NativeLibrary.Load(Lib);
            s_strEqual = NativeLibrary.GetExport(lib, "g_str_equal");
            s_strHash = NativeLibrary.GetExport(lib, "g_str_hash");
        }
        return (s_strHash, s_strEqual);
    }

    /// <summary>True when the shared library can be loaded (without calling into it).</summary>
    public static bool CanLoad(string library)
    {
        if (!NativeLibrary.TryLoad(library, out var h)) return false;
        NativeLibrary.Free(h);
        return true;
    }
}

/// <summary>
/// A GHashTable of UTF-8 strings to UTF-8 strings that owns its copies (what
/// libsecret's *v functions take as attributes).
/// </summary>
[SupportedOSPlatform("linux")]
internal sealed class Utf8StringTable : IDisposable
{
    private readonly List<nint> _strings = [];

    public Utf8StringTable(IEnumerable<KeyValuePair<string, string>> pairs)
    {
        var (hash, equal) = GLib.StringFunctions();
        Handle = GLib.g_hash_table_new_full(hash, equal, 0, 0);
        foreach (var (k, v) in pairs)
        {
            var key = Marshal.StringToCoTaskMemUTF8(k);
            var value = Marshal.StringToCoTaskMemUTF8(v);
            _strings.Add(key);
            _strings.Add(value);
            GLib.g_hash_table_insert(Handle, key, value);
        }
    }

    public nint Handle { get; private set; }

    public void Dispose()
    {
        if (Handle == 0) return;
        GLib.g_hash_table_unref(Handle);
        Handle = 0;
        foreach (var s in _strings) Marshal.FreeCoTaskMem(s);
        _strings.Clear();
    }
}
