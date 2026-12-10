using Neo.Core;
using Neo.Shell;

namespace Neo.Linux.App.Tests;

public class GdkKeysTests
{
    [Theory]
    [InlineData(65u, "Space")] // KEY_SPACE 57 + 8
    [InlineData(9u, "Escape")]
    [InlineData(38u, "KeyA")] // KEY_A 30
    [InlineData(24u, "KeyQ")] // KEY_Q 16
    [InlineData(58u, "KeyM")] // KEY_M 50
    [InlineData(10u, "Digit1")]
    [InlineData(19u, "Digit0")]
    [InlineData(67u, "F1")]
    [InlineData(96u, "F12")]
    [InlineData(191u, "F13")] // KEY_F13 183
    [InlineData(202u, "F24")]
    [InlineData(50u, "ShiftLeft")]
    [InlineData(62u, "ShiftRight")]
    [InlineData(37u, "ControlLeft")]
    [InlineData(105u, "ControlRight")]
    [InlineData(64u, "AltLeft")]
    [InlineData(108u, "AltRight")]
    [InlineData(133u, "MetaLeft")]
    [InlineData(104u, "NumpadEnter")]
    [InlineData(36u, "Enter")]
    [InlineData(111u, "ArrowUp")]
    [InlineData(94u, "IntlBackslash")]
    public void HardwareKeycodesAreKeyboardEventCodes(uint keycode, string code) => Assert.Equal(code, GdkKeys.Code(keycode));

    [Fact]
    public void UnknownKeysHaveNoCode()
    {
        Assert.Null(GdkKeys.Code(0));
        Assert.Null(GdkKeys.Code(5));
        Assert.Null(GdkKeys.Code(400));
    }

    [Fact]
    public void EveryCodeIsOneTheSettingsKnow()
    {
        // The settings' table (Neo.Core KeyCodes) is the vocabulary: every code here must label and map back.
        foreach (var code in GdkKeys.CodeByEvdev.Values)
        {
            Assert.True(KeyCodes.Key(code) is not null || code == "NumpadEqual", $"{code} is not a KeyCodes code");
            Assert.NotEqual("none", KeyCodes.Label(code));
        }
    }

    [Fact]
    public void ModifiersFromTheGdkState()
    {
        Assert.Equal(KeyModifiers.None, GdkKeys.Modifiers(0));
        Assert.Equal(KeyModifiers.Shift | KeyModifiers.Control, GdkKeys.Modifiers(GdkKeys.ShiftMask | GdkKeys.ControlMask));
        Assert.Equal(KeyModifiers.Alt, GdkKeys.Modifiers(GdkKeys.AltMask));
        Assert.Equal(KeyModifiers.Win, GdkKeys.Modifiers(GdkKeys.SuperMask));
        // Caps Lock on is not a held modifier.
        Assert.Equal(KeyModifiers.None, GdkKeys.Modifiers(GdkKeys.LockMask));
    }

    [Fact]
    public void AModifierKeysOwnEventCountsItself()
    {
        // GDK's state is from before the event: Shift's press does not have Shift yet, its release still does.
        Assert.Equal(KeyModifiers.Shift, GdkKeys.After("ShiftLeft", 0, down: true));
        Assert.Equal(KeyModifiers.None, GdkKeys.After("ShiftLeft", GdkKeys.ShiftMask, down: false));
        Assert.Equal(KeyModifiers.Control, GdkKeys.After("KeyA", GdkKeys.ControlMask, down: true));
    }

    [Fact]
    public void ThePushToTalkRecorderTakesALoneShift()
    {
        // Left Shift pressed and released alone is a push-to-talk key (KeyRecording, Code kind).
        var down = KeyRecording.Record("ShiftLeft", true, GdkKeys.After("ShiftLeft", 0, true), KeyRecording.Kind.Code);
        Assert.IsType<KeyRecording.Outcome.Wait>(down);
        var up = KeyRecording.Record("ShiftLeft", false, GdkKeys.Modifiers(GdkKeys.ShiftMask), KeyRecording.Kind.Code);
        Assert.Equal(new KeyRecording.Outcome.Value("ShiftLeft"), up);
    }
}

public class PangoMarkupTests
{
    [Fact]
    public void EscapesMarkup() => Assert.Equal("a &lt;b&gt; &amp; &quot;c&quot; &apos;d&apos;", PangoMarkup.Escape("a <b> & \"c\" 'd'"));

    [Fact]
    public void DropsControlCharacters() => Assert.Equal("ab\nc", PangoMarkup.Escape("a\u0001b\nc"));

    [Fact]
    public void StylesRuns()
    {
        Assert.Equal("<b>x</b>", PangoMarkup.Run(new MdRun("x", MdStyle.Strong)));
        Assert.Equal("<i>x</i>", PangoMarkup.Run(new MdRun("x", MdStyle.Emphasis)));
        Assert.Equal("<s>x</s>", PangoMarkup.Run(new MdRun("x", MdStyle.Strikethrough)));
        Assert.Equal("<tt>x</tt>", PangoMarkup.Run(new MdRun("x", MdStyle.Code)));
        Assert.Equal("<b><i>x</i></b>", PangoMarkup.Run(new MdRun("x", MdStyle.Strong | MdStyle.Emphasis)));
        Assert.Equal("", PangoMarkup.Run(new MdRun("")));
    }

    [Fact]
    public void LinksOnlyForSafeUrls()
    {
        Assert.Equal("<a href=\"https://example.com/?a=1&amp;b=2\">site</a>", PangoMarkup.Run(new MdRun("site", Link: "https://example.com/?a=1&b=2")));
        Assert.Equal("evil", PangoMarkup.Run(new MdRun("evil", Link: "javascript:alert(1)")));
    }

    [Fact]
    public void MarkdownSourceBecomesMarkup()
    {
        var m = PangoMarkup.FromMarkdown("**bold** and *it* and `<code>`");
        Assert.Contains("<b>bold</b>", m);
        Assert.Contains("<i>it</i>", m);
        Assert.Contains("<tt>&lt;code&gt;</tt>", m);
    }

    [Fact]
    public void MentionsAreColouredAndBold()
    {
        var m = PangoMarkup.Message("hi @alex and @bob", ["alex", "bob"], "alex");
        Assert.Contains($"<b><span foreground=\"{PangoMarkup.YouColor}\">@alex</span></b>", m);
        Assert.Contains($"<b><span foreground=\"{PangoMarkup.SomeoneColor}\">@bob</span></b>", m);
        Assert.StartsWith("hi ", m);
    }
}

public class AvatarGeometryTests
{
    /// <summary>
    /// A talking user with a picture showed no speaking ring: the picture was
    /// given the view's whole square and covered the ring drawn under it.
    /// </summary>
    [Theory]
    [InlineData(20)] // the channel tree
    [InlineData(26)] // the member panel
    [InlineData(40)] // the user card
    public void APictureLeavesTheSpeakingRingVisible(int size)
    {
        var outer = AvatarGeometry.Outer(size);
        var picture = outer - 2 * AvatarGeometry.PictureMargin(size);
        var ringInner = AvatarGeometry.RingRadius(size) - AvatarGeometry.RingWidth / 2;
        var ringOuter = AvatarGeometry.RingRadius(size) + AvatarGeometry.RingWidth / 2;
        Assert.True(picture / 2.0 <= ringInner, $"the picture (radius {picture / 2.0}) covers the ring (inner radius {ringInner})");
        Assert.True(ringOuter <= outer / 2.0, $"the ring (outer radius {ringOuter}) is clipped by the view ({outer / 2.0})");
        Assert.Equal(size, picture);
    }
}

public class IdenticonTests
{
    [Fact]
    public void Initials()
    {
        Assert.Equal("AB", Identicon.Initials("alice bob"));
        Assert.Equal("A", Identicon.Initials("alice"));
        Assert.Equal("JD", Identicon.Initials("john_doe-smith"));
        Assert.Equal("?", Identicon.Initials(" "));
    }

    [Fact]
    public void AUserIsAlwaysTheSameColour()
    {
        var fp = new string('a', 64);
        Assert.Equal(Identicon.Color(fp, 1), Identicon.Color(fp, 99));
        Assert.Contains(Identicon.Color(null, 5), Identicon.Palette);
        Assert.Equal(Identicon.Palette[5], Identicon.Color(null, 5));
    }

    [Fact]
    public void RgbChannels()
    {
        var (r, g, b) = Identicon.Rgb(0xff8000);
        Assert.Equal(1, r);
        Assert.Equal(128 / 255.0, g, 6);
        Assert.Equal(0, b);
    }
}

public class ThemesTests
{
    [Fact]
    public void AForcedAppearanceWins()
    {
        Assert.Equal(Adw.ColorScheme.ForceDark, Themes.Scheme(Appearance.Dark, ThemeChoice.Light));
        Assert.Equal(Adw.ColorScheme.ForceLight, Themes.Scheme(Appearance.Light, ThemeChoice.Dark));
    }

    [Fact]
    public void TheStoredChoiceOtherwise()
    {
        Assert.Equal(Adw.ColorScheme.Default, Themes.Scheme(null, ThemeChoice.System));
        Assert.Equal(Adw.ColorScheme.ForceLight, Themes.Scheme(null, ThemeChoice.Light));
        Assert.Equal(Adw.ColorScheme.ForceDark, Themes.Scheme(null, ThemeChoice.Dark));
    }
}

public class AppInstanceTests
{
    [Theory]
    // A normal launch owns the app id on the bus: notification clicks reach it.
    [InlineData(false, false, null, true)]
    [InlineData(false, false, "post", true)]
    // Test and demo runs start several at once.
    [InlineData(true, false, null, false)]
    [InlineData(false, true, null, false)]
    [InlineData(false, true, "post", false)]
    // The test instance that posts real notifications takes the clicks.
    [InlineData(true, false, "post", true)]
    public void UniqueUnlessSeveralRunAtOnce(bool test, bool fake, string? notify, bool unique)
    {
        Assert.Equal(unique, AppInstance.Unique(test, fake, notify));
        Assert.Equal(unique ? Gio.ApplicationFlags.DefaultFlags : Gio.ApplicationFlags.NonUnique, AppInstance.Flags(unique));
    }
}
