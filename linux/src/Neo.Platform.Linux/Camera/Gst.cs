// The GStreamer calls the camera uses (GstCameras.cs), by P/Invoke on the
// system's libgstreamer-1.0 / libgstapp-1.0 / libgstvideo-1.0 (the GNOME
// Flatpak runtime has them, as does every desktop distribution). Only plain
// functions: no variadic ones (g_object_set), no GObject subclassing, and
// the two structs read here (GstMapInfo, GstVideoMeta) have had the same
// layout since 1.0 on 64-bit Linux.

using System.Runtime.InteropServices;
using System.Runtime.Versioning;

namespace Neo.Platform.Linux.Camera;

[SupportedOSPlatform("linux")]
internal static unsafe partial class Gst
{
    public const string Lib = "libgstreamer-1.0.so.0";
    public const string AppLib = "libgstapp-1.0.so.0";
    public const string VideoLib = "libgstvideo-1.0.so.0";
    public const string GLibLib = "libglib-2.0.so.0";
    public const string GObjectLib = "libgobject-2.0.so.0";

    public const int StateNull = 1;
    public const int StatePlaying = 4;
    public const int StateChangeFailure = 0;
    public const int MessageEos = 1;
    public const int MessageError = 2;
    public const int MapRead = 1;
    public const ulong Second = 1_000_000_000;

    /// <summary>GstMapInfo (memory, flags, data, size, maxsize, user_data[4], reserved[4]): 104 bytes on 64-bit.</summary>
    [StructLayout(LayoutKind.Sequential)]
    public struct MapInfo
    {
        public nint Memory;
        public int Flags;
        public nint Data;
        public nuint Size;
        public nuint MaxSize;
        public fixed long UserData[4];
        public fixed long Reserved[4];
    }

    /// <summary>The planes of a GstVideoMeta (offset[4] at 48, stride[4] at 80, after GstMeta, buffer, flags, format, id, width, height, n_planes).</summary>
    public static (int Planes, nuint[] Offset, int[] Stride) VideoMeta(nint meta)
    {
        var b = (byte*)meta;
        var n = *(uint*)(b + 44);
        var off = new nuint[4];
        var stride = new int[4];
        for (var i = 0; i < 4; i++)
        {
            off[i] = *(nuint*)(b + 48 + i * 8);
            stride[i] = *(int*)(b + 80 + i * 4);
        }
        return ((int)n, off, stride);
    }

    private static readonly Lock s_lock = new();
    private static bool? s_ready;
    private static string? s_why;

    /// <summary>gst_init once; false (with why) when GStreamer is not installed or will not start.</summary>
    public static bool Ready(out string why)
    {
        lock (s_lock)
        {
            if (s_ready is null)
            {
                try
                {
                    nint err = 0;
                    s_ready = gst_init_check(0, 0, &err) != 0;
                    s_why = s_ready == true ? "" : TakeError(err) ?? "gst_init failed";
                    if (s_ready == true && !HasElement("appsink"))
                    {
                        s_ready = false;
                        s_why = "GStreamer's appsink (gst-plugins-base) is missing";
                    }
                }
                catch (Exception e) when (e is DllNotFoundException or EntryPointNotFoundException or BadImageFormatException)
                {
                    s_ready = false;
                    s_why = $"GStreamer is not installed ({e.Message})";
                }
            }
            why = s_why ?? "";
            return s_ready == true;
        }
    }

    /// <summary>Whether an element factory exists (pipewiresrc, v4l2src, jpegdec).</summary>
    public static bool HasElement(string name)
    {
        var f = gst_element_factory_find(name);
        if (f == 0) return false;
        gst_object_unref(f);
        return true;
    }

    /// <summary>The message of a GError* (freed).</summary>
    public static string? TakeError(nint err)
    {
        if (err == 0) return null;
        var msg = Marshal.PtrToStringUTF8(*(nint*)((byte*)err + 8)) ?? "unknown error";
        g_error_free(err);
        return msg;
    }

    public static string? TakeString(nint p)
    {
        if (p == 0) return null;
        var s = Marshal.PtrToStringUTF8(p);
        g_free(p);
        return s;
    }

    /// <summary>The GType name of a GObject instance ("GstPipeWireDevice").</summary>
    public static string TypeName(nint instance)
    {
        var klass = *(nint*)instance;
        var gtype = *(nuint*)klass;
        return Marshal.PtrToStringUTF8(g_type_name(gtype)) ?? "";
    }

    /// <summary>Whether a GObject has a property (pipewiresrc's target-object, the device provider's fd).</summary>
    public static bool HasProperty(nint obj, string name) => g_object_class_find_property(*(nint*)obj, name) != 0;

    /// <summary>Every string field of a GstStructure (a device's properties).</summary>
    public static Dictionary<string, string> StringFields(nint structure)
    {
        var output = new Dictionary<string, string>(StringComparer.Ordinal);
        if (structure == 0) return output;
        var n = gst_structure_n_fields(structure);
        for (var i = 0; i < n; i++)
        {
            var name = Marshal.PtrToStringUTF8(gst_structure_nth_field_name(structure, (uint)i));
            if (name is null) continue;
            var v = gst_structure_get_string(structure, name);
            if (v != 0) output[name] = Marshal.PtrToStringUTF8(v) ?? "";
            else if (gst_structure_get_int(structure, name, out var iv) != 0) output[name] = iv.ToString(System.Globalization.CultureInfo.InvariantCulture);
            else if (gst_structure_get_uint(structure, name, out var uv) != 0) output[name] = uv.ToString(System.Globalization.CultureInfo.InvariantCulture);
            else if (gst_structure_get_uint64(structure, name, out var lv) != 0) output[name] = lv.ToString(System.Globalization.CultureInfo.InvariantCulture);
        }
        return output;
    }

    /// <summary>The first error (or end of stream) waiting on a pipeline's bus, as text; null when none.</summary>
    public static string? PopError(nint bus)
    {
        var m = gst_bus_pop_filtered(bus, MessageError);
        if (m != 0)
        {
            nint err = 0, debug = 0;
            gst_message_parse_error(m, &err, &debug);
            var text = TakeError(err) ?? "error";
            var dbg = TakeString(debug);
            gst_mini_object_unref(m);
            return dbg is { Length: > 0 } ? $"{text} [{dbg}]" : text;
        }
        m = gst_bus_pop_filtered(bus, MessageEos);
        if (m != 0)
        {
            gst_mini_object_unref(m);
            return "end of stream (the camera went away)";
        }
        return null;
    }

    [LibraryImport(Lib)] public static partial int gst_init_check(nint argc, nint argv, nint* error);
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial nint gst_element_factory_find(string name);
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial nint gst_parse_launch(string description, nint* error);
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial nint gst_bin_get_by_name(nint bin, string name);
    [LibraryImport(Lib)] public static partial int gst_element_set_state(nint element, int state);
    [LibraryImport(Lib)] public static partial int gst_element_get_state(nint element, int* state, int* pending, ulong timeout);
    [LibraryImport(Lib)] public static partial nint gst_element_get_bus(nint element);
    [LibraryImport(Lib)] public static partial nint gst_bus_pop_filtered(nint bus, int types);
    [LibraryImport(Lib)] public static partial void gst_message_parse_error(nint message, nint* error, nint* debug);
    [LibraryImport(Lib)] public static partial void gst_mini_object_unref(nint obj);
    [LibraryImport(Lib)] public static partial void gst_object_unref(nint obj);
    [LibraryImport(Lib)] public static partial nint gst_sample_get_buffer(nint sample);
    [LibraryImport(Lib)] public static partial nint gst_sample_get_caps(nint sample);
    [LibraryImport(Lib)] public static partial int gst_buffer_map(nint buffer, MapInfo* info, int flags);
    [LibraryImport(Lib)] public static partial void gst_buffer_unmap(nint buffer, MapInfo* info);
    [LibraryImport(Lib)] public static partial nint gst_caps_get_structure(nint caps, uint index);
    [LibraryImport(Lib)] public static partial int gst_structure_n_fields(nint structure);
    [LibraryImport(Lib)] public static partial nint gst_structure_nth_field_name(nint structure, uint index);
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial nint gst_structure_get_string(nint structure, string field);
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial int gst_structure_get_int(nint structure, string field, out int value);
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial int gst_structure_get_uint(nint structure, string field, out uint value);
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial int gst_structure_get_uint64(nint structure, string field, out ulong value);
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial int gst_structure_get_fraction(nint structure, string field, out int num, out int den);
    [LibraryImport(Lib)] public static partial void gst_structure_free(nint structure);
    [LibraryImport(Lib)] public static partial nint gst_device_monitor_new();
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial uint gst_device_monitor_add_filter(nint monitor, string classes, nint caps);
    [LibraryImport(Lib)] public static partial nint gst_device_monitor_get_devices(nint monitor);
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial nint gst_device_provider_factory_get_by_name(string name);
    [LibraryImport(Lib)] public static partial nint gst_device_provider_get_devices(nint provider);
    [LibraryImport(Lib)] public static partial nint gst_device_get_display_name(nint device);
    [LibraryImport(Lib)] public static partial nint gst_device_get_properties(nint device);
    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)] public static partial void gst_util_set_object_arg(nint obj, string name, string value);
    [LibraryImport(AppLib)] public static partial nint gst_app_sink_try_pull_sample(nint sink, ulong timeout);
    [LibraryImport(VideoLib)] public static partial nint gst_buffer_get_video_meta(nint buffer);
    [LibraryImport(GLibLib)] public static partial void g_free(nint p);
    [LibraryImport(GLibLib)] public static partial void g_error_free(nint error);
    [LibraryImport(GLibLib)] public static partial void g_list_free(nint list);
    [LibraryImport(GObjectLib)] public static partial nint g_type_name(nuint type);
    [LibraryImport(GObjectLib, StringMarshalling = StringMarshalling.Utf8)] public static partial nint g_object_class_find_property(nint klass, string name);

    /// <summary>The items of a GList of GstDevice (transfer full): each is handed to use, then unreffed; the list is freed.</summary>
    public static void EachDevice(nint list, Action<nint> use)
    {
        for (var l = list; l != 0; l = *(nint*)((byte*)l + 8))
        {
            var dev = *(nint*)l;
            if (dev == 0) continue;
            try
            {
                use(dev);
            }
            finally
            {
                gst_object_unref(dev);
            }
        }
        if (list != 0) g_list_free(list);
    }
}
