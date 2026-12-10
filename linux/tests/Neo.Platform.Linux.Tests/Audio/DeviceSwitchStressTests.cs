// A regression guard for switching audio devices during a live call, the way
// the app does it: Neo.Audio's AudioController (TX and decode threads, local
// loopback through Opus) over the real PulseBackend, every call on one "UI"
// thread, with the device's ConfigurationChanged and the device observation
// posted to it (the app's GLib SynchronizationContext). Every switch tears
// the whole PulseDevice down (both streams, its connection and mainloop
// thread) and opens a new one, which is where teardown races live: the Mac
// client crashed when the input changed mid-call because the old engine was
// released while its audio unit was still calling it.
//
// The devices are throwaway null sinks (the VM has no sound card, so nothing
// is audible anywhere):
//   - three outputs, out0..out2; what reaches one is read from its monitor;
//   - three inputs, mic0..mic2: remap sources of the monitors of feed sinks,
//     each fed its own tone (500, 700, 1100 Hz) by an output-only stream, so
//     the tone heard on an output says which input is captured.
//
// The test switches inputs and outputs many times with varied gaps (bursts
// posted back to back with no wait among them), unloads the input and the
// output in use, and moves the defaults under a client that follows them.
// After each phase: no exception on the UI thread, no call that hung, no
// LastError; the process has exactly one playback stream and one record
// stream (pactl), on the devices last chosen; the chosen input's tone, and
// no other, arrives at the chosen output's monitor, and nothing at the
// others'.

using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json;
using Neo.Audio;
using Neo.Platform.Linux.Audio;
using Xunit.Abstractions;

namespace Neo.Platform.Linux.Tests.Audio;

[Collection("pulse")]
public class DeviceSwitchStressTests(ITestOutputHelper output)
{
    private static readonly double[] Tones = [500, 700, 1100];
    private const float Amplitude = 0.25f;

    private string _probeSink = "";

    private static AudioEngineConfig Raw(string? output, string? input) =>
        new() { OutputId = output, InputId = input, EchoCancellation = false, NoiseSuppression = false };

    [PulseFact]
    public void Switching_inputs_and_outputs_mid_call_keeps_the_audio_on_the_last_choice()
    {
        // Before any device of the test exists: WirePlumber may make a new
        // source the default by itself as it appears.
        var oldSink = Pulse.Pactl("get-default-sink");
        var oldSource = Pulse.Pactl("get-default-source");
        var outs = Enumerable.Range(0, 3).Select(i => new NullSink($"out{i}")).ToList();
        var feeds = Enumerable.Range(0, 3).Select(i => new NullSink($"feed{i}")).ToList();
        var mics = feeds.Select(f => f.AddRemapSource()).ToList();
        using var probeSink = new NullSink("probe");
        _probeSink = probeSink.Name;
        using var backend = new PulseBackend(new PulseOptions { UseApm = false });
        var feeders = new List<IAudioDevice>();
        var ui = new UiLoop();
        AudioController? c = null;
        var total = Stopwatch.StartNew();
        try
        {
            for (var i = 0; i < feeds.Count; i++)
            {
                var hz = Tones[i];
                var f = backend.Open(Raw(feeds[i].Name, null) with { CaptureEnabled = false });
                feeders.Add(f);
                f.Start(new Recorder(n => Amplitude * MathF.Sin((float)(2 * Math.PI * hz * n / 48_000)), maxSeconds: 1));
            }
            // Defaults the test set itself (see docs/linux.md, "The default in the shared VM").
            Pulse.Pactl("set-default-sink", outs[0].Name);
            Pulse.Pactl("set-default-source", mics[0]);

            c = new AudioController(new LoopbackVoicePort(), backend, new AudioController.Options());
            var ctl = c;
            ctl.Dispatch = ui.Post;
            var changed = 0; // Changed: every rebuild raises it (and Start, Stop)
            ctl.Changed += () => Interlocked.Increment(ref changed);
            ui.Invoke(() =>
            {
                ctl.SetAutoAudio(false);
                ctl.SetMode(GateMode.Ptt);
                ctl.PttDown();
                ctl.SetLocalLoopback(true);
                ctl.SetEchoCancellation(false);
                ctl.SetNoiseSuppression(false);
                ctl.SetInputDevice(mics[0]);
                ctl.SetOutputDevice(outs[0].Name);
                ctl.Start();
            });
            Verify(ctl, ui, "start", outs, mics, expectOut: 0, expectIn: 0);

            // 1. The storm: chosen devices, switched with varied gaps, and in
            // bursts posted back to back (the UI thread runs them in a row).
            var sw = Stopwatch.StartNew();
            var rng = new Random(20_261_210);
            int[] gaps = [0, 0, 0, 1, 5, 10, 25, 50, 100, 200];
            int curIn = 0, curOut = 0, switches = 0;
            for (var round = 0; round < 60; round++)
            {
                var kind = rng.Next(3); // 0 input, 1 output, 2 both
                var burst = rng.Next(4) == 0 ? 2 + rng.Next(7) : 1;
                for (var b = 0; b < burst; b++)
                {
                    if (kind != 1)
                    {
                        curIn = (curIn + 1 + rng.Next(2)) % 3;
                        var id = mics[curIn];
                        ui.Post(() => ctl.SetInputDevice(id));
                        switches++;
                    }
                    if (kind != 0)
                    {
                        curOut = (curOut + 1 + rng.Next(2)) % 3;
                        var id = outs[curOut].Name;
                        ui.Post(() => ctl.SetOutputDevice(id));
                        switches++;
                    }
                }
                // Wait for the UI thread to have run them (a hang shows here).
                var error = ui.Invoke(() => ctl.LastError);
                Assert.True(error is null, $"round {round}: LastError {error}");
                Thread.Sleep(gaps[rng.Next(gaps.Length)]);
            }
            output.WriteLine($"storm: {switches} switches in {sw.ElapsedMilliseconds} ms; last input mic{curIn}, output out{curOut}");
            Verify(ctl, ui, "after the storm", outs, mics, curOut, curIn);

            // 2. The devices in use go away: a chosen one that is gone falls
            // back to the default (out0, mic0), with a note.
            var goneOut = curOut == 0 ? 1 : curOut;
            var goneIn = curIn == 0 ? 2 : curIn;
            ui.Invoke(() =>
            {
                ctl.SetOutputDevice(outs[goneOut].Name);
                ctl.SetInputDevice(mics[goneIn]);
            });
            Verify(ctl, ui, "before the unload", outs, mics, goneOut, goneIn);
            outs[goneOut].Unload();
            Pulse.Until(() => ui.Invoke(() => ctl.EngineReport?.OutputDeviceId) == outs[0].Name, ms: 10_000,
                what: "the engine back on the default output after its output was unloaded");
            var notes = ui.Invoke(() => ctl.EngineReport?.Notes ?? (IReadOnlyList<string>)[]);
            Assert.Contains(notes, n => n.Contains($"output {outs[goneOut].Name} is not available"));
            Verify(ctl, ui, "output unloaded", outs, mics, 0, goneIn, gone: [goneOut]);
            // Its feeder first: on PipeWire a DONT_MOVE stream whose sink goes
            // stays listed, on no sink, and would read as a leak here.
            feeders[goneIn].Dispose();
            feeds[goneIn].Unload(); // its remap source, the input in use, with it
            Pulse.Until(() => ui.Invoke(() => ctl.EngineReport?.InputDeviceId) == mics[0], ms: 10_000,
                what: "the engine back on the default input after its input was unloaded");
            Verify(ctl, ui, "input unloaded", outs, mics, 0, 0, gone: [goneOut], goneIn: [goneIn]);

            // 3. Following the default: no device chosen, the default moved
            // back and forth under the running engine, then left on others.
            var liveOuts = Enumerable.Range(0, 3).Where(i => i != goneOut).ToList();
            var liveIns = Enumerable.Range(0, 3).Where(i => i != goneIn).ToList();
            ui.Invoke(() =>
            {
                ctl.SetOutputDevice(null);
                ctl.SetInputDevice(null);
            });
            sw.Restart();
            for (var round = 0; round < 12; round++)
            {
                var o = liveOuts[round % liveOuts.Count];
                var i = liveIns[(round + 1) % liveIns.Count];
                Pulse.Pactl("set-default-sink", outs[o].Name);
                Pulse.Pactl("set-default-source", mics[i]);
                Thread.Sleep(gaps[rng.Next(gaps.Length)]);
                var error = ui.Invoke(() => ctl.LastError);
                Assert.True(error is null, $"default round {round}: LastError {error}");
            }
            var finalOut = liveOuts[^1];
            var finalIn = liveIns[^1];
            Pulse.Pactl("set-default-sink", outs[finalOut].Name);
            Pulse.Pactl("set-default-source", mics[finalIn]);
            output.WriteLine($"defaults moved in {sw.ElapsedMilliseconds} ms; left on out{finalOut}, mic{finalIn}; Changed {Volatile.Read(ref changed)} so far");
            // The controller rebuilds on a new default (DevicesChanged), so
            // its report names the device in use, not only the server's move.
            var settledReport = false;
            var wait = Stopwatch.StartNew();
            while (wait.ElapsedMilliseconds < 5000 && !settledReport)
            {
                var r = ui.Invoke(() => ctl.EngineReport);
                settledReport = r?.OutputDeviceId == outs[finalOut].Name && r?.InputDeviceId == mics[finalIn];
                if (!settledReport) Thread.Sleep(50);
            }
            var rep = ui.Invoke(() => ctl.EngineReport);
            output.WriteLine($"report after the defaults moved: {rep}; Changed {Volatile.Read(ref changed)}");
            Assert.True(settledReport, $"following the default: the engine report still names in={rep?.InputDeviceId} out={rep?.OutputDeviceId}, " +
                $"not the defaults mic{finalIn} {mics[finalIn]} / out{finalOut} {outs[finalOut].Name}");
            Verify(ctl, ui, "following the default", outs, mics, finalOut, finalIn, gone: [goneOut], goneIn: [goneIn]);

            ui.Invoke(ctl.Stop);
            Pulse.Until(() => OwnStreams().Count(s => !IsFeeder(s, feeds)) == 0, ms: 5000, what: "no voice streams left after Stop");
            Assert.Empty(ui.Errors);
            output.WriteLine($"total {total.ElapsedMilliseconds} ms");
        }
        finally
        {
            if (c is { } done)
            {
                try
                {
                    ui.Invoke(done.Dispose);
                }
                catch (TimeoutException)
                {
                    // Already failing on a hang; don't hide it behind another.
                }
            }
            ui.Dispose();
            foreach (var f in feeders) f.Dispose();
            // The defaults back first, while the test's devices still exist;
            // a failure here must not hide the test's own.
            try
            {
                Pulse.Pactl("set-default-sink", oldSink);
                if (oldSource != "@DEFAULT_SOURCE@") Pulse.Pactl("set-default-source", oldSource);
            }
            catch (InvalidOperationException e)
            {
                output.WriteLine($"restoring the defaults: {e.Message}");
            }
            foreach (var s in outs.Concat(feeds)) s.Dispose();
        }
    }

    /// <summary>
    /// After a phase: the engine runs with no error, the process holds one
    /// playback stream on outs[expectOut] and one record stream on
    /// mics[expectIn] (replaced streams were closed), the input's tone
    /// reaches that output, and no other live output hears anything.
    /// </summary>
    private void Verify(AudioController c, UiLoop ui, string phase, List<NullSink> outs, List<string> mics, int expectOut, int expectIn,
        int[]? gone = null, int[]? goneIn = null)
    {
        gone ??= [];
        goneIn ??= [];
        Assert.True(ui.Errors.IsEmpty, $"{phase}: exception on the UI thread: {string.Join("\n", ui.Errors)}");
        var (running, error, report) = ui.Invoke(() => (c.Running, c.LastError, c.EngineReport));
        output.WriteLine($"{phase}: {report}");
        Assert.True(running, $"{phase}: the controller stopped");
        Assert.True(error is null, $"{phase}: LastError {error}");

        // The streams: wait for the server to have dropped the replaced ones.
        // Every playback stream of the process counts but the feeders' (on
        // the feed sinks), every record stream but the probes' (on monitors,
        // and closed by now anyway).
        List<PaStream> mine = [];
        var settled = false;
        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < 5000)
        {
            mine = OwnStreams().Where(s => s.Playback ? !s.Device.Contains("neo_test_feed", StringComparison.Ordinal) : !s.Device.EndsWith(".monitor", StringComparison.Ordinal))
                .ToList();
            if (mine.Count == 2 && mine.Any(s => s.Playback && s.Device == outs[expectOut].Name) && mine.Any(s => !s.Playback && s.Device == mics[expectIn]))
            {
                settled = true;
                break;
            }
            Thread.Sleep(50);
        }
        Assert.True(settled,
            $"{phase}: want one playback stream on {outs[expectOut].Name} and one record stream on {mics[expectIn]}; the process has: " +
            string.Join("; ", mine));

        // The audio, after the pipeline settles (capture, Opus, playout, playback).
        Thread.Sleep(800);
        var heard = Listen(outs.Where((_, i) => !gone.Contains(i)).Select(o => o.Monitor).ToList(), seconds: 1.0);
        var renders = ui.Invoke(() => c.Heartbeats.Renders);
        for (var i = 0; i < outs.Count; i++)
        {
            if (gone.Contains(i)) continue;
            var x = heard[outs[i].Monitor];
            var tones = Tones.Select(hz => BlockTone(x, hz)).ToArray();
            var rms = Signal.Rms(x);
            output.WriteLine($"  out{i}: rms {rms:F4}, tones {string.Join(" ", Tones.Select((hz, k) => $"{hz}:{tones[k]:E2}"))}");
            if (i == expectOut)
            {
                var want = tones[expectIn];
                // A 0.25 sine has power 0.031: allow for Opus, playout and edges.
                Assert.True(want > 0.003, $"{phase}: mic{expectIn}'s tone ({Tones[expectIn]} Hz) does not reach out{i}: power {want:E2}, rms {rms:F4}");
                for (var k = 0; k < Tones.Length; k++)
                {
                    if (k == expectIn || goneIn.Contains(k)) continue;
                    Assert.True(tones[k] * 20 < want, $"{phase}: out{i} also carries mic{k}'s tone ({Tones[k]} Hz): {tones[k]:E2} against {want:E2}");
                }
            }
            else
            {
                Assert.True(rms < 0.005, $"{phase}: out{i}, not chosen, still plays (rms {rms:F4})");
            }
        }
        Assert.True(renders > 0, $"{phase}: no render");
    }

    /// <summary>
    /// A tone's power (Signal.Tone's scale: a full-scale sine is 0.5) as the
    /// mean over 20 ms blocks. Each block holds a whole number of cycles of
    /// every test tone, so they do not leak into each other; over one long
    /// window the playout's small phase jumps (packets stretched, concealed or
    /// dropped) spread a tone's energy and it measured 20 times too low.
    /// </summary>
    private static double BlockTone(ReadOnlySpan<float> x, double hz)
    {
        const int block = 960;
        double sum = 0;
        var n = 0;
        for (var i = 0; i + block <= x.Length; i += block, n++) sum += Signal.Tone(x.Slice(i, block), hz);
        return n == 0 ? 0 : sum / n;
    }

    /// <summary>Record the monitors at once for a while (each a capture stream of its own, closed before returning).</summary>
    private Dictionary<string, float[]> Listen(List<string> monitors, double seconds)
    {
        var frames = (int)(48_000 * seconds);
        var probes = new List<(string Monitor, IAudioDevice Dev, Recorder Rec)>();
        using var backend = new PulseBackend(new PulseOptions { UseApm = false });
        var sink = _probeSink;
        try
        {
            foreach (var m in monitors)
            {
                var rec = new Recorder(_ => 0, maxSeconds: (int)Math.Ceiling(seconds) + 2);
                var dev = backend.Open(Raw(sink, m));
                probes.Add((m, dev, rec));
                dev.Start(rec);
            }
            // The first 100 ms may hold what the monitor had queued: skip it.
            Pulse.Until(() => probes.All(p => p.Rec.CapturedFrames >= frames + 4800), ms: (int)(seconds * 1000) + 5000, what: "the monitors' capture");
        }
        finally
        {
            foreach (var p in probes) p.Dev.Dispose();
        }
        return probes.ToDictionary(p => p.Monitor, p => p.Rec.Captured().AsSpan(4800, frames).ToArray());
    }

    private static bool IsFeeder(PaStream s, List<NullSink> feeds) => s.Playback && feeds.Any(f => f.Name == s.Device);

    /// <summary>A sink input (Playback) or source output of this process, with the device it is on.</summary>
    private sealed record PaStream(bool Playback, string Device, int Index, string Name)
    {
        public override string ToString() => $"{(Playback ? "sink-input" : "source-output")} #{Index} \"{Name}\" on {Device}";
    }

    /// <summary>This process's sink inputs and source outputs (pactl, in JSON).</summary>
    private static List<PaStream> OwnStreams()
    {
        var pid = Environment.ProcessId.ToString(System.Globalization.CultureInfo.InvariantCulture);
        static Dictionary<long, string> Names(string kind) =>
            Pulse.Pactl("list", "short", kind).Split('\n', StringSplitOptions.RemoveEmptyEntries)
                .Select(l => l.Split('\t'))
                .Where(f => f.Length > 1 && long.TryParse(f[0], out _))
                .ToDictionary(f => long.Parse(f[0], System.Globalization.CultureInfo.InvariantCulture), f => f[1]);
        static string? Prop(JsonElement e, string key) =>
            e.TryGetProperty("properties", out var p) && p.ValueKind == JsonValueKind.Object && p.TryGetProperty(key, out var v) ? v.ToString() : null;
        static long Num(JsonElement e, string key) =>
            !e.TryGetProperty(key, out var v) ? -1
            : v.ValueKind == JsonValueKind.Number ? v.GetInt64()
            : long.TryParse(v.GetString(), out var n) ? n : -1;

        using var clients = JsonDocument.Parse(Pulse.Pactl("-f", "json", "list", "clients"));
        var ownClients = clients.RootElement.EnumerateArray().Where(e => Prop(e, "application.process.id") == pid).Select(e => Num(e, "index")).ToHashSet();
        var sinks = Names("sinks");
        var sources = Names("sources");
        var list = new List<PaStream>();
        foreach (var (streams, device, names, playback) in new[] { ("sink-inputs", "sink", sinks, true), ("source-outputs", "source", sources, false) })
        {
            using var doc = JsonDocument.Parse(Pulse.Pactl("-f", "json", "list", streams));
            foreach (var e in doc.RootElement.EnumerateArray())
            {
                if (Prop(e, "application.process.id") != pid && !ownClients.Contains(Num(e, "client"))) continue;
                var dev = names.GetValueOrDefault(Num(e, device), $"#{Num(e, device)}");
                list.Add(new PaStream(playback, dev, (int)Num(e, "index"), Prop(e, "media.name") ?? "?"));
            }
        }
        return list;
    }

    /// <summary>
    /// The app's UI thread: one thread running posted actions in order (the
    /// GLib main loop's SynchronizationContext in the app). An exception in a
    /// posted action would be unhandled there; here it is kept in Errors.
    /// </summary>
    private sealed class UiLoop : IDisposable
    {
        private readonly BlockingCollection<Action> _queue = [];
        private readonly Thread _thread;

        public ConcurrentQueue<string> Errors { get; } = new();

        public UiLoop()
        {
            _thread = new Thread(Run) { IsBackground = true, Name = "test UI" };
            _thread.Start();
        }

        private void Run()
        {
            foreach (var a in _queue.GetConsumingEnumerable())
            {
                try
                {
                    a();
                }
                catch (Exception e)
                {
                    Errors.Enqueue(e.ToString());
                }
            }
        }

        public void Post(Action a) => _queue.Add(a);

        /// <summary>Run on the UI thread and wait; a call that takes longer than the timeout is a hang.</summary>
        public T Invoke<T>(Func<T> f, int timeoutMs = 15_000)
        {
            var done = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
            _queue.Add(() =>
            {
                try
                {
                    done.SetResult(f());
                }
                catch (Exception e)
                {
                    done.SetException(e);
                }
            });
            if (!done.Task.Wait(timeoutMs)) throw new TimeoutException($"the UI thread did not answer in {timeoutMs} ms: a hang");
            return done.Task.Result;
        }

        public void Invoke(Action a, int timeoutMs = 15_000) => Invoke(() =>
        {
            a();
            return 0;
        }, timeoutMs);

        public void Dispose()
        {
            _queue.CompleteAdding();
            _thread.Join(5000);
        }
    }
}
