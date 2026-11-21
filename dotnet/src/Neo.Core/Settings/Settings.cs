// Persisted user preferences, schema version 13: the shape, the defaults and
// the coercion that turns any parsed payload (hand-edited, half-written, or
// from an older version) into a complete Settings. A port of
// macos/Sources/NeoKit/Settings/Settings.swift (web/src/settings/schema.ts).
// Pure: no storage access (SettingsStore does that).
//
// Every field is validated on load; a bad value falls back to its default.
// Fields that do not apply natively yet (pluginOrigins, positionalAudio,
// shareAudio, shareMode) are kept, and so is any key this build does not
// know (Extra), so a payload round-trips unchanged. The JSON field names
// are the web's (camelCase), so the same blob means the same thing on the
// web, the Mac and here.

using System.Text.RegularExpressions;

namespace Neo.Core;

public enum MicMode { Vad, Ptt, PttMute }
public enum SendKey { Enter, CtrlEnter }
public enum NoiseSuppression { Rnnoise, Deepfilter, Browser, Off }
public enum PositionalMode { Auto, On, Off }
public enum ShareModeSetting { Quality, Fast }
public enum ThemeChoice { System, Light, Dark }

/// <summary>The settings enums' stored names (the web's string unions).</summary>
public static class SettingsEnums
{
    private static readonly Dictionary<Type, (Enum Value, string Raw)[]> Names = new()
    {
        [typeof(MicMode)] = [(MicMode.Vad, "vad"), (MicMode.Ptt, "ptt"), (MicMode.PttMute, "ptt-mute")],
        [typeof(SendKey)] = [(SendKey.Enter, "enter"), (SendKey.CtrlEnter, "ctrl-enter")],
        [typeof(NoiseSuppression)] =
        [
            (NoiseSuppression.Rnnoise, "rnnoise"), (NoiseSuppression.Deepfilter, "deepfilter"),
            (NoiseSuppression.Browser, "browser"), (NoiseSuppression.Off, "off"),
        ],
        [typeof(PositionalMode)] = [(PositionalMode.Auto, "auto"), (PositionalMode.On, "on"), (PositionalMode.Off, "off")],
        [typeof(ShareModeSetting)] = [(ShareModeSetting.Quality, "quality"), (ShareModeSetting.Fast, "fast")],
        [typeof(ThemeChoice)] = [(ThemeChoice.System, "system"), (ThemeChoice.Light, "light"), (ThemeChoice.Dark, "dark")],
        [typeof(CameraQuality)] =
        [
            (CameraQuality.Auto, "auto"), (CameraQuality.High, "high"), (CameraQuality.Mid, "mid"),
            (CameraQuality.Low, "low"), (CameraQuality.VeryLow, "verylow"),
        ],
    };

    public static string RawValue<T>(this T v) where T : struct, Enum =>
        Names[typeof(T)].First(n => n.Value.Equals(v)).Raw;

    public static T? FromRaw<T>(string? raw) where T : struct, Enum
    {
        if (raw is null) return null;
        foreach (var (value, r) in Names[typeof(T)])
        {
            if (r == raw) return (T)value;
        }
        return null;
    }
}

/// <summary>
/// One whisper/shout target as stored: users by fingerprint (sessions change
/// on every reconnect), resolved to sessions when the VoiceTarget is sent.
/// </summary>
public sealed record StoredVoiceTarget(
    ValueList<string>? Fingerprints = null,
    uint? Channel = null,
    /// <summary>Whichever channel you are in when it is sent.</summary>
    bool CurrentChannel = false,
    string? Group = null,
    bool Links = false,
    bool Children = false);

/// <summary>A key that, held, sends voice to VoiceTarget Id instead of your channel.</summary>
public sealed record VoiceTargetBinding(
    /// <summary>VoiceTarget id, 1..30.</summary>
    int Id,
    string Label,
    /// <summary>KeyboardEvent.code; "" = no key.</summary>
    string Key = "",
    ValueList<StoredVoiceTarget> Targets = default);

public sealed record Settings
{
    public const int SchemaVersion = 13;

    // Profile
    public string DisplayName { get; init; } = "";
    /// <summary>host:port joined by default.</summary>
    public string DefaultAddress { get; init; } = "";
    public bool RememberPassword { get; init; } = true;

    // Voice (capture and gate)
    public MicMode MicMode { get; init; } = MicMode.Vad;
    /// <summary>"Auto-enhance input".</summary>
    public bool AudioAuto { get; init; } = true;
    public double InputGainDb { get; init; }
    public NoiseSuppression NoiseSuppression { get; init; } = NoiseSuppression.Rnnoise;
    public bool EchoCancellation { get; init; } = true;
    public double OpenThresholdDb { get; init; } = -45;
    public double ReleaseAfterMs { get; init; } = 500;
    public string PttKey { get; init; } = "Space";
    /// <summary>The desktop apps' global push-to-talk key, an Electron accelerator ("" = none).</summary>
    public string GlobalPttKey { get; init; } = "";
    public string InputDeviceId { get; init; } = "";
    public bool AutoGain { get; init; } = true;

    // Playback
    public string OutputDeviceId { get; init; } = "";
    /// <summary>Percent, 0..200.</summary>
    public double OutputVolume { get; init; } = 100;
    /// <summary>"Auto-enhance output".</summary>
    public bool OutputAuto { get; init; }
    public bool OutputDenoise { get; init; } = true;
    public bool OutputLevel { get; init; } = true;
    public double JitterMinMs { get; init; } = 40;
    public double JitterMaxMs { get; init; } = 300;

    // Whisper / shout
    public ValueList<VoiceTargetBinding> VoiceTargets { get; init; }

    // Plugins (web only; kept so they round-trip)
    public ValueList<string> PluginOrigins { get; init; }
    public PositionalMode PositionalAudio { get; init; } = PositionalMode.Auto;

    // Access tokens, per server (ServerKey(address))
    public ValueMap<string, ValueList<string>> AccessTokens { get; init; }

    // Screen sharing (later milestone; kept)
    public bool ShareAudio { get; init; }
    public ShareModeSetting ShareMode { get; init; } = ShareModeSetting.Fast;

    // Camera (docs/protocol.md section 12; v13)
    /// <summary>The camera to open ("" = the system's default).</summary>
    public string CameraDeviceId { get; init; } = "";
    /// <summary>"Camera quality": the most you send (the adaptation runs below it); followed while live too.</summary>
    public CameraQuality CameraQuality { get; init; } = CameraQuality.Auto;
    /// <summary>"Incoming video quality": the most you receive of each camera (Auto: from the tile's size).</summary>
    public CameraQuality CameraViewQuality { get; init; } = CameraQuality.Auto;
    /// <summary>Show the cameras in your channel by themselves; off, a click on a camera badge shows one.</summary>
    public bool CameraAutoShow { get; init; } = true;

    // Text & chat
    public SendKey SendKey { get; init; } = SendKey.Enter;
    public bool NotifySound { get; init; } = true;
    public bool PresenceSound { get; init; } = true;
    public bool HighlightMentions { get; init; } = true;
    public bool GroupMessages { get; init; } = true;

    // Appearance
    public ThemeChoice Theme { get; init; } = ThemeChoice.System;
    /// <summary>0 = 100%, each step +10%.</summary>
    public int TextScale { get; init; }
    public bool ReduceMotion { get; init; }
    public bool AlwaysShowMembers { get; init; }

    /// <summary>Keys this build does not know, kept verbatim.</summary>
    public ValueMap<string, JsonValue> Extra { get; init; }

    public static readonly Settings Defaults = new();

    public static readonly (double Min, double Max) InputGainRange = (-12, 24);
    public static readonly (double Min, double Max) JitterMinRange = (20, 200);
    public static readonly (double Min, double Max) JitterMaxRange = (60, 1000);
    public static readonly (double Min, double Max) OutputVolumeRange = (0, 200);
    public const int MaxTokenLength = 128;
    public const int MaxTokensPerServer = 32;
    internal const int MaxTokenServers = 64;
    internal const int MaxPluginOrigins = 32;

    /// <summary>The keys the schema owns (everything else goes to Extra).</summary>
    public static readonly IReadOnlySet<string> KnownKeys = new HashSet<string>
    {
        "displayName", "defaultAddress", "rememberPassword", "micMode", "audioAuto", "inputGainDb",
        "noiseSuppression", "echoCancellation", "openThresholdDb", "releaseAfterMs", "pttKey", "globalPttKey",
        "inputDeviceId", "autoGain", "outputDeviceId", "outputVolume", "outputAuto", "outputDenoise", "outputLevel",
        "jitterMinMs", "jitterMaxMs", "voiceTargets", "pluginOrigins", "positionalAudio", "accessTokens",
        "shareAudio", "shareMode", "sendKey", "notifySound", "presenceSound", "highlightMentions", "groupMessages",
        "theme", "textScale", "reduceMotion", "alwaysShowMembers", "cameraDeviceId", "cameraQuality", "cameraViewQuality",
        "cameraAutoShow",
    };

    // access tokens

    /// <summary>The key a server's tokens (and password) are stored under: its address, lowercased.</summary>
    public static string ServerKey(string address) => address.Trim().ToLowerInvariant();

    /// <summary>The tokens stored for a server address.</summary>
    public ValueList<string> Tokens(string address) =>
        AccessTokens.TryGetValue(ServerKey(address), out var t) ? t : default;

    /// <summary>AccessTokens with one server's list replaced (an empty list removes the entry).</summary>
    public static ValueMap<string, ValueList<string>> WithTokens(
        ValueMap<string, ValueList<string>> all, string address, IEnumerable<string> tokens)
    {
        var list = SettingsCoercion.TokenList(new JsonValue.Array(tokens.Select(t => (JsonValue)t).ToValueList()));
        var key = ServerKey(address);
        return list.IsEmpty ? all.Remove(key) : all.SetItem(key, list);
    }

    /// <summary>The settings as the web's JSON object (unknown keys included).</summary>
    public JsonValue Json
    {
        get
        {
            JsonValue Target(StoredVoiceTarget t)
            {
                var o = new List<(string, JsonValue)>();
                if (t.Fingerprints is { } f) o.Add(("fingerprints", new JsonValue.Array(f.Select(x => (JsonValue)x).ToValueList())));
                if (t.Channel is { } c) o.Add(("channel", (double)c));
                if (t.CurrentChannel) o.Add(("currentChannel", true));
                if (t.Group is { } g) o.Add(("group", g));
                if (t.Links) o.Add(("links", true));
                if (t.Children) o.Add(("children", true));
                return JsonValue.Obj([.. o]);
            }
            var targets = VoiceTargets.Select(b => JsonValue.Obj(
                ("id", b.Id), ("label", b.Label), ("key", b.Key),
                ("targets", new JsonValue.Array(b.Targets.Select(Target).ToValueList())))).ToValueList();
            var o = new Dictionary<string, JsonValue>(Extra)
            {
                ["displayName"] = DisplayName,
                ["defaultAddress"] = DefaultAddress,
                ["rememberPassword"] = RememberPassword,
                ["micMode"] = MicMode.RawValue(),
                ["audioAuto"] = AudioAuto,
                ["inputGainDb"] = InputGainDb,
                ["noiseSuppression"] = NoiseSuppression.RawValue(),
                ["echoCancellation"] = EchoCancellation,
                ["openThresholdDb"] = OpenThresholdDb,
                ["releaseAfterMs"] = ReleaseAfterMs,
                ["pttKey"] = PttKey,
                ["globalPttKey"] = GlobalPttKey,
                ["inputDeviceId"] = InputDeviceId,
                ["autoGain"] = AutoGain,
                ["outputDeviceId"] = OutputDeviceId,
                ["outputVolume"] = OutputVolume,
                ["outputAuto"] = OutputAuto,
                ["outputDenoise"] = OutputDenoise,
                ["outputLevel"] = OutputLevel,
                ["jitterMinMs"] = JitterMinMs,
                ["jitterMaxMs"] = JitterMaxMs,
                ["voiceTargets"] = new JsonValue.Array(targets),
                ["pluginOrigins"] = new JsonValue.Array(PluginOrigins.Select(x => (JsonValue)x).ToValueList()),
                ["positionalAudio"] = PositionalAudio.RawValue(),
                ["accessTokens"] = JsonValue.Obj(AccessTokens.Select(p => KeyValuePair.Create(
                    p.Key, (JsonValue)new JsonValue.Array(p.Value.Select(x => (JsonValue)x).ToValueList())))),
                ["shareAudio"] = ShareAudio,
                ["shareMode"] = ShareMode.RawValue(),
                ["sendKey"] = SendKey.RawValue(),
                ["notifySound"] = NotifySound,
                ["presenceSound"] = PresenceSound,
                ["highlightMentions"] = HighlightMentions,
                ["groupMessages"] = GroupMessages,
                ["theme"] = Theme.RawValue(),
                ["textScale"] = TextScale,
                ["reduceMotion"] = ReduceMotion,
                ["alwaysShowMembers"] = AlwaysShowMembers,
                ["cameraDeviceId"] = CameraDeviceId,
                ["cameraQuality"] = CameraQuality.RawValue(),
                ["cameraViewQuality"] = CameraViewQuality.RawValue(),
                ["cameraAutoShow"] = CameraAutoShow,
            };
            return JsonValue.Obj(o);
        }
    }
}

/// <summary>The coercion helpers (web schema.ts guards), public for the tests.</summary>
public static partial class SettingsCoercion
{
    [GeneratedRegex("^[A-Za-z0-9]{1,32}$")]
    private static partial Regex KeyCodeRe();

    [GeneratedRegex("^[0-9a-f]{16,128}$")]
    private static partial Regex HexFingerprintRe();

    [GeneratedRegex(@"^(?:[a-z0-9]|f(?:[1-9]|1[0-9]|2[0-4])|space|tab|capslock|numlock|scrolllock|backspace|delete|insert|return|enter|up|down|left|right|home|end|pageup|pagedown|escape|esc|volumeup|volumedown|volumemute|medianexttrack|mediaprevioustrack|mediastop|mediaplaypause|printscreen|num[0-9]|numdec|numadd|numsub|nummult|numdiv|plus|[-=\[\]\\;',./`])$")]
    private static partial Regex AcceleratorKeyRe();

    // scheme://host[:port], nothing else (the URL parser's serialisation of an origin).
    [GeneratedRegex(@"^([a-z]+)://([^/?#@:\[\]\s\\%]+)(?::([0-9]+))?$")]
    private static partial Regex OriginRe();

    private static readonly HashSet<string> Modifiers =
    [
        "command", "cmd", "control", "ctrl", "commandorcontrol", "cmdorctrl", "alt", "option", "altgr", "shift", "super",
        "meta",
    ];

    /// <summary>Whether s is a KeyboardEvent.code as the settings accept one.</summary>
    public static bool IsKeyCode(string s) => KeyCodeRe().IsMatch(s);

    internal static T OneOf<T>(JsonValue? v, T fallback) where T : struct, Enum =>
        SettingsEnums.FromRaw<T>(v?.AsString) ?? fallback;

    internal static double NumIn(JsonValue? v, (double Min, double Max) range, double fallback)
    {
        if (v?.AsNumber is not { } n) return fallback;
        return Math.Min(range.Max, Math.Max(range.Min, n));
    }

    internal static bool Bool(JsonValue? v, bool fallback) => v?.AsBool ?? fallback;

    /// <summary>A string cut to max UTF-16 units (JS slice), or the fallback.</summary>
    internal static string Str(JsonValue? v, int max, string fallback = "")
    {
        if (v?.AsString is not { } s) return fallback;
        return s.Length <= max ? s : s[..max];
    }

    /// <summary>JS Math.round: halves round up.</summary>
    internal static double JsRound(double x) => Math.Floor(x + 0.5);

    /// <summary>Whether v is an accelerator Electron accepts: distinct modifiers, then exactly one key.</summary>
    public static bool IsAccelerator(JsonValue? v)
    {
        if (v?.AsString is not { } s || s.Length == 0 || s.Length > 64) return false;
        var parts = s.Split('+').ToList();
        var key = parts[^1].ToLowerInvariant();
        parts.RemoveAt(parts.Count - 1);
        if (!AcceleratorKeyRe().IsMatch(key)) return false;
        var mods = parts.Select(p => p.ToLowerInvariant()).ToList();
        return mods.All(Modifiers.Contains) && mods.Distinct().Count() == mods.Count;
    }

    internal static StoredVoiceTarget? Target(JsonValue raw)
    {
        if (raw.AsObject is not { } o) return null;
        var t = new StoredVoiceTarget();
        if (o.Get("fingerprints")?.AsArray is { } fps)
        {
            var ok = fps.Select(f => f.AsString).OfType<string>().Where(f => HexFingerprintRe().IsMatch(f)).Take(64).ToValueList();
            if (!ok.IsEmpty) t = t with { Fingerprints = ok };
        }
        if (o.Get("channel")?.AsNumber is { } c && c >= 0 && Math.Round(c) == c && c <= uint.MaxValue)
            t = t with { Channel = (uint)c };
        if (o.Get("currentChannel")?.AsBool == true) t = t with { CurrentChannel = true };
        if (o.Get("group")?.AsString is { Length: > 0 } g) t = t with { Group = Str(g, 64) };
        if (o.Get("links")?.AsBool == true) t = t with { Links = true };
        if (o.Get("children")?.AsBool == true) t = t with { Children = true };
        return t.Fingerprints is not null || t.Channel is not null || t.CurrentChannel ? t : null;
    }

    public static ValueList<VoiceTargetBinding> VoiceTargets(JsonValue? raw)
    {
        if (raw?.AsArray is not { } list) return default;
        var output = new List<VoiceTargetBinding>();
        var ids = new HashSet<int>();
        foreach (var b in list)
        {
            if (b.AsObject is not { } o || o.Get("id")?.AsNumber is not { } n || Math.Round(n) != n || n < 1 || n > 30) continue;
            var id = (int)n;
            if (!ids.Add(id)) continue;
            var key = o.Get("key")?.AsString is { } k && IsKeyCode(k) ? k : "";
            var targets = (o.Get("targets")?.AsArray ?? default).Select(Target).OfType<StoredVoiceTarget>().Take(16).ToValueList();
            output.Add(new VoiceTargetBinding(id, Str(o.Get("label"), 64, $"Target {id}"), key, targets));
        }
        return output.OrderBy(b => b.Id).ToValueList();
    }

    /// <summary>Keep "*" and well-formed origins (scheme://host[:port], nothing else), deduplicated.</summary>
    public static ValueList<string> PluginOrigins(JsonValue? raw)
    {
        if (raw?.AsArray is not { } list) return default;
        var output = new List<string>();
        foreach (var v in list)
        {
            if (v.AsString is not { } s || s.Length > 256) continue;
            var o = s.Trim();
            if ((o == "*" || IsOrigin(o)) && !output.Contains(o)) output.Add(o);
            if (output.Count == Settings.MaxPluginOrigins) break;
        }
        return output.ToValueList();
    }

    /// <summary>Whether o is exactly an origin as the URL parser serialises it.</summary>
    internal static bool IsOrigin(string o)
    {
        var m = OriginRe().Match(o);
        if (!m.Success) return false;
        var defaults = new Dictionary<string, int> { ["http"] = 80, ["https"] = 443, ["ws"] = 80, ["wss"] = 443, ["ftp"] = 21 };
        if (!defaults.TryGetValue(m.Groups[1].Value, out var def)) return false;
        var host = m.Groups[2].Value;
        if (host.Length == 0 || host != host.ToLowerInvariant()) return false;
        if (m.Groups[3].Success)
        {
            var digits = m.Groups[3].Value;
            if (!int.TryParse(digits, out var port) || port > 65535 || port.ToString() != digits || port == def) return false;
        }
        return true;
    }

    /// <summary>Trimmed, non-empty, deduplicated tokens, at most MaxTokensPerServer.</summary>
    public static ValueList<string> TokenList(JsonValue? raw)
    {
        if (raw?.AsArray is not { } list) return default;
        var output = new List<string>();
        foreach (var v in list)
        {
            if (v.AsString is not { } s) continue;
            var t = s.Trim();
            if (t.Length == 0 || t.Length > Settings.MaxTokenLength || output.Contains(t)) continue;
            output.Add(t);
            if (output.Count == Settings.MaxTokensPerServer) break;
        }
        return output.ToValueList();
    }

    public static ValueMap<string, ValueList<string>> AccessTokens(JsonValue? raw)
    {
        if (raw?.AsObject is not { } o) return default;
        var output = new Dictionary<string, ValueList<string>>();
        // JS object key order is insertion order; sort for determinism here.
        foreach (var (k, v) in o.OrderBy(p => p.Key, StringComparer.Ordinal))
        {
            var key = k.Trim().ToLowerInvariant();
            if (key.Length == 0 || key.Length > 255 || output.ContainsKey(key)) continue;
            var list = TokenList(v);
            if (list.IsEmpty) continue;
            output[key] = list;
            if (output.Count == Settings.MaxTokenServers) break;
        }
        return output;
    }

    /// <summary>Coerce an arbitrary parsed payload into a complete v13 Settings.</summary>
    public static Settings Coerce(JsonValue? raw)
    {
        if (raw?.AsObject is not { } o) return new Settings();
        var d = Settings.Defaults;
        JsonValue? F(string k) => o.Get(k);
        var jitterMin = NumIn(F("jitterMinMs"), Settings.JitterMinRange, d.JitterMinMs);
        return new Settings
        {
            DisplayName = Str(F("displayName"), 64),
            DefaultAddress = Str(F("defaultAddress"), 255).Trim(),
            RememberPassword = Bool(F("rememberPassword"), d.RememberPassword),

            MicMode = OneOf(F("micMode"), d.MicMode),
            AudioAuto = Bool(F("audioAuto"), d.AudioAuto),
            InputGainDb = NumIn(F("inputGainDb"), Settings.InputGainRange, d.InputGainDb),
            NoiseSuppression = OneOf(F("noiseSuppression"), d.NoiseSuppression),
            EchoCancellation = Bool(F("echoCancellation"), d.EchoCancellation),
            OpenThresholdDb = NumIn(F("openThresholdDb"), (-60, -6), d.OpenThresholdDb),
            ReleaseAfterMs = NumIn(F("releaseAfterMs"), (0, 1500), d.ReleaseAfterMs),
            PttKey = F("pttKey")?.AsString is { } ptt && IsKeyCode(ptt) ? ptt : d.PttKey,
            GlobalPttKey = IsAccelerator(F("globalPttKey")) ? F("globalPttKey")!.AsString! : d.GlobalPttKey,
            InputDeviceId = Str(F("inputDeviceId"), 256),
            AutoGain = Bool(F("autoGain"), d.AutoGain),

            OutputDeviceId = Str(F("outputDeviceId"), 256),
            OutputVolume = JsRound(NumIn(F("outputVolume"), Settings.OutputVolumeRange, d.OutputVolume)),
            OutputAuto = Bool(F("outputAuto"), d.OutputAuto),
            OutputDenoise = Bool(F("outputDenoise"), d.OutputDenoise),
            OutputLevel = Bool(F("outputLevel"), d.OutputLevel),
            JitterMinMs = jitterMin,
            JitterMaxMs = Math.Max(jitterMin + 20, NumIn(F("jitterMaxMs"), Settings.JitterMaxRange, d.JitterMaxMs)),

            VoiceTargets = VoiceTargets(F("voiceTargets")),
            PluginOrigins = PluginOrigins(F("pluginOrigins")),
            PositionalAudio = OneOf(F("positionalAudio"), d.PositionalAudio),
            AccessTokens = AccessTokens(F("accessTokens")),
            ShareAudio = Bool(F("shareAudio"), d.ShareAudio),
            ShareMode = OneOf(F("shareMode"), d.ShareMode),

            SendKey = OneOf(F("sendKey"), d.SendKey),
            NotifySound = Bool(F("notifySound"), d.NotifySound),
            PresenceSound = Bool(F("presenceSound"), d.PresenceSound),
            HighlightMentions = Bool(F("highlightMentions"), d.HighlightMentions),
            GroupMessages = Bool(F("groupMessages"), d.GroupMessages),

            Theme = OneOf(F("theme"), d.Theme),
            TextScale = (int)JsRound(NumIn(F("textScale"), (0, 4), d.TextScale)),
            ReduceMotion = Bool(F("reduceMotion"), d.ReduceMotion),
            AlwaysShowMembers = Bool(F("alwaysShowMembers"), d.AlwaysShowMembers),

            CameraDeviceId = Str(F("cameraDeviceId"), 256),
            CameraQuality = OneOf(F("cameraQuality"), d.CameraQuality),
            CameraViewQuality = OneOf(F("cameraViewQuality"), d.CameraViewQuality),
            CameraAutoShow = Bool(F("cameraAutoShow"), d.CameraAutoShow),

            Extra = o.Where(p => !Settings.KnownKeys.Contains(p.Key)).ToValueMap(),
        };
    }

    /// <summary>The open threshold version 1 shipped as its default (it kept the gate shut).</summary>
    internal const double V1DefaultOpenThresholdDb = -32;
    internal const double V2DefaultHoldMs = 200;
    internal const double V2DefaultReleaseMs = 500;

    /// <summary>
    /// Bring a stored payload of any known version to v13 (v12 -> v13 only
    /// adds the camera settings, so 3..13 coerce as they are). Unknown versions
    /// are discarded wholesale (defaults). See web schema.ts migrate for the
    /// history of each step.
    /// </summary>
    public static Settings Migrate(JsonValue? version, JsonValue? settings)
    {
        if (version?.AsNumber is not { } v || Math.Round(v) != v) return new Settings();
        var n = (int)v;
        if (n >= 3 && n <= Settings.SchemaVersion) return Coerce(settings);
        if (n != 1 && n != 2) return new Settings();
        var o = new Dictionary<string, JsonValue>(settings?.AsObject ?? default);
        if (n == 1 && o.GetValueOrDefault("openThresholdDb")?.AsNumber == V1DefaultOpenThresholdDb)
            o["openThresholdDb"] = Settings.Defaults.OpenThresholdDb;
        var hold = NumIn(o.GetValueOrDefault("holdOpenMs"), (0, 1000), V2DefaultHoldMs);
        var release = NumIn(o.GetValueOrDefault("releaseAfterMs"), (0, 1500), V2DefaultReleaseMs);
        // v2 stored defaults too, so its untouched pair (200 + 500) is taken as never chosen.
        o["releaseAfterMs"] = hold == V2DefaultHoldMs && release == V2DefaultReleaseMs
            ? Settings.Defaults.ReleaseAfterMs : Math.Min(1500, hold + release);
        o.Remove("holdOpenMs");
        o.Remove("defaultServerId");
        return Coerce(JsonValue.Obj(o));
    }
}
