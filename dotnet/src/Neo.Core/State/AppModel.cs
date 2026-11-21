// The app's observable state and the actions the UI takes: the binding
// between an IEngine and the views. A port of
// macos/Sources/NeoKit/State/AppModel.swift (the web's state/app.ts,
// state/engine.ts, state/ui.ts and the parts of App.tsx that wire the
// engine). Server state goes through the pure Reducer; talking, the level,
// stats and the mic sit in their own properties so a talking edge or a level
// tick does not re-render the roster.
//
// Observation: INotifyPropertyChanged, one notification per property that
// changed (WinUI's x:Bind and Binding listen to it). UI-framework-free: no
// WinUI types here. Like the Mac's @MainActor model, an AppModel is used from
// one thread (the UI thread): the engine calls back on it, and the timers
// (toasts) post to the SynchronizationContext current when it was made.
//
// The chat bookkeeping is in AppModel.Chat.cs, whisper and shout in
// AppModel.Whisper.cs.

using System.ComponentModel;
using System.Runtime.CompilerServices;

namespace Neo.Core;

/// <summary>Where the composer sends. Channel follows the channel you are in.</summary>
public abstract record ChatTarget
{
    private ChatTarget() { }

    public sealed record ChannelTarget : ChatTarget;
    public sealed record TreeTarget : ChatTarget;
    public sealed record UserTarget(uint Session) : ChatTarget;

    public static readonly ChatTarget Channel = new ChannelTarget();
    public static readonly ChatTarget Tree = new TreeTarget();

    public static ChatTarget User(uint session) => new UserTarget(session);
}

public enum ToastKind { Info, Error }

public sealed record Toast(int Id, string Message, ToastKind Kind);

/// <summary>Where the local volume popover hangs from: whose, and which list row.</summary>
public sealed record LocalVolumeAnchor(uint Session, LocalVolumeAnchor.PlaceKind Place)
{
    /// <summary>The lists a user row can sit in.</summary>
    public enum PlaceKind { Sidebar, Inspector }
}

/// <summary>INotifyPropertyChanged plumbing.</summary>
public abstract class ObservableObject : INotifyPropertyChanged
{
    public event PropertyChangedEventHandler? PropertyChanged;

    protected void OnPropertyChanged([CallerMemberName] string? name = null) =>
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(name));

    /// <summary>Assign and notify when the value changed; returns whether it did.</summary>
    protected bool Set<T>(ref T field, T value, [CallerMemberName] string? name = null)
    {
        if (EqualityComparer<T>.Default.Equals(field, value)) return false;
        field = value;
        OnPropertyChanged(name);
        return true;
    }
}

public sealed partial class AppModel : ObservableObject, IDisposable
{
    private AppState _state = new();
    private LevelEvent? _level;
    private EngineStats? _stats;
    private MicStatus _mic = MicStatus.Off;
    private ValueList<Toast> _toasts;
    private IdentityInfo? _identity;
    private string _address = "";
    private UntrustedCert? _untrusted;
    private ChatTarget _chatTarget = ChatTarget.Channel;
    private bool _windowFocused = true;
    private uint? _selectedUser;
    private uint _whisperTarget;
    private bool _showMembers = true;
    private ValueMap<string, LocalUserSettings> _localVolumes;
    private ValueMap<uint, LocalUserSettings> _sessionVolumes;
    private LocalVolumeAnchor? _localVolumePopover;

    private EngineSubscription? _subscription;
    private readonly Dictionary<uint, int> _pendingQueries = [];
    private ConnectOptions? _lastOptions;
    private int _toastSeq;
    private readonly IBlobStorage _localVolumeStorage;
    private readonly VoiceTargetSync _targetSync = new();
    private readonly IFakeScheduler _timers;

    /// <summary>Held voice-target keys, push to talk and the latched target (VoiceTargets.cs).</summary>
    internal TransmitArbiter TransmitArbiter { get; } = new();

    public AppModel(
        IEngine engine, SettingsStore settings, RecentServers recents, IBlobStorage storage,
        IPasswordStore? passwords = null, ITrustStore? trust = null, IFakeScheduler? timers = null)
    {
        Engine = engine;
        Settings = settings;
        Recents = recents;
        Passwords = passwords ?? new MemoryPasswords();
        Trust = trust ?? new MemoryTrust();
        _timers = timers ?? new RealScheduler();
        _localVolumeStorage = storage;
        _localVolumes = DecodeVolumes(storage.Data(VolumesKey));
        _state = _state with { Status = engine.Status };
        _localCamera = engine.LocalCamera;
        _subscription = engine.Subscribe(Handle);
        ApplyAudioSettings();
        Settings.Changed += OnSettingsChanged;
        _ = LoadIdentityAsync();
    }

    private async Task LoadIdentityAsync()
    {
        var id = await Engine.IdentityAsync();
        Identity = id;
    }

    /// <summary>Re-resolve the voice targets whenever the stored bindings change.</summary>
    private void OnSettingsChanged(object? sender, SettingsChangedEventArgs e)
    {
        CameraSettingsChanged(e.OldValue, e.NewValue);
        if (e.OldValue.VoiceTargets == e.NewValue.VoiceTargets) return;
        PruneWhisper();
        SyncVoiceTargets();
    }

    public void Dispose()
    {
        Settings.Changed -= OnSettingsChanged;
        _subscription?.Dispose();
        _subscription = null;
        DisposeCameras();
    }

    // observable state

    public AppState State { get => _state; private set => Set(ref _state, value); }

    /// <summary>Who is talking (mutated in place; a change raises PropertyChanged("Talking")).</summary>
    public TalkingState Talking { get; } = new();

    public LevelEvent? Level { get => _level; private set => Set(ref _level, value); }
    public EngineStats? Stats { get => _stats; private set => Set(ref _stats, value); }
    public MicStatus Mic { get => _mic; private set => Set(ref _mic, value); }
    public ValueList<Toast> Toasts { get => _toasts; private set => Set(ref _toasts, value); }
    public IdentityInfo? Identity { get => _identity; private set => Set(ref _identity, value); }

    /// <summary>The address of the session (or the attempt in progress).</summary>
    public string Address { get => _address; private set => Set(ref _address, value); }

    /// <summary>TOFU: an untrusted certificate the user has to decide on.</summary>
    public UntrustedCert? Untrusted { get => _untrusted; private set => Set(ref _untrusted, value); }

    /// <summary>Which dialog is open (mutated in place; a change raises PropertyChanged("Dialog")).</summary>
    public DialogState Dialogs { get; } = new();

    public ChatTarget ChatTarget
    {
        get => _chatTarget;
        set
        {
            if (Set(ref _chatTarget, value)) RefreshChat();
        }
    }

    /// <summary>The main window has focus, so the conversation on screen is being read (the app keeps it current).</summary>
    public bool WindowFocused
    {
        get => _windowFocused;
        set
        {
            if (Set(ref _windowFocused, value)) RefreshChat();
        }
    }

    /// <summary>The user picked in the member list or the sidebar.</summary>
    public uint? SelectedUser { get => _selectedUser; set => Set(ref _selectedUser, value); }

    /// <summary>VoiceTarget id chosen in the Whisper menu (0: your channel).</summary>
    public uint WhisperTarget
    {
        get => _whisperTarget;
        set
        {
            Set(ref _whisperTarget, value);
            TransmitArbiter.Latched = value;
            FlushTransmit();
        }
    }

    public bool ShowMembers { get => _showMembers; set => Set(ref _showMembers, value); }

    /// <summary>Local volume and mute by identity fingerprint (web settings/localVolumes.ts).</summary>
    public ValueMap<string, LocalUserSettings> LocalVolumes { get => _localVolumes; private set => Set(ref _localVolumes, value); }

    /// <summary>Local volume of the users without an identity, for this session only.</summary>
    public ValueMap<uint, LocalUserSettings> SessionVolumes { get => _sessionVolumes; private set => Set(ref _sessionVolumes, value); }

    /// <summary>The local volume popover: whose, and which list row it hangs from.</summary>
    public LocalVolumeAnchor? LocalVolumePopover { get => _localVolumePopover; set => Set(ref _localVolumePopover, value); }

    public SettingsStore Settings { get; }
    public RecentServers Recents { get; }
    public IEngine Engine { get; }
    public IPasswordStore Passwords { get; }
    public ITrustStore Trust { get; }

    // derived

    public User? SelfUser => State.SelfUser;
    public Tree Tree => Tree.Build(State.Channels, State.Users);

    public DialogRoute? Dialog
    {
        get => Dialogs.Current;
        set
        {
            if (value is not null) OpenDialog(value);
            else CloseDialog();
        }
    }

    /// <summary>Whether you are heard right now (gate open, not muted).</summary>
    public bool SelfTalking => SelfUser is { SelfMute: false, Mute: false, Suppress: false } && Level?.Open == true;

    public bool Can(uint channel, uint perm) => Reducer.Can(State, channel, perm);

    /// <summary>The users in a channel, members order (yourself last).</summary>
    public List<User> Members(uint channel) =>
        Tree.Sorted(State.Users.Values.Where(u => u.Channel == channel), Tree.MemberOrder(State.Session));

    /// <summary>The chat lines the transcript shows for the current target.</summary>
    public List<ChatLine> VisibleChat
    {
        get
        {
            switch (ChatTarget)
            {
                case ChatTarget.UserTarget(var s):
                    if (State.Users.Get(s) is not { } u)
                        return State.Chat.Where(l => l.Scope == ChatScope.Direct && l.Peer is null && l.TargetId == s).ToList();
                    var conv = Conversation.Direct(ChatPeer.Key(u));
                    return State.Chat.Where(l =>
                        ChatPeer.ConversationOf(l) == conv || (l.Scope == ChatScope.Direct && l.Peer is null && l.TargetId == s)).ToList();
                default:
                    return State.Chat.Where(l => l.Scope != ChatScope.Direct).ToList();
            }
        }
    }

    // connection

    /// <summary>Join a server (the join form's submit).</summary>
    public void Join(ConnectOptions options)
    {
        var o = options;
        if (o.PinnedCert is null) o = o with { PinnedCert = Trust.Pinned(o.Address) };
        if (o.Tokens.IsEmpty) o = o with { Tokens = Settings.Settings.Tokens(o.Address) };
        _lastOptions = o;
        Address = o.Address;
        Untrusted = null;
        Dispatch(new AppAction.Connecting());
        if (Settings.Settings.RememberPassword) Passwords.SetPassword(o.Password, o.Address);
        Settings.Update(s => s with { DisplayName = o.Name, DefaultAddress = o.Address });
        Engine.Connect(o);
    }

    /// <summary>Disconnect (or cancel a join in progress) and stay on the join window.</summary>
    public void Disconnect()
    {
        _lastOptions = null;
        Engine.Disconnect();
    }

    public void RetryNow() => Engine.RetryNow();

    /// <summary>TOFU: trust the certificate the attempt stopped on, and join again.</summary>
    public void TrustCertificate()
    {
        if (Untrusted is not { ChangedFrom: null } u || _lastOptions is not { } o) return;
        Trust.Pin(u.Fingerprint, u.Address);
        Untrusted = null;
        Join(o with { PinnedCert = u.Fingerprint });
    }

    public void DeclineCertificate() => Untrusted = null;

    /// <summary>
    /// A pinned certificate changed: there is no one-click trust (trust.rs).
    /// Forgetting the pin is the deliberate step; the next join asks again.
    /// </summary>
    public void ForgetCertificate()
    {
        if (Untrusted is not { } u) return;
        Trust.Forget(u.Address);
        Untrusted = null;
        ShowToast($"Forgot the trusted certificate for {u.Address}. Join again to check the new one.");
    }

    // events

    private void Dispatch(AppAction a)
    {
        var wasSynced = State.Synced;
        var before = State;
        var next = State;
        Reducer.Apply(ref next, a);
        State = next;
        if (!State.Synced && wasSynced)
        {
            ClearTalking();
            ChatTarget = ChatTarget.Channel;
            SelectedUser = null;
        }
        PruneDialogs();
        ChatDidChange(a, before);
    }

    private void ClearTalking()
    {
        if (Talking.On.IsEmpty) return;
        Talking.Clear();
        OnPropertyChanged(nameof(Talking));
    }

    private void SetTalking(uint session, bool on, VoiceContext context = VoiceContext.Normal)
    {
        if (Talking.Set(session, on, context)) OnPropertyChanged(nameof(Talking));
    }

    private void PruneDialogs()
    {
        var before = Dialogs.Current;
        Dialogs.Prune(State);
        if (before != Dialogs.Current) OnPropertyChanged(nameof(Dialog));
    }

    internal void Handle(EngineEvent e)
    {
        switch (e)
        {
            case EngineEvent.Status(var s):
                if (s is ConnectionStatus.Reconnecting) ClearTalking();
                if (s is ConnectionStatus.Idle)
                {
                    Level = null;
                    Stats = null;
                }
                if (s is not ConnectionStatus.Connected)
                {
                    _targetSync.Reset();
                    ResetWhisper();
                }
                Dispatch(new AppAction.Status(s));
                if (s is ConnectionStatus.Connected) SyncVoiceTargets();
                break;
            case EngineEvent.Server(var ev):
                var firstSync = ev is ServerEvent.Sync && !State.Synced;
                Dispatch(new AppAction.Event(ev));
                switch (ev)
                {
                    case ServerEvent.Sync:
                        _pendingQueries.Clear();
                        SessionVolumes = default;
                        if (firstSync && SelfUser is { } me) Recents.Note(Address, me.Name, Reducer.Now());
                        ApplyLocalVolumes();
                        break;
                    case ServerEvent.Permission { Flush: true }:
                        RefreshPermissions();
                        break;
                    case ServerEvent.UserState(var d, _, _) when d.Fingerprint is not null || d.Name is not null:
                        ApplyLocalVolumes();
                        break;
                    case ServerEvent.UserRemoved(var s, _, _, _, _):
                        SetTalking(s, false);
                        if (ChatTarget is ChatTarget.UserTarget(var t) && t == s) ChatTarget = ChatTarget.Channel;
                        if (SelectedUser == s) SelectedUser = null;
                        break;
                }
                switch (ev)
                {
                    case ServerEvent.Sync:
                        _targetSync.Reset();
                        SyncVoiceTargets();
                        break;
                    case ServerEvent.UserState or ServerEvent.UserRemoved or ServerEvent.ChannelState or ServerEvent.ChannelRemoved:
                        SyncVoiceTargets();
                        break;
                }
                break;
            case EngineEvent.Talking(var session, var on, var ctx):
                SetTalking(session, on, ctx);
                break;
            case EngineEvent.Level(var l):
                Level = l;
                break;
            case EngineEvent.Stats(var st):
                Stats = st;
                break;
            case EngineEvent.RestoreFailed(var what, var error):
                ShowToast($"{what} failed: {error.Message}", ToastKind.Error);
                break;
            case EngineEvent.Mic(var m):
                Mic = m;
                break;
            case EngineEvent.UntrustedCert(var u):
                Untrusted = u;
                break;
        }
        HandleCameraEvent(e);
    }

    // requests

    /// <summary>engine.SendAsync, with a failure shown as an error toast.</summary>
    public async Task<CommandResult> RunAsync(ClientCommand cmd, string? what = null)
    {
        var r = await Engine.SendAsync(cmd);
        if (r is CommandResult.Failure f) ShowToast(Describe(f.Error, what), ToastKind.Error);
        return r;
    }

    /// <summary>The toast text for a failed request.</summary>
    public static string Describe(CommandError e, string? what)
    {
        var prefix = what is null ? "" : what + ": ";
        return e.Code switch
        {
            ResultCode.PermissionDenied => prefix + "You don't have permission to do that.",
            ResultCode.Disconnected => prefix + "Not connected.",
            _ => prefix + (e.Message.Length == 0 ? e.Code.RawValue() : e.Message),
        };
    }

    /// <summary>Show a toast for 4 s (6 s for an error); at most four at a time.</summary>
    public void ShowToast(string message, ToastKind kind = ToastKind.Info)
    {
        _toastSeq += 1;
        var t = new Toast(_toastSeq, message, kind);
        var list = Toasts.Add(t);
        if (list.Count > 4) list = list.RemoveRange(0, list.Count - 4);
        Toasts = list;
        _timers.After(kind == ToastKind.Error ? 6000 : 4000, () => DismissToast(t.Id));
    }

    public void DismissToast(int id) => Toasts = Toasts.RemoveAll(t => t.Id == id);

    public void OpenDialog(DialogRoute d)
    {
        var before = Dialogs.Current;
        Dialogs.Open(d);
        if (before != Dialogs.Current) OnPropertyChanged(nameof(Dialog));
    }

    public void CloseDialog()
    {
        if (Dialogs.Current is null) return;
        Dialogs.Close();
        OnPropertyChanged(nameof(Dialog));
    }

    /// <summary>
    /// Ask for a channel's permissions once (web menus.ts ensurePermissions).
    /// A reply that crosses a flush was evaluated under the old ACL: it is
    /// dropped and the channel asked again.
    /// </summary>
    public void EnsurePermissions(uint channel)
    {
        if (State.Status is not ConnectionStatus.Connected || Reducer.PermissionKnown(State, channel)) return;
        if (_pendingQueries.TryGetValue(channel, out var pending) && pending == State.PermEpoch) return;
        var epoch = State.PermEpoch;
        _pendingQueries[channel] = epoch;
        _ = QueryPermissionsAsync(channel, epoch);
    }

    private async Task QueryPermissionsAsync(uint channel, int epoch)
    {
        var r = await Engine.SendAsync(new ClientCommand.PermissionQuery(channel));
        if (_pendingQueries.TryGetValue(channel, out var p) && p == epoch) _pendingQueries.Remove(channel);
        if (State.PermEpoch != epoch)
        {
            EnsurePermissions(channel);
            return;
        }
        if (r is CommandResult.Success { Reply: CommandReply.Permission perm })
            Dispatch(new AppAction.Permission(perm.ChannelId, perm.Permissions));
    }

    /// <summary>After a flush: re-ask what the UI always needs (root and your channel).</summary>
    public void RefreshPermissions()
    {
        EnsurePermissions(Channel.RootId);
        if (SelfUser is { } me) EnsurePermissions(me.Channel);
    }

    // actions

    public void JoinChannel(uint channel)
    {
        if (SelfUser is not { } me || me.Channel == channel) return;
        _ = RunAsync(new ClientCommand.UserState(new UserStateChange(Channel: channel)), "Joining the channel");
    }

    public void ToggleListening(uint channel)
    {
        if (SelfUser is not { } me) return;
        var listening = me.Listening.Contains(channel);
        _ = RunAsync(new ClientCommand.UserState(listening
            ? new UserStateChange(ListeningRemove: new[] { channel })
            : new UserStateChange(ListeningAdd: new[] { channel })));
    }

    public void SetSelfMute(bool on)
    {
        // Unmuting while deafened undeafens too (Mumble's rule).
        var deaf = SelfUser?.SelfDeaf == true;
        Engine.SetTransmit(on ? new TransmitState(SelfMute: true) : new TransmitState(SelfMute: false, SelfDeaf: deaf ? false : null));
    }

    public void SetSelfDeaf(bool on) =>
        Engine.SetTransmit(on ? new TransmitState(SelfMute: true, SelfDeaf: true) : new TransmitState(SelfMute: false, SelfDeaf: false));

    public void ToggleSelfMute() => SetSelfMute(!(SelfUser?.SelfMute ?? false));
    public void ToggleSelfDeaf() => SetSelfDeaf(!(SelfUser?.SelfDeaf ?? false));

    /// <summary>
    /// Send a chat line to the current target (or to) and show it (the server
    /// does not echo it). The task's value: whether the server took it.
    /// </summary>
    public Task<bool> SendChat(string raw, ChatTarget? to = null)
    {
        var text = raw.Trim();
        if (text.Length == 0 || SelfUser is not { } me) return Task.FromResult(false);
        return SendChatAsync(text, me, to ?? ChatTarget);
    }

    private async Task<bool> SendChatAsync(string text, User me, ChatTarget target)
    {
        ClientCommand cmd;
        ChatScope scope;
        uint targetId;
        string? peer = null;
        switch (target)
        {
            case ChatTarget.UserTarget(var s):
                cmd = new ClientCommand.Text(text, Sessions: new[] { s });
                scope = ChatScope.Direct;
                targetId = s;
                peer = State.Users.Get(s) is { } u ? ChatPeer.Key(u) : null;
                break;
            case ChatTarget.TreeTarget:
                cmd = new ClientCommand.Text(text, Trees: new[] { me.Channel });
                scope = ChatScope.Tree;
                targetId = me.Channel;
                break;
            default:
                cmd = new ClientCommand.Text(text, Channels: new[] { me.Channel });
                scope = ChatScope.Channel;
                targetId = me.Channel;
                break;
        }
        if (await RunAsync(cmd, "Sending") is not CommandResult.Success) return false;
        Dispatch(new AppAction.Chat(new ChatLine(
            me.Name, me.Session, text, scope, Reducer.Now(), TargetId: targetId, Peer: peer, Outgoing: true)));
        return true;
    }

    // local volume

    internal const string VolumesKey = "mumble-neo:local-volumes";

    /// <summary>One entry per person ever adjusted, at most (web MAX_ENTRIES).</summary>
    internal const int MaxVolumeEntries = 500;

    /// <summary>
    /// The stored map, coerced as the web's coerceLocalVolumes does: only
    /// fingerprint keys, volume clamped to 0...2, defaults left out.
    /// </summary>
    internal static ValueMap<string, LocalUserSettings> DecodeVolumes(byte[]? data)
    {
        if (JsonValue.Parse(data)?.AsObject is not { } o) return default;
        var output = new Dictionary<string, LocalUserSettings>();
        foreach (var fp in o.Keys.Order(StringComparer.Ordinal))
        {
            if (output.Count >= MaxVolumeEntries || !IsFingerprint(fp)) continue;
            var v = o[fp];
            if (v is not JsonValue.Object) continue;
            var raw = v["volume"]?.AsNumber ?? 1;
            var volume = Math.Min(2, Math.Max(0, raw));
            var muted = v["muted"]?.AsBool ?? false;
            if (volume != 1 || muted) output[fp] = new LocalUserSettings(volume, muted);
        }
        return output;
    }

    internal static bool IsFingerprint(string s) =>
        s.Length >= 16 && s.Length <= 128 && s.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');

    public LocalUserSettings LocalSettingsFor(uint session)
    {
        var unchanged = new LocalUserSettings(1, false);
        if (State.Users.Get(session)?.Fingerprint is not { } fp) return SessionVolumes.Get(session) ?? unchanged;
        return LocalVolumes.Get(fp) ?? unchanged;
    }

    /// <summary>
    /// Change what you hear of someone, here only: remembered by their
    /// fingerprint (a user without one keeps it for this session).
    /// </summary>
    public void SetLocal(uint session, double? volume = null, bool? muted = null)
    {
        var cur = LocalSettingsFor(session);
        if (volume is { } v) cur = cur with { Volume = double.IsFinite(v) ? Math.Min(2, Math.Max(0, v)) : 1 };
        if (muted is { } m) cur = cur with { Muted = m };
        Engine.SetLocal(session, cur);
        var isDefault = (cur.Volume ?? 1) == 1 && cur.Muted != true;
        if (State.Users.Get(session)?.Fingerprint is not { } fp)
        {
            SessionVolumes = isDefault ? SessionVolumes.Remove(session) : SessionVolumes.SetItem(session, cur);
            return;
        }
        LocalVolumes = isDefault ? LocalVolumes.Remove(fp) : LocalVolumes.SetItem(fp, cur);
        var json = JsonValue.Obj(LocalVolumes.Select(p => KeyValuePair.Create(
            p.Key, JsonValue.Obj(("volume", p.Value.Volume ?? 1), ("muted", p.Value.Muted ?? false)))));
        _localVolumeStorage.Set(VolumesKey, json.Serialized());
    }

    /// <summary>Whether this user is muted for you or turned down/up (a glyph in the lists).</summary>
    public (bool Muted, double Volume)? LocalAdjusted(uint session)
    {
        var l = LocalSettingsFor(session);
        var v = l.Volume ?? 1;
        var muted = l.Muted == true;
        return muted || v != 1 ? (muted, v) : null;
    }

    private void ApplyLocalVolumes()
    {
        foreach (var u in State.Users.Values)
        {
            if (u.Fingerprint is { } fp && LocalVolumes.Get(fp) is { } v) Engine.SetLocal(u.Session, v);
        }
    }

    // settings -> engine

    /// <summary>Push the audio settings into the engine (on start and whenever they change).</summary>
    public void ApplyAudioSettings()
    {
        var s = Settings.Settings;
        var mode = s.MicMode switch
        {
            MicMode.Vad => GateMode.Vad,
            MicMode.Ptt => GateMode.Ptt,
            _ => GateMode.PttMute,
        };
        Engine.SetGate(new GateConfig(mode, s.OpenThresholdDb, s.ReleaseAfterMs));
        Engine.SetCapture(new CaptureConfig(s.AudioAuto, s.InputGainDb, s.InputDeviceId));
        Engine.SetDevices(new DeviceSettings(
            s.InputDeviceId, s.OutputDeviceId, s.AutoGain, s.EchoCancellation, s.OutputVolume / 100,
            s.NoiseSuppression != NoiseSuppression.Off));
        Engine.SetPlayout(new PlayoutSettings(s.JitterMinMs, s.JitterMaxMs));
    }
}
