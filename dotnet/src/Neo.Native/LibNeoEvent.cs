using Google.Protobuf;
using Libneo.V1;
using Neo.V1;

namespace Neo.Native;

/// <summary>
/// One <c>on_event</c> delivery, decoded (Swift's <c>LibNeoEvent</c>). Match
/// on the subtype.
/// </summary>
public abstract record LibNeoEvent
{
    private protected LibNeoEvent() { }

    /// <summary>
    /// Decodes one event. A kind this build does not know, or a payload that
    /// fails to parse, gives <see cref="UnknownEvent"/>; it never throws.
    /// </summary>
    public static LibNeoEvent Decode(int kind, ReadOnlySpan<byte> payload)
    {
        try
        {
            return kind switch
            {
                LibNeo.EventStatus => new StatusEvent(Status.Parser.ParseFrom(payload)),
                LibNeo.EventServerMessage => new ServerMessageEvent(payload.ToArray()),
                LibNeo.EventStats => new StatsEvent(Stats.Parser.ParseFrom(payload)),
                LibNeo.EventBlob => new BlobEvent(Libneo.V1.BlobEvent.Parser.ParseFrom(payload)),
                LibNeo.EventLog => new LogEvent(Log.Parser.ParseFrom(payload)),
                LibNeo.EventCamera => new CameraEvent(Libneo.V1.CameraEvent.Parser.ParseFrom(payload)),
                _ => new UnknownEvent(kind, payload.ToArray()),
            };
        }
        catch (InvalidProtocolBufferException)
        {
            return new UnknownEvent(kind, payload.ToArray());
        }
    }

    public sealed record StatusEvent(Status Status) : LibNeoEvent;

    /// <summary>A raw <c>neo.v1.ServerMessage</c>; <see cref="Parse"/> decodes it.</summary>
    public sealed record ServerMessageEvent(byte[] Payload) : LibNeoEvent
    {
        public ServerMessage Parse() => ServerMessage.Parser.ParseFrom(Payload);
    }

    public sealed record StatsEvent(Stats Stats) : LibNeoEvent;

    public sealed record BlobEvent(Libneo.V1.BlobEvent Blob) : LibNeoEvent;

    public sealed record LogEvent(Log Log) : LibNeoEvent;

    /// <summary>The camera's state and the watched cameras (started, stopped, watch_refused, viewer).</summary>
    public sealed record CameraEvent(Libneo.V1.CameraEvent Camera) : LibNeoEvent;

    /// <summary>A kind this build does not know, or a payload that failed to decode.</summary>
    public sealed record UnknownEvent(int Kind, byte[] Payload) : LibNeoEvent;
}
