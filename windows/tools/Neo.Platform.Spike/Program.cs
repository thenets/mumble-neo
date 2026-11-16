// Neo.Platform spike: proves each platform piece on the real OS and leaves
// evidence in windows/.evidence/spike/ (spike.log, WAV recordings, PNGs).
//
//   dotnet run --project windows/tools/Neo.Platform.Spike -- all [--hold 8]
//   dotnet run --project windows/tools/Neo.Platform.Spike -- devices|audio|identity|secrets|image|keys|badge
//
// "keys", "badge" and "secrets" need the interactive desktop session: run
// them through windows/vm/run-interactive.ps1 (badge keeps its window up for
// --hold seconds, for windows/vm/shot.sh).

using System.Diagnostics;
using System.Security.Cryptography;
using Neo.Audio;
using Neo.Core;
using Neo.Platform.Audio;
using Neo.Platform.Identity;
using Neo.Platform.Imaging;
using Neo.Platform.Input;
using Neo.Platform.Secrets;
using Neo.Platform.Shell;
using Neo.Platform.Tests;

var root = FindWindowsDir();
var dir = Path.Combine(root, ".evidence", "spike");
Directory.CreateDirectory(dir);
var mode = args.Length > 0 ? args[0] : "all";
var hold = args.SkipWhile(a => a != "--hold").Skip(1).Select(int.Parse).DefaultIfEmpty(8).First();
using var log = new StreamWriter(Path.Combine(dir, $"spike-{mode}.log"), append: false) { AutoFlush = true };
void Log(string s)
{
    var line = $"{DateTime.Now:HH:mm:ss.fff} {s}";
    Console.WriteLine(line);
    log.WriteLine(line);
}

var failures = 0;
void Step(string name, Action a)
{
    if (mode != "all" && mode != name) return;
    Log($"== {name}");
    try
    {
        a();
        Log($"== {name}: ok");
    }
    catch (Exception e)
    {
        failures++;
        Log($"== {name}: FAILED {e}");
    }
}

Log($"{Neo.Platform.OsInfo.Describe()} {System.Runtime.InteropServices.RuntimeInformation.ProcessArchitecture} session={Process.GetCurrentProcess().SessionId}");

Step("devices", () =>
{
    var b = new WasapiBackend();
    foreach (var d in b.Devices()) Log($"  {(d.HasInput ? "in " : "out")} {d.Name} ch={Math.Max(d.InputChannels, d.OutputChannels)} @{d.SampleRate} id={d.Id}");
    Log($"  default out {b.DefaultDeviceId(false)}, default in {b.DefaultDeviceId(true)}");
});

Step("audio", () =>
{
    foreach (var (label, ec, path) in new[] { ("raw", false, VoiceProcessingPath.Auto), ("auto-vp", true, VoiceProcessingPath.Auto),
                 ("apo", true, VoiceProcessingPath.SystemApo), ("dsp", true, VoiceProcessingPath.VoiceCaptureDsp) })
    {
        var wav = Path.Combine(dir, $"loop-{label}.wav");
        var o = new AudioController.Options { TestToneHz = 440, RecordPath = wav };
        using var c = new AudioController(new LoopbackVoicePort(), new WasapiBackend(new WasapiOptions { Path = path }), o);
        c.SetAutoAudio(false);
        c.SetMode(Neo.Audio.GateMode.Ptt);
        c.PttDown();
        c.SetLocalLoopback(true);
        c.SetEchoCancellation(ec);
        c.SetNoiseSuppression(ec);
        c.Start();
        var sw = Stopwatch.StartNew();
        while (sw.Elapsed.TotalSeconds < 3)
        {
            Thread.Sleep(50);
            c.Sample();
        }
        var report = c.EngineReport;
        var stats = c.GetStats();
        var level = c.Level;
        c.Stop();
        var (rate, samples) = WavWriter.Read(wav);
        var tail = samples.AsSpan(Math.Max(0, samples.Length - rate));
        var purity = Goertzel.WindowedPurity(tail, 440, rate);
        Log($"  {label}: {report}");
        Log($"  {label}: recorded {samples.Length} @{rate} -> {wav}; 440 Hz purity {purity:F3}; sent {stats.FramesSent}, overruns {stats.CaptureOverruns}, input level {level.Db:F1} dB");
        if (purity < 0.8) throw new Exception($"{label}: purity {purity}");
    }
    Log($"  GC latency mode now {System.Runtime.GCSettings.LatencyMode}");
});

Step("identity", () =>
{
    var src = new CngIdentityKeySource($"Mumble Neo spike {Guid.NewGuid():N}");
    try
    {
        var key = src.LoadOrCreate();
        var msg = "spike"u8.ToArray();
        var sig = key.Sign(msg)!;
        using var pub = ECDsa.Create();
        pub.ImportSubjectPublicKeyInfo(key.Spki, out _);
        var ok = pub.VerifyData(msg, sig, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
        Log($"  key {src.KeyName} in {CngIdentityKeySource.Provider}: spki {key.Spki.Length} B, fingerprint {key.Fingerprint}, created {DateTimeOffset.FromUnixTimeMilliseconds((long)key.Created):u}");
        Log($"  P1363 signature {sig.Length} B verifies: {ok}");
        try
        {
            ((EcdsaIdentityKey)key).ExportRaw();
            throw new Exception("the private key exported");
        }
        catch (CryptographicException e)
        {
            Log($"  export refused, as it should be: {e.Message}");
        }
        if (key.Spki.Length != 91 || !ok) throw new Exception("bad key");
    }
    finally
    {
        src.Delete();
    }
});

Step("secrets", () =>
{
    var store = new CredentialStore("Mumble Neo spike");
    store.SetSecret("spike-secret ✓", "spike.example:443");
    var back = store.Secret("spike.example:443");
    Log($"  wrote and read back generic credential \"{store.Target("spike.example:443")}\": {(back == "spike-secret ✓" ? "match" : "MISMATCH " + back)}");
    store.SetSecret(null, "spike.example:443");
    Log($"  after delete: {(store.Secret("spike.example:443") is null ? "gone" : "still there")}");
});

Step("image", () =>
{
    var codec = new WicImageCodec();
    var img = new RgbaImage(64, 48);
    for (var y = 0; y < 48; y++)
    {
        for (var x = 0; x < 64; x++)
        {
            var p = img.Pixel(x, y);
            p[0] = (byte)(x * 4);
            p[1] = (byte)(y * 5);
            p[2] = 160;
            p[3] = (byte)(x < 32 ? 255 : 96);
        }
    }
    var png = codec.Encode(img, "image/png", null)!;
    var jpg = codec.Encode(img, "image/jpeg", 0.8)!;
    File.WriteAllBytes(Path.Combine(dir, "wic-gradient.png"), png);
    File.WriteAllBytes(Path.Combine(dir, "wic-gradient.jpg"), jpg);
    var back = codec.Decode(png, 1000)!;
    Log($"  png {png.Length} B {codec.Probe(png)}; round trip identical: {back.Pixels.AsSpan().SequenceEqual(img.Pixels)}");
    Log($"  jpeg {jpg.Length} B {codec.Probe(jpg)}; webp encoder: {(codec.Encode(img, "image/webp", 0.8) is null ? "none (as designed)" : "?")}");
    // The badge icons, drawn as PNGs.
    foreach (var n in new[] { 1, 7, 42 })
    {
        var px = BadgeIcon.Render(n, 32);
        var rgba = new RgbaImage(32, 32);
        for (var i = 0; i < px.Length; i++)
        {
            var a = px[i] >> 24;
            byte Un(uint c) => a == 0 ? (byte)0 : (byte)Math.Min(255, c * 255 / a);
            rgba.Pixels[i * 4] = Un((px[i] >> 16) & 0xFF);
            rgba.Pixels[i * 4 + 1] = Un((px[i] >> 8) & 0xFF);
            rgba.Pixels[i * 4 + 2] = Un(px[i] & 0xFF);
            rgba.Pixels[i * 4 + 3] = (byte)a;
        }
        File.WriteAllBytes(Path.Combine(dir, $"badge-{n}.png"), codec.Encode(rgba, "image/png", null)!);
    }
    Log($"  wrote wic-gradient.png/.jpg and badge-1/7/42.png to {dir}");
});

Step("keys", () =>
{
    using var hook = new GlobalKeyHook();
    var events = new System.Collections.Concurrent.ConcurrentQueue<string>();
    hook.KeyDown += r => events.Enqueue($"down {r.Slot} ({r.Label})");
    hook.KeyUp += r => events.Enqueue($"up {r.Slot} ({r.Label})");
    hook.Start();
    var (regs, errors) = GlobalKeyPlan.Wanted(new Settings
    {
        GlobalPttKey = "Shift+F13",
    }, recording: false);
    hook.SetPlan(regs.Append(new GlobalKeyPlan.Registration(101, KeyCodes.VkReturn, KeyModifiers.None,
        new GlobalKeyPlan.HotKeyAction.Binding("NumpadEnter"), "Num Enter", "target-1")));
    Log($"  hook installed; plan {string.Join(", ", hook.Plan.Select(r => $"{r.Slot}={r.Label}"))}; errors {errors.Count}");
    var sent = new[]
    {
        InputInjection.SendKey(KeyCodes.VkLShift, true), InputInjection.SendKey(0x7C, true), InputInjection.SendKey(0x7C, false),
        InputInjection.SendKey(KeyCodes.VkLShift, false), InputInjection.SendKey(KeyCodes.VkReturn, true, extended: true),
        InputInjection.SendKey(KeyCodes.VkReturn, false, extended: true), InputInjection.SendKey(KeyCodes.VkReturn, true),
        InputInjection.SendKey(KeyCodes.VkReturn, false),
    };
    Log($"  SendInput accepted {sent.Count(x => x)}/{sent.Length}");
    Thread.Sleep(500);
    foreach (var e in events) Log($"  {e}");
    if (events.Count != 4) throw new Exception($"expected 4 hot-key events, got {events.Count}");
});

Step("badge", () =>
{
    using var win = new TestWindow("Mumble Neo badge spike");
    if (!win.WaitForTaskbarButton(TimeSpan.FromSeconds(10))) throw new Exception("no taskbar button");
    var hr = win.Run(() =>
    {
        var badge = new TaskbarBadge(win.Hwnd);
        return badge.SetCount(7);
    });
    Log($"  SetOverlayIcon(7) -> 0x{hr:X8}; holding the window {hold} s for a screenshot");
    Thread.Sleep(TimeSpan.FromSeconds(hold));
    if (hr != 0) throw new Exception("SetOverlayIcon failed");
});

Log(failures == 0 ? "ALL OK" : $"{failures} FAILED");
return failures == 0 ? 0 : 1;

static string FindWindowsDir()
{
    var d = new DirectoryInfo(AppContext.BaseDirectory);
    while (d is not null && !File.Exists(Path.Combine(d.FullName, "MumbleNeo.sln"))) d = d.Parent;
    return d?.FullName ?? Directory.GetCurrentDirectory();
}
