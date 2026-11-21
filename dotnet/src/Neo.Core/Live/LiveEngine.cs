// The real Engine: the session runs in libneo (the Go protocol core, behind
// INeoCore), audio in Neo.Audio (behind ILiveAudio). A port of
// macos/Sources/NeoKit/Live/LiveEngine.swift. What this file does is the glue
// the web client's engine/core.ts does around its net/session.ts:
//
//   - libneo STATUS -> ConnectionStatus, TOFU (UntrustedCert) on a failed
//     attempt, ClientError from the core's error code and close code;
//   - every SERVER_MESSAGE: a reply to one of our requests (matched by req
//     id) settles that request; the rest goes through SyncAssembler (reset
//     on HANDSHAKING) and comes out as ServerEvents;
//   - commands go out through CommandMapping, with a 10 s timeout;
//   - a mirror of the roster (the same Reducer the UI uses) keeps the audio
//     side bound: your session, who has which fingerprint, server mute and
//     deafen, priority speakers, the Opus bitrate from ServerConfig;
//   - after each sync, Restore re-applies what you asked for (self mute and
//     deafen, listening channels, your channel, your comment);
//   - STATS -> EngineStats, with the TX counters from the audio side.
//
// Voice never passes through here: Neo.Live's LiveVoicePort connects the TX
// thread to INeoCore.SendVoice and on_voice to the decode inbox.
//
// Threading (the Mac's @MainActor): one thread. The engine posts the core's
// events and its timers to the SynchronizationContext current at
// construction (or LiveEngineOptions.Context): the UI thread in the app, a
// SerialContext in host tests. Call it only from that thread.

using Neo.Native;
using Ln = Libneo.V1;
using Pb = Neo.V1;

namespace Neo.Core;

public sealed record LiveEngineOptions
{
    /// <summary>How long a request waits for its reply (web: 10 s).</summary>
    public double RequestTimeoutMs { get; init; } = 10_000;

    /// <summary>Request timers and the clock (default: real time on the engine's context).</summary>
    public IFakeScheduler? Scheduler { get; init; }

    /// <summary>Where the core's events are handled (default: the context current at construction).</summary>
    public SynchronizationContext? Context { get; init; }

    /// <summary>The camera's media side (default: none, no camera video).</summary>
    public ILiveCamera? Camera { get; init; }
}

public sealed partial class LiveEngine : IEngine, IBlobSource, IServerInfoProvider
{
    private sealed record Pending(ClientCommand Command, TaskCompletionSource<CommandResult> Completion, int Timer);

    private readonly IdentityKey? _key;
    private readonly LiveEngineOptions _options;
    private readonly IFakeScheduler _scheduler;
    private readonly SynchronizationContext? _context;
    private readonly EngineEventHub _hub = new();
    private readonly SyncAssembler _assembler = new();
    private readonly Dictionary<long, Pending> _pending = [];
    private readonly Dictionary<long, TaskCompletionSource<BlobResult>> _blobWaiters = [];
    private readonly CancellationTokenSource _pumpStop = new();
    private ConnectOptions? _connectOptions;
    private IReadOnlyList<RestoreStep> _restorePlan = [];
    private int _syncEpoch;
    private bool _audioRunning;
    private bool _disposed;

    public LiveEngine(INeoCore core, ILiveAudio audio, IdentityKey? identity, LiveEngineOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(core);
        ArgumentNullException.ThrowIfNull(audio);
        Core = core;
        Audio = audio;
        _key = identity;
        _options = options ?? new LiveEngineOptions();
        _context = _options.Context ?? SynchronizationContext.Current;
        _scheduler = _options.Scheduler ?? new RealScheduler(context: _context);
        audio.OnEvent = AudioEvent;
        if (_options.Camera is { } camera) camera.Lost += CameraLost;
        StartPump();
    }

    public INeoCore Core { get; }
    public ILiveAudio Audio { get; }
    public ConnectionStatus Status { get; private set; } = new ConnectionStatus.Idle();

    /// <summary>The roster as the UI sees it (the same reducer), for audio and restore.</summary>
    public AppState World { get; private set; } = new();

    public RestoreWants Wants { get; private set; } = new();
    public TransmitState Transmit { get; private set; } = new();

    /// <summary>The path in use (or last tried), and why it is the relay.</summary>
    public TransportPath Transport { get; private set; } = TransportPath.Quic;

    public string? FallbackReason { get; private set; }

    /// <summary>/api/v1/info as libneo last reported it (the server info dialog).</summary>
    public ServerInfoSummary? ServerInfo { get; private set; }

    /// <summary>Every STATUS as libneo sent it (test mode prints transport and session).</summary>
    public Action<Ln.Status>? OnCoreStatus { get; set; }

    /// <summary>LOG events (default: WARN and above on stderr).</summary>
    public Action<Ln.Log>? OnLog { get; set; } = l =>
    {
        if (l.Level < Ln.LogLevel.Warn) return;
        Console.Error.WriteLine($"libneo [{l.Subsystem}] {l.Message}");
    };

    private void StartPump()
    {
        if (_context is null)
        {
            // No context: events are handled on a pool thread, one at a time
            // (only for owners that never touch the engine concurrently).
            _ = Task.Run(PumpAsync);
        }
        else if (_context == SynchronizationContext.Current)
        {
            _ = PumpAsync();
        }
        else
        {
            _context.Post(_ => _ = PumpAsync(), null);
        }
    }

    private async Task PumpAsync()
    {
        try
        {
            // Each await resumes on the engine's context (no ConfigureAwait).
            await foreach (var e in Core.Events.ReadAllAsync(_pumpStop.Token))
            {
                Handle(e);
            }
        }
        catch (OperationCanceledException)
        {
        }
    }

    // Engine: connection

    public void Connect(ConnectOptions o)
    {
        if (_disposed) return;
        if (Status is not (ConnectionStatus.Idle or ConnectionStatus.Reconnecting)) return;
        _connectOptions = o;
        Wants = Wants with
        {
            LastChannel = o.LastChannel,
            SelfMute = Transmit.SelfMute ?? false,
            SelfDeaf = Transmit.SelfDeaf ?? false,
        };
        try
        {
            Core.Connect(CoreOptions(o));
            SetStatus(new ConnectionStatus.FetchingInfo(1));
        }
        catch (Exception e) when (e is LibNeoException or ArgumentException or ObjectDisposedException)
        {
            SetStatus(new ConnectionStatus.Idle(new ClientError(
                ErrorCode.Unreachable, $"That is not a server address libneo accepts ({e.Message}).", false,
                ClientErrorField.Address)));
        }
    }

    public void Disconnect()
    {
        _connectOptions = null;
        CameraDisconnected();
        Core.Disconnect();
        SettleAll(ResultCode.Disconnected);
        StopAudio();
        SetStatus(new ConnectionStatus.Idle());
    }

    public void RetryNow()
    {
        if (Status is not ConnectionStatus.Reconnecting) return;
        try
        {
            Core.RetryNow();
        }
        catch (LibNeoException)
        {
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        Disconnect();
        _disposed = true;
        _pumpStop.Cancel();
        Core.Close();
        _hub.RemoveAll();
    }

    public EngineSubscription Subscribe(Action<EngineEvent> handler) => _hub.Subscribe(handler);

    public Task<IdentityInfo?> IdentityAsync() => Task.FromResult(_key?.Info);

    public MicStatus MicStatus => Audio.MicStatus;

    public void RetryMic() => Audio.RetryMic();

    /// <summary>libneo's ConnectOptions for the app's.</summary>
    public static Ln.ConnectOptions CoreOptions(ConnectOptions o)
    {
        var c = new Ln.ConnectOptions
        {
            Address = o.Address.Trim(),
            Username = o.Name.Trim(),
            Password = o.Password ?? "",
            LinkCode = o.LinkCode ?? "",
            AdminToken = o.AdminToken ?? "",
            Transport = o.Transport switch
            {
                TransportPath.Quic => Ln.Transport.Quic,
                TransportPath.Relay => Ln.Transport.Relay,
                _ => Ln.Transport.Auto,
            },
            E2Ee = true,
            AutoReconnect = true,
        };
        c.Tokens.AddRange(o.Tokens);
        if (o.PinnedCert is { } pin && TrustPolicy.Bytes(pin) is { } bytes)
        {
            c.PinnedCertSha256.Add(Google.Protobuf.ByteString.CopyFrom(bytes));
        }
        return c;
    }

    // Engine: requests

    private static readonly CommandError NotConnected = new(ResultCode.Disconnected, "Not connected.");

    public Task<CommandResult> SendAsync(ClientCommand command)
    {
        if (Status is not ConnectionStatus.Connected) return Task.FromResult(CommandResult.Fail(NotConnected));
        long req;
        try
        {
            req = Core.Send(CommandMapping.ClientMessage(command));
        }
        catch (LibNeoException e) when (e.Code == LibNeo.EWait)
        {
            return Task.FromResult(CommandResult.Fail(new CommandError(ResultCode.RateLimited, "Too many requests at once; try again.")));
        }
        catch (LibNeoException e) when (e.Code is LibNeo.EState or LibNeo.EClosed)
        {
            return Task.FromResult(CommandResult.Fail(NotConnected));
        }
        catch (Exception e) when (e is LibNeoException or ArgumentException or ObjectDisposedException or InvalidOperationException)
        {
            return Task.FromResult(CommandResult.Fail(new CommandError(ResultCode.Internal, e.Message)));
        }
        var tcs = new TaskCompletionSource<CommandResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        var timer = _scheduler.After(_options.RequestTimeoutMs,
            () => Settle(req, CommandResult.Fail(new CommandError(ResultCode.Timeout, "The server did not answer."))));
        _pending[req] = new Pending(command, tcs, timer);
        return tcs.Task;
    }

    private void Settle(long req, CommandResult r)
    {
        if (!_pending.Remove(req, out var p)) return;
        _scheduler.Cancel(p.Timer);
        p.Completion.TrySetResult(r);
    }

    private void SettleAll(ResultCode code)
    {
        foreach (var req in _pending.Keys.Order().ToArray())
        {
            Settle(req, CommandResult.Fail(new CommandError(code, code == ResultCode.Disconnected ? "The connection was lost." : code.RawValue())));
        }
        var waiters = _blobWaiters.Values.ToArray();
        _blobWaiters.Clear();
        foreach (var w in waiters)
        {
            w.TrySetResult(new BlobResult.Fail(new CommandError(ResultCode.Disconnected, "The connection was lost.")));
        }
    }

    // Blobs (IBlobSource): libneo's blob streams.

    /// <summary>Fetch a blob by its SHA-256 (avatars, long comments): the verified bytes.</summary>
    public Task<BlobResult> FetchBlobAsync(Google.Protobuf.ByteString hash)
    {
        if (Status is not ConnectionStatus.Connected) return Task.FromResult<BlobResult>(new BlobResult.Fail(NotConnected));
        long id;
        try
        {
            id = Core.BlobGet(hash.Span);
        }
        catch (Exception e) when (e is LibNeoException or ArgumentException or ObjectDisposedException)
        {
            return Task.FromResult<BlobResult>(new BlobResult.Fail(new CommandError(ResultCode.InvalidArgument, e.Message)));
        }
        return Wait(id);
    }

    /// <summary>Upload a blob (BlobPut: purpose, target, mime); success when the server stored it.</summary>
    public Task<BlobResult> PutBlobAsync(Ln.BlobPut put, Google.Protobuf.ByteString bytes)
    {
        if (Status is not ConnectionStatus.Connected) return Task.FromResult<BlobResult>(new BlobResult.Fail(NotConnected));
        long id;
        try
        {
            id = Core.BlobPut(put, bytes.Span);
        }
        catch (Exception e) when (e is LibNeoException or ArgumentException or ObjectDisposedException)
        {
            return Task.FromResult<BlobResult>(new BlobResult.Fail(new CommandError(ResultCode.InvalidArgument, e.Message)));
        }
        return Wait(id);
    }

    private Task<BlobResult> Wait(long id)
    {
        var tcs = new TaskCompletionSource<BlobResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        _blobWaiters[id] = tcs;
        return tcs.Task;
    }

    // Engine: audio and transmit

    public void SetGate(GateConfig config) => Audio.SetGate(config);
    public void SetCapture(CaptureConfig config) => Audio.SetCapture(config);
    public void SetDevices(DeviceSettings devices) => Audio.SetDevices(devices);
    public void SetPlayout(PlayoutSettings settings) => Audio.SetPlayout(settings);
    public void SetLocal(uint session, LocalUserSettings settings) => Audio.SetLocal(session, settings);

    public void SetTransmit(TransmitState t)
    {
        if (t.PttDown is { } ptt)
        {
            Transmit = Transmit with { PttDown = ptt };
            Audio.SetPushToTalk(ptt);
        }
        if (t.Target is { } target)
        {
            Transmit = Transmit with { Target = target };
            Audio.SetTarget(target);
        }
        bool? changeMute = null, changeDeaf = null;
        var me = World.SelfUser;
        if (t.SelfMute is { } m)
        {
            Transmit = Transmit with { SelfMute = m };
            Wants = Wants with { SelfMute = m };
            if (me is not null && me.SelfMute != m) changeMute = m;
        }
        if (t.SelfDeaf is { } d)
        {
            Transmit = Transmit with { SelfDeaf = d };
            Wants = Wants with { SelfDeaf = d };
            if (me is not null && me.SelfDeaf != d) changeDeaf = d;
        }
        ApplySelfAudio();
        if (Status is not ConnectionStatus.Connected || (changeMute is null && changeDeaf is null)) return;
        _ = SendSelfState(new UserStateChange(SelfMute: changeMute, SelfDeaf: changeDeaf));
    }

    private async Task SendSelfState(UserStateChange change)
    {
        if (await SendAsync(new ClientCommand.UserState(change)) is CommandResult.Failure { Error: var e } && e.Code != ResultCode.Disconnected)
        {
            _hub.Emit(new EngineEvent.RestoreFailed("Changing your mute/deafen state", e));
        }
    }

    /// <summary>
    /// What the audio side must do with your own state: send nothing while
    /// self-muted, server-muted or suppressed; hear nothing while deafened.
    /// </summary>
    private void ApplySelfAudio()
    {
        var me = World.SelfUser;
        var muted = (Transmit.SelfMute ?? false) || (Transmit.SelfDeaf ?? false) || me?.Mute == true || me?.Suppress == true;
        var deaf = (Transmit.SelfDeaf ?? false) || me?.Deaf == true;
        Audio.SetMuted(muted);
        Audio.SetDeafened(deaf);
    }

    private void AudioEvent(EngineEvent e)
    {
        if (e is EngineEvent.Talking t && t.Session == World.Session) return;
        _hub.Emit(e);
    }

    private void StartAudio()
    {
        if (_audioRunning) return;
        _audioRunning = true;
        Audio.Start();
    }

    private void StopAudio()
    {
        if (!_audioRunning) return;
        _audioRunning = false;
        Audio.Stop();
        Audio.SetSelfSession(null);
        Audio.ResetSessions();
    }

    // Core events

    /// <summary>One event from the core (internal so tests can drive it synchronously).</summary>
    internal void Handle(LibNeoEvent e)
    {
        if (_disposed) return;
        switch (e)
        {
            case LibNeoEvent.StatusEvent s:
                HandleStatus(s.Status);
                break;
            case LibNeoEvent.ServerMessageEvent m:
                Pb.ServerMessage msg;
                try
                {
                    msg = m.Parse();
                }
                catch (Google.Protobuf.InvalidProtocolBufferException)
                {
                    return;
                }
                HandleMessage(msg);
                break;
            case LibNeoEvent.StatsEvent s:
                HandleStats(s.Stats);
                break;
            case LibNeoEvent.BlobEvent b:
                HandleBlob(b.Blob);
                break;
            case LibNeoEvent.LogEvent l:
                OnLog?.Invoke(l.Log);
                break;
            case LibNeoEvent.CameraEvent c:
                HandleCamera(c.Camera);
                break;
        }
    }

    private void HandleStatus(Ln.Status s)
    {
        OnCoreStatus?.Invoke(s);
        switch (s.Transport)
        {
            case Pb.SessionTransport.Relay:
                Transport = TransportPath.Relay;
                break;
            case Pb.SessionTransport.Quic:
                Transport = TransportPath.Quic;
                break;
        }
        FallbackReason = s.FallbackReason.Length == 0 ? null : s.FallbackReason;
        if (s.Server is not null) ServerInfo = ServerInfoSummary.From(s.Server);
        switch (s.Phase)
        {
            case Ln.Phase.Handshaking:
                // A new attempt: the messages that follow rebuild the roster.
                _assembler.Reset();
                break;
            case Ln.Phase.Connected:
                if (World.Config is { } cfg) Audio.SetBitrate(Bitrate.ForServer(cfg.MaxBandwidth));
                break;
            case Ln.Phase.Reconnecting:
                SettleAll(ResultCode.Disconnected);
                CameraReconnecting();
                break;
            case Ln.Phase.Idle:
                // Only at creation and after neo_disconnect, which Disconnect()
                // already reported; a late one must not end the next Connect().
                return;
            case Ln.Phase.Failed:
                SettleAll(ResultCode.Disconnected);
                StopAudio();
                CameraDisconnected();
                break;
        }
        if (s.Phase == Ln.Phase.Failed && s.UntrustedCert is { } u && _connectOptions is { } o)
        {
            var changed = u.PinMismatch ? (o.PinnedCert is { } p ? TrustPolicy.Display(p) : "a different certificate") : null;
            _hub.Emit(new EngineEvent.UntrustedCert(new UntrustedCert(o.Address, TrustPolicy.Display(u.Sha256.Span), changed)));
        }
        if (ConnectionStatusOf(s, _scheduler.Now()) is { } st) SetStatus(st);
        if (s.Phase == Ln.Phase.Failed) _connectOptions = null;
        if (s.Phase == Ln.Phase.Connected)
        {
            StartAudio();
            RunRestore();
            ResendCameraWatch();
        }
    }

    /// <summary>libneo's Status as the app's ConnectionStatus.</summary>
    public static ConnectionStatus? ConnectionStatusOf(Ln.Status s, double now)
    {
        var attempt = (int)Math.Max(1, s.Attempt);
        return s.Phase switch
        {
            Ln.Phase.Idle => new ConnectionStatus.Idle(),
            Ln.Phase.Connecting => new ConnectionStatus.Connecting(attempt),
            Ln.Phase.Handshaking => new ConnectionStatus.Authenticating(attempt),
            Ln.Phase.Syncing => new ConnectionStatus.Syncing(attempt),
            Ln.Phase.Connected => new ConnectionStatus.Connected(s.Session),
            Ln.Phase.Reconnecting => new ConnectionStatus.Reconnecting(attempt, now + s.RetryInMs, ClientErrorOf(s)),
            Ln.Phase.Failed => new ConnectionStatus.Idle(ClientErrorOf(s)),
            _ => null,
        };
    }

    /// <summary>Why an attempt failed or a session ended, as the web client says it.</summary>
    public static ClientError ClientErrorOf(Ln.Status s)
    {
        ClientError e;
        if (s.CloseCode != 0 && s.ErrorCode != "untrusted-cert")
        {
            e = ClientError.FromClose((int)s.CloseCode);
            if (e.Code == ErrorCode.Banned) e = e with { BanExpires = s.BanExpiresUnix * 1000.0 };
        }
        else
        {
            var code = s.ErrorCode switch
            {
                "untrusted-cert" => ErrorCode.CertUntrusted,
                "sign-failed" => ErrorCode.IdentityRejected,
                "" => ErrorCode.Closed,
                _ => ErrorCodes.FromRaw(s.ErrorCode) ?? ErrorCode.ProtocolError,
            };
            ClientErrorField? field = code switch
            {
                ErrorCode.WrongPassword => ClientErrorField.Password,
                ErrorCode.NameTaken or ErrorCode.NameInvalid => ClientErrorField.Name,
                ErrorCode.InvalidLinkCode => ClientErrorField.LinkCode,
                ErrorCode.Unreachable or ErrorCode.CertUntrusted => ClientErrorField.Address,
                _ => null,
            };
            var message = code switch
            {
                ErrorCode.CertUntrusted => "The server's certificate is not trusted.",
                ErrorCode.Unreachable => s.Error.Length == 0 ? "Could not reach the server." : s.Error,
                ErrorCode.IdentityRejected when s.ErrorCode == "sign-failed" => "This computer's identity key could not sign the login.",
                _ => s.Error.Length == 0 ? "Disconnected." : s.Error,
            };
            e = new ClientError(code, message, !s.Fatal, field);
            if (code == ErrorCode.Banned) e = e with { BanExpires = s.BanExpiresUnix * 1000.0 };
        }
        return e with { Retriable = !s.Fatal };
    }

    private void SetStatus(ConnectionStatus s)
    {
        if (s == Status) return;
        Status = s;
        if (s is ConnectionStatus.Idle)
        {
            World = new AppState();
            _restorePlan = [];
        }
        _hub.Emit(new EngineEvent.Status(s));
    }

    private void HandleMessage(Pb.ServerMessage m)
    {
        if (m.Req != 0 && _pending.TryGetValue(m.Req, out var p))
        {
            Settle(m.Req, CommandMapping.Result(p.Command, m));
            return;
        }
        foreach (var ev in _assembler.Feed(m)) Apply(ev);
    }

    private void Apply(ServerEvent ev)
    {
        var before = World;
        var world = World;
        Reducer.Apply(ref world, new AppAction.Event(ev));
        World = world;
        switch (ev)
        {
            case ServerEvent.Sync(var snap):
                _syncEpoch += 1;
                // The plan uses what you want, from before this snapshot.
                Wants = Wants with { Listening = Restore.Surviving(Wants.Listening, snap) };
                _restorePlan = Restore.Plan(Wants, snap);
                Audio.ResetSessions();
                Audio.SetSelfSession(snap.Session);
                foreach (var u in snap.Users)
                {
                    if (u.Session != snap.Session) Audio.Bind(u.Session, u.Fingerprint);
                }
                Audio.SetBitrate(Bitrate.ForServer(snap.Config.MaxBandwidth));
                ApplyPriority();
                ApplySelfAudio();
                break;
            case ServerEvent.UserState(var d, _, _):
                if (d.Session == World.Session)
                {
                    TrackSelf(d);
                    ApplySelfAudio();
                }
                else if (d.Fingerprint is not null || !before.Users.ContainsKey(d.Session))
                {
                    Audio.Bind(d.Session, World.Users.Get(d.Session)?.Fingerprint);
                }
                if (d.PrioritySpeaker is not null) ApplyPriority();
                break;
            case ServerEvent.UserRemoved(var s, _, _, _, _):
                Audio.RemoveSession(s);
                if (before.Users.Get(s)?.PrioritySpeaker == true) ApplyPriority();
                break;
            case ServerEvent.Config(var c, _, _):
                Audio.SetBitrate(Bitrate.ForServer(c.MaxBandwidth));
                break;
        }
        _hub.Emit(new EngineEvent.Server(ev));
    }

    /// <summary>Your own state changed on the server: that is what you want now.</summary>
    private void TrackSelf(UserDelta d)
    {
        if (World.SelfUser is not { } me) return;
        if (d.Channel is { } c) Wants = Wants with { LastChannel = c };
        if (d.SelfMute is { } m)
        {
            Wants = Wants with { SelfMute = m };
            Transmit = Transmit with { SelfMute = m };
        }
        if (d.SelfDeaf is { } x)
        {
            Wants = Wants with { SelfDeaf = x };
            Transmit = Transmit with { SelfDeaf = x };
        }
        if (d.Listening is not null || d.ListeningAdd is not null || d.ListeningRemove is not null)
        {
            var l = new Dictionary<uint, ChannelKey>();
            foreach (var ch in me.Listening)
            {
                if (World.Channels.Get(ch) is { } channel) l[ch] = ChannelKey.Of(channel);
            }
            Wants = Wants with { Listening = l };
        }
        if (d.Comment is { } comment) Wants = Wants with { Comment = comment };
    }

    private void ApplyPriority() =>
        Audio.SetPrioritySpeakers(World.Users.Values.Where(u => u.PrioritySpeaker).Select(u => u.Session).ToHashSet());

    /// <summary>Send the restore plan computed at the sync (now that we are connected).</summary>
    private void RunRestore()
    {
        var steps = _restorePlan;
        _restorePlan = [];
        var epoch = _syncEpoch;
        foreach (var step in steps) _ = RunStep(step, epoch);
    }

    private async Task RunStep(RestoreStep step, int epoch)
    {
        var r = await SendAsync(step.Command);
        if (epoch != _syncEpoch || r is not CommandResult.Failure { Error: var e } || e.Code == ResultCode.Disconnected) return;
        await RestoreFailed(step, e, epoch);
    }

    private async Task RestoreFailed(RestoreStep step, CommandError e, int epoch)
    {
        switch (step.Kind)
        {
            case RestoreKind.SelfState:
                // Refused: adopt the server's state rather than keep a silent gate.
                if (World.SelfUser is { } me)
                {
                    Wants = Wants with { SelfMute = me.SelfMute, SelfDeaf = me.SelfDeaf };
                    Transmit = Transmit with { SelfMute = me.SelfMute, SelfDeaf = me.SelfDeaf };
                    ApplySelfAudio();
                }
                _hub.Emit(new EngineEvent.RestoreFailed(step.What, e));
                break;
            case RestoreKind.Listening:
                // Retry each channel alone; forget and report the ones that fail.
                if (step.Command is not ClientCommand.UserState { Change.ListeningAdd: { } add }) return;
                foreach (var ch in add)
                {
                    var r = add.Count == 1
                        ? CommandResult.Fail(e)
                        : await SendAsync(new ClientCommand.UserState(new UserStateChange(ListeningAdd: new[] { ch })));
                    if (epoch != _syncEpoch || r is not CommandResult.Failure { Error: var err } || err.Code == ResultCode.Disconnected) continue;
                    Wants = Wants with { Listening = Wants.Listening.Remove(ch) };
                    var name = World.Channels.Get(ch)?.Name;
                    _hub.Emit(new EngineEvent.RestoreFailed(
                        name is not null ? $"Listening to “{name}” again" : $"Listening to channel {ch} again", err));
                }
                break;
            default:
                _hub.Emit(new EngineEvent.RestoreFailed(step.What, e));
                break;
        }
    }

    private void HandleStats(Ln.Stats s)
    {
        if (Status is not ConnectionStatus.Connected) return;
        var tx = Audio.TransmitStats;
        var me = World.Session;
        var peers = World.Users.Values.Count(u => u.Session != me && !u.Bridged && u.Fingerprint is not null);
        _hub.Emit(new EngineEvent.Stats(new EngineStats(
            Transport: s.Transport == Pb.SessionTransport.Relay ? TransportPath.Relay
                : s.Transport == Pb.SessionTransport.Quic ? TransportPath.Quic : Transport,
            FallbackReason: FallbackReason, Connected: true, RttMs: s.ControlRttMs, VoiceRttMs: s.RttMs,
            DatagramsSent: (int)s.VoiceSent, DatagramsRecv: (int)s.VoiceReceived, FramesEncoded: tx.FramesEncoded,
            GateOpen: tx.GateOpen, InputDb: tx.InputDb, FallbackStream: s.VoiceViaStream > 0,
            E2eePeersVerified: peers, E2eePeersFailed: 0)));
        HandleCameraStats(s);
    }

    private void HandleBlob(Ln.BlobEvent b)
    {
        switch (b.EventCase)
        {
            case Ln.BlobEvent.EventOneofCase.Done:
                if (_blobWaiters.Remove(b.Id, out var done))
                {
                    done.TrySetResult(new BlobResult.Ok(b.Done.Data.IsEmpty ? b.Hash : b.Done.Data));
                }
                break;
            case Ln.BlobEvent.EventOneofCase.Error:
                if (_blobWaiters.Remove(b.Id, out var failed))
                {
                    var err = b.Error;
                    var code = ResultCodes.FromWire((int)err.Code) ?? ResultCode.Internal;
                    failed.TrySetResult(new BlobResult.Fail(new CommandError(err.Cancelled ? ResultCode.Disconnected : code, err.Message)));
                }
                break;
        }
    }
}
