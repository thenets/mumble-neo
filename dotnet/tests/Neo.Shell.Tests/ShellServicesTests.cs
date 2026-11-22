// The shell's services off any UI toolkit: AppServices on the fake world with
// no OS pieces, and test mode's TCP channel posting commands to the context
// it was made on (what the Windows dispatcher and the GLib loop both are).

using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Text;
using Neo.Core;

namespace Neo.Shell.Tests;

public class ShellServicesTests
{
    [Fact]
    public void AppServicesRunsTheFakeWorldWithoutAnOs()
    {
        var launch = new LaunchOptions { Fake = FakeScenario.Default, Ephemeral = true };
        using var app = new AppServices(launch, PlatformServices.None);
        Assert.IsType<FakeEngine>(app.Model.Engine);
        Assert.Null(app.Live);
        Assert.IsType<StaticAudioDevices>(app.Devices);
        Assert.Equal(FakeScenarios.Address, app.Model.Settings.Settings.DefaultAddress);
    }

    [Fact]
    public void TheBlobCacheGoesWhereThePlatformSaysOrIntoTheDataDirectory()
    {
        var root = Path.Combine(Path.GetTempPath(), $"neo-blobdir-{Guid.NewGuid():N}");
        try
        {
            var data = Path.Combine(root, "data");
            var cache = Path.Combine(root, "cache", "blobs");
            var launch = new LaunchOptions { Fake = FakeScenario.Default, DataDirectory = data };
            var none = PlatformServices.None;
            using (var app = new AppServices(launch, new PlatformServices
                   {
                       AudioBackend = none.AudioBackend, IdentityKeys = none.IdentityKeys, Secrets = none.Secrets, BlobCacheDirectory = cache,
                   }))
            {
                Assert.Equal(Path.GetFullPath(cache), Assert.IsType<DiskBlobCache>(app.Blobs.Cache).Directory);
            }
            using (var app = new AppServices(launch, none))
            {
                Assert.Equal(Path.GetFullPath(Path.Combine(data, "blobs")), Assert.IsType<DiskBlobCache>(app.Blobs.Cache).Directory);
            }
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public void AppearanceComesFromTheEnvironmentAsAPortableEnum()
    {
        Assert.Equal(Appearance.Dark, new LaunchOptions { Appearance = Appearance.Dark }.Appearance);
        Assert.Contains(SettingsPane.Chat, SettingsPanes.All);
        Assert.Equal("Text & Chat", SettingsPane.Chat.Title());
        Assert.True(SettingsPane.Diagnostics.IsLive());
    }

    [Fact]
    public async Task TestModeIOPostsCommandsToItsContextAndReplaysLines()
    {
        var context = new QueueContext();
        var previous = SynchronizationContext.Current;
        TestModeIO io;
        var commands = new ConcurrentQueue<(string Line, int Thread)>();
        SynchronizationContext.SetSynchronizationContext(context);
        try
        {
            io = new TestModeIO(new TestControl("127.0.0.1", 0), (line, from) =>
            {
                commands.Enqueue((line, Environment.CurrentManagedThreadId));
                from.Reply($"neotest echo text={line}");
            }, () => commands.Enqueue(("<gone>", Environment.CurrentManagedThreadId)));
        }
        finally
        {
            SynchronizationContext.SetSynchronizationContext(previous);
        }
        using (io)
        {
            io.GoneGraceMs = 100;
            io.Say("neotest started pid=1");
            using var tcp = new TcpClient();
            await tcp.ConnectAsync(IPAddress.Loopback, io.Port);
            var stream = tcp.GetStream();
            using var reader = new StreamReader(stream, Encoding.UTF8);
            // A client first gets what was said before it came.
            Assert.Equal("neotest started pid=1", await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5)));
            await stream.WriteAsync(Encoding.UTF8.GetBytes("hello there\n"));
            // The command waits for the context: nothing runs until it is pumped.
            var item = await context.Next(TimeSpan.FromSeconds(5));
            Assert.True(commands.IsEmpty);
            item();
            Assert.True(commands.TryDequeue(out var c));
            Assert.Equal("hello there", c.Line);
            Assert.Equal(Environment.CurrentManagedThreadId, c.Thread);
            Assert.Equal("neotest echo text=hello there", await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5)));
            // The last client going away is the suite going away.
            tcp.Close();
            (await context.Next(TimeSpan.FromSeconds(5)))();
            Assert.True(commands.TryDequeue(out var gone));
            Assert.Equal("<gone>", gone.Line);
        }
    }

    /// <summary>A UI thread's context, pumped by hand.</summary>
    private sealed class QueueContext : SynchronizationContext
    {
        private readonly BlockingCollection<Action> _items = [];

        public override void Post(SendOrPostCallback d, object? state) => _items.Add(() => d(state));

        public Task<Action> Next(TimeSpan timeout) => Task.Run(() =>
            _items.TryTake(out var a, timeout) ? a : throw new TimeoutException("nothing posted"));
    }
}
