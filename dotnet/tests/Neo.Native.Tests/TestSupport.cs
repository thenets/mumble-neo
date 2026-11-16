using System.Numerics;
using Libneo.V1;
using Neo.V1;

namespace Neo.Native.Tests;

/// <summary>
/// Drains a client's event channel in the background and lets a test wait
/// for an event matching a predicate (each wait resumes after the last match).
/// </summary>
public sealed class EventTap
{
    private readonly List<LibNeoEvent> _events = [];
    private readonly SemaphoreSlim _signal = new(0);
    private int _from;

    public EventTap(INeoCore core)
    {
        Completion = Task.Run(async () =>
        {
            await foreach (var e in core.Events.ReadAllAsync())
            {
                lock (_events)
                {
                    _events.Add(e);
                }
                _signal.Release();
            }
            _signal.Release();
        });
    }

    /// <summary>Ends when the channel completes (the client was closed).</summary>
    public Task Completion { get; }

    public IReadOnlyList<LibNeoEvent> Snapshot()
    {
        lock (_events)
        {
            return [.. _events];
        }
    }

    public async Task<T> WaitFor<T>(Func<T, bool> match, int timeoutMs = 15_000) where T : LibNeoEvent
    {
        using var cts = new CancellationTokenSource(timeoutMs);
        while (true)
        {
            lock (_events)
            {
                for (var i = _from; i < _events.Count; i++)
                {
                    if (_events[i] is T t && match(t))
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
                var seen = string.Join("\n", Snapshot().Select(Describe));
                throw new TimeoutException($"no matching {typeof(T).Name} in {timeoutMs} ms; events:\n{seen}");
            }
        }
    }

    public Task<Status> WaitForPhase(Phase phase, int timeoutMs = 15_000) =>
        WaitFor<LibNeoEvent.StatusEvent>(s => s.Status.Phase == phase, timeoutMs).ContinueWith(t => t.Result.Status, TaskScheduler.Default);

    public async Task<ServerMessage> WaitForMessage(Func<ServerMessage, bool> match, int timeoutMs = 15_000)
    {
        var e = await WaitFor<LibNeoEvent.ServerMessageEvent>(m => match(m.Parse()), timeoutMs);
        return e.Parse();
    }

    public static string Describe(LibNeoEvent e) => e switch
    {
        LibNeoEvent.StatusEvent s => $"status {s.Status}",
        LibNeoEvent.ServerMessageEvent m => $"message {m.Parse().MsgCase}",
        LibNeoEvent.LogEvent l => $"log {l.Log.Subsystem}: {l.Log.Message}",
        LibNeoEvent.StatsEvent => "stats",
        LibNeoEvent.BlobEvent b => $"blob {b.Blob.Id} {b.Blob.EventCase}",
        _ => e.ToString(),
    };
}

/// <summary>A received frame, copied out of the callback.</summary>
public sealed record ReceivedVoice(uint Sender, byte Context, byte Flags, ushort Seq, Vector3? Pos, byte[] Opus, ulong RecvMonoNs, bool ViaStream)
{
    public static ReceivedVoice From(in CoreVoiceFrame f) =>
        new(f.Sender, f.Context, f.Flags, f.Seq, f.Pos, f.Opus.ToArray(), f.RecvMonoNs, f.ViaStream);
}

/// <summary>Collects every frame it is given (from any thread).</summary>
public sealed class VoiceCollector : ICoreVoiceReceiver
{
    private readonly List<ReceivedVoice> _frames = [];

    public void CoreVoice(in CoreVoiceFrame frame)
    {
        var r = ReceivedVoice.From(frame);
        lock (_frames)
        {
            _frames.Add(r);
        }
    }

    public IReadOnlyList<ReceivedVoice> Frames
    {
        get
        {
            lock (_frames)
            {
                return [.. _frames];
            }
        }
    }
}

/// <summary>A signer that counts its calls, or refuses.</summary>
public sealed class CountingSigner(ISigner inner, bool refuse = false) : ISigner
{
    private int _calls;

    public int Calls => Volatile.Read(ref _calls);

    public bool TrySign(ReadOnlySpan<byte> message, Span<byte> signature)
    {
        Interlocked.Increment(ref _calls);
        return !refuse && inner.TrySign(message, signature);
    }
}
