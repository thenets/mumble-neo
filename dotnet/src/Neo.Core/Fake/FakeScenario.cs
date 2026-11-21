// Named starting states for FakeEngine (NEO_FAKE=<name> in the app). A port of
// macos/Sources/NeoKit/Fake/FakeScenario.swift.

namespace Neo.Core;

public enum FakeScenario
{
    /// <summary>The join screen; joining works against the fake server.</summary>
    Join,
    /// <summary>Joined as "alex", with the ambient script running.</summary>
    Default,
    /// <summary>Joined as "alex", nothing moving (screenshots, UI tests).</summary>
    Quiet,
    /// <summary>Joined, then the connection drops and comes back after 6 s.</summary>
    Reconnecting,
    /// <summary>Joined in Gaming, next to Frank's classic client: the warning shows.</summary>
    Classic,
    /// <summary>Every join is refused: the name is taken.</summary>
    NameTaken,
    /// <summary>The certificate is not trusted until it is pinned (TOFU sheet).</summary>
    Tofu,
    /// <summary>Joined as "alex" in a Lobby full of cameras, nothing else moving (the camera grid).</summary>
    Cameras,
}

public static class FakeScenarios
{
    /// <summary>The name the auto-joining scenarios use.</summary>
    public const string Name = "alex";

    public const string Address = "fake.neo.local:8443";

    public static string RawValue(this FakeScenario s) => s switch
    {
        FakeScenario.Join => "join",
        FakeScenario.Default => "default",
        FakeScenario.Quiet => "quiet",
        FakeScenario.Reconnecting => "reconnecting",
        FakeScenario.Classic => "classic",
        FakeScenario.NameTaken => "name-taken",
        FakeScenario.Cameras => "cameras",
        _ => "tofu",
    };

    public static FakeScenario? FromRaw(string raw) =>
        Enum.GetValues<FakeScenario>().Select(s => (FakeScenario?)s).FirstOrDefault(s => s!.Value.RawValue() == raw);

    /// <summary>The engine options for this scenario.</summary>
    public static FakeEngineOptions Options(this FakeScenario s) => s switch
    {
        FakeScenario.Quiet or FakeScenario.Classic => new FakeEngineOptions { Script = false },
        FakeScenario.NameTaken => new FakeEngineOptions
        {
            FailWith = new ClientError(ErrorCode.NameTaken, "That name is already in use.", false, ClientErrorField.Name),
        },
        FakeScenario.Tofu => new FakeEngineOptions { RequirePin = FakeEngine.CertFingerprint },
        FakeScenario.Cameras => new FakeEngineOptions { Script = false, ExtraCameras = 7 },
        _ => new FakeEngineOptions(),
    };

    /// <summary>Whether the app joins by itself at launch.</summary>
    public static bool AutoJoins(this FakeScenario s) =>
        s is FakeScenario.Default or FakeScenario.Quiet or FakeScenario.Reconnecting or FakeScenario.Classic or FakeScenario.Cameras;

    /// <summary>A FakeEngine set up for this scenario.</summary>
    public static FakeEngine MakeEngine(this FakeScenario s, IFakeScheduler? scheduler = null) =>
        new(s.Options(), scheduler);

    /// <summary>
    /// What the scenario does once the engine is connected (after the app's
    /// own connect): move channels, drop the connection.
    /// </summary>
    public static void AfterConnect(this FakeScenario s, FakeEngine engine)
    {
        switch (s)
        {
            case FakeScenario.Classic:
                engine.SendNow(new ClientCommand.UserState(new UserStateChange(Channel: 2)));
                engine.SetTalking(6, true);
                break;
            case FakeScenario.Reconnecting:
                engine.Scheduler.After(1500, () => engine.SimulateReconnect(6000));
                break;
            case FakeScenario.Quiet:
                engine.SetTalking(2, true);
                break;
        }
    }
}
