// Regression guard for switching audio devices during a call: the
// controller's rebuild path (AudioController.RebuildEngine: stop and dispose
// the running device pair, open and start the next) driven hard, over fake
// devices that run on their own threads at real-time pace, the way WASAPI's
// event-driven streams (Neo.Platform) and the Linux backends do.
//
// Why: the native Mac client crashed when a user changed the input device
// mid-call (its old engine was released while the OS audio unit was still
// notifying it). The same storm, here for the portable layer every
// Windows and Linux build runs: many switches of input and output with
// varied gaps (none at all, a few ms, while audio flows), the devices' own
// "configuration changed" and the endpoint watcher's notifications arriving
// from other threads in the middle, devices removed while in use and added
// back, the default moving, a device lost while it starts.
//
// What it checks:
//   - nothing throws (on the UI thread, a device thread or a dispatched action),
//     and nothing hangs (every UI-thread call has a deadline);
//   - at most one device pair runs, and at most one device thread is inside a
//     capture or a render callback, at any moment (the capture ring and the
//     mixer are single-producer / single-consumer);
//   - every replaced device was stopped and disposed exactly once, and none
//     was started, stopped or read after its disposal;
//   - the device in use is the last one chosen (or the default it falls back to),
//   - and audio still flows through it: each fake input plays its own tone,
//     which goes through TX, Opus, local loopback, the decoder and the mixer,
//     and must come out of the chosen output device.
//
//   NEO_STRESS_ROUNDS  switches in the storm (default 150)
//   NEO_STRESS_SEED    the schedule's seed (default: random, printed)

using System.Collections.Concurrent;
using System.Diagnostics;
using Xunit.Abstractions;

namespace Neo.Audio.Tests;

[Collection("device-switch")]
public class DeviceSwitchStressTests(ITestOutputHelper output)
{
    private static readonly TimeSpan Deadline = TimeSpan.FromSeconds(20);

    /// <summary>
    /// Many switches of input and output, with every kind of gap, while audio
    /// flows, with device-side notifications and removals from other threads.
    /// </summary>
    [Fact]
    public void ARebuildStormLeavesTheLastChosenDevicesRunningWithAudio()
    {
        var rounds = int.TryParse(Environment.GetEnvironmentVariable("NEO_STRESS_ROUNDS"), out var r) && r > 0 ? r : 150;
        var seed = int.TryParse(Environment.GetEnvironmentVariable("NEO_STRESS_SEED"), out var s) ? s : Random.Shared.Next();
        output.WriteLine($"STRESS seed {seed} rounds {rounds}");
        var rng = new Random(seed);
        using var rig = new Rig();
        using var ui = new UiThread();
        var c = Start(rig, ui);
        try
        {
            string?[] inputs = [null, "in-A", "in-B", "in-C"];
            string?[] outputs = [null, "out-X", "out-Y"];
            string? lastIn = null, lastOut = null;
            var removed = new HashSet<string>();
            var watch = Stopwatch.StartNew();
            for (var i = 0; i < rounds; i++)
            {
                switch (rng.Next(10))
                {
                    case < 4:
                        lastIn = inputs[rng.Next(inputs.Length)];
                        var pickIn = lastIn;
                        Act(ui, rng, () => c.SetInputDevice(pickIn));
                        break;
                    case < 8:
                        lastOut = outputs[rng.Next(outputs.Length)];
                        var pickOut = lastOut;
                        Act(ui, rng, () => c.SetOutputDevice(pickOut));
                        break;
                    case 8:
                        // The running device reports a change (format, endpoint lost) from its own thread.
                        rig.RaiseChangeOnRunning();
                        break;
                    default:
                        // A device comes or goes, or only the endpoint watcher fires.
                        var id = new[] { "in-B", "in-C", "out-Y" }[rng.Next(3)];
                        if (removed.Remove(id)) rig.Add(id);
                        else if (rng.Next(2) == 0 && removed.Add(id)) rig.Remove(id);
                        else rig.Notify();
                        break;
                }
                // The gap before the next switch.
                switch (rng.Next(5))
                {
                    case 0: break; // back to back: the next one is queued behind this one
                    case 1: Thread.Sleep(rng.Next(1, 5)); break;
                    case 2: Thread.Sleep(rng.Next(5, 30)); break;
                    case 3: ui.Invoke(() => { }, Deadline); break; // right after the rebuild
                    default: Thread.Sleep(rng.Next(60, 200)); break; // audio flows a while
                }
            }
            foreach (var id in removed) rig.Add(id);
            Settle(ui);
            output.WriteLine($"STRESS {rounds} rounds in {watch.Elapsed.TotalSeconds:F1} s, {rig.Opened.Count} devices opened, " +
                             $"max running {rig.MaxRunning}, max in capture {rig.MaxInCapture}, max in render {rig.MaxInRender}");

            var wantIn = lastIn ?? Rig.DefaultIn;
            var wantOut = lastOut ?? Rig.DefaultOut;
            CheckInvariants(rig, ui, c);
            var report = ui.Invoke(() => c.EngineReport, Deadline);
            Assert.Equal(wantIn, report?.InputDeviceId);
            Assert.Equal(wantOut, report?.OutputDeviceId);
            AssertHears(rig, wantOut, wantIn);
        }
        finally
        {
            Finish(rig, ui, c);
        }
    }

    /// <summary>
    /// The chosen input and output go away while in use (the device reports
    /// the loss from its thread, the watcher fires): the controller falls back
    /// to the defaults with audio; they come back: it returns to them; the
    /// default moves: a "System default" choice follows it.
    /// </summary>
    [Fact]
    public void RemovedDevicesFallBackToTheDefaultAndComeBack()
    {
        using var rig = new Rig();
        using var ui = new UiThread();
        var c = Start(rig, ui);
        try
        {
            ui.Invoke(() =>
            {
                c.SetInputDevice("in-B");
                c.SetOutputDevice("out-Y");
            }, Deadline);
            AssertHears(rig, "out-Y", "in-B");

            rig.Remove("in-B");
            Settle(ui);
            CheckInvariants(rig, ui, c);
            Assert.Equal(Rig.DefaultIn, ui.Invoke(() => c.EngineReport?.InputDeviceId, Deadline));
            AssertHears(rig, "out-Y", Rig.DefaultIn);

            rig.Remove("out-Y");
            Settle(ui);
            CheckInvariants(rig, ui, c);
            Assert.Equal(Rig.DefaultOut, ui.Invoke(() => c.EngineReport?.OutputDeviceId, Deadline));
            AssertHears(rig, Rig.DefaultOut, Rig.DefaultIn);

            rig.Add("in-B");
            rig.Add("out-Y");
            Settle(ui);
            CheckInvariants(rig, ui, c);
            AssertHears(rig, "out-Y", "in-B");

            // "System default" follows the default when it moves.
            ui.Invoke(() => c.SetInputDevice(null), Deadline);
            rig.SetDefaultInput("in-C");
            Settle(ui);
            CheckInvariants(rig, ui, c);
            Assert.Equal("in-C", ui.Invoke(() => c.EngineReport?.InputDeviceId, Deadline));
            AssertHears(rig, "out-Y", "in-C");
        }
        finally
        {
            Finish(rig, ui, c);
        }
    }

    /// <summary>
    /// The device picked is lost while it starts (it reports the change during
    /// Start, before Start returns). The controller must still rebuild: the
    /// contract lets ConfigurationChanged fire on any thread at any time, and a
    /// lost notification leaves the call silent on a dead device.
    /// </summary>
    [Fact]
    public void ADeviceLostWhileStartingIsRebuilt()
    {
        using var rig = new Rig();
        using var ui = new UiThread();
        var c = Start(rig, ui);
        try
        {
            AssertHears(rig, Rig.DefaultOut, Rig.DefaultIn);
            rig.LoseNextStart = true;
            ui.Invoke(() => c.SetInputDevice("in-C"), Deadline);
            Settle(ui);
            CheckInvariants(rig, ui, c);
            Assert.Equal("in-C", ui.Invoke(() => c.EngineReport?.InputDeviceId, Deadline));
            AssertHears(rig, Rig.DefaultOut, "in-C");
        }
        finally
        {
            Finish(rig, ui, c);
        }
    }

    /// <summary>
    /// A device that refuses to open (in use by another app) on a switch: no
    /// exception leaves the controller, it says why, nothing keeps running
    /// half-built, and the next pick works.
    /// </summary>
    [Fact]
    public void ARefusedDeviceIsReportedAndTheNextPickWorks()
    {
        using var rig = new Rig();
        using var ui = new UiThread();
        var c = Start(rig, ui);
        try
        {
            rig.Refuse("in-C");
            ui.Invoke(() => c.SetInputDevice("in-C"), Deadline);
            Settle(ui);
            Assert.Contains("in use", ui.Invoke(() => c.LastError, Deadline) ?? "");
            Assert.Equal(0, rig.Running);
            CheckInvariants(rig, ui, c, expectRunning: false);
            ui.Invoke(() => c.SetInputDevice("in-B"), Deadline);
            Settle(ui);
            Assert.Null(ui.Invoke(() => c.LastError, Deadline));
            CheckInvariants(rig, ui, c);
            AssertHears(rig, Rig.DefaultOut, "in-B");
        }
        finally
        {
            Finish(rig, ui, c);
        }
    }

    // The controller as the app runs it: built and driven on one UI thread,
    // device notifications marshalled back to it (AudioBridge's Dispatch), the
    // level poll every 50 ms, the TX and decode threads running, the voice
    // looped locally.

    private static AudioController Start(Rig rig, UiThread ui) => ui.Invoke(() =>
    {
        var c = new AudioController(new LoopbackVoicePort(5), rig, new AudioController.Options());
        c.Dispatch = ui.Post;
        ui.Tick = c.Sample;
        c.SetAutoAudio(false);
        c.SetMode(GateMode.Ptt);
        c.PttDown();
        c.SetLocalLoopback(true);
        c.Start();
        return c;
    }, Deadline);

    private static void Finish(Rig rig, UiThread ui, AudioController c)
    {
        ui.Invoke(() =>
        {
            ui.Tick = null;
            c.Dispose();
        }, Deadline);
        Settle(ui);
        Assert.Equal(0, rig.Running);
        foreach (var d in rig.Opened) Assert.True(d.Disposes == 1, $"{d} disposed {d.Disposes} times");
        Assert.Empty(rig.Violations);
        Assert.Empty(ui.Errors);
    }

    /// <summary>Run a switch on the UI thread: waited for, or (back to back) only queued.</summary>
    private static void Act(UiThread ui, Random rng, Action a)
    {
        if (rng.Next(3) == 0) ui.Post(a);
        else ui.Invoke(a, Deadline);
    }

    /// <summary>Let notifications already raised land and their rebuilds run (they chain through the UI queue).</summary>
    private static void Settle(UiThread ui)
    {
        for (var i = 0; i < 4; i++)
        {
            Thread.Sleep(100);
            ui.Invoke(() => { }, Deadline);
        }
    }

    private static void CheckInvariants(Rig rig, UiThread ui, AudioController c, bool expectRunning = true)
    {
        Assert.Empty(ui.Errors);
        Assert.Empty(rig.Violations);
        Assert.True(rig.MaxRunning <= 1, $"{rig.MaxRunning} device pairs ran at once");
        Assert.True(rig.MaxInCapture <= 1, $"{rig.MaxInCapture} capture callbacks ran at once");
        Assert.True(rig.MaxInRender <= 1, $"{rig.MaxInRender} render callbacks ran at once");
        var (running, report, error) = ui.Invoke(() => (c.Running, c.EngineReport, c.LastError), Deadline);
        Assert.True(running);
        var live = rig.Opened.Where(d => d.Disposes == 0).ToList();
        if (!expectRunning)
        {
            Assert.Empty(live);
            return;
        }
        Assert.Null(error);
        // Exactly one device pair is open, it runs, and it is the controller's.
        var current = Assert.Single(live);
        Assert.True(current.Started, $"{current} is open but not started");
        Assert.Same(current.ReportUnchecked, report);
        foreach (var d in rig.Opened.Where(d => d != current))
        {
            Assert.True(d.Disposes == 1, $"{d} replaced but disposed {d.Disposes} times");
            Assert.True(!d.Started || d.Stopped, $"{d} replaced while still running");
        }
    }

    /// <summary>The input's tone comes out of the output device (polled: the pipeline takes a moment to fill).</summary>
    private void AssertHears(Rig rig, string outputId, string inputId)
    {
        var hz = Rig.ToneOf(inputId);
        var watch = Stopwatch.StartNew();
        var best = 0.0;
        while (watch.Elapsed < TimeSpan.FromSeconds(10))
        {
            Thread.Sleep(100);
            var dev = rig.Opened.LastOrDefault(d => d.Disposes == 0 && d.OutputId == outputId);
            if (dev is null) continue;
            var tail = dev.RenderTail(0.3);
            if (tail.Length < dev.OutputRate * 0.3) continue;
            var purity = Goertzel.WindowedPurity(tail, hz, dev.OutputRate, (int)(dev.OutputRate / 50));
            var rms = Signals.RmsOf(tail);
            best = Math.Max(best, purity);
            if (purity > 0.7 && rms > 0.05)
            {
                output.WriteLine($"heard {inputId} ({hz} Hz) on {outputId} after {watch.ElapsedMilliseconds} ms: purity {purity:F2} rms {rms:F3}");
                return;
            }
        }
        Assert.Fail($"{outputId} does not play {inputId}'s {hz} Hz (best purity {best:F2}); opened: {string.Join(", ", rig.Opened)}");
    }

    // ---- the fakes ----

    /// <summary>
    /// The UI thread: runs posted actions in order, and the tick (the level
    /// poll) every 50 ms. Invoke waits with a deadline, so a deadlock fails
    /// the test instead of hanging it.
    /// </summary>
    private sealed class UiThread : IDisposable
    {
        private readonly BlockingCollection<Action> _queue = [];
        private readonly Thread _thread;

        public ConcurrentQueue<Exception> Errors { get; } = new();
        public Action? Tick { get; set; }

        public UiThread()
        {
            _thread = new Thread(Run) { Name = "test.ui", IsBackground = true };
            _thread.Start();
        }

        public void Post(Action a)
        {
            try
            {
                _queue.Add(a);
            }
            catch (InvalidOperationException)
            {
                // Closed: the test is over; a late notification is dropped, as a dispatcher would.
            }
        }

        public T Invoke<T>(Func<T> f, TimeSpan deadline)
        {
            using var done = new ManualResetEventSlim();
            T result = default!;
            Exception? error = null;
            Post(() =>
            {
                try
                {
                    result = f();
                }
                catch (Exception e)
                {
                    error = e;
                }
                finally
                {
                    done.Set();
                }
            });
            if (!done.Wait(deadline)) throw new TimeoutException($"the UI thread did not answer within {deadline.TotalSeconds} s (deadlock?)");
            if (error is not null) throw new InvalidOperationException("on the UI thread: " + error.Message, error);
            return result;
        }

        public void Invoke(Action a, TimeSpan deadline) => Invoke(() =>
        {
            a();
            return 0;
        }, deadline);

        private void Run()
        {
            var next = Stopwatch.GetTimestamp();
            while (!_queue.IsCompleted)
            {
                var wait = Math.Max(0, (int)Stopwatch.GetElapsedTime(Stopwatch.GetTimestamp(), next).TotalMilliseconds);
                try
                {
                    if (_queue.TryTake(out var a, wait)) a();
                    if (Stopwatch.GetTimestamp() >= next)
                    {
                        Tick?.Invoke();
                        next = Stopwatch.GetTimestamp() + Stopwatch.Frequency / 20;
                    }
                }
                catch (InvalidOperationException) when (_queue.IsCompleted)
                {
                    return;
                }
                catch (Exception e)
                {
                    Errors.Enqueue(e);
                }
            }
        }

        public void Dispose()
        {
            _queue.CompleteAdding();
            _thread.Join(Deadline);
        }
    }

    /// <summary>One fake endpoint: an input plays its own tone.</summary>
    private sealed class Endpoint(string id, bool input, int rate, int channels)
    {
        public string Id { get; } = id;
        public bool Input { get; } = input;
        public int Rate { get; } = rate;
        public int Channels { get; } = channels;
        public volatile bool Present = true;
    }

    /// <summary>
    /// The fake backend: endpoints that come and go, a default per direction,
    /// the watcher (notifications on the thread pool, as MMDevice's), and the
    /// accounting of every device pair it opened.
    /// </summary>
    private sealed class Rig : IAudioBackend, IDisposable
    {
        public const string DefaultIn = "in-A";
        public const string DefaultOut = "out-X";

        private readonly Lock _lock = new();
        private readonly Dictionary<string, Endpoint> _endpoints = new()
        {
            ["in-A"] = new("in-A", true, 48_000, 1),
            ["in-B"] = new("in-B", true, 44_100, 2),
            ["in-C"] = new("in-C", true, 16_000, 1),
            ["out-X"] = new("out-X", false, 48_000, 2),
            ["out-Y"] = new("out-Y", false, 44_100, 1),
        };
        private readonly List<Action> _observers = [];
        private readonly List<FakeDevice> _opened = [];
        private readonly HashSet<string> _refused = [];
        private string _defaultIn = DefaultIn;
        private int _running, _maxRunning, _inCapture, _maxInCapture, _inRender, _maxInRender;
        private volatile bool _closed;

        public ConcurrentQueue<string> Violations { get; } = new();
        public volatile bool LoseNextStart;

        public static double ToneOf(string inputId) => inputId switch
        {
            "in-A" => 500,
            "in-B" => 700,
            _ => 900,
        };

        public IReadOnlyList<FakeDevice> Opened
        {
            get
            {
                lock (_lock) return [.. _opened];
            }
        }

        public int Running => Volatile.Read(ref _running);
        public int MaxRunning => Volatile.Read(ref _maxRunning);
        public int MaxInCapture => Volatile.Read(ref _maxInCapture);
        public int MaxInRender => Volatile.Read(ref _maxInRender);

        public IReadOnlyList<AudioDeviceInfo> Devices()
        {
            lock (_lock)
            {
                return _endpoints.Values.Where(e => e.Present)
                    .Select(e => new AudioDeviceInfo(e.Id, e.Id, e.Input ? e.Channels : 0, e.Input ? 0 : e.Channels, e.Rate)).ToList();
            }
        }

        public IAudioDevice Open(AudioEngineConfig config)
        {
            var notes = new List<string>();
            Endpoint Resolve(string? id, bool input)
            {
                lock (_lock)
                {
                    if (id is not null && _endpoints.TryGetValue(id, out var e) && e.Present && e.Input == input) return e;
                    if (id is not null) notes.Add($"{id} is not available; using the default");
                    return _endpoints[input ? _defaultIn : DefaultOut];
                }
            }
            var output = Resolve(config.OutputId, false);
            var input = config.CaptureEnabled ? Resolve(config.InputId, true) : null;
            lock (_lock)
            {
                if (input is not null && _refused.Contains(input.Id)) throw new AudioDeviceException($"{input.Id} is in use by another app");
                var d = new FakeDevice(this, input, output, notes, LoseNextStart);
                LoseNextStart = false;
                _opened.Add(d);
                return d;
            }
        }

        public IDisposable Observe(Action onChange)
        {
            lock (_lock) _observers.Add(onChange);
            return new Unobserve(this, onChange);
        }

        private sealed class Unobserve(Rig rig, Action a) : IDisposable
        {
            public void Dispose()
            {
                lock (rig._lock) rig._observers.Remove(a);
            }
        }

        /// <summary>The watcher fires (thread pool), as for an arrival, a removal or a new default.</summary>
        public void Notify()
        {
            Action[] all;
            lock (_lock) all = [.. _observers];
            foreach (var a in all) ThreadPool.QueueUserWorkItem(_ => a());
        }

        public void Remove(string id)
        {
            _endpoints[id].Present = false;
            foreach (var d in Opened.Where(d => d.Disposes == 0 && (d.InputId == id || d.OutputId == id))) d.Lose();
            Notify();
        }

        public void Add(string id)
        {
            _endpoints[id].Present = true;
            Notify();
        }

        public void SetDefaultInput(string id)
        {
            lock (_lock) _defaultIn = id;
            Notify();
        }

        public void Refuse(string id)
        {
            lock (_lock) _refused.Add(id);
        }

        public void RaiseChangeOnRunning()
        {
            foreach (var d in Opened.Where(d => d.Disposes == 0)) d.RaiseChange();
        }

        public void Started()
        {
            var n = Interlocked.Increment(ref _running);
            Max(ref _maxRunning, n);
        }

        public void StoppedOne() => Interlocked.Decrement(ref _running);

        public void EnterCallback(bool capture)
        {
            if (capture) Max(ref _maxInCapture, Interlocked.Increment(ref _inCapture));
            else Max(ref _maxInRender, Interlocked.Increment(ref _inRender));
        }

        public void LeaveCallback(bool capture)
        {
            if (capture) Interlocked.Decrement(ref _inCapture);
            else Interlocked.Decrement(ref _inRender);
        }

        private static void Max(ref int max, int n)
        {
            int m;
            while ((m = Volatile.Read(ref max)) < n && Interlocked.CompareExchange(ref max, n, m) != m) { }
        }

        public bool Closed => _closed;

        public void Dispose()
        {
            _closed = true;
            foreach (var d in Opened) d.ForceStop();
        }
    }

    /// <summary>
    /// One device pair, as WASAPI's: a capture thread and a render thread, each
    /// calling its callback once per 10 ms period; Stop returns once neither
    /// runs a callback any more; ConfigurationChanged from any thread.
    /// </summary>
    private sealed class FakeDevice : IAudioDevice
    {
        private static int s_serial;
        private readonly Rig _rig;
        private readonly Endpoint? _input;
        private readonly Endpoint _output;
        private readonly bool _loseOnStart;
        private readonly int _serial = Interlocked.Increment(ref s_serial);
        private readonly Lock _lock = new();
        private readonly float[] _tail;
        private int _tailAt;
        private long _tailCount;
        private volatile IAudioCallbacks? _callbacks;
        private volatile bool _dead;
        private ManualResetEventSlim? _stop;
        private Thread? _captureThread, _renderThread;
        private int _disposes;
        private int _stopping;

        public FakeDevice(Rig rig, Endpoint? input, Endpoint output, List<string> notes, bool loseOnStart)
        {
            _rig = rig;
            _input = input;
            _output = output;
            _loseOnStart = loseOnStart;
            _tail = new float[output.Rate];
            ReportUnchecked = new AudioEngineReport
            {
                InputDeviceId = input?.Id,
                OutputDeviceId = output.Id,
                InputRate = input?.Rate ?? 0,
                InputChannels = input?.Channels ?? 0,
                OutputRate = output.Rate,
                OutputChannels = output.Channels,
                Processing = "fake",
                Notes = notes,
            };
            MaxFramesPerCallback = Math.Max(output.Rate, input?.Rate ?? 0) / 100;
        }

        public string? InputId => _input?.Id;
        public string OutputId => _output.Id;
        public int OutputRate => _output.Rate;
        public int Disposes => Volatile.Read(ref _disposes);
        public bool Started { get; private set; }
        public bool Stopped { get; private set; }

        /// <summary>The report, without counting as a use (the test's own reads).</summary>
        public AudioEngineReport ReportUnchecked { get; }

        public AudioEngineReport Report
        {
            get
            {
                Use("Report");
                return ReportUnchecked;
            }
        }

        public int MaxFramesPerCallback { get; }

        public event Action? ConfigurationChanged;

        private void Use(string what)
        {
            if (Disposes > 0) _rig.Violations.Enqueue($"{this}: {what} after Dispose");
        }

        public void Start(IAudioCallbacks callbacks)
        {
            Use("Start");
            if (Started) return;
            Started = true;
            _callbacks = callbacks;
            _stop = new ManualResetEventSlim();
            _rig.Started();
            if (_input is not null) _captureThread = Spawn("capture", CaptureLoop);
            _renderThread = Spawn("render", RenderLoop);
            if (_loseOnStart)
            {
                // Lost before Start returns: no more audio, and the owner is told now.
                _dead = true;
                ConfigurationChanged?.Invoke();
            }
        }

        private Thread Spawn(string what, Action loop)
        {
            var t = new Thread(() =>
            {
                try
                {
                    loop();
                }
                catch (Exception e)
                {
                    _rig.Violations.Enqueue($"{this} {what} thread: {e}");
                }
            })
            { Name = $"fake.{what}.{_serial}", IsBackground = true };
            t.Start();
            return t;
        }

        public void Stop()
        {
            Use("Stop");
            StopCore();
        }

        private void StopCore()
        {
            if (!Started || Stopped) return;
            if (Interlocked.Exchange(ref _stopping, 1) != 0) return;
            _stop!.Set();
            _captureThread?.Join();
            _renderThread?.Join();
            _callbacks = null;
            Stopped = true;
            _rig.StoppedOne();
        }

        /// <summary>The rig is torn down: stop threads a broken test left running.</summary>
        public void ForceStop() => StopCore();

        public void Dispose()
        {
            if (Interlocked.Increment(ref _disposes) > 1)
            {
                _rig.Violations.Enqueue($"{this}: disposed again");
                return;
            }
            StopCore();
        }

        /// <summary>The endpoint went away: callbacks stop coming, and the owner is told from another thread.</summary>
        public void Lose()
        {
            _dead = true;
            RaiseChange();
        }

        public void RaiseChange() => ThreadPool.QueueUserWorkItem(_ => ConfigurationChanged?.Invoke());

        private void CaptureLoop()
        {
            var e = _input!;
            var frames = e.Rate / 100;
            var buf = new float[frames * e.Channels];
            var sine = new SineSource(Rig.ToneOf(e.Id), 0.3f, e.Rate);
            var mono = new float[frames];
            while (!_stop!.Wait(10))
            {
                if (_dead || _rig.Closed) continue;
                var cb = _callbacks;
                if (cb is null) continue;
                sine.Fill(mono);
                for (var i = 0; i < frames; i++)
                {
                    for (var ch = 0; ch < e.Channels; ch++) buf[i * e.Channels + ch] = mono[i];
                }
                _rig.EnterCallback(capture: true);
                try
                {
                    cb.Capture(buf, frames, e.Channels);
                }
                finally
                {
                    _rig.LeaveCallback(capture: true);
                }
            }
        }

        private void RenderLoop()
        {
            var e = _output;
            var frames = e.Rate / 100;
            var buf = new float[frames * e.Channels];
            while (!_stop!.Wait(10))
            {
                if (_dead || _rig.Closed) continue;
                var cb = _callbacks;
                if (cb is null) continue;
                _rig.EnterCallback(capture: false);
                try
                {
                    cb.Render(buf, frames, e.Channels);
                }
                finally
                {
                    _rig.LeaveCallback(capture: false);
                }
                lock (_lock)
                {
                    for (var i = 0; i < frames; i++)
                    {
                        _tail[_tailAt] = buf[i * e.Channels];
                        _tailAt = (_tailAt + 1) % _tail.Length;
                    }
                    _tailCount += frames;
                }
            }
        }

        /// <summary>The last seconds rendered (channel 0).</summary>
        public float[] RenderTail(double seconds)
        {
            lock (_lock)
            {
                var n = (int)Math.Min(Math.Min(_tailCount, _tail.Length), seconds * _output.Rate);
                var o = new float[n];
                for (var i = 0; i < n; i++) o[i] = _tail[(_tailAt - n + i + _tail.Length) % _tail.Length];
                return o;
            }
        }

        public override string ToString() => $"#{_serial} {_input?.Id ?? "-"}/{_output.Id}" + (_dead ? " (lost)" : "");
    }
}
