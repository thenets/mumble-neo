// Switching audio devices during a call, on the real WASAPI backend: the
// Windows half of the portable stress test (dotnet/tests/Neo.Audio.Tests/
// DeviceSwitchStressTests.cs, which drives the controller over fake devices
// and covers removals and losses). Here every rebuild opens and tears down
// real shared-mode streams, their event threads and COM objects, the
// communications APO's services or the Voice Capture DSP's own thread, so a
// teardown race in Neo.Platform shows up as a crash, a hang or an error.
//
// The AudioController runs as the app runs it: on one UI thread, with device
// notifications marshalled back to it, the level poll every 50 ms, the TX
// and decode threads running, the microphone looped locally (push to talk
// held). Output volume 0: the endpoint only ever gets silence (inaudible;
// the VM's "Line In" captures silence anyway). The storm switches between
// "System default", each active endpoint by ID and one that does not exist
// (the fallback), and toggles echo cancellation and noise suppression (RAW
// or default processing, the APO, the DSP), with no gap, a few ms, right
// after the rebuild, or while audio flows. It checks what the portable test
// checks that real devices allow: nothing throws or hangs, one device pair
// at a time, every replaced one stopped and disposed exactly once and never
// used after, no callback once Stop returned, the last chosen devices in
// use, and both directions flowing afterwards (render callbacks, captured
// frames encoded and looped back).
//
// The VM has one endpoint each way (Intel HDA "Speakers" and "Line In"), so
// switching there is between the default and the same endpoint by ID: real
// teardowns and rebuilds, but not two different devices.
//
//   NEO_STRESS_ROUNDS  switches (default 60)
//   NEO_STRESS_SEED    the schedule's seed (default: random, printed)

using System.Collections.Concurrent;
using System.Diagnostics;
using Neo.Audio;
using Neo.Platform.Audio;
using Xunit.Abstractions;

namespace Neo.Platform.Tests;

[Collection("devices")]
public class DeviceSwitchTests(ITestOutputHelper output)
{
    private static readonly TimeSpan Deadline = TimeSpan.FromSeconds(30);
    private const string Gone = "{0.0.0.00000000}.{00000000-0000-0000-0000-00000000dead}";

    [AudioFact]
    public void SwitchingDevicesDuringACallKeepsTheAudioRunning()
    {
        var rounds = int.TryParse(Environment.GetEnvironmentVariable("NEO_STRESS_ROUNDS"), out var r) && r > 0 ? r : 60;
        var seed = int.TryParse(Environment.GetEnvironmentVariable("NEO_STRESS_SEED"), out var s) ? s : Random.Shared.Next();
        output.WriteLine($"STRESS seed {seed} rounds {rounds}");
        var rng = new Random(seed);

        var wasapi = new WasapiBackend();
        var all = wasapi.Devices();
        foreach (var d in all) output.WriteLine($"{(d.HasInput ? "in " : "out")} {d.Name} id={d.Id}");
        var defIn = wasapi.DefaultDeviceId(input: true)!;
        var defOut = wasapi.DefaultDeviceId(input: false)!;
        string?[] inputs = [null, .. all.Where(d => d.HasInput).Select(d => d.Id), Gone];
        string?[] outputs = [null, .. all.Where(d => d.HasOutput).Select(d => d.Id), Gone];

        var probe = new ProbeBackend(wasapi);
        var port = new LoopbackVoicePort(5);
        using var ui = new UiThread();
        var c = ui.Invoke(() =>
        {
            var ctl = new AudioController(port, probe, new AudioController.Options());
            ctl.Dispatch = ui.Post;
            ui.Tick = ctl.Sample;
            ctl.SetOutputVolume(0);
            ctl.SetAutoAudio(false);
            ctl.SetMode(GateMode.Ptt);
            ctl.PttDown();
            ctl.SetLocalLoopback(true);
            ctl.Start();
            return ctl;
        }, Deadline);
        try
        {
            string? lastIn = null, lastOut = null;
            bool ec = true, ns = true;
            var watch = Stopwatch.StartNew();
            for (var i = 0; i < rounds; i++)
            {
                Action change;
                switch (rng.Next(10))
                {
                    case < 4:
                        var pickIn = lastIn = inputs[rng.Next(inputs.Length)];
                        change = () => c.SetInputDevice(pickIn);
                        break;
                    case < 8:
                        var pickOut = lastOut = outputs[rng.Next(outputs.Length)];
                        change = () => c.SetOutputDevice(pickOut);
                        break;
                    case 8:
                        var e = ec = !ec;
                        change = () => c.SetEchoCancellation(e);
                        break;
                    default:
                        var n = ns = !ns;
                        change = () => c.SetNoiseSuppression(n);
                        break;
                }
                if (rng.Next(3) == 0) ui.Post(change); // back to back: queued behind the last one
                else ui.Invoke(change, Deadline);
                switch (rng.Next(5))
                {
                    case 0: break;
                    case 1: Thread.Sleep(rng.Next(1, 10)); break;
                    case 2: Thread.Sleep(rng.Next(10, 60)); break;
                    case 3: ui.Invoke(() => { }, Deadline); break;
                    default: Thread.Sleep(rng.Next(150, 400)); break; // audio flows a while
                }
            }
            Settle(ui);
            output.WriteLine($"STRESS {rounds} rounds in {watch.Elapsed.TotalSeconds:F1} s, {probe.Opened.Count} device pairs opened, " +
                             $"max running {probe.MaxRunning}, max in capture {probe.MaxInCapture}, max in render {probe.MaxInRender}");

            var (report, error, running) = ui.Invoke(() => (c.EngineReport, c.LastError, c.Running), Deadline);
            output.WriteLine($"last engine: {report}");
            Assert.Empty(ui.Errors);
            Assert.Empty(probe.Violations);
            Assert.True(running);
            Assert.Null(error);
            Assert.True(probe.MaxRunning <= 1, $"{probe.MaxRunning} device pairs ran at once");
            Assert.True(probe.MaxInCapture <= 1, $"{probe.MaxInCapture} capture callbacks ran at once");
            Assert.True(probe.MaxInRender <= 1, $"{probe.MaxInRender} render callbacks ran at once");
            var live = probe.Opened.Where(d => d.Disposes == 0).ToList();
            var current = Assert.Single(live);
            Assert.True(current.Started);
            Assert.Same(current.Inner.Report, report);
            foreach (var d in probe.Opened.Where(d => d != current))
            {
                Assert.True(d.Disposes == 1, $"{d} replaced but disposed {d.Disposes} times");
                Assert.True(!d.Started || d.Stopped, $"{d} replaced while still running");
            }
            Assert.Equal(lastIn is null or Gone ? defIn : lastIn, report?.InputDeviceId);
            Assert.Equal(lastOut is null or Gone ? defOut : lastOut, report?.OutputDeviceId);

            // Both directions still flow on the devices in use.
            var (cap0, ren0, sent0) = (current.CaptureFrames, current.RenderFrames, port.SentFrames);
            Thread.Sleep(1500);
            var (cap1, ren1, sent1) = (current.CaptureFrames, current.RenderFrames, port.SentFrames);
            output.WriteLine($"after the storm, 1.5 s: captured {cap1 - cap0} frames, rendered {ren1 - ren0}, sent {sent1 - sent0} Opus frames");
            Assert.True(ren1 - ren0 > report!.OutputRate * 0.5, $"render stalled: {ren1 - ren0} frames in 1.5 s");
            Assert.True(cap1 - cap0 > report.InputRate * 0.5, $"capture stalled: {cap1 - cap0} frames in 1.5 s");
            Assert.True(sent1 - sent0 > 30, $"the captured audio is not encoded and looped: {sent1 - sent0} frames in 1.5 s");
        }
        finally
        {
            ui.Invoke(() =>
            {
                ui.Tick = null;
                c.Dispose();
            }, Deadline);
            Settle(ui);
        }
        Assert.Equal(0, probe.Running);
        foreach (var d in probe.Opened) Assert.True(d.Disposes == 1, $"{d} disposed {d.Disposes} times");
        Assert.Empty(probe.Violations);
        Assert.Empty(ui.Errors);
    }

    private static void Settle(UiThread ui)
    {
        for (var i = 0; i < 4; i++)
        {
            Thread.Sleep(150);
            ui.Invoke(() => { }, Deadline);
        }
    }

    /// <summary>The UI thread: posted actions in order, the tick every 50 ms; Invoke has a deadline (a deadlock fails, it does not hang).</summary>
    private sealed class UiThread : IDisposable
    {
        private readonly BlockingCollection<Action> _queue = [];
        private readonly Thread _thread;

        public ConcurrentQueue<Exception> Errors { get; } = new();
        public Action? Tick { get; set; }

        public UiThread()
        {
            _thread = new Thread(Run) { Name = "test.ui", IsBackground = true };
            _thread.SetApartmentState(ApartmentState.STA); // as WinUI's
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
                // Closed: a late notification is dropped, as a dispatcher would.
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

    /// <summary>A backend around the real one that accounts for every device pair it opens.</summary>
    private sealed class ProbeBackend(IAudioBackend inner) : IAudioBackend
    {
        private readonly Lock _lock = new();
        private readonly List<ProbeDevice> _opened = [];
        private int _running, _maxRunning, _inCapture, _maxInCapture, _inRender, _maxInRender;

        public ConcurrentQueue<string> Violations { get; } = new();
        public int Running => Volatile.Read(ref _running);
        public int MaxRunning => Volatile.Read(ref _maxRunning);
        public int MaxInCapture => Volatile.Read(ref _maxInCapture);
        public int MaxInRender => Volatile.Read(ref _maxInRender);

        public IReadOnlyList<ProbeDevice> Opened
        {
            get
            {
                lock (_lock) return [.. _opened];
            }
        }

        public IReadOnlyList<AudioDeviceInfo> Devices() => inner.Devices();

        public IAudioDevice Open(AudioEngineConfig config)
        {
            var d = new ProbeDevice(this, inner.Open(config));
            lock (_lock) _opened.Add(d);
            return d;
        }

        public IDisposable Observe(Action onChange) => inner.Observe(onChange);

        public void Started() => Max(ref _maxRunning, Interlocked.Increment(ref _running));
        public void StoppedOne() => Interlocked.Decrement(ref _running);

        public void Enter(bool capture)
        {
            if (capture) Max(ref _maxInCapture, Interlocked.Increment(ref _inCapture));
            else Max(ref _maxInRender, Interlocked.Increment(ref _inRender));
        }

        public void Leave(bool capture)
        {
            if (capture) Interlocked.Decrement(ref _inCapture);
            else Interlocked.Decrement(ref _inRender);
        }

        private static void Max(ref int max, int n)
        {
            int m;
            while ((m = Volatile.Read(ref max)) < n && Interlocked.CompareExchange(ref max, n, m) != m) { }
        }
    }

    /// <summary>One real device pair, its calls and callbacks counted and checked.</summary>
    private sealed class ProbeDevice(ProbeBackend probe, IAudioDevice inner) : IAudioDevice, IAudioCallbacks
    {
        private static int s_serial;
        private readonly int _serial = Interlocked.Increment(ref s_serial);
        private IAudioCallbacks? _callbacks;
        private int _disposes;
        private volatile bool _stopReturned;
        private long _captureFrames, _renderFrames;

        public IAudioDevice Inner => inner;
        public int Disposes => Volatile.Read(ref _disposes);
        public bool Started { get; private set; }
        public bool Stopped { get; private set; }
        public long CaptureFrames => Interlocked.Read(ref _captureFrames);
        public long RenderFrames => Interlocked.Read(ref _renderFrames);

        public AudioEngineReport Report
        {
            get
            {
                Use("Report");
                return inner.Report;
            }
        }

        public int MaxFramesPerCallback => inner.MaxFramesPerCallback;

        public event Action? ConfigurationChanged
        {
            add => inner.ConfigurationChanged += value;
            remove => inner.ConfigurationChanged -= value;
        }

        private void Use(string what)
        {
            if (Disposes > 0) probe.Violations.Enqueue($"{this}: {what} after Dispose");
        }

        public void Start(IAudioCallbacks callbacks)
        {
            Use("Start");
            if (Started) return;
            _callbacks = callbacks;
            inner.Start(this);
            Started = true;
            probe.Started();
        }

        public void Stop()
        {
            Use("Stop");
            StopCore();
        }

        private void StopCore()
        {
            if (!Started || Stopped) return;
            inner.Stop();
            _stopReturned = true;
            Stopped = true;
            probe.StoppedOne();
        }

        public void Dispose()
        {
            if (Interlocked.Increment(ref _disposes) > 1)
            {
                probe.Violations.Enqueue($"{this}: disposed again");
                return;
            }
            StopCore();
            inner.Dispose();
        }

        public void Capture(ReadOnlySpan<float> interleaved, int frames, int channels)
        {
            if (_stopReturned) probe.Violations.Enqueue($"{this}: a capture callback after Stop returned");
            probe.Enter(capture: true);
            try
            {
                _callbacks?.Capture(interleaved, frames, channels);
            }
            finally
            {
                probe.Leave(capture: true);
            }
            Interlocked.Add(ref _captureFrames, frames);
        }

        public void Render(Span<float> interleaved, int frames, int channels)
        {
            if (_stopReturned) probe.Violations.Enqueue($"{this}: a render callback after Stop returned");
            probe.Enter(capture: false);
            try
            {
                if (_callbacks is { } cb) cb.Render(interleaved, frames, channels);
                else interleaved.Clear();
            }
            finally
            {
                probe.Leave(capture: false);
            }
            Interlocked.Add(ref _renderFrames, frames);
        }

        public override string ToString() => $"#{_serial} {inner.Report.InputDeviceId ?? "-"}/{inner.Report.OutputDeviceId}";
    }
}
