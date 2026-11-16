// How this launch starts: which engine, and the debug switches used for
// screenshots and UI checks. A port of the parts of
// macos/Sources/NeoApp/LaunchOptions.swift that select the fake world; each
// is read from the environment.
//
//   NEO_FAKE=<scenario>   run on FakeEngine (FakeScenario: join, default,
//                         quiet, reconnecting, classic, name-taken, tofu; 1 = default)
//   NEO_DIALOG=<kind>     open a dialog once joined (serverInfo, encryption,
//                         classicWarning, localVolume, userInfo, identity,
//                         voiceTargets, comment, avatar, banList, acl, ...)
//   NEO_APPEARANCE=light|dark   force the window theme
//   NEO_SETTINGS=<pane>   open Settings at launch (a pane name, or 1)
//   NEO_FRAME=x,y,w,h     place the main window (also NEO_SIZE=w,h)
//   NEO_EPHEMERAL=1       keep settings, recent servers and the rest in memory
//                         only (implied by NEO_FAKE, as on the Mac)
//   NEO_DATA_DIR=path     the data directory instead of LocalApplicationData/Mumble Neo
//   NEO_AUTO_JOIN=1       join at launch in every scenario (name-taken, tofu:
//                         the refusal and the TOFU dialog, for screenshots)
//   NEO_DEMO_VOICE=1, NEO_DEMO_WHISPER=<id>, NEO_VOLUME_POPOVER=sidebar|inspector
//                         the Mac's VoiceDemo screenshot setups
//   NEO_IDENTITY_FILE=path  keep the identity key in this file, not in the OS key store
//   NEO_TEST_*            test mode (TestMode.cs, Logic/TestModeProtocol.cs);
//                         it implies NEO_EPHEMERAL
//
// Without NEO_FAKE the app runs on LiveEngine (libneo + Neo.Audio over
// the OS audio, or the virtual audio device in test mode): AppServices.

using Neo.Core;

namespace Neo.Shell;

/// <summary>A forced window theme (NEO_APPEARANCE); each shell maps it to its toolkit's.</summary>
public enum Appearance { Light, Dark }

public sealed record LaunchOptions
{
    public FakeScenario? Fake { get; init; }
    public string? Dialog { get; init; }
    public Appearance? Appearance { get; init; }
    public SettingsPane? SettingsPane { get; init; }
    public bool OpenSettings { get; init; }
    public (int X, int Y, int W, int H)? Frame { get; init; }
    public (int W, int H)? Size { get; init; }
    public bool Ephemeral { get; init; }
    public string DataDirectory { get; init; } = "";
    public bool DemoVoice { get; init; }
    public bool AutoJoin { get; init; }
    public uint? DemoWhisper { get; init; }
    public LocalVolumeAnchor.PlaceKind? VolumePopover { get; init; }
    public string? IdentityFile { get; init; }
    public TestModeOptions? Test { get; init; }

    public static string? Value(string key) => Environment.GetEnvironmentVariable(key) is { Length: > 0 } v ? v : null;

    public static LaunchOptions Current()
    {
        FakeScenario? fake = null;
        if (Value("NEO_FAKE") is { } f)
        {
            fake = FakeScenarios.FromRaw(f) ?? (f == "1" ? FakeScenario.Default : null);
            if (fake is null) Console.Error.WriteLine($"mumble-neo: unknown NEO_FAKE scenario {f}; using join");
            fake ??= FakeScenario.Join;
        }
        Appearance? appearance = Value("NEO_APPEARANCE") switch
        {
            "dark" => Shell.Appearance.Dark,
            "light" => Shell.Appearance.Light,
            _ => null,
        };
        SettingsPane? pane = null;
        var open = false;
        if (Value("NEO_SETTINGS") is { } p)
        {
            open = true;
            pane = SettingsPanes.All.Cast<SettingsPane?>().FirstOrDefault(x =>
                x!.Value.Title().StartsWith(p, StringComparison.OrdinalIgnoreCase) || x.Value.ToString().Equals(p, StringComparison.OrdinalIgnoreCase));
        }
        (int, int, int, int)? frame = null;
        if (Value("NEO_FRAME") is { } fr && Ints(fr) is { Length: 4 } n) frame = (n[0], n[1], n[2], n[3]);
        (int, int)? size = null;
        if (Value("NEO_SIZE") is { } sz && Ints(sz) is { Length: 2 } m) size = (m[0], m[1]);
        var dir = Value("NEO_DATA_DIR")
            ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Mumble Neo");
        LocalVolumeAnchor.PlaceKind? popover = Value("NEO_VOLUME_POPOVER") switch
        {
            "sidebar" => LocalVolumeAnchor.PlaceKind.Sidebar,
            "inspector" => LocalVolumeAnchor.PlaceKind.Inspector,
            _ => null,
        };
        TestModeOptions? test = null;
        try
        {
            test = TestModeOptions.Parse(Value, Environment.ProcessId);
        }
        catch (FormatException e)
        {
            Log.Info(e.Message);
        }
        return new LaunchOptions
        {
            Fake = fake,
            Dialog = Value("NEO_DIALOG"),
            Appearance = appearance,
            SettingsPane = pane,
            OpenSettings = open,
            Frame = frame,
            Size = size,
            Ephemeral = Value("NEO_EPHEMERAL") == "1" || fake is not null || test is not null,
            DataDirectory = dir,
            DemoVoice = Value("NEO_DEMO_VOICE") is not null,
            AutoJoin = Value("NEO_AUTO_JOIN") == "1",
            DemoWhisper = uint.TryParse(Value("NEO_DEMO_WHISPER"), out var w) ? w : null,
            VolumePopover = popover,
            IdentityFile = Value("NEO_IDENTITY_FILE"),
            Test = fake is null ? test : null,
        };
    }

    private static int[] Ints(string s) =>
        s.Split(',').Select(x => int.TryParse(x.Trim(), out var v) ? (int?)v : null).Where(v => v is not null).Select(v => v!.Value).ToArray();

    /// <summary>The dialog NEO_DIALOG names, for the fake world (the Mac's list, plus comment and avatar).</summary>
    public DialogRoute? DialogRoute() => Dialog switch
    {
        "serverInfo" => new DialogRoute.ServerInfo(),
        "encryption" => new DialogRoute.Encryption(),
        "classicWarning" => new DialogRoute.ClassicWarning(),
        "localVolume" => new DialogRoute.LocalVolume(2),
        "userInfo" => new DialogRoute.UserInfo(2),
        "identity" => new DialogRoute.Identity(),
        "voiceTargets" => new DialogRoute.VoiceTargets(),
        "comment" => new DialogRoute.Comment(null),
        "otherComment" => new DialogRoute.Comment(2),
        "avatar" => new DialogRoute.Avatar(),
        "banList" => new DialogRoute.BanList(),
        "acl" => new DialogRoute.Acl(1),
        _ => null,
    };
}
