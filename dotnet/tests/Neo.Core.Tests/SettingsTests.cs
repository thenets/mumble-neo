// A port of macos/Tests/NeoKitTests/SettingsTests.swift.

using System.Text;
using Neo.Core;
using J = Neo.Core.JsonValue;

namespace Neo.Core.Tests;

internal static class SettingsHelpers
{
    public static Settings Coerce(J? v) => SettingsCoercion.Coerce(v);

    public static Settings Migrate(J? version, J? s) => SettingsCoercion.Migrate(version, s);

    /// <summary>The defaults as a JSON object, with edits (a null value removes the key).</summary>
    public static J Defaults(Action<Dictionary<string, J?>>? edit = null)
    {
        var o = Settings.Defaults.Json.AsObject!.Value.ToDictionary(p => p.Key, p => (J?)p.Value);
        edit?.Invoke(o);
        return J.Obj(o.Where(p => p.Value is not null).Select(p => KeyValuePair.Create(p.Key, p.Value!)));
    }

    /// <summary>A v2 payload as the old client wrote it.</summary>
    public static readonly J V2 = J.Obj(
        ("displayName", "Ana"), ("defaultServerId", "lan-1"), ("rememberPassword", true), ("micMode", "ptt"),
        ("openThresholdDb", -40), ("holdOpenMs", 300), ("releaseAfterMs", 600), ("pttKey", "ShiftLeft"),
        ("inputDeviceId", "mic-1"), ("outputDeviceId", "out-1"), ("autoGain", false), ("sendKey", "ctrl-enter"),
        ("notifySound", false), ("highlightMentions", false), ("groupMessages", false), ("textScale", 2),
        ("reduceMotion", true), ("alwaysShowMembers", true));

    public static J With(this J o, string key, J? value)
    {
        var d = o.AsObject!.Value.ToDictionary(p => p.Key, p => p.Value);
        if (value is null) d.Remove(key);
        else d[key] = value;
        return J.Obj(d);
    }
}

public class SettingsSchemaTests
{
    [Fact]
    public void IsVersion13AndCoercesGarbageToDefaults()
    {
        Assert.Equal(13, Settings.SchemaVersion);
        Assert.Equal(Settings.Defaults, SettingsHelpers.Coerce(null));
        Assert.Equal(Settings.Defaults, SettingsHelpers.Coerce("nope"));
        Assert.Equal(Settings.Defaults, SettingsHelpers.Coerce(J.Arr(1, 2)));
        var bad = SettingsHelpers.Coerce(J.Obj(("micMode", "shout"), ("openThresholdDb", 99), ("textScale", 2.6),
            ("pttKey", "<script>"), ("jitterMinMs", "x"), ("voiceTargets", "x")));
        Assert.Equal(MicMode.Vad, bad.MicMode);
        Assert.Equal(-6, bad.OpenThresholdDb);
        Assert.Equal(3, bad.TextScale);
        Assert.Equal("Space", bad.PttKey);
        Assert.Equal(40, bad.JitterMinMs);
        Assert.Empty(bad.VoiceTargets);
    }

    [Fact]
    public void DefaultsToVoiceActivity() => Assert.Equal(MicMode.Vad, Settings.Defaults.MicMode);

    [Fact]
    public void KeepsTheJitterCeilingAboveTheFloor()
    {
        var s = SettingsHelpers.Coerce(J.Obj(("jitterMinMs", 200), ("jitterMaxMs", 60)));
        Assert.Equal(200, s.JitterMinMs);
        Assert.Equal(220, s.JitterMaxMs);
    }

    [Fact]
    public void RoundTripsAFullPayloadUnchanged()
    {
        var s = Settings.Defaults with
        {
            DisplayName = "Bo",
            DefaultAddress = "voice.example:8443",
            JitterMinMs = 60,
            JitterMaxMs = 400,
            VoiceTargets = [new VoiceTargetBinding(1, "Shout", "KeyF", [new StoredVoiceTarget(CurrentChannel: true, Children: true)])],
            PluginOrigins = ["https://game.example", "*"],
            AccessTokens = new Dictionary<string, ValueList<string>> { ["voice.example:8443"] = ["alpha", "beta"] },
            PositionalAudio = PositionalMode.Off,
            ShareMode = ShareModeSetting.Quality,
            Theme = ThemeChoice.Dark,
        };
        var wire = J.Parse(s.Json.Serialized());
        Assert.Equal(s, SettingsHelpers.Migrate(4, wire));
        Assert.Equal(s, SettingsHelpers.Migrate(12, wire));
    }

    [Fact]
    public void KeepsUnknownAndNotYetApplicableFields()
    {
        var raw = SettingsHelpers.Defaults(o =>
        {
            o["futureThing"] = J.Obj(("a", 1));
            o["pluginOrigins"] = J.Arr("https://g.example");
            o["shareAudio"] = true;
        });
        var s = SettingsHelpers.Coerce(raw);
        Assert.Equal(J.Obj(("a", 1)), s.Extra["futureThing"]);
        Assert.Equal(["https://g.example"], s.PluginOrigins);
        Assert.True(s.ShareAudio);
        var back = s.Json;
        Assert.Equal(J.Obj(("a", 1)), back["futureThing"]);
        Assert.Equal(s, SettingsHelpers.Coerce(J.Parse(back.Serialized())));
    }

    // Windows only: the blob is the web's JSON (camelCase keys, integers
    // without a fraction), so a web or Mac settings file reads the same here.
    [Fact]
    public void SerializesTheWebShape()
    {
        var text = SettingsStore.Encode(Settings.Defaults);
        var json = Encoding.UTF8.GetString(text);
        Assert.StartsWith("{\"settings\":{\"accessTokens\":{},\"alwaysShowMembers\":false,", json);
        Assert.Contains("\"micMode\":\"vad\"", json);
        Assert.Contains("\"outputVolume\":100,", json);
        Assert.Contains("\"openThresholdDb\":-45,", json);
        Assert.EndsWith("},\"version\":13}", json);
        Assert.Contains("\"cameraQuality\":\"auto\",", json);
        Assert.Contains("\"cameraAutoShow\":true,", json);
    }
}

public class SettingsMigrationTests
{
    [Fact]
    public void V12PayloadGetsTheCameraDefaults()
    {
        var s = SettingsHelpers.Migrate(12, SettingsHelpers.Defaults(o =>
        {
            o.Remove("cameraDeviceId");
            o.Remove("cameraQuality");
            o.Remove("cameraViewQuality");
            o.Remove("cameraAutoShow");
            o["displayName"] = "Bo";
        }));
        Assert.Equal("Bo", s.DisplayName);
        Assert.Equal("", s.CameraDeviceId);
        Assert.Equal(CameraQuality.Auto, s.CameraQuality);
        Assert.Equal(CameraQuality.Auto, s.CameraViewQuality);
        Assert.True(s.CameraAutoShow);
    }

    [Fact]
    public void CameraSettingsCoerceAndRoundTrip()
    {
        var s = SettingsHelpers.Coerce(J.Obj(("cameraDeviceId", new string('d', 300)), ("cameraQuality", "verylow"),
            ("cameraViewQuality", "ultra"), ("cameraAutoShow", false)));
        Assert.Equal(256, s.CameraDeviceId.Length);
        Assert.Equal(CameraQuality.VeryLow, s.CameraQuality);
        Assert.Equal(CameraQuality.Auto, s.CameraViewQuality);
        Assert.False(s.CameraAutoShow);
        Assert.Equal(s, SettingsHelpers.Coerce(s.Json));
        Assert.Empty(s.Extra);
    }

    [Fact]
    public void V4PayloadTakesTheNewDefaults()
    {
        var s = SettingsHelpers.Migrate(4, SettingsHelpers.Defaults(o =>
        {
            o["displayName"] = "Bo";
            o["positionalAudio"] = null;
            o["accessTokens"] = null;
        }));
        Assert.Equal(PositionalMode.Auto, s.PositionalAudio);
        Assert.Empty(s.AccessTokens);
        Assert.Equal("Bo", s.DisplayName);
    }

    [Fact]
    public void PositionalModeAndTokens()
    {
        Assert.Equal(PositionalMode.On, SettingsHelpers.Coerce(J.Obj(("positionalAudio", "on"))).PositionalAudio);
        Assert.Equal(PositionalMode.Auto, SettingsHelpers.Coerce(J.Obj(("positionalAudio", true))).PositionalAudio);
        Assert.Empty(SettingsCoercion.AccessTokens("x"));
        Assert.Empty(SettingsCoercion.AccessTokens(J.Arr(J.Arr("a", J.Arr("b")))));
        J longToken = new string('x', 129);
        var got = SettingsCoercion.AccessTokens(J.Obj(
            ("Voice.Example:8443", J.Arr(" alpha ", "alpha", "", 5, longToken, "beta")), ("empty:1", J.Arr()),
            ("bad:1", "alpha"), ("", J.Arr("z"))));
        Assert.Equal(new Dictionary<string, ValueList<string>> { ["voice.example:8443"] = ["alpha", "beta"] }, (ValueMap<string, ValueList<string>>)got);
        var many = new J.Array(Enumerable.Range(0, 40).Select(i => (J)$"t{i}").ToValueList());
        Assert.Equal(32, SettingsCoercion.AccessTokens(J.Obj(("a", many)))["a"].Count);
    }

    [Fact]
    public void TokensByAddress()
    {
        Assert.Equal("voice.example:8443", Settings.ServerKey(" Voice.Example:8443 "));
        var all = Settings.WithTokens(default, "Voice.Example:8443", ["a", " a", "b"]);
        Assert.Equal(new Dictionary<string, ValueList<string>> { ["voice.example:8443"] = ["a", "b"] }, (ValueMap<string, ValueList<string>>)all);
        var s = new Settings { AccessTokens = all };
        Assert.Equal(["a", "b"], s.Tokens("voice.example:8443"));
        Assert.Empty(s.Tokens("other:1"));
        Assert.Empty(Settings.WithTokens(all, "voice.example:8443", []));
    }

    [Fact]
    public void V5StartsEveryoneInAutomaticAudioKeepingManualValues()
    {
        var v5 = SettingsHelpers.Defaults(o =>
        {
            o["openThresholdDb"] = -38;
            o["releaseAfterMs"] = 800;
            o["autoGain"] = false;
            o["jitterMinMs"] = 60;
            foreach (var k in new[] { "audioAuto", "inputGainDb", "noiseSuppression", "echoCancellation" }) o[k] = null;
        });
        var s = SettingsHelpers.Migrate(5, v5);
        Assert.True(s.AudioAuto && s.InputGainDb == 0 && s.NoiseSuppression == NoiseSuppression.Rnnoise && s.EchoCancellation);
        Assert.True(s.OpenThresholdDb == -38 && s.ReleaseAfterMs == 800 && !s.AutoGain && s.JitterMinMs == 60);
    }

    [Fact]
    public void CoercesTheAudioKeys()
    {
        var bad = SettingsHelpers.Coerce(J.Obj(("audioAuto", "yes"), ("inputGainDb", 99), ("noiseSuppression", "magic"), ("echoCancellation", 0)));
        Assert.True(bad.AudioAuto && bad.InputGainDb == 24 && bad.NoiseSuppression == NoiseSuppression.Rnnoise && bad.EchoCancellation);
        Assert.Equal(-12, SettingsHelpers.Coerce(J.Obj(("inputGainDb", -40))).InputGainDb);
        Assert.Equal(NoiseSuppression.Off, SettingsHelpers.Coerce(J.Obj(("noiseSuppression", "off"))).NoiseSuppression);
    }

    [Fact]
    public void PluginOrigins()
    {
        Assert.Empty(SettingsHelpers.Coerce(J.Obj()).PluginOrigins);
        Assert.Empty(SettingsCoercion.PluginOrigins("x"));
        Assert.Equal(
            ["https://a.example", "http://b.test:8080", "*"],
            SettingsCoercion.PluginOrigins(J.Arr(
                "https://a.example", "https://a.example", "http://b.test:8080", "https://c.example/path", "nope", 3, "*")));
    }

    [Fact]
    public void V2CarriesFieldsAndFoldsHoldIntoRelease()
    {
        var s = SettingsHelpers.Migrate(2, SettingsHelpers.V2);
        Assert.True(s.DisplayName == "Ana" && s.MicMode == MicMode.Ptt && s.OpenThresholdDb == -40 && s.PttKey == "ShiftLeft");
        Assert.True(s.InputDeviceId == "mic-1" && s.OutputDeviceId == "out-1" && !s.AutoGain && s.SendKey == SendKey.CtrlEnter);
        Assert.True(!s.NotifySound && !s.HighlightMentions && !s.GroupMessages && s.TextScale == 2 && s.ReduceMotion && s.AlwaysShowMembers);
        Assert.False(s.Extra.ContainsKey("defaultServerId"));
        Assert.False(s.Extra.ContainsKey("holdOpenMs"));
        Assert.Equal("", s.DefaultAddress);
        Assert.Equal(900, s.ReleaseAfterMs);
        var untouched = SettingsHelpers.V2.With("holdOpenMs", 200).With("releaseAfterMs", 500);
        Assert.Equal(Settings.Defaults.ReleaseAfterMs, SettingsHelpers.Migrate(2, untouched).ReleaseAfterMs);
        Assert.True(s.JitterMinMs == 40 && s.VoiceTargets.IsEmpty && s.PluginOrigins.IsEmpty);
    }

    [Fact]
    public void V1FixesItsShutGateThreshold()
    {
        Assert.Equal(-45, SettingsHelpers.Migrate(1, SettingsHelpers.V2.With("openThresholdDb", -32)).OpenThresholdDb);
        Assert.Equal(-38, SettingsHelpers.Migrate(1, SettingsHelpers.V2.With("openThresholdDb", -38)).OpenThresholdDb);
    }

    [Fact]
    public void DiscardsUnknownVersions()
    {
        Assert.Equal(Settings.Defaults, SettingsHelpers.Migrate(14, SettingsHelpers.V2));
        Assert.Equal(Settings.Defaults, SettingsHelpers.Migrate(null, SettingsHelpers.V2));
        Assert.Equal(Settings.Defaults, SettingsHelpers.Migrate("13", SettingsHelpers.V2));
    }

    [Fact]
    public void VoiceTargetBindings()
    {
        var fp = string.Concat(Enumerable.Repeat("ab", 32));
        var output = SettingsCoercion.VoiceTargets(J.Arr(
            J.Obj(("id", 2), ("label", "Team"), ("key", "KeyV"), ("targets", J.Arr(J.Obj(("fingerprints", J.Arr(fp, "NOT-HEX"))), J.Obj(("nothing", true))))),
            J.Obj(("id", 2), ("label", "dup"), ("key", "KeyB"), ("targets", J.Arr())),
            J.Obj(("id", 31), ("label", "too big"), ("key", "KeyC"), ("targets", J.Arr())),
            J.Obj(("id", 1), ("key", "bad key!"), ("targets", J.Arr(J.Obj(("channel", 4), ("group", "admin"), ("links", true)))))));
        Assert.Equal(
            [
                new VoiceTargetBinding(1, "Target 1", "", [new StoredVoiceTarget(Channel: 4, Group: "admin", Links: true)]),
                new VoiceTargetBinding(2, "Team", "KeyV", [new StoredVoiceTarget(Fingerprints: new[] { fp })]),
            ],
            output);
    }

    [Fact]
    public void LaterFields()
    {
        Assert.False(Settings.Defaults.ShareAudio);
        Assert.False(SettingsHelpers.Coerce(J.Obj(("shareAudio", "yes"))).ShareAudio);
        Assert.Equal(ShareModeSetting.Fast, SettingsHelpers.Coerce(J.Obj(("shareMode", "ultra"))).ShareMode);
        Assert.Equal(ShareModeSetting.Quality, SettingsHelpers.Migrate(7, SettingsHelpers.Defaults(o => o["shareMode"] = "quality")).ShareMode);
        Assert.False(SettingsHelpers.Coerce(J.Obj(("outputAuto", "no"))).OutputAuto);
        Assert.True(SettingsHelpers.Coerce(J.Obj(("outputLevel", "no"))).OutputLevel);
        Assert.Equal(ThemeChoice.System, SettingsHelpers.Coerce(J.Obj(("theme", "sepia"))).Theme);
        Assert.Equal(ThemeChoice.Dark, SettingsHelpers.Migrate(10, SettingsHelpers.Defaults(o => o["theme"] = "dark")).Theme);
        Assert.Equal(200, SettingsHelpers.Coerce(J.Obj(("outputVolume", 250))).OutputVolume);
        Assert.Equal(73, SettingsHelpers.Coerce(J.Obj(("outputVolume", 72.6))).OutputVolume);
        Assert.Equal(100, SettingsHelpers.Coerce(J.Obj(("outputVolume", "loud"))).OutputVolume);
        Assert.True(Settings.Defaults.RememberPassword && !Settings.Defaults.OutputAuto && Settings.Defaults.OutputVolume == 100);
    }

    [Fact]
    public void GlobalPttKeyTakesOnlyAValidAccelerator()
    {
        Assert.Equal("", Settings.Defaults.GlobalPttKey);
        Assert.Equal("Control+Shift+Space", SettingsHelpers.Coerce(J.Obj(("globalPttKey", "Control+Shift+Space"))).GlobalPttKey);
        Assert.Equal("F13", SettingsHelpers.Coerce(J.Obj(("globalPttKey", "F13"))).GlobalPttKey);
        Assert.Equal("", SettingsHelpers.Coerce(J.Obj(("globalPttKey", "Shift"))).GlobalPttKey);
        Assert.Equal("", SettingsHelpers.Coerce(J.Obj(("globalPttKey", "Control+Control+A"))).GlobalPttKey);
        Assert.Equal("", SettingsHelpers.Coerce(J.Obj(("globalPttKey", "<script>"))).GlobalPttKey);
        Assert.Equal("", SettingsHelpers.Coerce(J.Obj(("globalPttKey", 7))).GlobalPttKey);
    }
}

public class SettingsStoreTests
{
    [Fact]
    public void LoadsSavesAndSurvivesGarbage()
    {
        var storage = new MemoryBlobStorage();
        var store = new SettingsStore(storage);
        Assert.Equal(Settings.Defaults, store.Settings);
        store.Settings = store.Settings with { DisplayName = "Zoe" };
        store.Update(s => s with { OutputVolume = 900 });
        Assert.Equal(200, store.Settings.OutputVolume); // coerced on update
        var again = new SettingsStore(storage);
        Assert.Equal("Zoe", again.Settings.DisplayName);
        Assert.Equal(200, again.Settings.OutputVolume);
        var blob = J.Parse(storage.Data(SettingsStore.Key));
        Assert.Equal((J)13, blob?["version"]);

        storage.Set(SettingsStore.Key, Encoding.UTF8.GetBytes("{not json"));
        Assert.Equal(Settings.Defaults, new SettingsStore(storage).Settings);
    }

    [Fact]
    public void ReadsAWebShapedBlob()
    {
        var storage = new MemoryBlobStorage();
        var web = J.Obj(("version", 11), ("settings", J.Obj(("displayName", "Web"), ("micMode", "ptt-mute"), ("extraWebThing", true))));
        storage.Set(SettingsStore.Key, web.Serialized());
        var store = new SettingsStore(storage);
        Assert.Equal("Web", store.Settings.DisplayName);
        Assert.Equal(MicMode.PttMute, store.Settings.MicMode);
        store.Settings = store.Settings with { DisplayName = "Native" };
        var saved = J.Parse(storage.Data(SettingsStore.Key));
        Assert.Equal((J)true, saved?["settings"]?["extraWebThing"]);
    }

    // Windows only: the file storage the app uses (%LOCALAPPDATA%\Mumble Neo).
    [Fact]
    public void FileStorageKeepsOneJsonFilePerKey()
    {
        var dir = Path.Combine(Path.GetTempPath(), "neo-settings-" + Guid.NewGuid().ToString("N"));
        try
        {
            var storage = new FileBlobStorage(dir);
            Assert.Null(storage.Data(SettingsStore.Key));
            var store = new SettingsStore(storage);
            store.Settings = store.Settings with { DisplayName = "Disk" };
            Assert.Equal(Path.Combine(Path.GetFullPath(dir), "settings.json"), storage.PathFor(SettingsStore.Key));
            Assert.True(File.Exists(storage.PathFor(SettingsStore.Key)));
            Assert.Equal("Disk", new SettingsStore(new FileBlobStorage(dir)).Settings.DisplayName);
            Assert.Equal(Path.Combine(Path.GetFullPath(dir), "trusted-certificates.json"), storage.PathFor("mumble-neo:trusted-certificates"));
            Assert.Equal(Path.Combine(Path.GetFullPath(dir), "a-b-c.json"), storage.PathFor("a/b\\c"));
            storage.Set(SettingsStore.Key, null);
            Assert.False(File.Exists(storage.PathFor(SettingsStore.Key)));
        }
        finally
        {
            foreach (var f in Directory.Exists(dir) ? Directory.GetFiles(dir) : []) File.Delete(f);
            if (Directory.Exists(dir)) Directory.Delete(dir);
        }
    }
}
