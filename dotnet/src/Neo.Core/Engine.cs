// The Engine is everything below the UI: the session (in Go, libneo), the
// identity, audio, talking detection and stats. A port of
// macos/Sources/NeoKit/Engine.swift (web/src/contracts/engine.ts). FakeEngine
// is the scripted stand-in; LiveEngine (a later lane) is the real one. UI code
// depends on IEngine only.
//
// Threading: like the Mac's @MainActor Engine, an engine is used from one
// thread (the UI thread, or a test's) and calls its subscribers on it.

using System.Runtime.CompilerServices;
using System.Threading.Channels;

namespace Neo.Core;

public enum TransportPath { Quic, Relay }

public static class TransportPaths
{
    public static string RawValue(this TransportPath p) => p == TransportPath.Quic ? "quic" : "relay";

    public static TransportPath? FromRaw(string raw) => raw switch
    {
        "quic" => TransportPath.Quic,
        "relay" => TransportPath.Relay,
        _ => null,
    };
}

public enum ConnectionPhase { Idle, FetchingInfo, Connecting, Authenticating, Syncing, Connected, Reconnecting }

public static class ConnectionPhases
{
    public static string RawValue(this ConnectionPhase p) => p switch
    {
        ConnectionPhase.Idle => "idle",
        ConnectionPhase.FetchingInfo => "fetching-info",
        ConnectionPhase.Connecting => "connecting",
        ConnectionPhase.Authenticating => "authenticating",
        ConnectionPhase.Syncing => "syncing",
        ConnectionPhase.Connected => "connected",
        _ => "reconnecting",
    };
}

public abstract record ConnectionStatus
{
    private ConnectionStatus() { }

    /// <summary>Not connected; Error says why the last attempt or session ended (null = by choice).</summary>
    public sealed record Idle(ClientError? Error = null) : ConnectionStatus;
    public sealed record FetchingInfo(int Attempt) : ConnectionStatus;
    public sealed record Connecting(int Attempt) : ConnectionStatus;
    public sealed record Authenticating(int Attempt) : ConnectionStatus;
    public sealed record Syncing(int Attempt) : ConnectionStatus;
    public sealed record Connected(uint Session) : ConnectionStatus;

    /// <summary>Only after a first successful sync; RetryAt is ms since the epoch.</summary>
    public sealed record Reconnecting(int Attempt, double RetryAt, ClientError LastError) : ConnectionStatus;

    public ConnectionPhase Phase => this switch
    {
        Idle => ConnectionPhase.Idle,
        FetchingInfo => ConnectionPhase.FetchingInfo,
        Connecting => ConnectionPhase.Connecting,
        Authenticating => ConnectionPhase.Authenticating,
        Syncing => ConnectionPhase.Syncing,
        Connected => ConnectionPhase.Connected,
        _ => ConnectionPhase.Reconnecting,
    };

    /// <summary>Between Connect() and the first sync (the join form shows a spinner).</summary>
    public bool IsJoining => this is FetchingInfo or Connecting or Authenticating or Syncing;

    /// <summary>The join form's line for a phase in progress (JoinScreen.tsx PHASE_LABEL).</summary>
    public string? JoiningLabel => this switch
    {
        FetchingInfo => "Looking up the server…",
        Connecting => "Connecting…",
        Authenticating => "Signing in…",
        Syncing => "Loading channels…",
        _ => null,
    };
}

public sealed record ConnectOptions(
    /// <summary>host:port of the server.</summary>
    string Address,
    string Name,
    string? Password = null,
    /// <summary>Channel to rejoin after sync.</summary>
    uint? LastChannel = null,
    /// <summary>One-time admin bootstrap token.</summary>
    string? AdminToken = null,
    /// <summary>Account link code from another client.</summary>
    string? LinkCode = null,
    /// <summary>Access tokens (#token groups).</summary>
    ValueList<string> Tokens = default,
    /// <summary>Debug: dial only this path. Default: QUIC first, the relay as the fallback.</summary>
    TransportPath? Transport = null,
    /// <summary>A TOFU pin (SHA-256 of the HTTPS certificate, hex) for this address.</summary>
    string? PinnedCert = null);

public enum GateMode { Vad, Ptt, PttMute }

public static class GateModes
{
    public static string RawValue(this GateMode m) => m switch
    {
        GateMode.Vad => "vad",
        GateMode.Ptt => "ptt",
        _ => "ptt-mute",
    };

    public static GateMode? FromRaw(string raw) => raw switch
    {
        "vad" => GateMode.Vad,
        "ptt" => GateMode.Ptt,
        "ptt-mute" => GateMode.PttMute,
        _ => null,
    };
}

public sealed record GateConfig(
    GateMode Mode = GateMode.Vad,
    /// <summary>VAD open threshold, dBFS.</summary>
    double ThresholdDb = -45,
    /// <summary>VAD hangover after the level drops, ms.</summary>
    double ReleaseMs = 500,
    /// <summary>20 ms frames sent from before the gate opened.</summary>
    int PreRollFrames = 2);

/// <summary>How captured audio is processed before the gate.</summary>
public sealed record CaptureConfig(
    /// <summary>Automatic level and threshold from the engine's own analysis.</summary>
    bool Auto = true,
    /// <summary>Input gain, dB.</summary>
    double GainDb = 0,
    /// <summary>The input device ("" = default).</summary>
    string Device = "");

public sealed record TransmitState(
    /// <summary>Push-to-talk key held.</summary>
    bool? PttDown = null,
    /// <summary>Voice target: 0 normal, 1..30 VoiceTarget, 31 loopback.</summary>
    uint? Target = null,
    bool? SelfMute = null,
    /// <summary>Implies SelfMute.</summary>
    bool? SelfDeaf = null);

public sealed record LocalUserSettings(
    /// <summary>Linear gain, 1 = unchanged.</summary>
    double? Volume = null,
    /// <summary>Locally muted (not sent to the server).</summary>
    bool? Muted = null);

public sealed record DeviceSettings(
    string InputDeviceId = "",
    string OutputDeviceId = "",
    bool AutoGain = true,
    bool EchoCancellation = true,
    /// <summary>Everything you hear, scaled (1 = as is).</summary>
    double OutputVolume = 1,
    /// <summary>The system's noise suppression (settings noiseSuppression != off).</summary>
    bool NoiseSuppression = true);

public sealed record PlayoutSettings(double MinMs = 40, double MaxMs = 300);

/// <summary>Why the microphone could not be opened.</summary>
public enum MicProblem { Denied, NoDevice, InUse, Other }

public enum MicState { Off, Opening, Open, Failed }

public sealed record MicStatus(MicState State, MicProblem? Problem = null, string? Message = null)
{
    public static readonly MicStatus Off = new(MicState.Off);
}

public sealed record IdentityInfo(
    /// <summary>Lowercase hex SHA-256 of the SPKI.</summary>
    string Fingerprint,
    /// <summary>When the key pair was created (ms since epoch).</summary>
    double Created);

public sealed record SpeakerStats(
    int FramesDecoded = 0, int Lost = 0, int Late = 0, double ConcealedMs = 0, double BufferedMs = 0,
    double TargetMs = 0, int Underruns = 0);

public sealed record EngineStats(
    TransportPath Transport = TransportPath.Quic,
    /// <summary>On the relay: why not QUIC.</summary>
    string? FallbackReason = null,
    bool Connected = false,
    /// <summary>Control stream round trip, ms.</summary>
    double? RttMs = null,
    /// <summary>Datagram round trip, ms.</summary>
    double? VoiceRttMs = null,
    int DatagramsSent = 0,
    int DatagramsRecv = 0,
    int FramesEncoded = 0,
    bool GateOpen = false,
    double InputDb = -100,
    /// <summary>Voice is using the fallback stream instead of datagrams.</summary>
    bool FallbackStream = false,
    ValueMap<uint, SpeakerStats> Speakers = default,
    /// <summary>E2EE: peers whose keys were verified and failed.</summary>
    int E2eePeersVerified = 0,
    int E2eePeersFailed = 0);

/// <summary>The microphone level, about 20 times a second while capturing.</summary>
public sealed record LevelEvent(double Db, bool Open, bool Clip = false, double? ThresholdDb = null, double? GainDb = null);

/// <summary>
/// The server's certificate is not trusted and not pinned: the UI asks (TOFU)
/// and reconnects with ConnectOptions.PinnedCert on a yes.
/// </summary>
public sealed record UntrustedCert(
    string Address,
    /// <summary>SHA-256 of the DER certificate, hex.</summary>
    string Fingerprint,
    /// <summary>A pin existed and the certificate changed.</summary>
    string? ChangedFrom = null)
{
    public string Id => Address + Fingerprint;
}

public abstract record EngineEvent
{
    private EngineEvent() { }

    public sealed record Status(ConnectionStatus Value) : EngineEvent;
    public sealed record Server(ServerEvent Event) : EngineEvent;

    /// <summary>Edge-triggered: a session started or stopped being heard.</summary>
    public sealed record Talking(uint Session, bool On, VoiceContext Context) : EngineEvent;

    public sealed record Level(LevelEvent Value) : EngineEvent;

    /// <summary>About once a second.</summary>
    public sealed record Stats(EngineStats Value) : EngineEvent;

    /// <summary>Re-applying your state after a reconnect failed for one part.</summary>
    public sealed record RestoreFailed(string What, CommandError Error) : EngineEvent;

    public sealed record Mic(MicStatus Value) : EngineEvent;

    /// <summary>TOFU: the attempt stopped on an untrusted certificate.</summary>
    public sealed record UntrustedCert(global::Neo.Core.UntrustedCert Cert) : EngineEvent;

    /// <summary>Your own camera's state changed.</summary>
    public sealed record LocalCamera(LocalCameraState Value) : EngineEvent;

    /// <summary>The camera pipeline's stats, about once a second while connected.</summary>
    public sealed record CameraStats(global::Neo.Core.CameraStats Value) : EngineEvent;

    /// <summary>The server refused to send us a camera we want (it is set aside until it changes).</summary>
    public sealed record CameraWatchRefused(uint Session, string Message) : EngineEvent;
}

/// <summary>
/// A subscription; Cancel() (or Dispose()) unsubscribes. Unlike Swift's,
/// it does not end when the last reference goes: dispose it.
/// </summary>
public sealed class EngineSubscription : IDisposable
{
    private Action? _cancel;

    public EngineSubscription(Action cancel) => _cancel = cancel;

    public void Cancel()
    {
        var c = _cancel;
        _cancel = null;
        c?.Invoke();
    }

    public void Dispose() => Cancel();
}

public interface IEngine : IDisposable
{
    /// <summary>Start connecting (no-op if already connecting/connected). Progress arrives as Status.</summary>
    void Connect(ConnectOptions options);

    /// <summary>Close the session and stop reconnecting.</summary>
    void Disconnect();

    /// <summary>Skip the backoff wait while reconnecting.</summary>
    void RetryNow();

    /// <summary>Send a request; never throws.</summary>
    Task<CommandResult> SendAsync(ClientCommand command);

    void SetGate(GateConfig config);
    void SetCapture(CaptureConfig config);
    void SetTransmit(TransmitState state);
    void SetLocal(uint session, LocalUserSettings settings);
    void SetDevices(DeviceSettings devices);
    void SetPlayout(PlayoutSettings settings);

    /// <summary>The microphone's state (the last Mic event).</summary>
    MicStatus MicStatus { get; }

    void RetryMic();

    /// <summary>This client's identity.</summary>
    Task<IdentityInfo?> IdentityAsync();

    /// <summary>Current status (the last Status event).</summary>
    ConnectionStatus Status { get; }

    /// <summary>Subscribe to every event, in order, on the engine's thread.</summary>
    EngineSubscription Subscribe(Action<EngineEvent> handler);

    // Camera video (docs/protocol.md section 12; Neo.Core/Camera)

    /// <summary>What this client can do with cameras.</summary>
    CameraSupport CameraSupport { get; }

    /// <summary>Your camera (the last LocalCamera event).</summary>
    LocalCameraState LocalCamera { get; }

    /// <summary>
    /// Turn your camera on: open the device, then CameraStart. Resolves when
    /// the server took it (LocalCamera Live) or with why not (LocalCamera Idle
    /// with the error). Never throws.
    /// </summary>
    Task<CommandResult> StartCameraAsync(CameraStartRequest request);

    /// <summary>Turn your camera off (also cancelling a start); releases the device.</summary>
    void StopCamera();

    /// <summary>Change the send preset of a live camera (it restarts at the top of the new ladder).</summary>
    Task<CommandResult> SetCameraQualityAsync(CameraQuality quality);

    /// <summary>Switch a live camera to another device ("" = the default).</summary>
    Task<CommandResult> SetCameraDeviceAsync(string device);

    /// <summary>The whole wanted set (replaces the last one); the engine re-sends it after each reconnect.</summary>
    void SetCameraWatch(IReadOnlyList<CameraWant> wants);

    /// <summary>Where camera pictures go (null: nowhere).</summary>
    void SetCameraSink(ICameraFrameSink? sink);

    // Dispose(): tear everything down; the engine is unusable afterwards (Swift dispose()).
}

/// <summary>Fan-out of events to subscribers, for engine implementations.</summary>
public sealed class EngineEventHub
{
    private readonly Dictionary<int, Action<EngineEvent>> _handlers = [];
    private int _next;

    public EngineSubscription Subscribe(Action<EngineEvent> handler)
    {
        var id = _next++;
        _handlers[id] = handler;
        return new EngineSubscription(() => _handlers.Remove(id));
    }

    /// <summary>
    /// Calls every subscriber in subscription order. One that unsubscribes
    /// meanwhile is skipped; one that subscribes meanwhile waits for the next event.
    /// </summary>
    public void Emit(EngineEvent e)
    {
        foreach (var key in _handlers.Keys.Order().ToArray())
        {
            if (_handlers.TryGetValue(key, out var h)) h(e);
        }
    }

    public void RemoveAll() => _handlers.Clear();
}

public static class EngineExtensions
{
    /// <summary>
    /// The engine's events as an async stream (a Channel fed by a
    /// subscription), for consumers that await rather than subscribe, such as
    /// test mode. The subscription ends with the enumeration.
    /// </summary>
    public static async IAsyncEnumerable<EngineEvent> EventsAsync(
        this IEngine engine, [EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        var channel = System.Threading.Channels.Channel.CreateUnbounded<EngineEvent>(new UnboundedChannelOptions { SingleReader = true });
        using var sub = engine.Subscribe(e => channel.Writer.TryWrite(e));
        await foreach (var e in channel.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
        {
            yield return e;
        }
    }
}
