// Test mode, for the end-to-end suites (windows/test/e2e-voice.mjs through
// web/integration/native-e2e.mjs): a port of macos/Sources/NeoApp/TestMode.swift.
// Nothing drives a WinUI window from outside, so the app joins by itself,
// says what happens ("neotest <word> k=v" lines) and takes commands
// (TestModeIO.cs: stdin, or TCP with NEO_TEST_CONTROL=tcp:<host>:<port>).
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
//
// Lines (the Mac's words, plus control, shot and record-tail):
//
//   neotest started pid=… version=… core=…
//   neotest window id=<HWND>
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
//   neotest shot path=<path> width= height= bytes=
//   neotest record-tail rate=<hz> data=<base64 float32le>   (only to the asker)
//   neotest error what=<…>
//   neotest quit
//
// Commands, one per line:
//
//   quit                    quit cleanly (also when stdin closes, or the last TCP client goes)
//   channel <name>          join a channel by name ("Root" for the root)
//   whisper <name>|off      voice target 1 = that user (by fingerprint), transmit to it
//   shout <channel>|off     latch the target that talks to that channel
//   listen|unlisten <channel>
//   volume <name> <0..2>, localmute <name> on|off
//   hold <id>, release [id] a voice-target key down / up
//   mute on|off, deaf on|off
//   shot <path>             a PNG of this window (PrintWindow)
//   record-tail <seconds>   the last seconds of NEO_TEST_RECORD (a remote suite's Goertzel)
//
// Phase 3 lanes add their words in their own files (TestMode.<Lane>.cs) by
// implementing a Register* partial method: Command("say", …), and
// EngineEvents / ModelChanges for what they report. The Mac's are chat (say,
// dm, focus), voice controls (ptt, mode, loopback), identity (register,
// linkcode, keys, admin, dialog) and blobs (avatar, comment, inspect, …).
//
// Test mode keeps everything in memory (NEO_EPHEMERAL): a fresh identity, no
// Credential Manager, no saved settings.

using System.ComponentModel;
using Neo.Core;

namespace Neo.App;

public sealed partial class TestMode : IDisposable
{
    private readonly TestModeOptions _options;
    private readonly AppServices _app;
    private readonly AppModel _model;
    private readonly nint _hwnd;
    private readonly Action _quit;
    private readonly TestModeIO _io;
    private readonly Dictionary<string, Action<string, TestModeIO.Client>> _commands = [];
    private EngineSubscription? _subscription;
    private bool _joinedChannel;
    private uint? _lastChannel;
    private readonly HashSet<uint> _knownUsers = [];
    private string? _lastPhase;
    private int _statsSeen;
    private string? _lastListening;
    private bool _quitting;

    /// <summary>Every engine event, after the core lines are said (for the Phase 3 lanes' lines).</summary>
    public event Action<EngineEvent>? EngineEvents;

    /// <summary>A model property changed (name), after the core lines (for the Phase 3 lanes).</summary>
    public event Action<string?>? ModelChanges;

    public AppServices App => _app;
    public AppModel Model => _model;

    /// <param name="quit">Quits the app (after "neotest quit" is out).</param>
    public TestMode(TestModeOptions options, AppServices app, nint hwnd, Action quit)
    {
        _options = options;
        _app = app;
        _model = app.Model;
        _hwnd = hwnd;
        _quit = quit;
        _io = new TestModeIO(options.Control, Run, () => Run("quit", null));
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
        Say("window", ("id", _hwnd.ToString()));
        if (_io.Port != 0) Say("control", ("port", _io.Port.ToString()));
        if (_app.Live is null) Say("error", ("what", "no live engine (see %TEMP%\\mumble-neo.log)"));
        if (LaunchOptions.Value("NEO_TEST_TONE_HZ") is not null)
        {
            // A steady sine is not speech: automatic audio (which opens the
            // gate only on voiced frames) would learn it as the noise floor.
            // The tone goes through the manual gate instead (as on the Mac).
            _model.Settings.Update(s => s with { AudioAuto = false });
            _model.ApplyAudioSettings();
        }
        RegisterCore();
        RegisterChat();
        RegisterVoiceControls();
        RegisterIdentity();
        RegisterBlobs();
        RegisterWhisper();
        _subscription = _model.Engine.Subscribe(OnEvent);
        _model.PropertyChanged += OnModelChanged;
        var join = new ConnectOptions(options.Address, options.Name, Transport: options.Transport);
        JoinOptions(ref join);
        _model.Join(join);
    }

    // Phase 3 hooks: each lane implements its own in TestMode.<Lane>.cs.
    /// <summary>The identity lane: NEO_TEST_ADMIN_TOKEN and NEO_TEST_LINK_CODE into the join.</summary>
    partial void JoinOptions(ref ConnectOptions options);
    partial void RegisterChat();
    partial void RegisterVoiceControls();
    partial void RegisterIdentity();
    partial void RegisterBlobs();
    partial void RegisterWhisper();

    /// <summary>Add a command word (a Phase 3 lane's, in its Register method).</summary>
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
        Command("shot", Shot);
        Command("record-tail", RecordTail);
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

    private void Shot(string path)
    {
        if (path.Length == 0)
        {
            Error("usage: shot <path>");
            return;
        }
        if (WindowShot.Capture(_hwnd) is not { } image)
        {
            Error("shot: PrintWindow failed");
            return;
        }
        // WIC's encoder awaits WinRT operations: off the UI thread.
        _ = Task.Run(() =>
        {
            try
            {
                var (ok, detail) = WindowShot.Save(image, path);
                return ok ? NeoTest.Line("shot", ("path", path), ("width", image.Width.ToString()), ("height", image.Height.ToString()), ("bytes", detail))
                    : NeoTest.Line("error", ("what", $"shot: {detail}"));
            }
            catch (Exception e)
            {
                return NeoTest.Line("error", ("what", $"shot: {e.Message}"));
            }
        }).ContinueWith(t => _io.Say(t.Result), TaskScheduler.FromCurrentSynchronizationContext());
    }

    private void RecordTail(string arg, TestModeIO.Client from)
    {
        var seconds = double.TryParse(arg, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var s) ? s : 4;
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
            from.Reply(NeoTest.Line("record-tail", ("rate", rate.ToString()), ("data", Convert.ToBase64String(samples))));
        }
        catch (IOException e)
        {
            from.Reply(NeoTest.Line("record-tail", ("error", e.Message)));
        }
    }

    private Channel? ChannelNamed(string name)
    {
        if (NeoTest.ChannelNamed(_model.State, name) is { } ch) return ch;
        Error($"no channel named {name}");
        return null;
    }

    private User? OtherUser(string name) =>
        _model.State.Users.Values.FirstOrDefault(u => u.Name == name && u.Session != _model.State.Session);

    /// <summary>"neotest quit", then the app quits (disconnect, stop audio, close the recording).</summary>
    private void Quit()
    {
        if (_quitting) return;
        Say("quit");
        _quitting = true;
        _quit();
    }

    public void Dispose()
    {
        _model.PropertyChanged -= OnModelChanged;
        _subscription?.Dispose();
        _io.Dispose();
    }
}
