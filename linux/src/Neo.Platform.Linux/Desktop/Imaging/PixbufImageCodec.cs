// Neo.Core's IImageCodec over GdkPixbuf (libgdk_pixbuf-2.0, which GTK uses
// and every GNOME and KDE desktop ships; the GNOME Flatpak runtime has it),
// by P/Invoke, so the platform library does not depend on Gir.Core. The
// Windows counterpart is WicImageCodec, the Mac's ImageIO.
//
//   - Probe: the stored size (the loader's size-prepared signal), the EXIF
//     orientation (the "orientation" option the JPEG and TIFF loaders set)
//     and the loader's format name; the pixels are decoded at a tiny size;
//   - Decode: the first frame, scaled down while loading (never up) so the
//     longer side is at most maxPixelSize (gdk_pixbuf_loader_set_size, as
//     gdk_pixbuf_new_from_stream_at_scale does: JPEG decodes at a reduced DCT
//     size), then the embedded orientation applied, as RGBA with straight
//     alpha (GdkPixbuf's own layout), rows top to bottom;
//   - Encode: PNG (keeps transparency), or JPEG at a quality (alpha dropped,
//     as WIC's Ignore); null for WebP and anything else.
//
// Thread-safe: every call makes its own loader or pixbuf. Errors are
// Windows': null from every method. Create() is the factory to hand
// PlatformServices.ImageCodec: it throws when libgdk_pixbuf is missing, so
// AppServices logs it and avatars show initials.

using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Neo.Core;
using Neo.Platform.Linux.Desktop.Native;

namespace Neo.Platform.Linux.Desktop;

[SupportedOSPlatform("linux")]
public sealed partial class PixbufImageCodec : IImageCodec
{
    public const string Lib = "libgdk_pixbuf-2.0.so.0";

    /// <summary>The longer side Probe decodes at (it only needs the header and the options).</summary>
    private const int ProbeSize = 16;

    /// <summary>The codec, or DesktopServiceUnavailableException when GdkPixbuf cannot be loaded.</summary>
    public static PixbufImageCodec Create()
    {
        if (!GLib.CanLoad(Lib)) throw new DesktopServiceUnavailableException($"{Lib} is not installed: avatars cannot be decoded");
        return new PixbufImageCodec();
    }

    public ImageInfo? Probe(ReadOnlySpan<byte> data)
    {
        try
        {
            using var load = Load(data, ProbeSize);
            if (load is null) return null;
            return new ImageInfo(load.StoredWidth, load.StoredHeight, load.Orientation, load.Format);
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            return null;
        }
    }

    public RgbaImage? Decode(ReadOnlySpan<byte> data, int maxPixelSize)
    {
        try
        {
            using var load = Load(data, maxPixelSize);
            if (load is null) return null;
            var oriented = gdk_pixbuf_apply_embedded_orientation(load.Pixbuf);
            if (oriented == 0) return null;
            try
            {
                return ToRgba(oriented);
            }
            finally
            {
                GLib.g_object_unref(oriented);
            }
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            return null;
        }
    }

    public unsafe byte[]? Encode(RgbaImage image, string mime, double? quality)
    {
        string type;
        bool alpha;
        switch (mime)
        {
            case "image/png": type = "png"; alpha = true; break;
            case "image/jpeg": type = "jpeg"; alpha = false; break;
            default: return null;
        }
        if (image.Width < 1 || image.Height < 1 || image.Pixels.Length < image.Width * image.Height * 4) return null;
        try
        {
            var channels = alpha ? 4 : 3;
            var stride = image.Width * channels;
            byte[] px;
            if (alpha)
            {
                px = image.Pixels;
            }
            else
            {
                px = new byte[stride * image.Height];
                var src = image.Pixels;
                for (int i = 0, j = 0; j < px.Length; i += 4, j += 3)
                {
                    px[j] = src[i];
                    px[j + 1] = src[i + 1];
                    px[j + 2] = src[i + 2];
                }
            }
            nint bytes;
            fixed (byte* p = px) bytes = GLib.g_bytes_new((nint)p, (nuint)(stride * image.Height));
            nint pixbuf;
            try
            {
                pixbuf = gdk_pixbuf_new_from_bytes(bytes, 0 /* GDK_COLORSPACE_RGB */, alpha ? 1 : 0, 8, image.Width, image.Height, stride);
            }
            finally
            {
                GLib.g_bytes_unref(bytes); // the pixbuf keeps its own reference
            }
            if (pixbuf == 0) return null;
            try
            {
                string[] keys = alpha ? [] : ["quality"];
                string[] values = alpha
                    ? []
                    : [((int)Math.Round(Math.Clamp(quality ?? 0.9, 0.0, 1.0) * 100)).ToString(System.Globalization.CultureInfo.InvariantCulture)];
                var k = Utf8Array(keys);
                var v = Utf8Array(values);
                nint buffer = 0, error = 0;
                nuint size = 0;
                try
                {
                    var ok = gdk_pixbuf_save_to_bufferv(pixbuf, &buffer, &size, type, k, v, &error);
                    if (GLib.TakeError(error) is not null || ok == 0 || buffer == 0) return null;
                    var result = new byte[(int)size];
                    Marshal.Copy(buffer, result, 0, result.Length);
                    return result;
                }
                finally
                {
                    if (buffer != 0) GLib.g_free(buffer);
                    FreeUtf8Array(k, keys.Length);
                    FreeUtf8Array(v, values.Length);
                }
            }
            finally
            {
                GLib.g_object_unref(pixbuf);
            }
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            return null;
        }
    }

    /// <summary>The loader's work: the pixbuf at the size asked for, the stored size, the orientation and format.</summary>
    private sealed class Loaded : IDisposable
    {
        public nint Loader;
        public nint Pixbuf; // owned by the loader
        public int StoredWidth, StoredHeight, Orientation = 1;
        public string Format = "image";

        public void Dispose()
        {
            if (Loader != 0) GLib.g_object_unref(Loader);
            Loader = 0;
            Pixbuf = 0;
        }
    }

    /// <summary>size-prepared's state: the size the image has, and the size to load it at.</summary>
    private sealed class SizeRequest(int max)
    {
        public int Max = max;
        public int Width, Height;
    }

    private static unsafe Loaded? Load(ReadOnlySpan<byte> data, int maxPixelSize)
    {
        if (data.IsEmpty) return null;
        var loaded = new Loaded { Loader = gdk_pixbuf_loader_new() };
        if (loaded.Loader == 0) return null;
        var request = new SizeRequest(maxPixelSize);
        var handle = GCHandle.Alloc(request);
        try
        {
            GLib.g_signal_connect_data(loaded.Loader, "size-prepared", (nint)(delegate* unmanaged<nint, int, int, nint, void>)&SizePrepared,
                GCHandle.ToIntPtr(handle), 0, 0);
            nint error = 0;
            int ok;
            fixed (byte* p = data) ok = gdk_pixbuf_loader_write(loaded.Loader, p, (nuint)data.Length, &error);
            var writeError = GLib.TakeError(error);
            error = 0;
            // Close even after a failed write: the loader warns when it is finalized unclosed.
            var closed = gdk_pixbuf_loader_close(loaded.Loader, &error);
            var closeError = GLib.TakeError(error);
            if (ok == 0 || writeError is not null || closed == 0 || closeError is not null)
            {
                loaded.Dispose();
                return null;
            }
            loaded.Pixbuf = gdk_pixbuf_loader_get_pixbuf(loaded.Loader);
            if (loaded.Pixbuf == 0)
            {
                loaded.Dispose();
                return null;
            }
            loaded.StoredWidth = request.Width > 0 ? request.Width : gdk_pixbuf_get_width(loaded.Pixbuf);
            loaded.StoredHeight = request.Height > 0 ? request.Height : gdk_pixbuf_get_height(loaded.Pixbuf);
            if (Marshal.PtrToStringUTF8(gdk_pixbuf_get_option(loaded.Pixbuf, "orientation")) is { } o
                && int.TryParse(o, out var orientation) && orientation is >= 1 and <= 8)
                loaded.Orientation = orientation;
            var format = gdk_pixbuf_loader_get_format(loaded.Loader);
            if (format != 0) loaded.Format = FormatName(GLib.TakeString(gdk_pixbuf_format_get_name(format)));
            return loaded;
        }
        finally
        {
            handle.Free();
        }
    }

    [UnmanagedCallersOnly]
    private static void SizePrepared(nint loader, int width, int height, nint data)
    {
        try
        {
            if (GCHandle.FromIntPtr(data).Target is not SizeRequest r) return;
            r.Width = width;
            r.Height = height;
            if (r.Max <= 0 || width < 1 || height < 1) return;
            var scale = r.Max / (double)Math.Max(width, height);
            if (scale >= 1) return;
            gdk_pixbuf_loader_set_size(loader, Math.Max(1, (int)Math.Round(width * scale)), Math.Max(1, (int)Math.Round(height * scale)));
        }
        catch
        {
            // Never let an exception unwind into GObject.
        }
    }

    /// <summary>A pixbuf's pixels as straight RGBA, tightly packed (GdkPixbuf's rows are padded; the last one is not).</summary>
    private static unsafe RgbaImage? ToRgba(nint pixbuf)
    {
        int w = gdk_pixbuf_get_width(pixbuf), h = gdk_pixbuf_get_height(pixbuf);
        int stride = gdk_pixbuf_get_rowstride(pixbuf), channels = gdk_pixbuf_get_n_channels(pixbuf);
        if (w < 1 || h < 1 || gdk_pixbuf_get_bits_per_sample(pixbuf) != 8 || channels is not (3 or 4)) return null;
        var hasAlpha = gdk_pixbuf_get_has_alpha(pixbuf) != 0 && channels == 4;
        var src = (byte*)gdk_pixbuf_read_pixels(pixbuf);
        if (src == null) return null;
        var dst = new byte[w * h * 4];
        for (var y = 0; y < h; y++)
        {
            var row = src + (long)y * stride;
            var o = y * w * 4;
            for (var x = 0; x < w; x++)
            {
                var s = row + x * channels;
                dst[o] = s[0];
                dst[o + 1] = s[1];
                dst[o + 2] = s[2];
                dst[o + 3] = hasAlpha ? s[3] : (byte)255;
                o += 4;
            }
        }
        return new RgbaImage(w, h, dst);
    }

    /// <summary>The readout's name for a GdkPixbuf format ("PNG", "JPEG", ...).</summary>
    public static string FormatName(string? gdkName) => gdkName?.ToLowerInvariant() switch
    {
        "png" => "PNG",
        "jpeg" => "JPEG",
        "gif" => "GIF",
        "bmp" => "BMP",
        "tiff" => "TIFF",
        "webp" => "WebP",
        "heif" => "HEIC",
        "avif" => "AVIF",
        "ico" => "ICO",
        "svg" => "SVG",
        "jxl" => "JPEG XL",
        null or "" => "image",
        var other => other.ToUpperInvariant(),
    };

    private static nint Utf8Array(string[] items)
    {
        var p = Marshal.AllocHGlobal((items.Length + 1) * IntPtr.Size);
        for (var i = 0; i < items.Length; i++) Marshal.WriteIntPtr(p, i * IntPtr.Size, Marshal.StringToCoTaskMemUTF8(items[i]));
        Marshal.WriteIntPtr(p, items.Length * IntPtr.Size, 0);
        return p;
    }

    private static void FreeUtf8Array(nint p, int count)
    {
        for (var i = 0; i < count; i++) Marshal.FreeCoTaskMem(Marshal.ReadIntPtr(p, i * IntPtr.Size));
        Marshal.FreeHGlobal(p);
    }

    [LibraryImport(Lib)]
    private static partial nint gdk_pixbuf_loader_new();

    [LibraryImport(Lib)]
    private static unsafe partial int gdk_pixbuf_loader_write(nint loader, byte* buf, nuint count, nint* error);

    [LibraryImport(Lib)]
    private static unsafe partial int gdk_pixbuf_loader_close(nint loader, nint* error);

    [LibraryImport(Lib)]
    private static partial void gdk_pixbuf_loader_set_size(nint loader, int width, int height);

    [LibraryImport(Lib)]
    private static partial nint gdk_pixbuf_loader_get_pixbuf(nint loader);

    [LibraryImport(Lib)]
    private static partial nint gdk_pixbuf_loader_get_format(nint loader);

    [LibraryImport(Lib)]
    private static partial nint gdk_pixbuf_format_get_name(nint format);

    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)]
    private static partial nint gdk_pixbuf_get_option(nint pixbuf, string key);

    [LibraryImport(Lib)]
    private static partial nint gdk_pixbuf_apply_embedded_orientation(nint pixbuf);

    [LibraryImport(Lib)]
    private static partial int gdk_pixbuf_get_width(nint pixbuf);

    [LibraryImport(Lib)]
    private static partial int gdk_pixbuf_get_height(nint pixbuf);

    [LibraryImport(Lib)]
    private static partial int gdk_pixbuf_get_rowstride(nint pixbuf);

    [LibraryImport(Lib)]
    private static partial int gdk_pixbuf_get_n_channels(nint pixbuf);

    [LibraryImport(Lib)]
    private static partial int gdk_pixbuf_get_bits_per_sample(nint pixbuf);

    [LibraryImport(Lib)]
    private static partial int gdk_pixbuf_get_has_alpha(nint pixbuf);

    /// <summary>Read-only pixels (no copy, unlike gdk_pixbuf_get_pixels on a pixbuf made from bytes).</summary>
    [LibraryImport(Lib)]
    private static partial nint gdk_pixbuf_read_pixels(nint pixbuf);

    [LibraryImport(Lib)]
    private static partial nint gdk_pixbuf_new_from_bytes(nint data, int colorspace, int hasAlpha, int bitsPerSample, int width, int height,
        int rowstride);

    [LibraryImport(Lib, StringMarshalling = StringMarshalling.Utf8)]
    private static unsafe partial int gdk_pixbuf_save_to_bufferv(nint pixbuf, nint* buffer, nuint* size, string type, nint keys,
        nint values, nint* error);
}
