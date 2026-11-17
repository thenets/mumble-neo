// NeoDesktopSpike: one command per desktop service, each printing
// "neo-spike: ..." lines, for the VM (linux/vm/run-session.sh):
//
//   tray <seconds> <icon.png>          the tray icon with TrayModel-like menu; logs clicks
//   badge <count> [seconds]             LauncherEntry.Update for the spike's desktop id
//   portal <seconds> [code] [mods]      GlobalShortcuts session, bind push-to-talk (default F12), log presses
//   secret [session]                    Secret Service round trip (default keyring, or the session collection)
//   identity                            the identity key source: where the key is, its fingerprint
//   image <file>                        GdkPixbuf probe and decode
//   notify [seconds] [--install-desktop] a GNotification with an "Open" button and a default action
//
// Unavailability is printed as the service reports it (the exception's message).

using Neo.Core;
using Neo.Platform.Linux.Desktop;
using Neo.Platform.Linux.Identity;
using Neo.Shell;
using NeoDesktopSpike;

const string AppId = "org.thenets.NeoDesktopSpike";

void Say(string s) => Console.WriteLine($"neo-spike: {s}");

int Seconds(int i, int fallback) => args.Length > i && int.TryParse(args[i], out var s) ? s : fallback;

var cmd = args.Length > 0 ? args[0] : "";
try
{
    switch (cmd)
    {
        case "tray": return await Tray();
        case "badge": return await Badge();
        case "portal": return await Portal();
        case "secret": return Secret();
        case "identity": return Identity();
        case "image": return Image();
        case "notify": return Notify();
        default:
            Console.Error.WriteLine("usage: NeoDesktopSpike tray|badge|portal|secret|identity|image|notify ...");
            return 2;
    }
}
catch (DesktopServiceUnavailableException e)
{
    Say($"unavailable: {e.Message}");
    return 3;
}

async Task<int> Tray()
{
    var seconds = Seconds(1, 30);
    using var tray = await StatusNotifierTray.StartAsync(id: "neo-desktop-spike", title: "Mumble Neo (spike)");
    Say($"tray registered as {tray.BusName}");
    var pixmaps = new List<TrayPixmap>();
    var codec = PixbufImageCodec.Create();
    foreach (var path in args.Skip(2))
    {
        if (codec.Decode(File.ReadAllBytes(path), 0) is { } img)
        {
            pixmaps.Add(TrayPixmap.FromRgba(img));
            Say($"icon {path}: {img.Width}x{img.Height}");
        }
    }
    tray.SetIcon(pixmaps, pixmaps.Count == 0 ? "audio-headphones-symbolic" : null);
    tray.SetToolTip("Mumble Neo: connected (voice.example:8443)");
    var muted = false;
    var closeToTray = true;
    List<TrayItem> Menu() =>
    [
        TrayItem.Note(muted ? "Mumble Neo: muted (voice.example:8443)" : "Mumble Neo: connected (voice.example:8443)"),
        TrayItem.Note("Push to talk: hold F12"),
        TrayItem.Line,
        new(muted ? "Unmute" : "Mute", TrayAction.ToggleMute),
        new("Deafen", TrayAction.ToggleDeaf),
        TrayItem.Line,
        new("Show Mumble Neo", TrayAction.Show),
        new("Disconnect", TrayAction.Disconnect),
        TrayItem.Line,
        new("Keep running in the tray when closed", TrayAction.ToggleCloseToTray, Checked: closeToTray),
        new("Quit Mumble Neo", TrayAction.Quit),
    ];
    tray.SetMenu(Menu());
    tray.Activated += () => Say("activated (left click)");
    tray.MenuOpening += () => Say("menu opening");
    tray.RegistrationChanged += r => Say($"registered: {r}");
    tray.MenuClicked += a =>
    {
        Say($"menu: {a}");
        if (a == TrayAction.ToggleMute) muted = !muted;
        if (a == TrayAction.ToggleCloseToTray) closeToTray = !closeToTray;
        tray.SetMenu(Menu());
        tray.SetToolTip(muted ? "Mumble Neo: muted (voice.example:8443)" : "Mumble Neo: connected (voice.example:8443)");
    };
    await Task.Delay(TimeSpan.FromSeconds(seconds));
    return 0;
}

async Task<int> Badge()
{
    var count = Seconds(1, 3);
    using var badge = await LauncherEntryBadge.CreateAsync(AppId + ".desktop");
    Say($"badge {badge.AppUri} at {badge.ObjectPath}: SetCount({count}) = {badge.SetCount(count)}");
    await Task.Delay(TimeSpan.FromSeconds(Seconds(2, 2)));
    return 0;
}

async Task<int> Portal()
{
    var seconds = Seconds(1, 30);
    var code = args.Length > 2 ? args[2] : "F12";
    var mods = KeyModifiers.None;
    if (args.Length > 3)
    {
        foreach (var m in args[3].Split(','))
        {
            mods |= m.ToLowerInvariant() switch
            {
                "ctrl" => KeyModifiers.Control,
                "alt" => KeyModifiers.Alt,
                "shift" => KeyModifiers.Shift,
                "super" or "logo" => KeyModifiers.Win,
                _ => KeyModifiers.None,
            };
        }
    }
    if (args.Contains("--install-desktop")) InstallDesktop();
    using var portal = await GlobalShortcutsPortal.StartAsync(appId: AppId, timeout: TimeSpan.FromSeconds(seconds));
    Say($"portal version {portal.Version}, app id {portal.RegisteredAppId ?? "(none registered)"}, session {portal.SessionHandle}");
    portal.RawEvent += (id, down) => Say($"{(down ? "activated" : "deactivated")} {id}");
    portal.KeyDown += r => Say($"key down {r.Slot} ({r.Label})");
    portal.KeyUp += r => Say($"key up {r.Slot}");
    portal.Failed += why => Say($"failed: {why}");
    var vk = KeyCodes.Key(code) ?? KeyCodes.VkF1 + 11;
    var reg = new GlobalKeyPlan.Registration(1, vk, mods, new GlobalKeyPlan.HotKeyAction.PushToTalk(), KeyCodes.Label(code), "ptt");
    Say($"binding ptt, preferred trigger {XdgShortcuts.For(reg).PreferredTrigger}");
    var bound = await portal.BindAsync([reg]);
    foreach (var b in bound) Say($"bound {b.Id}: \"{b.Description}\" trigger \"{b.TriggerDescription}\"");
    if (bound.Count == 0) Say("bound nothing");
    await Task.Delay(TimeSpan.FromSeconds(seconds));
    return 0;
}

int Secret()
{
    var session = args.Length > 1 && args[1] == "session";
    var store = new LibSecretStore(kind: "neo-spike", collection: session ? LibSecretStore.SessionCollection : null) { Timeout = TimeSpan.FromSeconds(20) };
    var account = "spike-" + Environment.ProcessId;
    store.SetSecret("s3cret ✓", account);
    var back = store.Secret(account);
    store.SetSecret(null, account);
    Say($"secret round trip in {(session ? "the session collection" : "the default keyring")}: {(back == "s3cret ✓" ? "ok" : $"MISMATCH ({back})")}; after clear: {store.Secret(account) ?? "null"}");
    return back == "s3cret ✓" ? 0 : 1;
}

int Identity()
{
    var source = new LinuxIdentityKeySource();
    var key = source.LoadOrCreate();
    Say($"identity {key.Fingerprint[..16]}… created {DateTimeOffset.FromUnixTimeMilliseconds((long)key.Created):u} in {source.Location}"
        + (source.SecretServiceError is { } e ? $" (Secret Service: {e})" : ""));
    return 0;
}

int Image()
{
    var codec = PixbufImageCodec.Create();
    var data = File.ReadAllBytes(args[1]);
    var info = codec.Probe(data);
    var img = codec.Decode(data, 256);
    Say($"probe {info}; decode(256) {img?.Width}x{img?.Height}");
    return info is null ? 1 : 0;
}

// gnome-shell drops notifications of an app without a .desktop file, and the
// portal's host Registry refuses an app id without one.
void InstallDesktop()
{
    var dir = Path.Combine(LinuxIdentityKeySource.DataHome, "applications");
    Directory.CreateDirectory(dir);
    var exe = Environment.ProcessPath ?? "NeoDesktopSpike";
    File.WriteAllText(Path.Combine(dir, AppId + ".desktop"),
        $"[Desktop Entry]\nType=Application\nName=Mumble Neo spike\nExec={exe} notify\nIcon=audio-headphones\nNoDisplay=true\n");
    Say($"installed {AppId}.desktop");
}

int Notify()
{
    var seconds = Seconds(1, 20);
    if (args.Contains("--install-desktop")) InstallDesktop();
    var app = Gio.Application.New(AppId, Gio.ApplicationFlags.DefaultFlags);
    var chat = new ChatNotifications(new GNotificationSink(app), c => Say($"open conversation {ChatDesktopLogic.Thread(c)}"));
    GNotificationSink.Install(app, (action, target) =>
    {
        Say($"action {action} target {target}");
        return chat.Activate(action, target);
    });
    app.OnActivate += (_, _) =>
    {
        app.Hold();
        var sent = chat.Post(new NoticeText("alice", "Direct message", "Are you joining the call? **now**"), Conversation.Direct("k-alice"), 42);
        Say($"notification sent: {sent}");
        GLib.Functions.TimeoutAddSeconds(GLib.Constants.PRIORITY_DEFAULT, (uint)seconds, () =>
        {
            app.Release();
            app.Quit();
            return false;
        });
    };
    return app.RunWithSynchronizationContext(null);
}
