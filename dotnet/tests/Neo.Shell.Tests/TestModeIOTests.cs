// Test mode's channel must keep the UI thread off the network, and a
// stuck UI thread must still be visible from outside ("health", the watchdog).
// Once in windows-e2e the app stopped answering every command after "listen
// Root" while its process lived on; the UI thread wrote every line (a
// record-tail answer is about a megabyte) straight into the client's socket.

using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;

namespace Neo.Shell.Tests;

public class TestModeIOTests
{
    [Fact]
    public async Task ResetDuringAcceptDoesNotBreakTheNextControlConnection()
    {
        var (io, _) = Make();
        using (io)
        {
            for (var i = 0; i < 12; i++)
            {
                using var peer = new TcpClient();
                await peer.ConnectAsync(IPAddress.Loopback, io.Port);
                peer.LingerState = new LingerOption(true, 0);
            }
            using var next = new TcpClient();
            await next.ConnectAsync(IPAddress.Loopback, io.Port);
            var stream = next.GetStream();
            var lines = new Lines(stream);
            await stream.WriteAsync("health\n"u8.ToArray());
            Assert.NotNull(await ReadUntil(lines, line => line.StartsWith("neotest health ", StringComparison.Ordinal)));
        }
    }

    [Fact]
    public async Task SayDoesNotBlockOnAClientThatStopsReading()
    {
        var (io, _) = Make();
        using (io)
        {
            using var tcp = new TcpClient();
            tcp.ReceiveBufferSize = 4096;
            await tcp.ConnectAsync(IPAddress.Loopback, io.Port);
            // Never read: the socket buffers fill. 64 MB of record-tail-sized lines
            // is far past what the kernel buffers on either side.
            await WaitForClient(io);
            var line = "neotest record-tail rate=48000 data=" + new string('A', 1 << 20);
            var say = Task.Run(() =>
            {
                for (var i = 0; i < 64; i++) io.Say(line);
            });
            var done = await Task.WhenAny(say, Task.Delay(TimeSpan.FromSeconds(10))) == say;
            Assert.True(done, "Say blocked on a client that does not read (the UI thread would be stuck)");
        }
    }

    [Fact]
    public async Task HealthIsAnsweredWhileTheUiThreadDoesNotRun()
    {
        // The context is never pumped: the UI thread is stuck.
        var (io, _) = Make();
        using (io)
        {
            using var tcp = new TcpClient();
            await tcp.ConnectAsync(IPAddress.Loopback, io.Port);
            var stream = tcp.GetStream();
            var reader = new Lines(stream);
            await stream.WriteAsync(Encoding.UTF8.GetBytes("volume bob 0\nhealth\n"));
            var health = await ReadUntil(reader, l => l.StartsWith("neotest health ", StringComparison.Ordinal));
            Assert.NotNull(health);
            // The command still waits for the UI thread; health says so.
            Assert.Contains(" pending=1", health);
            Assert.Contains(" running=-", health);
        }
    }

    [Fact]
    public async Task TheWatchdogSaysWhenTheUiThreadStallsAndWhenItRunsAgain()
    {
        var context = new QueueContext();
        var (io, _) = Make(context, watchdog: true);
        using (io)
        {
            io.DumpDirectory = null;
            using var tcp = new TcpClient();
            await tcp.ConnectAsync(IPAddress.Loopback, io.Port);
            var stream = tcp.GetStream();
            var reader = new Lines(stream);
            await stream.WriteAsync(Encoding.UTF8.GetBytes("listen Root\n"));
            var clock = Stopwatch.StartNew();
            var stall = await ReadUntil(reader, l => l.StartsWith("neotest stall ", StringComparison.Ordinal), TimeSpan.FromSeconds(8));
            Assert.NotNull(stall);
            Assert.True(clock.ElapsedMilliseconds >= TestModeIO.StallMs - 300, $"a stall reported after {clock.ElapsedMilliseconds} ms");
            Assert.Matches(@"ui_ms=\d{4,}", stall);
            Assert.Contains(" pending=1", stall);
            // The UI thread runs again: everything posted runs, and the watchdog says it recovered.
            context.Drain();
            var back = await ReadUntil(reader, l => l.StartsWith("neotest stall ", StringComparison.Ordinal) && l.Contains("recovered=1"),
                TimeSpan.FromSeconds(5), pump: context);
            Assert.NotNull(back);
            var health = io.HealthLine();
            Assert.Contains("stalls=1", health);
            Assert.Matches(@"longest_ms=\d{4,}", health);
        }
    }

    [Fact]
    public async Task ControlBlackholeMakesOneConnectionDeadAndANewOneGetsTheHistory()
    {
        var (io, _) = Make();
        using (io)
        {
            io.Say("neotest started pid=1");
            using var a = new TcpClient();
            await a.ConnectAsync(IPAddress.Loopback, io.Port);
            var linesA = new Lines(a.GetStream());
            Assert.NotNull(await ReadUntil(linesA, l => l.StartsWith("neotest started", StringComparison.Ordinal)));
            await a.GetStream().WriteAsync(Encoding.UTF8.GetBytes("control-blackhole\nhealth\n"));
            await Task.Delay(300);
            io.Say("neotest stats sent=1");
            Assert.Null(await ReadUntil(linesA, _ => true, TimeSpan.FromMilliseconds(500)));
            using var b = new TcpClient();
            await b.ConnectAsync(IPAddress.Loopback, io.Port);
            var linesB = new Lines(b.GetStream());
            await b.GetStream().WriteAsync(Encoding.UTF8.GetBytes("health\n"));
            Assert.NotNull(await ReadUntil(linesB, l => l.StartsWith("neotest stats", StringComparison.Ordinal)));
            Assert.NotNull(await ReadUntil(linesB, l => l.StartsWith("neotest health", StringComparison.Ordinal)));
        }
    }

    private static (TestModeIO, ConcurrentQueue<string>) Make(SynchronizationContext? context = null, bool watchdog = false)
    {
        var commands = new ConcurrentQueue<string>();
        var previous = SynchronizationContext.Current;
        SynchronizationContext.SetSynchronizationContext(context ?? new QueueContext());
        try
        {
            var io = watchdog
                ? new TestModeIO(new TestControl("127.0.0.1", 0), (line, _) => commands.Enqueue(line), () => commands.Enqueue("<gone>"), watchdog: true)
                : new TestModeIO(new TestControl("127.0.0.1", 0), (line, _) => commands.Enqueue(line), () => commands.Enqueue("<gone>"));
            return (io, commands);
        }
        finally
        {
            SynchronizationContext.SetSynchronizationContext(previous);
        }
    }

    /// <summary>Give Accept a moment to register the client.</summary>
    private static Task WaitForClient(TestModeIO _) => Task.Delay(300);

    private static async Task<string?> ReadUntil(Lines reader, Func<string, bool> match, TimeSpan? within = null, QueueContext? pump = null)
    {
        var end = DateTime.UtcNow + (within ?? TimeSpan.FromSeconds(5));
        while (DateTime.UtcNow < end)
        {
            pump?.Drain();
            while (reader.Queue.TryDequeue(out var line))
            {
                if (match(line)) return line;
            }
            await Task.Delay(20);
        }
        return null;
    }

    /// <summary>Every line a client gets, read on a background task.</summary>
    private sealed class Lines
    {
        public readonly ConcurrentQueue<string> Queue = new();

        public Lines(Stream stream) => _ = Task.Run(async () =>
        {
            using var reader = new StreamReader(stream, Encoding.UTF8);
            try
            {
                while (await reader.ReadLineAsync() is { } line) Queue.Enqueue(line);
            }
            catch (Exception e) when (e is IOException or ObjectDisposedException)
            {
            }
        });
    }

    /// <summary>A UI thread's context, pumped by hand (or never).</summary>
    private sealed class QueueContext : SynchronizationContext
    {
        private readonly ConcurrentQueue<Action> _items = [];

        public override void Post(SendOrPostCallback d, object? state) => _items.Enqueue(() => d(state));

        public void Drain()
        {
            while (_items.TryDequeue(out var a)) a();
        }
    }
}
