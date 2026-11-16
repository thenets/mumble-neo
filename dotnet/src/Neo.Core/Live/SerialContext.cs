// A thread of its own with a SynchronizationContext that runs posted work in
// order: the "main actor" for hosts without a UI dispatcher (host tests, a
// headless runner). The app uses WinUI's DispatcherQueue context instead.
// Engines, their schedulers and AudioBridge post their callbacks to the
// context current where they are constructed, so build them inside Run.

using System.Collections.Concurrent;

namespace Neo.Core;

public sealed class SerialContext : SynchronizationContext, IDisposable
{
    private readonly BlockingCollection<(SendOrPostCallback Callback, object? State)> _queue = [];
    private readonly Thread _thread;
    private readonly List<Exception> _errors = [];

    public SerialContext(string name = "neo.serial")
    {
        _thread = new Thread(Loop) { Name = name, IsBackground = true };
        _thread.Start();
    }

    /// <summary>Exceptions thrown by posted work (each is caught so the loop goes on).</summary>
    public IReadOnlyList<Exception> Errors
    {
        get
        {
            lock (_errors) return [.. _errors];
        }
    }

    public bool IsCurrent => Thread.CurrentThread == _thread;

    private void Loop()
    {
        SetSynchronizationContext(this);
        foreach (var (callback, state) in _queue.GetConsumingEnumerable())
        {
            try
            {
                callback(state);
            }
            catch (Exception e)
            {
                lock (_errors) _errors.Add(e);
            }
        }
    }

    public override void Post(SendOrPostCallback d, object? state)
    {
        try
        {
            _queue.Add((d, state));
        }
        catch (InvalidOperationException)
        {
            // Disposed: late timer callbacks and continuations are dropped.
        }
    }

    public override void Send(SendOrPostCallback d, object? state)
    {
        if (IsCurrent)
        {
            d(state);
            return;
        }
        using var done = new ManualResetEventSlim();
        Exception? error = null;
        Post(_ =>
        {
            try
            {
                d(state);
            }
            catch (Exception e)
            {
                error = e;
            }
            finally
            {
                done.Set();
            }
        }, null);
        done.Wait();
        if (error is not null) throw new InvalidOperationException("posted work failed", error);
    }

    public override SynchronizationContext CreateCopy() => this;

    /// <summary>Run f on the context; the task ends with the one f returns.</summary>
    public Task<T> Run<T>(Func<Task<T>> f)
    {
        var tcs = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
        Post(async _ =>
        {
            try
            {
                tcs.SetResult(await f());
            }
            catch (Exception e)
            {
                tcs.SetException(e);
            }
        }, null);
        return tcs.Task;
    }

    public Task Run(Func<Task> f) => Run(async () =>
    {
        await f();
        return true;
    });

    /// <summary>Run a synchronous f on the context.</summary>
    public Task<T> Invoke<T>(Func<T> f) => Run(() => Task.FromResult(f()));

    public void Dispose()
    {
        _queue.CompleteAdding();
        if (!IsCurrent) _thread.Join();
    }
}
