// The audio side of LiveEngine, as Neo.Core sees it. A port of
// macos/Sources/NeoKit/Live/LiveAudio.swift. Neo.Core does not depend on
// Neo.Audio (the two share type names, and Neo.Core's tests need no audio
// stack): Neo.Live's AudioBridge implements this over Neo.Audio's
// AudioController, and its LiveVoicePort carries the voice itself (TX thread
// -> INeoCore.SendVoice, on_voice -> the decode inbox) without going through
// the engine's thread at all.

namespace Neo.Core;

/// <summary>The TX side's counters for EngineStats.</summary>
public readonly record struct TransmitStats(int FramesEncoded, bool GateOpen, double InputDb);

/// <summary>Swift's LiveAudio. Used on the engine's thread, like the engine.</summary>
public interface ILiveAudio
{
    /// <summary>Open the devices and start the TX and decode threads (on connect).</summary>
    void Start();

    /// <summary>Stop everything (back on the join screen).</summary>
    void Stop();

    MicStatus MicStatus { get; }
    void RetryMic();

    /// <summary>Your session (null: not connected): never shown as talking from received audio.</summary>
    void SetSelfSession(uint? session);

    /// <summary>Who has which identity; local volumes and mutes are kept by fingerprint.</summary>
    void Bind(uint session, string? fingerprint);

    void RemoveSession(uint session);

    /// <summary>A new roster (after a sync): forget every session.</summary>
    void ResetSessions();

    void SetPrioritySpeakers(IReadOnlySet<uint> sessions);

    /// <summary>The Opus bitrate for the server's ServerConfig.max_bandwidth.</summary>
    void SetBitrate(int bps);

    /// <summary>Nothing is sent (self mute, server mute or suppress).</summary>
    void SetMuted(bool on);

    /// <summary>Nothing is heard (self deafen or server deafen).</summary>
    void SetDeafened(bool on);

    /// <summary>0 your channel, 1..30 a voice target, 31 loopback.</summary>
    void SetTarget(uint target);

    void SetPushToTalk(bool down);

    void SetGate(GateConfig config);
    void SetCapture(CaptureConfig config);
    void SetDevices(DeviceSettings devices);
    void SetPlayout(PlayoutSettings settings);
    void SetLocal(uint session, LocalUserSettings settings);

    TransmitStats TransmitStats { get; }

    /// <summary>Talking edges, levels (about 20 Hz) and mic changes, on the engine's thread.</summary>
    Action<EngineEvent>? OnEvent { get; set; }
}

/// <summary>No audio at all: tests, and a build that cannot open devices.</summary>
public sealed class SilentAudio : ILiveAudio
{
    private readonly Dictionary<uint, string?> _bound = [];

    public bool Started { get; private set; }
    public bool Muted { get; private set; }
    public bool Deafened { get; private set; }
    public uint Target { get; private set; }
    public uint? SelfSession { get; private set; }
    public IReadOnlyDictionary<uint, string?> Bound => _bound;
    public int Bitrate { get; private set; }
    public IReadOnlySet<uint> Priority { get; private set; } = new HashSet<uint>();
    public Action<EngineEvent>? OnEvent { get; set; }

    public void Start() => Started = true;
    public void Stop() => Started = false;
    public MicStatus MicStatus => MicStatus.Off;
    public void RetryMic() { }
    public void SetSelfSession(uint? session) => SelfSession = session;
    public void Bind(uint session, string? fingerprint) => _bound[session] = fingerprint;
    public void RemoveSession(uint session) => _bound.Remove(session);
    public void ResetSessions() => _bound.Clear();
    public void SetPrioritySpeakers(IReadOnlySet<uint> sessions) => Priority = new HashSet<uint>(sessions);
    public void SetBitrate(int bps) => Bitrate = bps;
    public void SetMuted(bool on) => Muted = on;
    public void SetDeafened(bool on) => Deafened = on;
    public void SetTarget(uint target) => Target = target;
    public void SetPushToTalk(bool down) { }
    public void SetGate(GateConfig config) { }
    public void SetCapture(CaptureConfig config) { }
    public void SetDevices(DeviceSettings devices) { }
    public void SetPlayout(PlayoutSettings settings) { }
    public void SetLocal(uint session, LocalUserSettings settings) { }
    public TransmitStats TransmitStats => new(0, false, -100);
}

public static class Bitrate
{
    public const int Default = 40_000;
    internal const int Min = 6_000;
    internal const int Max = 128_000;

    /// <summary>Bytes of overhead per packet the server counts against max_bandwidth.</summary>
    internal const int PacketOverhead = 104;

    /// <summary>
    /// web/src/audio/encoder.ts bitrateFor: the default, capped by the
    /// server's per-user bandwidth (less the packet overhead at 50 frames/s).
    /// </summary>
    public static int ForServer(uint maxBandwidth, int requested = Default)
    {
        long b = requested;
        if (maxBandwidth > 0) b = Math.Min(b, (long)maxBandwidth - (long)PacketOverhead * 8 * 50);
        return (int)Math.Max(Min, Math.Min(Max, b));
    }
}
