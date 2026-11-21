using Neo.Audio;
using Neo.Core;
using Neo.Native.Tests;

namespace Neo.Live.Tests;

/// <summary>
/// The server for the live tests: ServerFixture, plus a second channel
/// ("Side", made with the server's admin command) to join.
/// </summary>
public sealed class LiveServer : IAsyncLifetime
{
    public const string SideChannel = "Side";

    public ServerFixture Server { get; } = new();

    public string Address => Server.Address;

    public async Task InitializeAsync()
    {
        await Server.InitializeAsync();
        if (ServerFixture.Binary is not null) await Server.AdminAsync("channel", SideChannel);
    }

    public Task DisposeAsync() => Server.DisposeAsync();
}

[CollectionDefinition(Name)]
public sealed class LiveServerCollection : ICollectionFixture<LiveServer>
{
    public const string Name = "live server";
}

/// <summary>
/// One app's live stack (LiveStack: libneo client, voice port, audio
/// controller on a VirtualAudioBackend, LiveEngine) on its own SerialContext,
/// the app's UI thread. The test thread talks to it through On/OnAsync and
/// waits for events with WaitFor.
/// </summary>
public sealed class LiveClient : IAsyncDisposable
{
    private readonly SerialContext _ctx;
    private readonly List<EngineEvent> _events = [];
    private readonly SemaphoreSlim _signal = new(0);
    private readonly EcdsaIdentityKey _key;
    private int _from;

    private LiveClient(string name, SerialContext ctx, LiveStack stack, EcdsaIdentityKey key)
    {
        Name = name;
        _ctx = ctx;
        Stack = stack;
        _key = key;
    }

    public string Name { get; }
    public LiveStack Stack { get; }
    public LiveEngine Engine => Stack.Engine;
    public IdentityInfo Identity => _key.Info;

    public static async Task<LiveClient> Create(string name, VirtualDeviceOptions device, bool capture = true,
        Neo.Video.ICameraDevices? cameras = null)
    {
        var ctx = new SerialContext($"live-{name}");
        var key = IdentityStore.LoadOrCreate(new MemoryKeyStorage());
        var backend = new VirtualAudioBackend(device);
        var options = new AudioController.Options { CaptureEnabled = capture };
        LiveClient? client = null;
        var stack = await ctx.Invoke(() =>
        {
            var s = LiveStack.Make(key, "test", backend, options, clientName: "Neo.Live.Tests", cameras: cameras);
            s.Engine.OnLog = null;
            return s;
        });
        client = new LiveClient(name, ctx, stack, key);
        await ctx.Invoke(() => stack.Engine.Subscribe(client.Record));
        return client;
    }

    private void Record(EngineEvent e)
    {
        lock (_events) _events.Add(e);
        _signal.Release();
    }

    public IReadOnlyList<EngineEvent> Events
    {
        get
        {
            lock (_events) return [.. _events];
        }
    }

    /// <summary>Run f on the client's thread.</summary>
    public Task<T> On<T>(Func<LiveEngine, T> f) => _ctx.Invoke(() => f(Engine));

    public Task On(Action<LiveEngine> f) => _ctx.Invoke(() =>
    {
        f(Engine);
        return true;
    });

    public Task<T> OnAsync<T>(Func<LiveEngine, Task<T>> f) => _ctx.Run(() => f(Engine));

    /// <summary>The engine's mirror of the world, read on its thread.</summary>
    public Task<AppState> World() => On(e => e.World);

    /// <summary>The next event matching match after the last one returned.</summary>
    public async Task<T> WaitFor<T>(Func<T, bool>? match = null, int timeoutMs = 20_000) where T : EngineEvent
    {
        using var cts = new CancellationTokenSource(timeoutMs);
        while (true)
        {
            lock (_events)
            {
                for (var i = _from; i < _events.Count; i++)
                {
                    if (_events[i] is T t && (match is null || match(t)))
                    {
                        _from = i + 1;
                        return t;
                    }
                }
            }
            try
            {
                await _signal.WaitAsync(cts.Token);
            }
            catch (OperationCanceledException)
            {
                throw new TimeoutException($"{Name}: no matching {typeof(T).Name} in {timeoutMs} ms; events:\n" +
                    string.Join("\n", Events.TakeLast(40).Select(Describe)));
            }
        }
    }

    /// <summary>Polls the engine's world until it satisfies ok.</summary>
    public async Task<AppState> WaitForWorld(Func<AppState, bool> ok, string what, int timeoutMs = 20_000)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (true)
        {
            var w = await World();
            if (ok(w)) return w;
            if (DateTime.UtcNow > deadline)
            {
                throw new TimeoutException($"{Name}: {what} not seen in {timeoutMs} ms; status {await On(e => e.Status)}; events:\n" +
                    string.Join("\n", Events.TakeLast(40).Select(Describe)));
            }
            await Task.Delay(50);
        }
    }

    public Task<ConnectionStatus.Connected> WaitConnected(int timeoutMs = 20_000) =>
        WaitFor<EngineEvent.Status>(s => s.Value is ConnectionStatus.Connected, timeoutMs)
            .ContinueWith(t => (ConnectionStatus.Connected)t.Result.Value, TaskScheduler.Default);

    /// <summary>TOFU as the app does it: the first attempt stops on the certificate, the second pins it.</summary>
    public async Task<UntrustedCert> JoinWithTofu(string address, uint? lastChannel = null)
    {
        await On(e => e.Connect(new ConnectOptions(address, Name, LastChannel: lastChannel)));
        var ask = await WaitFor<EngineEvent.UntrustedCert>();
        await WaitFor<EngineEvent.Status>(s => s.Value is ConnectionStatus.Idle { Error.Code: ErrorCode.CertUntrusted });
        await Join(address, ask.Cert.Fingerprint, lastChannel);
        return ask.Cert;
    }

    public async Task<ConnectionStatus.Connected> Join(string address, string pin, uint? lastChannel = null)
    {
        await On(e => e.Connect(new ConnectOptions(address, Name, LastChannel: lastChannel, PinnedCert: pin)));
        return await WaitConnected();
    }

    public static string Describe(EngineEvent e) => e switch
    {
        EngineEvent.Server s => $"server {s.Event.GetType().Name}",
        EngineEvent.Level => "level",
        _ => e.ToString(),
    };

    public async ValueTask DisposeAsync()
    {
        await _ctx.Invoke(() =>
        {
            Stack.Dispose();
            return true;
        });
        _key.Dispose();
        _ctx.Dispose();
        _signal.Dispose();
    }
}
