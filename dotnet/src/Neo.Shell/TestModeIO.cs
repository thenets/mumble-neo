// Test mode's channel to the suite (TestModeCore.cs): "neotest" lines out, one
// command per line in. As on the Mac, the lines go to stdout and commands
// come from stdin, and stdin closing quits. With NEO_TEST_CONTROL=tcp:<host>:<port>
// the app also listens on TCP, for a suite on another machine (the Windows
// VM suite drives the app from the Mac host): each client first gets every
// line said so far, then the live ones; its lines are commands; stdin is not
// read; and once the last client has gone, the app quits.
//
// Commands run on the UI thread (posted to the context current at
// construction). Lines to a TCP client go out on that client's own writer
// thread, never on the caller's: a socket that stops draining (the VM's
// network, a suite that stopped reading) must not stop the UI thread.
// Two things answer without the UI thread, so a stuck one
// explains itself:
//
//   health                  answered on the reader thread:
//                           neotest health ui_ms=<how long the UI thread has
//                           owed a turn, 0 when it keeps up> running=<the
//                           command it is in|-> running_ms= pending=<commands
//                           posted, not run yet> stalls= longest_ms=
//                           write_ms=<the oldest write to a client still in
//                           progress> queued=<bytes waiting to go out> [extra]
//
//   the watchdog            a background thread posts a heartbeat to the UI
//                           thread every 250 ms; one owed for 2 s or more is a
//                           stall: "neotest stall ui_ms=… running=…" (said,
//                           and in the log), again every 5 s while it lasts,
//                           "neotest stall … recovered=1" once it ends; and
//                           once per process, past 5 s, a dump of the process
//                           (Windows: MiniDumpWriteDump) for its stacks, path
//                           in the log and in "neotest stall … dump=<path>".

using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;

namespace Neo.Shell;

public sealed class TestModeIO : IDisposable
{
    /// <summary>The heartbeat's period.</summary>
    public const int BeatMs = 250;

    /// <summary>A heartbeat owed this long is a stall.</summary>
    public const int StallMs = 2000;

    /// <summary>How often a lasting stall is reported again.</summary>
    public const int StallRepeatMs = 5000;

    /// <summary>A stall this long takes a dump of the process (once per process).</summary>
    public const int DumpMs = 5000;

    /// <summary>Where a command came from: its answers that are not for everyone go back there.</summary>
    public sealed class Client
    {
        private readonly TestModeIO _io;
        private readonly Stream? _stream;
        private readonly BlockingCollection<byte[]>? _out;
        private readonly Thread? _writer;
        private long _queued;
        private long _writingSince; // Stopwatch ticks, 0 when not writing

        internal Client(TestModeIO io, Stream? stream)
        {
            _io = io;
            _stream = stream;
            if (stream is null) return;
            _out = new BlockingCollection<byte[]>(new ConcurrentQueue<byte[]>());
            _writer = new Thread(Write) { IsBackground = true, Name = "neotest.write" };
            _writer.Start();
        }

        /// <summary>A line for this client only (stdout for stdin's commands).</summary>
        public void Reply(string line)
        {
            if (_stream is null) _io.WriteStdout(line);
            else Enqueue(line);
        }

        internal Stream? Stream => _stream;

        /// <summary>Bytes said to this client and not written yet.</summary>
        internal long Queued => Interlocked.Read(ref _queued);

        /// <summary>How long the write in progress has taken (0: none).</summary>
        internal long WriteMs
        {
            get
            {
                var since = Interlocked.Read(ref _writingSince);
                return since == 0 ? 0 : (long)Stopwatch.GetElapsedTime(since).TotalMilliseconds;
            }
        }

        /// <summary>"control-blackhole": nothing more goes out to this client, nothing it sends is run (a dead link, kept open).</summary>
        internal volatile bool Dead;

        /// <summary>The TCP socket (null for stdin), for "control-reset".</summary>
        internal Socket? Socket { get; init; }

        /// <summary>Queue a line for the writer thread; never blocks.</summary>
        internal void Enqueue(string line)
        {
            if (_out is null || Dead) return;
            var bytes = Encoding.UTF8.GetBytes(line + "\n");
            try
            {
                Interlocked.Add(ref _queued, bytes.Length);
                _out.Add(bytes);
            }
            catch (InvalidOperationException)
            {
                // Closed: the client is gone.
                Interlocked.Add(ref _queued, -bytes.Length);
            }
        }

        private void Write()
        {
            var broken = false;
            foreach (var bytes in _out!.GetConsumingEnumerable())
            {
                Interlocked.Add(ref _queued, -bytes.Length);
                if (broken) continue;
                var start = Stopwatch.GetTimestamp();
                Interlocked.Exchange(ref _writingSince, start);
                try
                {
                    _stream!.Write(bytes);
                }
                catch (Exception e) when (e is IOException or ObjectDisposedException or SocketException)
                {
                    // The reader notices the close and drops the client; what is left is dropped.
                    broken = true;
                }
                finally
                {
                    Interlocked.Exchange(ref _writingSince, 0);
                }
                var ms = Stopwatch.GetElapsedTime(start).TotalMilliseconds;
                if (ms >= 1000) Log.Info($"test mode: a write of {bytes.Length} bytes to the suite took {ms:F0} ms");
            }
        }

        /// <summary>Let what is queued go out (up to <paramref name="drain"/>), then close the stream.</summary>
        internal void Close(TimeSpan drain)
        {
            if (_out is null) return;
            try
            {
                _out.CompleteAdding();
            }
            catch (ObjectDisposedException)
            {
            }
            if (_writer is not null && _writer != Thread.CurrentThread) _writer.Join(drain);
            try
            {
                _stream!.Flush();
                _stream.Dispose();
            }
            catch (Exception e) when (e is IOException or ObjectDisposedException or SocketException)
            {
            }
        }
    }

    private readonly object _lock = new();
    private readonly List<string> _history = [];
    private readonly List<Client> _clients = [];
    /// <summary>The UI thread (the context current at construction; the thread pool without one).</summary>
    private readonly SynchronizationContext _ui = SynchronizationContext.Current ?? new SynchronizationContext();
    private readonly Action<string, Client> _command;
    private readonly Action _gone;
    private readonly Stream _stdout = Console.OpenStandardOutput();
    private TcpListener? _listener;
    private bool _hadClient;
    private volatile bool _closed;

    // What the UI thread is doing (the watchdog's and "health"'s view).
    private volatile string? _running;
    private long _runningSince;
    private int _pending;
    private long _beatPostedAt; // Stopwatch ticks of the heartbeat owed, 0 when none is owed
    private int _stalls;
    private long _longestMs;
    private bool _dumped;
    private readonly ManualResetEventSlim _stopWatchdog = new();

    /// <param name="command">A command line, on the UI thread.</param>
    /// <param name="gone">The suite went away (stdin closed, or the last TCP client), on the UI thread.</param>
    /// <param name="watchdog">Run the UI-thread watchdog (test mode does; unit tests that pump the context by hand do not).</param>
    public TestModeIO(TestControl control, Action<string, Client> command, Action gone, bool watchdog = false)
    {
        _command = command;
        _gone = gone;
        if (control.IsTcp)
        {
            var addr = IPAddress.TryParse(control.Host, out var a) ? a : IPAddress.Any;
            _listener = new TcpListener(addr, control.Port);
            _listener.Start();
            Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
            new Thread(Accept) { IsBackground = true, Name = "neotest.accept" }.Start();
        }
        else
        {
            new Thread(ReadStdin) { IsBackground = true, Name = "neotest.stdin" }.Start();
        }
        if (watchdog) new Thread(Watchdog) { IsBackground = true, Name = "neotest.watchdog" }.Start();
    }

    /// <summary>The TCP port listened on (0 without TCP).</summary>
    public int Port { get; }

    /// <summary>More "k=v" for the health line (any thread: only thread-safe reads), e.g. the audio threads' heartbeats.</summary>
    public Func<string>? HealthExtra { get; set; }

    /// <summary>Where a stall's dump goes (default: the temp folder); null: no dump.</summary>
    public string? DumpDirectory { get; set; } = Path.GetTempPath();

    /// <summary>A line for the suite: stdout, and every TCP client (and the ones that connect later). Never blocks on a client.</summary>
    public void Say(string line)
    {
        WriteStdout(line);
        List<Client> clients;
        lock (_lock)
        {
            _history.Add(line);
            clients = [.. _clients];
        }
        foreach (var c in clients) c.Enqueue(line);
    }

    private void WriteStdout(string line)
    {
        try
        {
            lock (_stdout)
            {
                _stdout.Write(Encoding.UTF8.GetBytes(line + "\n"));
                _stdout.Flush();
            }
        }
        catch (IOException)
        {
        }
        catch (ObjectDisposedException)
        {
        }
    }

    private void Accept()
    {
        while (!_closed)
        {
            TcpClient tcp;
            try
            {
                tcp = _listener!.AcceptTcpClient();
            }
            catch (Exception) when (_closed)
            {
                return;
            }
            catch (SocketException)
            {
                continue;
            }
            catch (ObjectDisposedException)
            {
                return;
            }
            // A control peer can disconnect before its reader thread starts.
            // Acquire the stream once while accepting, before publishing the client.
            NetworkStream stream;
            try
            {
                tcp.NoDelay = true;
                stream = tcp.GetStream();
            }
            catch (Exception e) when (e is InvalidOperationException or SocketException or IOException)
            {
                tcp.Dispose();
                continue;
            }
            var client = new Client(this, stream) { Socket = tcp.Client };
            // The history first, under the lock, so no live line is missed or doubled.
            lock (_lock)
            {
                foreach (var line in _history) client.Enqueue(line);
                _clients.Add(client);
                _hadClient = true;
            }
            new Thread(() => ReadClient(tcp, client, stream)) { IsBackground = true, Name = "neotest.client" }.Start();
        }
    }

    private void ReadClient(TcpClient tcp, Client client, NetworkStream stream)
    {
        try
        {
            using var reader = new StreamReader(stream, Encoding.UTF8);
            while (reader.ReadLine() is { } line)
            {
                Dispatch(line, client);
            }
        }
        catch (Exception e) when (e is IOException or ObjectDisposedException or SocketException)
        {
        }
        bool last;
        lock (_lock)
        {
            _clients.Remove(client);
            last = _clients.Count == 0 && _hadClient;
        }
        client.Close(TimeSpan.FromSeconds(1));
        tcp.Dispose();
        if (!last || _closed) return;
        // The suite may be reconnecting (its control connection died): gone only if nobody is back in a while.
        _ = Task.Delay(GoneGraceMs).ContinueWith(_ =>
        {
            bool still;
            lock (_lock) still = _clients.Count == 0;
            if (still && !_closed) _ui.Post(_ => _gone(), null);
        }, TaskScheduler.Default);
    }

    /// <summary>How long after the last TCP client went the suite counts as gone (a reconnect comes back sooner).</summary>
    public int GoneGraceMs { get; set; } = 5000;

    private void ReadStdin()
    {
        var client = new Client(this, null);
        try
        {
            using var reader = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
            while (reader.ReadLine() is { } line)
            {
                Dispatch(line, client);
                if (line.Trim() == "quit") return;
            }
        }
        catch (IOException)
        {
        }
        // stdin closed: the suite went away.
        if (!_closed) _ui.Post(_ => _gone(), null);
    }

    private void Dispatch(string line, Client client)
    {
        var trimmed = line.Trim();
        if (trimmed.Length == 0 || client.Dead) return;
        // Answered here, not on the UI thread: it is how a stuck UI thread is seen.
        if (trimmed == "health")
        {
            client.Reply(HealthLine());
            return;
        }
        // The suite's reconnect, tried on purpose: this connection goes dead both ways but stays open...
        if (trimmed == "control-blackhole")
        {
            Log.Info("test mode: control-blackhole: this client's connection is dead from now on");
            client.Dead = true;
            return;
        }
        // ...or is reset.
        if (trimmed == "control-reset" && client.Socket is { } socket)
        {
            Log.Info("test mode: control-reset: resetting this client's connection");
            try
            {
                socket.LingerState = new LingerOption(true, 0);
                socket.Close();
            }
            catch (Exception e) when (e is SocketException or ObjectDisposedException)
            {
            }
            return;
        }
        Interlocked.Increment(ref _pending);
        _ui.Post(_ =>
        {
            Interlocked.Decrement(ref _pending);
            var word = trimmed.Split(' ', 2)[0];
            _running = word;
            Interlocked.Exchange(ref _runningSince, Stopwatch.GetTimestamp());
            try
            {
                _command(line, client);
            }
            finally
            {
                _running = null;
            }
        }, null);
    }

    // The watchdog and "health"

    /// <summary>How long the UI thread has owed the heartbeat (0: it keeps up).</summary>
    private long UiMs()
    {
        var posted = Interlocked.Read(ref _beatPostedAt);
        return posted == 0 ? 0 : (long)Stopwatch.GetElapsedTime(posted).TotalMilliseconds;
    }

    private string Running()
    {
        var r = _running;
        if (r is null) return "running=-";
        var ms = (long)Stopwatch.GetElapsedTime(Interlocked.Read(ref _runningSince)).TotalMilliseconds;
        return $"running={NeoTest.Value(r)} running_ms={ms}";
    }

    /// <summary>The "health" answer (any thread).</summary>
    public string HealthLine()
    {
        List<Client> clients;
        lock (_lock) clients = [.. _clients];
        var writeMs = clients.Count == 0 ? 0 : clients.Max(c => c.WriteMs);
        var queued = clients.Sum(c => c.Queued);
        string? extra = null;
        try
        {
            extra = HealthExtra?.Invoke();
        }
        catch (Exception e)
        {
            extra = $"extra_error={NeoTest.Value(e.GetType().Name)}";
        }
        return $"neotest health ui_ms={UiMs()} {Running()} pending={Volatile.Read(ref _pending)} stalls={Volatile.Read(ref _stalls)} " +
            $"longest_ms={Interlocked.Read(ref _longestMs)} write_ms={writeMs} queued={queued}" + (string.IsNullOrEmpty(extra) ? "" : " " + extra);
    }

    private void Watchdog()
    {
        long reportedAt = 0; // ms of the stall last reported, 0: none reported
        while (!_stopWatchdog.Wait(BeatMs))
        {
            if (Interlocked.Read(ref _beatPostedAt) == 0)
            {
                reportedAt = 0;
                Interlocked.Exchange(ref _beatPostedAt, Stopwatch.GetTimestamp());
                _ui.Post(_ =>
                {
                    var owed = UiMs();
                    Interlocked.Exchange(ref _beatPostedAt, 0);
                    if (owed >= StallMs) Report(owed, recovered: true, dump: null);
                }, null);
                continue;
            }
            var ms = UiMs();
            if (ms < StallMs) continue;
            if (ms > Interlocked.Read(ref _longestMs)) Interlocked.Exchange(ref _longestMs, ms);
            if (reportedAt == 0)
            {
                Interlocked.Increment(ref _stalls);
                reportedAt = ms;
                Report(ms, recovered: false, dump: null);
            }
            else if (ms >= DumpMs && !_dumped)
            {
                // Once per process: the stacks of the stuck thread (a dump takes seconds and hundreds of MB).
                _dumped = true;
                var dump = Dump();
                reportedAt = UiMs();
                Report(reportedAt, recovered: false, dump);
            }
            else if (ms - reportedAt >= StallRepeatMs)
            {
                reportedAt = ms;
                Report(ms, recovered: false, dump: null);
            }
        }
    }

    private void Report(long ms, bool recovered, string? dump)
    {
        if (ms > Interlocked.Read(ref _longestMs)) Interlocked.Exchange(ref _longestMs, ms);
        var what = recovered ? $"the UI thread ran again after {ms} ms" : $"the UI thread has not run for {ms} ms";
        Log.Info($"test mode: {what} ({Running()}, pending {Volatile.Read(ref _pending)})" + (dump is null ? "" : $"; dump {dump}"));
        if (_closed) return;
        var line = $"neotest stall ui_ms={ms} {(recovered ? "running=-" : Running())} pending={Volatile.Read(ref _pending)}";
        if (recovered) line += " recovered=1";
        if (dump is not null) line += $" dump={NeoTest.Value(dump)}";
        Say(line);
    }

    /// <summary>
    /// A dump of this process (Windows: dbghelp's MiniDumpWriteDump with the
    /// private memory, what dotnet-dump needs for "clrstack -all"); its path,
    /// or "-" (elsewhere, or when it failed). The runtime's createdump no
    /// longer takes a pid.
    /// </summary>
    private string Dump()
    {
        if (DumpDirectory is not { } dir || !OperatingSystem.IsWindows()) return "-";
        var path = Path.Combine(dir, $"mumble-neo-stall-{Environment.ProcessId}.dmp");
        try
        {
            using var self = Process.GetCurrentProcess();
            using var file = new FileStream(path, FileMode.Create, FileAccess.ReadWrite, FileShare.None);
            const uint type = 0x1 | 0x4 | 0x200 | 0x800 | 0x1000 | 0x20; // DataSegs, HandleData, PrivateReadWriteMemory, FullMemoryInfo, ThreadInfo, UnloadedModules
            if (MiniDumpWriteDump(self.Handle, (uint)Environment.ProcessId, file.SafeFileHandle, type, 0, 0, 0)) return path;
            Log.Info($"test mode: MiniDumpWriteDump failed ({Marshal.GetLastPInvokeError():X})");
        }
        catch (Exception e)
        {
            Log.Error("test mode: dump", e);
        }
        return "-";
    }

    [DllImport("dbghelp.dll", SetLastError = true)]
    private static extern bool MiniDumpWriteDump(nint process, uint processId, Microsoft.Win32.SafeHandles.SafeFileHandle file, uint type,
        nint exception, nint userStream, nint callback);

    /// <summary>Stop listening and drop the clients (after the last line is out).</summary>
    public void Dispose()
    {
        _closed = true;
        _stopWatchdog.Set();
        try
        {
            _listener?.Stop();
        }
        catch (SocketException)
        {
        }
        List<Client> clients;
        lock (_lock) clients = [.. _clients];
        foreach (var c in clients) c.Close(TimeSpan.FromSeconds(3));
    }
}
