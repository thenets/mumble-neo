using Neo.Core;
using Neo.Shell;

namespace Neo.Linux.App.Tests;

public class SettingsLogicTests
{
    private static readonly Settings Defaults = new();

    [Fact]
    public void VoiceProcessingRunsWhileEchoOrNoiseIsOn()
    {
        Assert.True(SettingsLogic.VoiceProcessing(Defaults with { EchoCancellation = true, NoiseSuppression = NoiseSuppression.Off }));
        Assert.True(SettingsLogic.VoiceProcessing(Defaults with { EchoCancellation = false, NoiseSuppression = NoiseSuppression.Rnnoise }));
        Assert.False(SettingsLogic.VoiceProcessing(Defaults with { EchoCancellation = false, NoiseSuppression = NoiseSuppression.Off }));
    }

    [Fact]
    public void ProcessingNoteNamesWhatRuns()
    {
        Assert.Contains("raw microphone", SettingsLogic.ProcessingNote(Defaults with { EchoCancellation = false, NoiseSuppression = NoiseSuppression.Off }));
        Assert.Contains("together", SettingsLogic.ProcessingNote(Defaults with { EchoCancellation = true, NoiseSuppression = NoiseSuppression.Off }));
        Assert.Contains("levels your voice", SettingsLogic.ProcessingNote(Defaults with { EchoCancellation = true, NoiseSuppression = NoiseSuppression.Rnnoise }));
    }

    [Fact]
    public void RecorderLabels()
    {
        Assert.Equal("Not bound", SettingsLogic.RecorderLabel(KeyRecording.Kind.Binding, ""));
        Assert.Equal("None", SettingsLogic.RecorderLabel(KeyRecording.Kind.Accelerator, ""));
        Assert.Equal(KeyCodes.Label("Space"), SettingsLogic.RecorderLabel(KeyRecording.Kind.Code, "Space"));
        Assert.Equal(Accelerator.Label("Control+Shift+K"), SettingsLogic.RecorderLabel(KeyRecording.Kind.Accelerator, "Control+Shift+K"));
        Assert.Contains("keys", SettingsLogic.ListeningLabel(KeyRecording.Kind.Accelerator));
        Assert.Contains("a key", SettingsLogic.ListeningLabel(KeyRecording.Kind.Code));
    }

    [Fact]
    public void GlobalPttNotePrefersTheRegistrationError()
    {
        var errors = new Dictionary<string, string> { ["ptt"] = "cannot work outside the window" };
        Assert.Equal(("cannot work outside the window", true), SettingsLogic.GlobalPttNote(errors, "F8", "no portal"));
    }

    [Fact]
    public void GlobalPttNoteSaysWhyThereAreNoGlobalKeys()
    {
        var n = SettingsLogic.GlobalPttNote(new Dictionary<string, string>(), "", "no portal");
        Assert.NotNull(n);
        Assert.False(n.Value.Error);
        Assert.Contains("no portal", n.Value.Text);
    }

    [Fact]
    public void GlobalPttNoteWarnsOfAKeyThatTypesText()
    {
        var n = SettingsLogic.GlobalPttNote(new Dictionary<string, string>(), "K", null);
        Assert.NotNull(n);
        Assert.Contains("types text", n.Value.Text);
        Assert.Null(SettingsLogic.GlobalPttNote(new Dictionary<string, string>(), "", null));
        Assert.Null(SettingsLogic.GlobalPttNote(new Dictionary<string, string>(), "F8", null));
    }

    [Fact]
    public void PttFooterFollowsTheMode()
    {
        Assert.Contains("Voice activity", SettingsLogic.PttFooter(MicMode.Vad, true));
        Assert.Contains("another app", SettingsLogic.PttFooter(MicMode.Ptt, true));
        Assert.DoesNotContain("another app", SettingsLogic.PttFooter(MicMode.Ptt, false));
    }

    [Fact]
    public void TargetNote()
    {
        Assert.Equal("boom", SettingsLogic.TargetNote("F5", "boom", true));
        Assert.Equal("", SettingsLogic.TargetNote("", null, true));
        Assert.Equal("In the window only (the key types text)", SettingsLogic.TargetNote("KeyG", null, true));
        Assert.Equal("Everywhere", SettingsLogic.TargetNote("F5", null, true));
        Assert.Equal("In the window only", SettingsLogic.TargetNote("F5", null, false));
    }

    [Fact]
    public void TargetKeyIsEditedInPlace()
    {
        var s = Defaults with { VoiceTargets = [new VoiceTargetBinding(1, "A", "F5"), new VoiceTargetBinding(2, "B", "F6")] };
        var t = SettingsLogic.WithTargetKey(s, 2, "F7");
        Assert.Equal("F5", SettingsLogic.TargetKey(t, 1));
        Assert.Equal("F7", SettingsLogic.TargetKey(t, 2));
        Assert.Equal("B", t.VoiceTargets[1].Label);
        Assert.Same(s, SettingsLogic.WithTargetKey(s, 9, "F1"));
        Assert.Equal("", SettingsLogic.TargetKey(s, 9));
    }

    [Fact]
    public void Formats()
    {
        Assert.Equal("48 kHz, mono", SettingsLogic.FormatOf(48000, 1));
        Assert.Equal("44.1 kHz, stereo", SettingsLogic.FormatOf(44100, 2));
        Assert.Equal("48 kHz, 6 channels", SettingsLogic.FormatOf(48000, 6));
        Assert.Equal("open", SettingsLogic.MicLabel(new MicStatus(MicState.Open)));
    }

    [Fact]
    public void TokensAddressAndAdding()
    {
        var s = Defaults with { DefaultAddress = "home:1" };
        Assert.Equal("joined:2", SettingsLogic.TokensAddress(true, "joined:2", s));
        Assert.Equal("home:1", SettingsLogic.TokensAddress(false, "", s));
        Assert.Equal(["a", "b"], SettingsLogic.AddToken(["a"], "  b "));
        Assert.Null(SettingsLogic.AddToken(["a"], "a"));
        Assert.Null(SettingsLogic.AddToken(["a"], "   "));
    }
}
