using System.Security.Cryptography;
using Google.Protobuf;
using Libneo.V1;
using Neo.V1;
using BlobPut = Libneo.V1.BlobPut;

namespace Neo.Native.Tests;

/// <summary>
/// The binding against a real mumble-neo server (the binary, started by
/// <see cref="ServerFixture"/>): TOFU, the sync, chat, voice loopback, blobs,
/// disconnect, through the C ABI of core/neo-ffi/include/libneo.h.
/// </summary>
[Collection(ServerCollection.Name)]
[Trait("Category", "Server")]
public sealed class ServerTests(ServerFixture server) : IDisposable
{
    private static int _names;
    private readonly List<IDisposable> _owned = [];

    public void Dispose()
    {
        foreach (var d in _owned)
        {
            d.Dispose();
        }
    }

    private static string Name(string prefix) => $"{prefix}{Interlocked.Increment(ref _names)}";

    private (LibNeoClient Client, EventTap Tap, CountingSigner Signer) NewClient(bool refuseToSign = false)
    {
        var key = EcdsaSigner.Generate();
        var signer = new CountingSigner(key, refuseToSign);
        var client = new LibNeoClient(new ClientConfig
        {
            ClientName = "Neo.Native.Tests",
            ClientVersion = "test",
            Os = Environment.OSVersion.ToString(),
            IdentitySpki = ByteString.CopyFrom(key.Spki),
        }, signer);
        // Closed before its key (the signer must outlive every callback).
        _owned.Add(client);
        _owned.Add(key);
        return (client, new EventTap(client), signer);
    }

    private ConnectOptions Options(string user, byte[]? pin) => new()
    {
        Address = server.Address,
        Username = user,
        E2Ee = true,
        AutoReconnect = true,
        PinnedCertSha256 = { pin is null ? [] : [ByteString.CopyFrom(pin)] },
    };

    /// <summary>The certificate pin, learnt once through the TOFU failure.</summary>
    private async Task<byte[]> Pin()
    {
        var (c, tap, _) = NewClient();
        c.Connect(Options(Name("tofu"), null));
        var failed = await tap.WaitForPhase(Phase.Failed);
        return failed.UntrustedCert.Sha256.ToByteArray();
    }

    private async Task<(LibNeoClient Client, EventTap Tap, Status Connected)> Connected(string user)
    {
        var pin = await Pin();
        var (c, tap, _) = NewClient();
        c.Connect(Options(user, pin));
        var st = await tap.WaitForPhase(Phase.Connected);
        return (c, tap, st);
    }

    [ServerFact]
    public async Task TofuThenConnectReceivesTheSync()
    {
        var (c, tap, signer) = NewClient();
        await tap.WaitForPhase(Phase.Idle);

        // No pin: the self-signed certificate is the TOFU question.
        var user = Name("alice");
        c.Connect(Options(user, null));
        var failed = await tap.WaitForPhase(Phase.Failed);
        Assert.True(failed.Fatal);
        Assert.Equal("untrusted-cert", failed.ErrorCode);
        Assert.Equal(32, failed.UntrustedCert.Sha256.Length);
        Assert.False(failed.UntrustedCert.PinMismatch);
        Assert.NotEmpty(failed.UntrustedCert.Der);
        Assert.Equal(failed.UntrustedCert.Sha256.ToByteArray(), SHA256.HashData(failed.UntrustedCert.Der.Span));

        // Trusted: the phases in order, the snapshot as server messages, then CONNECTED.
        c.Connect(Options(user, failed.UntrustedCert.Sha256.ToByteArray()));
        await tap.WaitForPhase(Phase.Connecting);
        var hs = await tap.WaitForPhase(Phase.Handshaking);
        Assert.NotEqual(SessionTransport.Unspecified, hs.Transport);
        await tap.WaitForMessage(m => m.MsgCase == ServerMessage.MsgOneofCase.ServerHello);
        await tap.WaitForPhase(Phase.Syncing);
        await tap.WaitForMessage(m => m.MsgCase == ServerMessage.MsgOneofCase.ServerSync);
        var st = await tap.WaitForPhase(Phase.Connected);
        Assert.True(st.Session > 0);
        Assert.NotNull(st.Server.Config);
        Assert.True(signer.Calls >= 2, $"sign called {signer.Calls} times");

        // Our own UserState came in the snapshot.
        var all = tap.Snapshot().OfType<LibNeoEvent.ServerMessageEvent>().Select(m => m.Parse()).ToList();
        Assert.Contains(all, m => m.UserState is { } u && u.Session == st.Session && u.Name == user);

        // Stats arrive once a second while connected.
        var stats = await tap.WaitFor<LibNeoEvent.StatsEvent>(_ => true, 5_000);
        Assert.Equal(st.Transport, stats.Stats.Transport);
    }

    [ServerFact]
    public async Task ChatRoundTrip()
    {
        var (alice, aliceTap, a) = await Connected(Name("alice"));
        var (_, bobTap, b) = await Connected(Name("bob"));

        var req = alice.Send(new ClientMessage
        {
            Text = new TextMessageSend { Sessions = { b.Session }, Message = "hello from C#" },
        });
        Assert.True(req > 0);
        var result = await aliceTap.WaitForMessage(m => m.Req == (uint)req && m.Result is not null);
        Assert.Equal(Code.Ok, result.Result.Code);
        var text = await bobTap.WaitForMessage(m => m.Text is { } t && t.Actor == a.Session);
        Assert.Equal("hello from C#", text.Text.Message);
        Assert.Contains(b.Session, text.Text.Sessions);
    }

    [ServerFact]
    public async Task VoiceLoopbackOnTarget31()
    {
        var (c, _, st) = await Connected(Name("loop"));
        var sink = new VoiceCollector();
        c.SetVoiceReceiver(sink);
        byte[] opus = [0x78, .. "loopback from C#"u8];

        ushort seq = 0;
        var deadline = DateTime.UtcNow.AddSeconds(15);
        var codes = new Dictionary<int, int>();
        ReceivedVoice? back = null;
        while (back is null)
        {
            Assert.True(DateTime.UtcNow < deadline, $"no loopback frame; send codes {string.Join(", ", codes)}");
            var rc = c.SendVoice(LibNeo.TargetLoopback, seq, 0, null, opus);
            codes[rc] = codes.GetValueOrDefault(rc) + 1;
            Assert.True(rc is LibNeo.Ok or LibNeo.EWait or LibNeo.ENotSynced, $"neo_send_voice: {rc}");
            seq += 2;
            await Task.Delay(20);
            back = sink.Frames.FirstOrDefault(f => f.Opus.AsSpan().SequenceEqual(opus));
        }
        Assert.Equal(st.Session, back.Sender);
        Assert.Equal((byte)VoiceContext.Loopback, back.Context);
        Assert.Equal(0, back.Flags);
        Assert.Null(back.Pos);
        Assert.True(back.RecvMonoNs > 0);
        Assert.Equal(0, back.Seq % 2);

        // The end of the spurt: two terminators with empty Opus.
        for (var i = 0; i < 2; i++)
        {
            c.SendVoice(LibNeo.TargetLoopback, seq, LibNeo.VoiceTerminator, null, []);
            seq += 2;
        }
        deadline = DateTime.UtcNow.AddSeconds(5);
        while (!sink.Frames.Any(f => (f.Flags & LibNeo.VoiceTerminator) != 0 && f.Opus.Length == 0))
        {
            Assert.True(DateTime.UtcNow < deadline, "no terminator came back");
            await Task.Delay(20);
        }

        // Unset: frames are dropped, not delivered.
        c.SetVoiceReceiver(null);
        var n = sink.Frames.Count;
        for (var i = 0; i < 10; i++)
        {
            c.SendVoice(LibNeo.TargetLoopback, seq, 0, null, opus);
            seq += 2;
            await Task.Delay(20);
        }
        await Task.Delay(200);
        Assert.Equal(n, sink.Frames.Count);
    }

    [ServerFact]
    public async Task BlobPutThenGet()
    {
        var (c, tap, _) = await Connected(Name("blob"));
        // A real 1×1 PNG (the server sniffs the content against the MIME type).
        var data = Convert.FromBase64String("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=");
        var put = c.BlobPut(new BlobPut { Purpose = BlobPurpose.Attachment, Mime = "image/png" }, data);
        Assert.True(put > 0);
        var done = await tap.WaitFor<LibNeoEvent.BlobEvent>(e => e.Blob.Id == put && e.Blob.EventCase is Libneo.V1.BlobEvent.EventOneofCase.Done or Libneo.V1.BlobEvent.EventOneofCase.Error);
        Assert.True(done.Blob.EventCase == Libneo.V1.BlobEvent.EventOneofCase.Done, $"put: {done.Blob}");
        Assert.Equal(SHA256.HashData(data), done.Blob.Hash.ToByteArray());

        var get = c.BlobGet(SHA256.HashData(data));
        var got = await tap.WaitFor<LibNeoEvent.BlobEvent>(e => e.Blob.Id == get && e.Blob.EventCase is Libneo.V1.BlobEvent.EventOneofCase.Done or Libneo.V1.BlobEvent.EventOneofCase.Error);
        Assert.Equal(Libneo.V1.BlobEvent.EventOneofCase.Done, got.Blob.EventCase);
        Assert.Equal("image/png", got.Blob.Mime);
        Assert.Equal(data, got.Blob.Done.Data.ToByteArray());

        var missing = c.BlobGet(SHA256.HashData("nothing"u8));
        var err = await tap.WaitFor<LibNeoEvent.BlobEvent>(e => e.Blob.Id == missing && e.Blob.Error is not null);
        Assert.Equal(Code.NotFound, err.Blob.Error.Code);
    }

    [ServerFact]
    public async Task DisconnectGoesIdleAndRefusesSends()
    {
        var (c, tap, _) = await Connected(Name("bye"));
        c.Disconnect();
        await tap.WaitForPhase(Phase.Idle);
        var ex = Assert.Throws<LibNeoException>(() => c.Send(new ClientMessage { Ping = new Ping() }));
        Assert.Equal(LibNeo.EState, ex.Code);
        Assert.Equal(LibNeo.ENotSynced, c.SendVoice(LibNeo.TargetLoopback, 0, 0, null, [0x78]));
        c.Close();
        await tap.Completion.WaitAsync(TimeSpan.FromSeconds(10));
    }

    [ServerFact]
    public async Task RefusingSignerFailsTheAttempt()
    {
        var pin = await Pin();
        var (c, tap, signer) = NewClient(refuseToSign: true);
        c.Connect(Options(Name("nosig"), pin));
        var failed = await tap.WaitForPhase(Phase.Failed);
        Assert.Equal("sign-failed", failed.ErrorCode);
        Assert.True(failed.Fatal);
        Assert.True(signer.Calls >= 1);
    }

    // Freed while connected, with events and voice in flight: returns, and
    // nothing arrives afterwards.
    [ServerFact]
    public async Task CloseWhileConnectedEndsTheStream()
    {
        var (c, tap, _) = await Connected(Name("free"));
        var sink = new VoiceCollector();
        c.SetVoiceReceiver(sink);
        for (ushort s = 0; s < 20; s += 2)
        {
            c.SendVoice(LibNeo.TargetLoopback, s, 0, null, [0x78, 1, 2]);
        }
        c.Close();
        await tap.Completion.WaitAsync(TimeSpan.FromSeconds(10));
        var n = sink.Frames.Count;
        await Task.Delay(200);
        Assert.Equal(n, sink.Frames.Count);
        Assert.Equal(LibNeo.EClosed, Assert.Throws<LibNeoException>(() => c.Connect(Options("x", null))).Code);
    }
}
