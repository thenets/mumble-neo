using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Libneo.V1;
using Neo.V1;
using BlobPut = Libneo.V1.BlobPut;

namespace Neo.Native.Tests;

/// <summary>The C ABI without a server (macos/Tests/NeoKitTests/LibNeoClientTests.swift and more).</summary>
public class LibNeoClientTests
{
    private static async Task<LibNeoEvent> Next(LibNeoClient c)
    {
        using var cts = new CancellationTokenSource(10_000);
        return await c.Events.ReadAsync(cts.Token);
    }

    [Fact]
    public void VersionNamesTheCoreAndProtocol()
    {
        var v = LibNeoClient.Version;
        Assert.StartsWith("libneo ", v, StringComparison.Ordinal);
        Assert.Contains("protocol 2", v, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NewClientSendsIdleThenEchoes()
    {
        using var client = new LibNeoClient(new ClientConfig { ClientName = "Neo.Native.Tests" });
        client.DebugEcho("ping from C#");
        // In order, from the dispatcher: the idle Status, then the echo.
        var seen = new List<string>();
        await foreach (var e in client.Events.ReadAllAsync(new CancellationTokenSource(10_000).Token))
        {
            if (e is LibNeoEvent.StatusEvent s)
            {
                seen.Add($"status {s.Status.Phase}");
            }
            else if (e is LibNeoEvent.LogEvent l)
            {
                seen.Add($"log {l.Log.Message}");
                if (l.Log.Message.StartsWith("echo: ", StringComparison.Ordinal))
                {
                    break;
                }
            }
            else
            {
                seen.Add("other");
            }
        }
        Assert.Equal(["status Idle", "log echo: ping from C#"], seen);
    }

    [Fact]
    public async Task FreedClientRefusesCallsAndEndsItsStream()
    {
        var client = new LibNeoClient(new ClientConfig());
        client.Close();
        client.Close(); // idempotent
        var ex = Assert.Throws<LibNeoException>(() => client.DebugEcho("late"));
        Assert.Equal(LibNeo.EClosed, ex.Code);
        Assert.Equal(LibNeo.EClosed, client.SendVoice(0, 0, 0, null, [0x78]));
        client.Disconnect(); // never throws
        // The channel is complete: reading ends (after at most the idle Status).
        var n = 0;
        await foreach (var _ in client.Events.ReadAllAsync(new CancellationTokenSource(10_000).Token))
        {
            n++;
        }
        Assert.InRange(n, 0, 1);
    }

    [Fact]
    public void LogLevelIsValidated()
    {
        using var client = new LibNeoClient(new ClientConfig());
        client.SetLogLevel(LogLevel.Debug);
        var ex = Assert.Throws<LibNeoException>(() => client.SetLogLevel(LogLevel.Unspecified));
        Assert.Equal(LibNeo.EInval, ex.Code);
        Assert.Equal("invalid argument", ex.Message);
    }

    [Fact]
    public async Task ManyClientsLiveSideBySide()
    {
        var clients = Enumerable.Range(0, 8).Select(_ => new LibNeoClient(new ClientConfig())).ToList();
        for (var i = 0; i < clients.Count; i++)
        {
            clients[i].DebugEcho($"client {i}");
        }
        for (var i = 0; i < clients.Count; i++)
        {
            while (true)
            {
                if (await Next(clients[i]) is LibNeoEvent.LogEvent l)
                {
                    Assert.Equal($"echo: client {i}", l.Log.Message);
                    break;
                }
            }
            clients[i].Close();
        }
    }

    // Not connected: the calls that need a session say so with the documented codes.
    [Fact]
    public void IdleClientAnswersWithStateCodes()
    {
        using var client = new LibNeoClient(new ClientConfig());
        var msg = new ClientMessage { Ping = new Ping { ClientTimeUs = 1 } };
        Assert.Equal(LibNeo.EState, Assert.Throws<LibNeoException>(() => client.Send(msg)).Code);
        Assert.Equal(LibNeo.EState, Assert.Throws<LibNeoException>(() => client.RetryNow()).Code);
        Assert.Equal(LibNeo.EState, Assert.Throws<LibNeoException>(() => client.BlobGet(new byte[32])).Code);
        Assert.Equal(LibNeo.EState, Assert.Throws<LibNeoException>(() =>
            client.BlobPut(new BlobPut { Purpose = BlobPurpose.Attachment, Mime = "image/png" }, [1, 2, 3])).Code);
        Assert.Equal(LibNeo.EInval, Assert.Throws<LibNeoException>(() => client.BlobGet(new byte[31])).Code);
        Assert.Equal(LibNeo.EInval, Assert.Throws<LibNeoException>(() => client.BlobCancel(42)).Code);
        Assert.Equal(LibNeo.ENotSynced, client.SendVoice(LibNeo.TargetLoopback, 2, 0, null, [0x78, 1]));
        Assert.Equal(LibNeo.ENotSynced, client.SendVoice(0, 4, LibNeo.VoiceTerminator, null, []));
        // A connect without an address, and one without an identity, are refused at once.
        Assert.Equal(LibNeo.EInval, Assert.Throws<LibNeoException>(() => client.Connect(new ConnectOptions())).Code);
        Assert.Equal(LibNeo.EInval, Assert.Throws<LibNeoException>(() =>
            client.Connect(new ConnectOptions { Address = "127.0.0.1:1" })).Code);
    }

    [Fact]
    public void BadConfigIsRefused()
    {
        // A truncated varint does not parse as a ClientConfig; a null callbacks struct is refused.
        unsafe
        {
            var cb = new NeoCallbacks();
            byte[] bad = [0xff, 0xff, 0xff];
            fixed (byte* p = bad)
            {
                Assert.Equal(LibNeo.EInval, LibNeo.neo_client_new(p, (nuint)bad.Length, &cb));
            }
            Assert.Equal(LibNeo.EInval, LibNeo.neo_client_new(null, 0, null));
        }
        Assert.Equal(LibNeo.EBadHandle, LibNeo.neo_client_free(long.MaxValue));
    }

    [Fact]
    public void StructsHaveTheCLayout()
    {
        // neo_voice_frame on LP64 / LLP64: u32, 3×u8, u16 at 8, pointers from 16.
        Assert.Equal(8, (int)Marshal.OffsetOf<NeoVoiceFrame>(nameof(NeoVoiceFrame.Seq)));
        Assert.Equal(16, (int)Marshal.OffsetOf<NeoVoiceFrame>(nameof(NeoVoiceFrame.Pos)));
        Assert.Equal(24, (int)Marshal.OffsetOf<NeoVoiceFrame>(nameof(NeoVoiceFrame.Opus)));
        Assert.Equal(32, (int)Marshal.OffsetOf<NeoVoiceFrame>(nameof(NeoVoiceFrame.OpusLen)));
        Assert.Equal(40, (int)Marshal.OffsetOf<NeoVoiceFrame>(nameof(NeoVoiceFrame.RecvMonoNs)));
        Assert.Equal(48, Marshal.SizeOf<NeoVoiceFrame>());
        Assert.Equal(32, Marshal.SizeOf<NeoCallbacks>());
    }

    [Fact]
    public void EventsDecodeOrFallBackToUnknown()
    {
        var status = new Status { Phase = Phase.Connected, Session = 7 };
        var e = Assert.IsType<LibNeoEvent.StatusEvent>(LibNeoEvent.Decode(LibNeo.EventStatus, Google.Protobuf.MessageExtensions.ToByteArray(status)));
        Assert.Equal(7u, e.Status.Session);
        var sm = new ServerMessage { Req = 3, Pong = new Pong() };
        var m = Assert.IsType<LibNeoEvent.ServerMessageEvent>(LibNeoEvent.Decode(LibNeo.EventServerMessage, Google.Protobuf.MessageExtensions.ToByteArray(sm)));
        Assert.Equal(3u, m.Parse().Req);
        var u = Assert.IsType<LibNeoEvent.UnknownEvent>(LibNeoEvent.Decode(99, [1, 2]));
        Assert.Equal(99, u.Kind);
        Assert.IsType<LibNeoEvent.UnknownEvent>(LibNeoEvent.Decode(LibNeo.EventLog, [0xff, 0xff, 0xff]));
        Assert.IsType<LibNeoEvent.LogEvent>(LibNeoEvent.Decode(LibNeo.EventLog, []));
    }

    [Fact]
    public void ErrorsDescribeTheirCode()
    {
        Assert.Equal("wrong state", new LibNeoException(LibNeo.EState).Message);
        Assert.Equal("libneo error -42", new LibNeoException(-42).Message);
        Assert.Equal(5, LibNeoException.Check(5));
        Assert.Equal(LibNeo.EWait, Assert.Throws<LibNeoException>(() => LibNeoException.Check(LibNeo.EWait)).Code);
    }

    [Fact]
    public void SoftwareSignerWritesP1363()
    {
        using var signer = EcdsaSigner.Generate();
        Assert.Equal(91, signer.Spki.Length);
        byte[] msg = [1, 2, 3, 4];
        var sig = new byte[64];
        Assert.True(signer.TrySign(msg, sig));
        Assert.True(signer.Key.VerifyData(msg, sig, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation));
        Assert.False(signer.TrySign(msg, new byte[63]));
        Assert.Throws<ArgumentException>(() => new EcdsaSigner(ECDsa.Create(ECCurve.NamedCurves.nistP384)));
    }
}
