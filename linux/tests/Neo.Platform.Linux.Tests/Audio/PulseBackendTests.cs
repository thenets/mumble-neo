// The PulseAudio backend against the VM's sound server (PipeWire), with null
// sinks made for each test: enumeration, change events, opening (fallbacks,
// the report), a round trip through a sink's monitor, device loss, and the
// chat cues.

using Neo.Audio;
using Neo.Core;
using Neo.Platform.Linux.Audio;
using Xunit.Abstractions;

namespace Neo.Platform.Linux.Tests.Audio;

[Collection("pulse")]
public class PulseBackendTests(ITestOutputHelper output)
{
    private static AudioEngineConfig Raw(string? output, string? input) =>
        new() { OutputId = output, InputId = input, EchoCancellation = false, NoiseSuppression = false };

    [PulseFact]
    public void Lists_sinks_as_outputs_and_sources_as_inputs_but_not_monitors()
    {
        using var sink = new NullSink("enum", channels: 2, description: "Neo enum sink");
        var mic = sink.AddRemapSource();
        using var backend = new PulseBackend();
        var all = backend.Devices();
        output.WriteLine(string.Join("\n", all));

        var o = Assert.Single(all, d => d.Id == sink.Name);
        Assert.Equal(0, o.InputChannels);
        Assert.Equal(2, o.OutputChannels);
        Assert.Equal(48_000, o.SampleRate);
        Assert.Equal("Neo_enum_sink", o.Name);
        Assert.False(o.IsBluetooth);

        var i = Assert.Single(all, d => d.Id == mic);
        Assert.Equal(1, i.InputChannels);
        Assert.Equal(0, i.OutputChannels);

        Assert.DoesNotContain(all, d => d.Id == sink.Monitor);
        Assert.NotNull(backend.ServerDescription());
    }

    /// <summary>
    /// The test starts where the shared VM often is, with the
    /// configured default naming a sink that is gone (an earlier test's, put
    /// back by its cleanup). WirePlumber then makes the next new sink the
    /// default by itself, within ~100 ms, which the observation reports with
    /// the new sink; a "set-default-sink" to it afterwards changes nothing, and
    /// the old test waited 5 s for a change that was not due. The default is
    /// now first put on another sink that exists, so the switch the test makes
    /// is a real change.
    /// </summary>
    [PulseFact]
    public void Observe_reports_devices_that_come_and_go_and_a_new_default()
    {
        var oldDefault = Pulse.Pactl("get-default-sink");
        try
        {
            using (var gone = new NullSink("gone"))
            {
                Pulse.Pactl("set-default-sink", gone.Name);
                Pulse.Until(() => Pulse.Pactl("get-default-sink") == gone.Name, what: "the default on the doomed sink");
            }
            using var backend = new PulseBackend();
            var changes = 0;
            using var watch = backend.Observe(() => Interlocked.Increment(ref changes));

            using var sink = new NullSink("watch"); // disposed below too (a removal): Dispose is idempotent
            Pulse.Until(() => Volatile.Read(ref changes) >= 1, what: "a change for the new sink");

            using var start = new NullSink("start");
            Pulse.Pactl("set-default-sink", start.Name);
            Pulse.Until(() => backend.DefaultDeviceId(input: false) == start.Name, what: "the default on a sink that exists");
            Thread.Sleep(400); // let the burst settle
            var before = Volatile.Read(ref changes);
            Pulse.Pactl("set-default-sink", sink.Name);
            Pulse.Until(() => Volatile.Read(ref changes) > before, what: "a change for the new default");
            Assert.Equal(sink.Name, backend.DefaultDeviceId(input: false));

            Thread.Sleep(400);
            before = Volatile.Read(ref changes);
            sink.Dispose();
            Pulse.Until(() => Volatile.Read(ref changes) > before, what: "a change for the removed sink");
        }
        finally
        {
            Pulse.Pactl("set-default-sink", oldDefault);
        }
    }

    [PulseFact]
    public void Observe_ignores_volume_changes()
    {
        using var sink = new NullSink("volume");
        using var backend = new PulseBackend();
        var changes = 0;
        using var watch = backend.Observe(() => Interlocked.Increment(ref changes));
        Thread.Sleep(400);
        Pulse.Pactl("set-sink-volume", sink.Name, "50%");
        Pulse.Pactl("set-sink-mute", sink.Name, "1");
        Thread.Sleep(600);
        Assert.Equal(0, Volatile.Read(ref changes));
    }

    [PulseFact]
    public void Opens_the_chosen_devices_and_reports_them()
    {
        using var sink = new NullSink("open", channels: 2);
        var mic = sink.AddRemapSource();
        using var backend = new PulseBackend();
        using var dev = backend.Open(Raw(sink.Name, mic));
        output.WriteLine(dev.Report.ToString());
        Assert.Equal(sink.Name, dev.Report.OutputDeviceId);
        Assert.Equal(mic, dev.Report.InputDeviceId);
        Assert.Equal(48_000, dev.Report.OutputRate);
        Assert.Equal(2, dev.Report.OutputChannels);
        Assert.Equal(48_000, dev.Report.InputRate);
        Assert.Equal(1, dev.Report.InputChannels);
        Assert.Equal("raw", dev.Report.Processing);
        Assert.False(dev.Report.VoiceProcessing);
        Assert.Empty(dev.Report.Notes);
        Assert.Equal(480, dev.MaxFramesPerCallback);
    }

    [PulseFact]
    public void A_missing_device_falls_back_to_the_default_with_a_note()
    {
        // The VM has no audio device: make test devices the defaults.
        using var sink = new NullSink("fallback");
        var mic = sink.AddRemapSource();
        var oldSink = Pulse.Pactl("get-default-sink");
        var oldSource = Pulse.Pactl("get-default-source");
        Pulse.Pactl("set-default-sink", sink.Name);
        Pulse.Pactl("set-default-source", mic);
        try
        {
            using var backend = new PulseBackend();
            using var dev = backend.Open(Raw("neo_no_such_sink", "neo_no_such_source"));
            output.WriteLine(dev.Report.ToString());
            Assert.Equal(sink.Name, dev.Report.OutputDeviceId);
            Assert.Equal(mic, dev.Report.InputDeviceId);
            Assert.Contains(dev.Report.Notes, n => n.Contains("output neo_no_such_sink is not available"));
            Assert.Contains(dev.Report.Notes, n => n.Contains("input neo_no_such_source is not available"));
        }
        finally
        {
            Pulse.Pactl("set-default-sink", oldSink);
            if (oldSource != "@DEFAULT_SOURCE@") Pulse.Pactl("set-default-source", oldSource);
        }
    }

    [PulseFact]
    public void Output_only_opens_no_input()
    {
        using var sink = new NullSink("outonly");
        using var backend = new PulseBackend();
        using var dev = backend.Open(Raw(sink.Name, null) with { CaptureEnabled = false });
        Assert.Null(dev.Report.InputDeviceId);
        Assert.Equal(0, dev.Report.InputRate);
        Assert.Null(dev.Report.Processing);
    }

    [PulseFact]
    public void Voice_processing_without_the_module_is_reported_unavailable()
    {
        using var sink = new NullSink("noapm");
        using var backend = new PulseBackend(new PulseOptions { UseApm = false });
        using var dev = backend.Open(new AudioEngineConfig { OutputId = sink.Name, InputId = sink.Monitor });
        output.WriteLine(dev.Report.ToString());
        Assert.False(dev.Report.VoiceProcessing);
        Assert.StartsWith("unavailable:", dev.Report.Processing);
        Assert.Contains(dev.Report.Notes, n => n.StartsWith("no echo cancellation"));
    }

    [PulseFact]
    public void A_tone_played_comes_back_through_the_monitor()
    {
        using var sink = new NullSink("loop", channels: 2);
        using var backend = new PulseBackend();
        using var dev = backend.Open(Raw(sink.Name, sink.Monitor));
        var rec = new Recorder(n => 0.25f * MathF.Sin(2 * MathF.PI * 1000 * n / 48_000f));
        dev.Start(rec);
        Pulse.Until(() => rec.CapturedFrames >= 48_000 * 2, ms: 8000, what: "two seconds of capture");
        dev.Stop();
        var stoppedAt = rec.CapturedFrames;
        Thread.Sleep(200);
        Assert.Equal(stoppedAt, rec.CapturedFrames); // no callback after Stop

        var tail = rec.Captured().AsSpan(48_000, 48_000);
        var tone = Signal.Tone(tail, 1000);
        var rms = Signal.Rms(tail);
        output.WriteLine($"captured rms {rms:F4}, 1 kHz power {tone:F5} (0.25 amplitude sine: 0.03125), blocks <= {rec.MaxCaptureBlock}/{rec.MaxRenderBlock}, underflows {((PulseDevice)dev).Underflows}");
        Assert.InRange(rms, 0.25 / Math.Sqrt(2) * 0.8, 0.25 / Math.Sqrt(2) * 1.2);
        Assert.InRange(tone, 0.03125 * 0.6, 0.03125 * 1.4);
        Assert.True(rec.MaxCaptureBlock <= dev.MaxFramesPerCallback);
        Assert.True(rec.MaxRenderBlock <= dev.MaxFramesPerCallback);
    }

    [PulseFact]
    public void Restarts_after_a_stop()
    {
        using var sink = new NullSink("restart");
        using var backend = new PulseBackend();
        using var dev = backend.Open(Raw(sink.Name, sink.Monitor));
        var rec = new Recorder(_ => 0.1f);
        dev.Start(rec);
        Pulse.Until(() => rec.CapturedFrames > 4800, what: "capture");
        dev.Stop();
        var n = rec.CapturedFrames;
        dev.Start(rec);
        Pulse.Until(() => rec.CapturedFrames > n + 4800, what: "capture after the restart");
        dev.Stop();
    }

    [PulseFact]
    public void A_chosen_device_that_goes_away_raises_ConfigurationChanged()
    {
        var sink = new NullSink("lost");
        using var backend = new PulseBackend();
        using var dev = backend.Open(Raw(sink.Name, sink.Monitor));
        var changed = 0;
        dev.ConfigurationChanged += () => Interlocked.Increment(ref changed);
        dev.Start(new Recorder(_ => 0));
        Thread.Sleep(200);
        sink.Unload();
        Pulse.Until(() => Volatile.Read(ref changed) == 1, what: "ConfigurationChanged");
        dev.Stop();
    }

    [PulseFact]
    public void Chat_cues_play_on_the_default_sink()
    {
        using var sink = new NullSink("cue");
        var oldDefault = Pulse.Pactl("get-default-sink");
        Pulse.Pactl("set-default-sink", sink.Name);
        try
        {
            using var backend = new PulseBackend();
            using var dev = backend.Open(Raw(sink.Name, sink.Monitor) with { });
            var rec = new Recorder(_ => 0); // the voice output stays silent
            dev.Start(rec);
            Thread.Sleep(300);
            using var cues = new PulseCuePlayer();
            var from = rec.CapturedFrames;
            Assert.True(cues.Play(ChatSound.Message));
            Pulse.Until(() => cues.Completed == 1, what: "the cue to drain");
            Thread.Sleep(200);
            Assert.True(cues.Play(ChatSound.Join));
            Assert.True(cues.Play(ChatSound.Leave)); // cuts the join off
            Pulse.Until(() => cues.Completed == 2, what: "the second cue to drain");
            dev.Stop();
            var heard = rec.Captured().AsSpan(from);
            var tone = Signal.Tone(heard, 880);
            var peak = 0.0;
            for (var i = 0; i + 480 <= heard.Length; i += 480) peak = Math.Max(peak, Signal.Rms(heard.Slice(i, 480)));
            output.WriteLine($"cues in the monitor: 880 Hz power {tone:E2}, loudest 10 ms rms {peak:F4} (a cue starts at 0.06-0.08 peak)");
            Assert.True(peak > 0.02, "the cues reached the sink");
            Assert.True(tone > 1e-7, "at 880 Hz");
        }
        finally
        {
            Pulse.Pactl("set-default-sink", oldDefault);
        }
    }
}

[CollectionDefinition("pulse", DisableParallelization = true)]
public class PulseCollection;
