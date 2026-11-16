// A port of macos/Tests/NeoKitTests/AcceleratorTests.swift (web
// accelerator.test.ts, ptt.rs parse tests), as on Windows: the Windows key
// records as "Super" and labels as "Win", CommandOrControl is Control, and
// every key Electron names has a virtual key.

using Neo.Core;
using M = Neo.Core.KeyModifiers;

namespace Neo.Core.Tests;

public class AcceleratorTests
{
    [Fact]
    public void RecordsModifiersThenTheKey()
    {
        Assert.Equal("Control+Shift+Space", Accelerator.FromKey("Space", M.Control | M.Shift));
        Assert.Equal("F13", Accelerator.FromKey("F13", M.None));
        Assert.Equal("Alt+T", Accelerator.FromKey("KeyT", M.Alt));
        Assert.Equal("Control+Alt+Shift+Super+5", Accelerator.FromKey("Digit5", M.Control | M.Alt | M.Shift | M.Win));
        Assert.Equal("Super+P", Accelerator.FromKey("KeyP", M.Win));
        // Caps Lock and Fn as modifiers are not part of an accelerator.
        Assert.Equal("P", Accelerator.FromKey("KeyP", M.CapsLock | M.Function));
    }

    [Fact]
    public void WaitsForAKey()
    {
        foreach (var code in new[] { "ShiftLeft", "ControlRight", "AltLeft", "MetaLeft", "OSRight", "AltGraph", "Fn" })
            Assert.Null(Accelerator.FromKey(code, M.Shift));
        Assert.Null(Accelerator.FromKey("IntlBackslash", M.None));
        Assert.Null(Accelerator.FromKey("", M.None));
    }

    [Fact]
    public void MapsNamedKeysToElectronNames()
    {
        Assert.Equal("Up", Accelerator.ElectronKey("ArrowUp"));
        Assert.Equal("num7", Accelerator.ElectronKey("Numpad7"));
        Assert.Equal("numadd", Accelerator.ElectronKey("NumpadAdd"));
        Assert.Equal("Capslock", Accelerator.ElectronKey("CapsLock"));
        Assert.Equal("`", Accelerator.ElectronKey("Backquote"));
        Assert.Equal("MediaPlayPause", Accelerator.ElectronKey("MediaPlayPause"));
        Assert.Equal("F24", Accelerator.ElectronKey("F24"));
        Assert.Null(Accelerator.ElectronKey("F25"));
        Assert.Null(Accelerator.ElectronKey("F05"));
    }

    [Fact]
    public void EverythingItRecordsIsValidAndParsesBack()
    {
        var codes = new[] { "KeyA", "Digit0", "F1", "F20", "Space", "Numpad3", "NumpadDivide", "Minus", "Backslash", "Quote", "PageDown", "AudioVolumeMute", "Enter" };
        foreach (var code in codes)
        {
            var acc = Accelerator.FromKey(code, M.Control | M.Shift)!;
            Assert.True(Accelerator.IsValid(acc), $"{code} -> {acc}");
            var chord = Accelerator.Parse(acc).Chord;
            Assert.Equal(M.Control | M.Shift, chord?.Modifiers);
            Assert.NotNull(chord?.VirtualKey);
        }
    }

    [Fact]
    public void LabelsTheWindowsWay()
    {
        Assert.Equal("Ctrl+Shift+Space", Accelerator.Label("Control+Shift+Space"));
        Assert.Equal("Cmd+Alt+P", Accelerator.Label("Command+Alt+P"));
        Assert.Equal("Ctrl+Num 5", Accelerator.Label("CommandOrControl+num5"));
        Assert.Equal("Win+F5", Accelerator.Label("Super+F5"));
        Assert.Equal("Ctrl+T", Accelerator.Label("control+t"));
        Assert.Equal("none", Accelerator.Label(""));
    }

    [Fact]
    public void TypesText()
    {
        Assert.True(Accelerator.TypesText("Space"));
        Assert.True(Accelerator.TypesText("Shift+A"));
        Assert.True(Accelerator.TypesText("`"));
        Assert.False(Accelerator.TypesText("F13"));
        Assert.False(Accelerator.TypesText("Control+Space"));
        Assert.False(Accelerator.TypesText("Alt+A"));
        Assert.True(Accelerator.CodeTypesText("KeyF"));
        Assert.True(Accelerator.CodeTypesText("Space"));
        Assert.True(Accelerator.CodeTypesText("Numpad5"));
        Assert.False(Accelerator.CodeTypesText("F13"));
        Assert.False(Accelerator.CodeTypesText("ArrowUp"));
        Assert.False(Accelerator.CodeTypesText("ShiftLeft"));
    }

    // ptt.rs translates_the_keys_the_web_client_records, with KeyboardEvent codes.
    [Fact]
    public void ParsesWhatTheWebClientRecords()
    {
        static Accelerator.Chord? P(string s) => Accelerator.Parse(s).Chord;
        Assert.Equal(new Accelerator.Chord("F8"), P("F8"));
        Assert.Equal(new Accelerator.Chord("Space", M.Control | M.Shift), P("Control+Shift+Space"));
        Assert.Equal(new Accelerator.Chord("F5", M.Win), P("Command+F5"));
        Assert.Equal(new Accelerator.Chord("KeyA", M.Win), P("Super+A"));
        Assert.Equal(new Accelerator.Chord("Numpad5", M.Alt), P("Alt+num5"));
        Assert.Equal(new Accelerator.Chord("NumpadAdd"), P("numadd"));
        Assert.Equal(new Accelerator.Chord("Backquote", M.Control), P("Control+`"));
        Assert.Equal(new Accelerator.Chord("Backslash", M.Control), P("Control+\\"));
        Assert.Equal(new Accelerator.Chord("ArrowUp", M.Shift), P("Shift+Up"));
        Assert.Equal(new Accelerator.Chord("CapsLock"), P("Capslock"));
        Assert.Equal(new Accelerator.Chord("AudioVolumeMute"), P("VolumeMute"));
        Assert.Equal(new Accelerator.Chord("Enter"), P("Return"));
        Assert.Equal(new Accelerator.Chord("Equal", M.Control | M.Shift), P("Control+Plus"));
        Assert.Equal(new Accelerator.Chord("Digit7", M.Alt | M.Win), P("option+meta+7"));
        // Off macOS, CommandOrControl is Control (ptt.rs).
        Assert.Equal(new Accelerator.Chord("KeyT", M.Control | M.Shift), P("CommandOrControl+Shift+T"));
    }

    [Fact]
    public void RefusesWhatIsNotOneKey()
    {
        foreach (var bad in new[] { "", "Shift", "Control+", "A+B", "F0", "F25", "F08", "Hyper+A", "num10", "Control+Shift" })
            Assert.Null(Accelerator.Parse(bad).Chord);
        Assert.Equal(new Accelerator.ParseError(Accelerator.ParseErrorKind.NotAKey, "Foo"), Accelerator.Parse("Foo").Error);
        // Swift's notOnMac cases: a Windows keyboard has F24 and the media keys.
        Assert.Equal(0x87, Accelerator.Parse("F24").Chord?.VirtualKey);
        Assert.Equal(0xB3, Accelerator.Parse("MediaPlayPause").Chord?.VirtualKey);
    }
}
