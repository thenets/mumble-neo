// Test mode, for the end-to-end suites (windows/test/e2e-voice.mjs through
// web/integration/native-e2e.mjs): a port of macos/Sources/NeoTestMode/TestMode.swift.
// This is the part every shell shares: the "neotest" lines and the commands
// that need only AppModel and AppServices. A shell derives from it, adds its
// own words (the window, menus, dialogs as drawn, the tray, screenshots) in
// RegisterPlatform, and calls Start once it has a window (Windows: TestMode*.cs
// in Neo.App).
//
//   NEO_TEST_JOIN=host:port[/channel]   join at launch (then that channel)
//   NEO_TEST_NAME=<name>                the name to join with (win-<pid>)
//   NEO_TEST_TRANSPORT=quic|relay       dial only that path
//   NEO_TEST_TOFU=accept                trust a new self-signed certificate
//                                       (never a changed one)
//   NEO_TEST_CONTROL=stdin|tcp:<host>:<port>   where commands come from
//   NEO_TEST_TONE_HZ, NEO_TEST_RECORD   Neo.Audio's hooks: a sine instead of
//                                       the microphone, the mixed output to a WAV
//   NEO_TEST_AUDIO=virtual|device       the audio devices (test mode: the
//                                       virtual device, no OS audio), NEO_TEST_WAV
//                                       a WAV looped as the virtual microphone
//   NEO_TEST_ADMIN_TOKEN=<token>        join with the admin bootstrap token
//   NEO_TEST_LINK_CODE=<code>           join redeeming an account link code
//   NEO_TEST_CAMERA=synthetic|device|off   the camera (test mode: Neo.Video's
//                                       synthetic test pattern; device: the OS's)
//
// Lines (the Mac's words, plus control and record-tail):
//
//   neotest started pid=… version=… core=…
//   neotest window id=<the shell's window id>
//   neotest control port=<n>                the TCP port (NEO_TEST_CONTROL=tcp:…:0)
//   neotest status phase=<phase> [error=<code>]
//   neotest untrusted fingerprint=<hex> changed=0|1, neotest trusted …
//   neotest connected session=<n> transport=quic|relay fallback=<why>
//   neotest channel id=<n> name=<name>      your channel changed
//   neotest user session=<n> name=<name> fingerprint=<hex> | neotest left session=<n>
//   neotest talking session=<n> name=<name> on=0|1 context=<ctx>
//   neotest target id=<n> sessions=<a,b> | channel=<n>
//   neotest listening channels=<names|->
//   neotest volume session= volume= muted=, neotest transmit target=<n>
//   neotest stats transport=… sent=… recv=… encoded=… gate=0|1 input_db=… rtt_ms=… (every 5 s)
//   neotest restore-failed what=<…> error=<code>
//   neotest record-tail rate=<hz> data=<base64 float32le>   (only to the asker)
//   neotest health ui_ms=… running=… pending=… …   (only to the asker; TestModeIO,
//                                       answered off the UI thread)
//   neotest stall ui_ms=… running=… [recovered=1] [dump=<path>]   (TestModeIO's
//                                       watchdog: the UI thread owes a turn)
//   neotest error what=<…>
//   neotest quit
//
// Core commands, one per line:
//
//   quit                    quit cleanly (also when stdin closes, or the last TCP client goes)
//   channel <name>          join a channel by name ("Root" for the root)
//   whisper <name>|off      voice target 1 = that user (by fingerprint), transmit to it
//   shout <channel>|off     latch the target that talks to that channel
//   listen|unlisten <channel>
//   volume <name> <0..2>, localmute <name> on|off
//   hold <id>, release [id] a voice-target key down / up
//   mute on|off, deaf on|off
//   record-tail <seconds>   the last seconds of NEO_TEST_RECORD (a remote suite's Goertzel)
//   ui-block <ms>           block the UI thread that long (at most 30 s): tries the watchdog
//   health                  how the UI thread and the audio threads are doing,
//                           answered even while the UI thread is stuck (TestModeIO)
//
// and each lane's AppModel-only words, in TestModeCore.<Lane>.cs: chat (say,
// dm), voice controls (ptt, mode, loopback, key, globalkey, devices, device,
// processing, audio-report, theme), identity (register, linkcode, keys,
// admin, dialog, serverinfo, userinfo), blobs (avatar, avatar-dialog,
// comment, comment-dialog, inspect, close-dialog), whisper
// (targets-editor, volume-popover, targets, priority) and camera (camera,
// cameras).
//
// Test mode keeps everything in memory (NEO_EPHEMERAL): a fresh identity, no
// OS secret store, no saved settings.

using System.ComponentModel;
using Neo.Core;

namespace Neo.Shell;

public abstract partial class TestModeCore : IDisposable
{
    protected readonly TestModeOptions _options;
    protected readonly AppServices _app;
    protected readonly AppModel _model;
    protected readonly TestModeIO _io;
    private readonly Action _quit;
    private readonly Dictionary<string, Action<string, TestModeIO.Client>> _commands = [];
    private EngineSubscription? _subscription;
    private bool _joinedChannel;
    private uint? _lastChannel;
    private readonly HashSet<uint> _knownUsers = [];
    private string? _lastPhase;
    private int _statsSeen;
    private string? _lastListening;
    private bool _started;
    protected bool _quitting;

    /// <summary>Every engine event, after the core lines are said (for the lanes' lines).</summary>
    public event Action<EngineEvent>? EngineEvents;

    /// <summary>A model property changed (name), after the core lines (for the lanes).</summary>
    public event Action<string?>? ModelChanges;

    public AppServices App => _app;
    public AppModel Model => _model;

    /// <summary>The window id the shell said in "neotest window" (in "neotest dialog" lines too).</summary>
    protected string WindowId { get; private set; } = "-";

    /// <param name="quit">Quits the app (after "neotest quit" is out).</param>
    protected TestModeCore(TestModeOptions options, AppServices app, Action quit)
    {
        _options = options;
        _app = app;
        _model = app.Model;
        _quit = quit;
        _io = new TestModeIO(options.Control, Run, () => Run("quit", null), watchdog: true)
        {
            // The threads' heartbeats for "health" (thread-safe counters only: it answers off the UI thread).
            HealthExtra = () =>
            {
                if (_app.Live is not { } live) return "";
                var (tx, decode, renders) = live.Audio.Controller.Heartbeats;
                var port = live.Port.Stats;
                return $"tx_steps={tx} decode_steps={decode} renders={renders} voice_in={port.Received} voice_out={port.Sent}";
            },
        };
    }

    /// <summary>
    /// Say who this is, register the commands (the core's, then the shell's
    /// RegisterPlatform) and join. The shell calls it once, at the end of its
    /// constructor, on the UI thread.
    /// </summary>
    protected void Start(string windowId)
    {
        if (_started) return;
        _started = true;
        WindowId = windowId;
        string core;
        try
        {
            core = Neo.Native.LibNeo.Version;
        }
        catch (Exception e)
        {
            core = $"unavailable:{e.GetType().Name}";
        }
        Say("started", ("pid", Environment.ProcessId.ToString()), ("version", EngineFactory.Version), ("core", core));
        Say("window", ("id", windowId));
        if (_io.Port != 0) Say("control", ("port", _io.Port.ToString()));
        if (_app.Live is null) Say("error", ("what", $"no live engine (see {Log.PathName})"));
        if (LaunchOptions.Value("NEO_TEST_TONE_HZ") is not null)
        {
            // A steady sine is not speech: automatic audio (which opens the
            // gate only on voiced frames) would learn it as the noise floor.
            // The tone goes through the manual gate instead (as on the Mac).
            _model.Settings.Update(s => s with { AudioAuto = false });
            _model.ApplyAudioSettings();
        }
        RegisterCore();
        RegisterChatCore();
        RegisterVoiceCore();
        RegisterIdentityCore();
        RegisterBlobsCore();
        RegisterWhisperCore();
        RegisterCameraCore();
        RegisterPlatform();
        _subscription = _model.Engine.Subscribe(OnEvent);
        _model.PropertyChanged += OnModelChanged;
        var join = new ConnectOptions(_options.Address, _options.Name, Transport: _options.Transport);
        if (LaunchOptions.Value("NEO_TEST_ADMIN_TOKEN") is { Length: > 0 } t) join = join with { AdminToken = t };
        if (LaunchOptions.Value("NEO_TEST_LINK_CODE") is { Length: > 0 } c) join = join with { LinkCode = c };
        _model.Join(join);
    }

    /// <summary>The shell's own words (Command), after the core's: a word of the same name replaces the core's.</summary>
    protected abstract void RegisterPlatform();

    /// <summary>Whether the OS global key hook (or portal) is up: the "hook" of neotest hotkeys.</summary>
    protected virtual bool GlobalKeysInstalled => false;

    /// <summary>
    /// What the desktop actually bound ("ptt:F13,target-2:Ctrl+F5"; "-" none),
    /// where binding is the desktop's (the Linux GlobalShortcuts portal): the
    /// "bound" of neotest hotkeys. Null leaves the field out (a hook binds
    /// nothing: Windows, the Mac). Call SayHotkeys when it changes.
    /// </summary>
    protected virtual string? GlobalKeysBound => null;

    /// <summary>Add a command word.</summary>
    public void Command(string word, Action<string> run) => _commands[word] = (arg, _) => run(arg);

    public void Command(string word, Action<string, TestModeIO.Client> run) => _commands[word] = run;

    /// <summary>One line for the suite.</summary>
    public void Say(string word, params (string Key, string Value)[] fields) => _io.Say(NeoTest.Line(word, fields));

    public void Error(string what) => Say("error", ("what", what));

    private void Run(string line, TestModeIO.Client? from)
    {
        if (NeoTest.Split(line) is not { } parts || _quitting) return;
        var (word, arg) = parts;
        if (!_commands.TryGetValue(word, out var run))
        {
            Error($"unknown command {word}");
            return;
        }
        try
        {
            run(arg, from ?? new TestModeIO.Client(_io, null));
        }
        catch (Exception e)
        {
            Log.Error($"test command {word}", e);
            Error($"{word}: {e.Message}");
        }
    }

    // Events -> lines

    private void OnEvent(EngineEvent e)
    {
        switch (e)
        {
            case Neo.Core.EngineEvent.Status { Value: var s }:
                var phase = s.Phase.RawValue();
                if (s is ConnectionStatus.Idle { Error: { } err }) Say("status", ("phase", phase), ("error", err.Code.RawValue()));
                else if (phase != _lastPhase) Say("status", ("phase", phase));
                _lastPhase = phase;
                if (s is ConnectionStatus.Connected { Session: var session })
                {
                    var live = _model.Engine as LiveEngine;
                    Say("connected", ("session", session.ToString()), ("transport", (live?.Transport ?? TransportPath.Quic).RawValue()),
                        ("fallback", live?.FallbackReason ?? "-"));
                }
                break;
            case Neo.Core.EngineEvent.Talking t:
                Say("talking", ("session", t.Session.ToString()), ("name", _model.State.Users.Get(t.Session)?.Name ?? "?"),
                    ("on", t.On ? "1" : "0"), ("context", NeoTest.Raw(t.Context)));
                break;
            case Neo.Core.EngineEvent.Stats { Value: var st }:
                if (_statsSeen++ % 5 == 0)
                {
                    Say("stats", ("transport", st.Transport.RawValue()), ("sent", st.DatagramsSent.ToString()), ("recv", st.DatagramsRecv.ToString()),
                        ("encoded", st.FramesEncoded.ToString()), ("gate", st.GateOpen ? "1" : "0"),
                        ("input_db", st.InputDb.ToString("F1", System.Globalization.CultureInfo.InvariantCulture)),
                        ("rtt_ms", (st.RttMs ?? -1).ToString("F0", System.Globalization.CultureInfo.InvariantCulture)));
                }
                break;
            case Neo.Core.EngineEvent.RestoreFailed r:
                Say("restore-failed", ("what", r.What), ("error", r.Error.Code.RawValue()));
                break;
            case Neo.Core.EngineEvent.UntrustedCert { Cert: var u }:
                Say("untrusted", ("fingerprint", TrustPolicy.Normalize(u.Fingerprint) ?? u.Fingerprint), ("changed", u.ChangedFrom is null ? "0" : "1"));
                break;
            case Neo.Core.EngineEvent.Server { Event: ServerEvent.Sync { Snapshot: var snap } }:
                _knownUsers.Clear();
                foreach (var u in snap.Users)
                {
                    if (u.Session == snap.Session) continue;
                    _knownUsers.Add(u.Session);
                    Say("user", ("session", u.Session.ToString()), ("name", u.Name), ("fingerprint", u.Fingerprint ?? "-"));
                }
                break;
            case Neo.Core.EngineEvent.Server { Event: ServerEvent.UserState { Delta: var d } }
                when d.Session != _model.State.Session && !_knownUsers.Contains(d.Session):
                // The model applies the delta in its own handler; report on the next turn.
                var joined = d.Session;
                _knownUsers.Add(joined);
                AppServices.After(0, () =>
                {
                    if (_model.State.Users.Get(joined) is { } u)
                        Say("user", ("session", u.Session.ToString()), ("name", u.Name), ("fingerprint", u.Fingerprint ?? "-"));
                });
                break;
            case Neo.Core.EngineEvent.Server { Event: ServerEvent.UserRemoved r }:
                _knownUsers.Remove(r.Session);
                Say("left", ("session", r.Session.ToString()));
                break;
        }
        EngineEvents?.Invoke(e);
    }

    /// <summary>Model state the suite cares about: the TOFU question, your channel, listening, the join's channel.</summary>
    private void OnModelChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(AppModel.Untrusted) && _model.Untrusted is { ChangedFrom: null } u && _options.AcceptCertificate)
        {
            AppServices.After(0, () =>
            {
                if (_model.Untrusted != u) return;
                Say("trusted", ("fingerprint", TrustPolicy.Normalize(u.Fingerprint) ?? u.Fingerprint));
                _model.TrustCertificate();
            });
        }
        if (e.PropertyName is nameof(AppModel.State))
        {
            var me = _model.SelfUser;
            if (me is not null && me.Channel != _lastChannel)
            {
                _lastChannel = me.Channel;
                Say("channel", ("id", me.Channel.ToString()), ("name", _model.State.Channels.Get(me.Channel)?.Name ?? "?"));
            }
            if (me is not null)
            {
                var names = string.Join(",", me.Listening.OrderBy(c => c).Select(c => NeoTest.ChannelLabel(_model.State, c)));
                if (names.Length == 0) names = "-";
                if (names != _lastListening)
                {
                    _lastListening = names;
                    Say("listening", ("channels", names));
                }
            }
            if (_model.State.Synced && !_joinedChannel && _options.Channel is { } name)
            {
                _joinedChannel = true;
                AppServices.After(0, () => Run($"channel {name}", null));
            }
        }
        ModelChanges?.Invoke(e.PropertyName);
    }

    // The core commands (the Mac's TestMode.swift, lane 3.3's included)

    private void RegisterCore()
    {
        Command("quit", _ => Quit());
        Command("channel", arg =>
        {
            if (ChannelNamed(arg) is not { } ch) return;
            if (_model.SelfUser?.Channel == ch.Id) Say("channel", ("id", ch.Id.ToString()), ("name", ch.Name));
            _model.JoinChannel(ch.Id);
        });
        Command("whisper", arg =>
        {
            if (arg == "off")
            {
                _model.WhisperTarget = 0;
                Say("target", ("id", "0"));
                return;
            }
            if (OtherUser(arg) is not { Fingerprint: { } fp } u)
            {
                Error($"no user named {arg}");
                return;
            }
            _model.Settings.Update(s => s with
            {
                VoiceTargets = [new VoiceTargetBinding(1, $"Whisper {arg}", "", [new StoredVoiceTarget(Fingerprints: new[] { fp })])],
            });
            _ = WhisperAsync(u.Session);
        });
        Command("shout", arg =>
        {
            if (arg == "off")
            {
                _model.WhisperTarget = 0;
                Say("target", ("id", "0"));
                return;
            }
            if (ChannelNamed(arg) is not { } ch) return;
            _ = ShoutAsync(ch, arg);
        });
        Command("listen", arg => Listen(arg, true));
        Command("unlisten", arg => Listen(arg, false));
        Command("volume", arg => Local("volume", arg));
        Command("localmute", arg => Local("localmute", arg));
        Command("hold", arg =>
        {
            _model.StartWhisper(uint.TryParse(arg, out var id) ? id : 0);
            Say("transmit", ("target", _model.TransmitTarget.ToString()));
        });
        Command("release", arg =>
        {
            _model.StopWhisper(uint.TryParse(arg, out var id) ? id : null);
            Say("transmit", ("target", _model.TransmitTarget.ToString()));
        });
        Command("mute", arg => _model.SetSelfMute(arg != "off"));
        Command("deaf", arg => _model.SetSelfDeaf(arg != "off"));
        Command("record-tail", RecordTail);
        // Blocks the UI thread (at most 30 s): tries the watchdog, "health" and the stall dump.
        Command("ui-block", arg => Thread.Sleep(Math.Clamp(int.TryParse(arg, out var ms) ? ms : 3000, 0, 30_000)));
    }

    private async Task WhisperAsync(uint session)
    {
        // Defined on the server (and in libneo's audience) before any voice goes to it.
        await _model.SyncVoiceTargetsNowAsync();
        _model.WhisperTarget = 1;
        Say("target", ("id", "1"), ("sessions", session.ToString()));
    }

    private async Task ShoutAsync(Channel ch, string name)
    {
        if (await _model.ShoutToAsync(ch.Id) is not { } id)
        {
            Error($"no voice target for {name}");
            return;
        }
        Say("target", ("id", id.ToString()), ("channel", ch.Id.ToString()));
    }

    private void Listen(string arg, bool on)
    {
        if (ChannelNamed(arg) is not { } ch) return;
        var listening = _model.SelfUser?.Listening.Contains(ch.Id) == true;
        if (listening != on) _model.ToggleListening(ch.Id);
    }

    private void Local(string word, string arg)
    {
        var a = arg.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (a.Length != 2 || OtherUser(a[0]) is not { } u)
        {
            Error($"usage: {word} <name> <value>");
            return;
        }
        if (word == "volume")
        {
            if (!double.TryParse(a[1], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var v))
            {
                Error($"bad volume {a[1]}");
                return;
            }
            _model.SetLocal(u.Session, volume: v);
        }
        else
        {
            _model.SetLocal(u.Session, muted: a[1] != "off");
        }
        var l = _model.LocalSettingsFor(u.Session);
        Say("volume", ("session", u.Session.ToString()),
            ("volume", (l.Volume ?? 1).ToString("F2", System.Globalization.CultureInfo.InvariantCulture)), ("muted", l.Muted == true ? "1" : "0"));
    }

    private void RecordTail(string arg, TestModeIO.Client from)
    {
        // "record-tail <seconds> [s16]": s16 answers 16-bit samples (format=s16), half the bytes of float32.
        var args = arg.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        var seconds = args.Length > 0 && double.TryParse(args[0], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var s) ? s : 4;
        var s16 = args.Length > 1 && args[1] == "s16";
        if (LaunchOptions.Value("NEO_TEST_RECORD") is not { } path || !File.Exists(path))
        {
            from.Reply(NeoTest.Line("record-tail", ("error", "no recording")));
            return;
        }
        try
        {
            using var f = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            if (NeoTest.WavTail(f, seconds) is not { } tail)
            {
                from.Reply(NeoTest.Line("record-tail", ("error", "empty recording")));
                return;
            }
            var (rate, samples) = tail;
            from.Reply(s16
                ? NeoTest.Line("record-tail", ("rate", rate.ToString()), ("format", "s16"), ("data", Convert.ToBase64String(NeoTest.ToS16(samples))))
                : NeoTest.Line("record-tail", ("rate", rate.ToString()), ("data", Convert.ToBase64String(samples))));
        }
        catch (IOException e)
        {
            from.Reply(NeoTest.Line("record-tail", ("error", e.Message)));
        }
    }

    protected Channel? ChannelNamed(string name)
    {
        if (NeoTest.ChannelNamed(_model.State, name) is { } ch) return ch;
        Error($"no channel named {name}");
        return null;
    }

    protected User? OtherUser(string name) =>
        _model.State.Users.Values.FirstOrDefault(u => u.Name == name && u.Session != _model.State.Session);

    /// <summary>"neotest quit", then the app quits (disconnect, stop audio, close the recording).</summary>
    protected void Quit()
    {
        if (_quitting) return;
        Say("quit");
        _quitting = true;
        _quit();
    }

    public virtual void Dispose()
    {
        _model.PropertyChanged -= OnModelChanged;
        _subscription?.Dispose();
        _io.Dispose();
        GC.SuppressFinalize(this);
    }
}
