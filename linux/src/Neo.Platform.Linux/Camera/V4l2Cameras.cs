// Cameras straight from V4L2 (/dev/video*), for a host without GStreamer
// (or with NEO_CAMERA_BACKEND=v4l2): VIDIOC_QUERYCAP to find capture devices,
// VIDIOC_ENUM_FMT / S_FMT / S_PARM for a format near the preset (NV12 or
// I420 as is, YUYV converted to I420; a camera that offers only MJPEG needs
// the GStreamer path), four mmap'ed buffers, and a thread that polls and
// dequeues them. Buffers stamped with CLOCK_MONOTONIC (nearly all drivers)
// keep their capture time.
//
// The structs are handled as byte buffers at their kernel offsets (64-bit
// Linux, the same on aarch64 and x86_64), so no marshalling layout can drift:
// v4l2_capability 104 bytes, v4l2_fmtdesc 64, v4l2_format 208,
// v4l2_requestbuffers 20, v4l2_buffer 88, v4l2_streamparm 204.

using System.Buffers.Binary;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Neo.Core;
using Neo.Shell;
using Neo.Video;

namespace Neo.Platform.Linux.Camera;

/// <summary>The V4L2 constants and ioctl numbers (pure; tested on any host).</summary>
public static class V4l2
{
    public const uint BufTypeVideoCapture = 1;
    public const uint MemoryMmap = 1;
    public const uint FieldNone = 1;
    public const uint CapVideoCapture = 0x1;
    public const uint CapStreaming = 0x04000000;
    public const uint CapDeviceCaps = 0x80000000;
    public const uint BufFlagTimestampMonotonic = 0x2000;
    public const uint BufFlagTimestampMask = 0xe000;

    public const int CapabilitySize = 104;
    public const int FmtDescSize = 64;
    public const int FormatSize = 208;
    public const int RequestBuffersSize = 20;
    public const int BufferSize = 88;
    public const int StreamParmSize = 204;

    /// <summary>_IOC(dir, 'V', nr, size): dir 1 write, 2 read, 3 both.</summary>
    public static uint Ioc(uint dir, uint nr, int size) => dir << 30 | (uint)size << 16 | (uint)'V' << 8 | nr;

    public static readonly uint QueryCap = Ioc(2, 0, CapabilitySize);
    public static readonly uint EnumFmt = Ioc(3, 2, FmtDescSize);
    public static readonly uint SFmt = Ioc(3, 5, FormatSize);
    public static readonly uint ReqBufs = Ioc(3, 8, RequestBuffersSize);
    public static readonly uint QueryBuf = Ioc(3, 9, BufferSize);
    public static readonly uint QBuf = Ioc(3, 15, BufferSize);
    public static readonly uint DqBuf = Ioc(3, 17, BufferSize);
    public static readonly uint StreamOn = Ioc(1, 18, sizeof(int));
    public static readonly uint StreamOff = Ioc(1, 19, sizeof(int));
    public static readonly uint SParm = Ioc(3, 22, StreamParmSize);

    /// <summary>What QUERYCAP says: the card's name, and whether it captures video by streaming.</summary>
    public static (string Card, bool Capture) ParseCapability(ReadOnlySpan<byte> cap)
    {
        var card = CameraLogic.CString(cap.Slice(16, 32));
        var caps = BinaryPrimitives.ReadUInt32LittleEndian(cap[84..]);
        var device = BinaryPrimitives.ReadUInt32LittleEndian(cap[88..]);
        var c = (caps & CapDeviceCaps) != 0 ? device : caps;
        return (card, (c & CapVideoCapture) != 0 && (c & CapStreaming) != 0);
    }

    /// <summary>The pix format part of a v4l2_format: width, height, pixelformat, bytesperline, sizeimage.</summary>
    public static (int Width, int Height, uint Format, int Stride, int Size) ParsePixFormat(ReadOnlySpan<byte> fmt) => (
        (int)BinaryPrimitives.ReadUInt32LittleEndian(fmt[8..]),
        (int)BinaryPrimitives.ReadUInt32LittleEndian(fmt[12..]),
        BinaryPrimitives.ReadUInt32LittleEndian(fmt[16..]),
        (int)BinaryPrimitives.ReadUInt32LittleEndian(fmt[24..]),
        (int)BinaryPrimitives.ReadUInt32LittleEndian(fmt[28..]));

    /// <summary>A v4l2_format asking for a capture of this size and pixel format.</summary>
    public static void WritePixFormat(Span<byte> fmt, int width, int height, uint format)
    {
        fmt.Clear();
        BinaryPrimitives.WriteUInt32LittleEndian(fmt, BufTypeVideoCapture);
        BinaryPrimitives.WriteUInt32LittleEndian(fmt[8..], (uint)width);
        BinaryPrimitives.WriteUInt32LittleEndian(fmt[12..], (uint)height);
        BinaryPrimitives.WriteUInt32LittleEndian(fmt[16..], format);
        BinaryPrimitives.WriteUInt32LittleEndian(fmt[20..], FieldNone);
    }

    /// <summary>A dequeued v4l2_buffer: index, bytes used, flags, the timestamp in ns (0 when not CLOCK_MONOTONIC).</summary>
    public static (int Index, int Used, ulong MonoNs) ParseBuffer(ReadOnlySpan<byte> buf)
    {
        var index = (int)BinaryPrimitives.ReadUInt32LittleEndian(buf);
        var used = (int)BinaryPrimitives.ReadUInt32LittleEndian(buf[8..]);
        var flags = BinaryPrimitives.ReadUInt32LittleEndian(buf[12..]);
        var sec = BinaryPrimitives.ReadInt64LittleEndian(buf[24..]);
        var usec = BinaryPrimitives.ReadInt64LittleEndian(buf[32..]);
        var mono = (flags & BufFlagTimestampMask) == BufFlagTimestampMonotonic && sec >= 0 && usec >= 0
            ? (ulong)sec * 1_000_000_000UL + (ulong)usec * 1000UL
            : 0;
        return (index, used, mono);
    }

    /// <summary>A v4l2_buffer for QUERYBUF / QBUF / DQBUF of an mmap capture buffer.</summary>
    public static void WriteBuffer(Span<byte> buf, int index)
    {
        buf.Clear();
        BinaryPrimitives.WriteUInt32LittleEndian(buf, (uint)index);
        BinaryPrimitives.WriteUInt32LittleEndian(buf[4..], BufTypeVideoCapture);
        BinaryPrimitives.WriteUInt32LittleEndian(buf[60..], MemoryMmap);
    }
}

[SupportedOSPlatform("linux")]
internal static unsafe partial class LibC
{
    private const string Lib = "libc.so.6";
    public const int ORdWr = 2;
    public const int ONonBlock = 0x800;
    public const int OCloExec = 0x80000;
    public const int ProtRead = 1;
    public const int ProtWrite = 2;
    public const int MapShared = 1;
    public const short PollIn = 1;
    public const int EIntr = 4;
    public const int EAgain = 11;

    [StructLayout(LayoutKind.Sequential)]
    public struct PollFd
    {
        public int Fd;
        public short Events;
        public short Revents;
    }

    [LibraryImport(Lib, SetLastError = true, StringMarshalling = StringMarshalling.Utf8)]
    public static partial int open(string path, int flags);

    [LibraryImport(Lib, SetLastError = true)]
    public static partial int close(int fd);

    [LibraryImport(Lib, SetLastError = true)]
    public static partial int ioctl(int fd, nuint request, void* arg);

    [LibraryImport(Lib, SetLastError = true)]
    public static partial nint mmap(nint addr, nuint length, int prot, int flags, int fd, long offset);

    [LibraryImport(Lib, SetLastError = true)]
    public static partial int munmap(nint addr, nuint length);

    [LibraryImport(Lib, SetLastError = true)]
    public static partial int poll(PollFd* fds, nuint nfds, int timeout);

    /// <summary>ioctl, retried on EINTR; the errno when it fails (0 on success).</summary>
    public static int Ioctl(int fd, uint request, void* arg)
    {
        while (true)
        {
            if (ioctl(fd, request, arg) >= 0) return 0;
            var errno = Marshal.GetLastPInvokeError();
            if (errno != EIntr) return errno;
        }
    }

    public static string Error(int errno) => errno switch
    {
        16 => "device busy (EBUSY)",
        13 => "permission denied (EACCES)",
        2 => "no such file (ENOENT)",
        19 => "no device (ENODEV)",
        _ => $"errno {errno}",
    };
}

[SupportedOSPlatform("linux")]
public sealed unsafe class V4l2CameraDevices : ICameraDevices
{
    public IReadOnlyList<CameraDeviceInfo> List()
    {
        var found = new List<(string Path, string Name)>();
        string[] nodes;
        try
        {
            nodes = Directory.GetFiles("/dev", "video*");
        }
        catch (Exception)
        {
            return [];
        }
        foreach (var path in CameraLogic.SortVideoNodes(nodes))
        {
            var fd = LibC.open(path, LibC.ORdWr | LibC.ONonBlock | LibC.OCloExec);
            if (fd < 0) continue;
            try
            {
                if (Probe(fd) is { } name) found.Add((path, name));
            }
            finally
            {
                LibC.close(fd);
            }
        }
        var names = CameraLogic.UniqueNames(found.Select(f => f.Name).ToList());
        return found.Select((f, i) => new CameraDeviceInfo(new CameraTarget(CameraRoute.V4l2, f.Path).ToString(), names[i])).ToList();
    }

    /// <summary>The card's name when the node captures video in a format this backend reads.</summary>
    private static string? Probe(int fd)
    {
        var cap = stackalloc byte[V4l2.CapabilitySize];
        if (LibC.Ioctl(fd, V4l2.QueryCap, cap) != 0) return null;
        var (card, capture) = V4l2.ParseCapability(new ReadOnlySpan<byte>(cap, V4l2.CapabilitySize));
        if (!capture) return null;
        return CameraLogic.PickV4l2Format(Formats(fd)) is null ? null : card;
    }

    internal static HashSet<uint> Formats(int fd)
    {
        var set = new HashSet<uint>();
        var desc = stackalloc byte[V4l2.FmtDescSize];
        for (uint i = 0; i < 64; i++)
        {
            var span = new Span<byte>(desc, V4l2.FmtDescSize);
            span.Clear();
            BinaryPrimitives.WriteUInt32LittleEndian(span, i);
            BinaryPrimitives.WriteUInt32LittleEndian(span[4..], V4l2.BufTypeVideoCapture);
            if (LibC.Ioctl(fd, V4l2.EnumFmt, desc) != 0) break;
            set.Add(BinaryPrimitives.ReadUInt32LittleEndian(span[44..]));
        }
        return set;
    }

    public ICameraSource Open(string deviceId, int width, int height, int fps)
    {
        string path;
        if (CameraTarget.Parse(deviceId) is { Route: CameraRoute.V4l2 } t) path = t.Value;
        else if (deviceId.Length == 0) path = CameraTarget.Parse(List().FirstOrDefault()?.Id ?? "")?.Value ?? throw new CameraException("No camera was found.");
        else throw new CameraException("The camera is not connected.");
        return V4l2CameraSource.Open(new CameraTarget(CameraRoute.V4l2, path).ToString(), path, width, height, fps);
    }
}

[SupportedOSPlatform("linux")]
internal sealed unsafe class V4l2CameraSource : ICameraSource
{
    private const int BufferCount = 4;
    private readonly Lock _lock = new();
    private readonly int _fd;
    private readonly nint[] _maps;
    private readonly nuint[] _lengths;
    private readonly uint _format;
    private readonly int _stride;
    private VideoFrame? _scratch;
    private Thread? _thread;
    private volatile bool _running;
    private bool _disposed;

    private V4l2CameraSource(string id, int fd, nint[] maps, nuint[] lengths, int w, int h, int fps, uint format, int stride)
    {
        DeviceId = id;
        _fd = fd;
        _maps = maps;
        _lengths = lengths;
        Width = w;
        Height = h;
        Fps = fps;
        _format = format;
        _stride = stride;
    }

    public string DeviceId { get; }
    public int Width { get; }
    public int Height { get; }
    public int Fps { get; }

    public static V4l2CameraSource Open(string id, string path, int width, int height, int fps)
    {
        var fd = LibC.open(path, LibC.ORdWr | LibC.ONonBlock | LibC.OCloExec);
        if (fd < 0) throw new CameraException(CameraLogic.UserMessage(LibC.Error(Marshal.GetLastPInvokeError())));
        var maps = new nint[BufferCount];
        var lengths = new nuint[BufferCount];
        var mapped = 0;
        try
        {
            var format = CameraLogic.PickV4l2Format(V4l2CameraDevices.Formats(fd))
                ?? throw new CameraException("The camera offers only formats this app reads through GStreamer (MJPEG); install GStreamer.");
            var fmt = stackalloc byte[V4l2.FormatSize];
            var fmtSpan = new Span<byte>(fmt, V4l2.FormatSize);
            V4l2.WritePixFormat(fmtSpan, width, height, format);
            Check(LibC.Ioctl(fd, V4l2.SFmt, fmt));
            var (w, h, got, stride, _) = V4l2.ParsePixFormat(fmtSpan);
            if (CameraLogic.PickV4l2Format([got]) is null) throw new CameraException($"The camera gave format {CameraLogic.FourCc(got)}, which this app cannot read.");
            if (stride <= 0) stride = got == CameraLogic.Yuyv ? w * 2 : w;

            var parm = stackalloc byte[V4l2.StreamParmSize];
            var parmSpan = new Span<byte>(parm, V4l2.StreamParmSize);
            parmSpan.Clear();
            BinaryPrimitives.WriteUInt32LittleEndian(parmSpan, V4l2.BufTypeVideoCapture);
            BinaryPrimitives.WriteUInt32LittleEndian(parmSpan[12..], 1);
            BinaryPrimitives.WriteUInt32LittleEndian(parmSpan[16..], (uint)Math.Max(1, fps));
            var gotFps = fps;
            if (LibC.Ioctl(fd, V4l2.SParm, parm) == 0)
            {
                var num = (int)BinaryPrimitives.ReadUInt32LittleEndian(parmSpan[12..]);
                var den = (int)BinaryPrimitives.ReadUInt32LittleEndian(parmSpan[16..]);
                gotFps = CameraLogic.Fps(den, num, fps);
            }

            var req = stackalloc byte[V4l2.RequestBuffersSize];
            var reqSpan = new Span<byte>(req, V4l2.RequestBuffersSize);
            reqSpan.Clear();
            BinaryPrimitives.WriteUInt32LittleEndian(reqSpan, BufferCount);
            BinaryPrimitives.WriteUInt32LittleEndian(reqSpan[4..], V4l2.BufTypeVideoCapture);
            BinaryPrimitives.WriteUInt32LittleEndian(reqSpan[8..], V4l2.MemoryMmap);
            Check(LibC.Ioctl(fd, V4l2.ReqBufs, req));
            var count = Math.Min(BufferCount, (int)BinaryPrimitives.ReadUInt32LittleEndian(reqSpan));
            if (count < 2) throw new CameraException("The camera gave too few buffers.");

            var buf = stackalloc byte[V4l2.BufferSize];
            var bufSpan = new Span<byte>(buf, V4l2.BufferSize);
            for (var i = 0; i < count; i++)
            {
                V4l2.WriteBuffer(bufSpan, i);
                Check(LibC.Ioctl(fd, V4l2.QueryBuf, buf));
                var offset = BinaryPrimitives.ReadUInt32LittleEndian(bufSpan[64..]);
                var length = BinaryPrimitives.ReadUInt32LittleEndian(bufSpan[72..]);
                var p = LibC.mmap(0, length, LibC.ProtRead | LibC.ProtWrite, LibC.MapShared, fd, offset);
                if (p == -1) throw new CameraException(CameraLogic.UserMessage(LibC.Error(Marshal.GetLastPInvokeError())));
                maps[i] = p;
                lengths[i] = length;
                mapped++;
                Check(LibC.Ioctl(fd, V4l2.QBuf, buf));
            }
            var type = (int)V4l2.BufTypeVideoCapture;
            Check(LibC.Ioctl(fd, V4l2.StreamOn, &type));
            Log.Info($"camera: {path} {w}x{h} {CameraLogic.FourCc(got)} at {gotFps} fps (V4L2)");
            return new V4l2CameraSource(id, fd, maps[..mapped], lengths[..mapped], w, h, gotFps, got, stride);
        }
        catch
        {
            for (var i = 0; i < mapped; i++) LibC.munmap(maps[i], lengths[i]);
            LibC.close(fd);
            throw;
        }
    }

    private static void Check(int errno)
    {
        if (errno != 0) throw new CameraException(CameraLogic.UserMessage(LibC.Error(errno)));
    }

    public void Start(ICameraFrameHandler handler)
    {
        ArgumentNullException.ThrowIfNull(handler);
        lock (_lock)
        {
            if (_disposed || _thread is not null) return;
            _running = true;
            _thread = new Thread(() => Run(handler)) { IsBackground = true, Name = "neo-camera-v4l2" };
            _thread.Start();
        }
    }

    private void Run(ICameraFrameHandler handler)
    {
        var buf = stackalloc byte[V4l2.BufferSize];
        var bufSpan = new Span<byte>(buf, V4l2.BufferSize);
        var pfd = new LibC.PollFd { Fd = _fd, Events = LibC.PollIn };
        while (_running)
        {
            var n = LibC.poll(&pfd, 1, 100);
            if (n == 0) continue;
            if (n < 0 && Marshal.GetLastPInvokeError() == LibC.EIntr) continue;
            V4l2.WriteBuffer(bufSpan, 0);
            var errno = n < 0 ? Marshal.GetLastPInvokeError() : LibC.Ioctl(_fd, V4l2.DqBuf, buf);
            if (errno == LibC.EAgain) continue;
            if (errno != 0)
            {
                _running = false;
                Log.Info($"camera: {DeviceId} stopped: {LibC.Error(errno)}");
                try
                {
                    handler.OnCameraLost(errno == 19 ? "The camera was disconnected." : CameraLogic.UserMessage(LibC.Error(errno)));
                }
                catch (Exception e)
                {
                    Log.Error("camera: OnCameraLost", e);
                }
                return;
            }
            var (index, used, mono) = V4l2.ParseBuffer(bufSpan);
            try
            {
                if (index >= 0 && index < _maps.Length) Deliver(handler, _maps[index], Math.Min(used, (int)_lengths[index]), mono);
            }
            catch (Exception e)
            {
                Log.Error("camera: frame", e);
            }
            LibC.Ioctl(_fd, V4l2.QBuf, buf);
        }
    }

    private void Deliver(ICameraFrameHandler handler, nint data, int used, ulong mono)
    {
        var src = new ReadOnlySpan<byte>((void*)data, used);
        int w = Width, h = Height, ch = (h + 1) / 2;
        if (_format == CameraLogic.Yuyv)
        {
            if (used < _stride * h) return;
            _scratch ??= new VideoFrame(w, h);
            CameraLogic.YuyvToI420(src, _stride, w, h, _scratch.Y, _scratch.StrideY, _scratch.U, _scratch.V, _scratch.StrideUV);
            handler.OnCameraFrame(RawCameraFrame.FromI420(_scratch, mono));
            return;
        }
        var ySize = _stride * h;
        if (_format == CameraLogic.Nv12)
        {
            if (used < ySize + _stride * ch) return;
            handler.OnCameraFrame(new RawCameraFrame(RawPixelFormat.Nv12, w, h, src[..ySize], _stride, src.Slice(ySize, _stride * ch), _stride, default, 0, mono));
            return;
        }
        var cs = _stride / 2;
        if (used < ySize + 2 * cs * ch) return;
        handler.OnCameraFrame(new RawCameraFrame(RawPixelFormat.I420, w, h, src[..ySize], _stride,
            src.Slice(ySize, cs * ch), cs, src.Slice(ySize + cs * ch, cs * ch), cs, mono));
    }

    public void Stop()
    {
        Thread? t;
        lock (_lock)
        {
            t = _thread;
            _thread = null;
            _running = false;
        }
        if (t is not null && t != Thread.CurrentThread) t.Join();
    }

    public void Dispose()
    {
        Stop();
        lock (_lock)
        {
            if (_disposed) return;
            _disposed = true;
        }
        var type = (int)V4l2.BufTypeVideoCapture;
        LibC.Ioctl(_fd, V4l2.StreamOff, &type);
        for (var i = 0; i < _maps.Length; i++) LibC.munmap(_maps[i], _lengths[i]);
        LibC.close(_fd);
        _scratch?.Dispose();
    }
}
