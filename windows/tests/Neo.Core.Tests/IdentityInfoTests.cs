// A port of macos/Tests/NeoKitTests/IdentityInfoTests.swift: identity,
// encryption details, server and user info. Its "Admin token" suite tests
// LiveEngine.coreOptions and moves with the LiveEngine port (integration lane).

using Google.Protobuf;
using Neo.Core;

namespace Neo.Core.Tests;

public class InfoFormatTests
{
    [Fact]
    public void SpanAsTheWebSaysIt()
    {
        Assert.Equal("0 s", InfoFormat.Span(0));
        Assert.Equal("59 s", InfoFormat.Span(59_400));
        Assert.Equal("5 min", InfoFormat.Span(300_000));
        Assert.Equal("1 h", InfoFormat.Span(3_600_000));
        Assert.Equal("1 h 20 min", InfoFormat.Span(3_600_000 + 20 * 60_000));
        Assert.Equal("3 days", InfoFormat.Span(72 * 3_600_000.0));
        Assert.Equal("0 s", InfoFormat.Span(-5));
    }

    [Fact]
    public void DurationAndSizes()
    {
        Assert.Equal("9 s", InfoFormat.Duration(9));
        Assert.Equal("3 min 12 s", InfoFormat.Duration(192));
        Assert.Equal("1 h 5 min", InfoFormat.Duration(3900));
        Assert.Equal("128 KiB", InfoFormat.Kib(131_072));
        Assert.Equal("1 MiB", InfoFormat.Kib(1 << 20));
        Assert.Equal("1.5 MiB", InfoFormat.Kib(3 << 19));
    }

    [Fact]
    public void FingerprintsAndLoss()
    {
        Assert.Equal("0A:1B:FF", InfoFormat.Fingerprint("0a1bff"));
        Assert.Equal("xyz", InfoFormat.Fingerprint("xyz"));
        Assert.Equal("abc", InfoFormat.Fingerprint("abc")); // odd length: as is
        var g = InfoFormat.Grouped(string.Concat(Enumerable.Repeat("ab", 32)));
        Assert.Equal(2, g.Split('\n').Length);
        Assert.StartsWith("abab abab", g);
        Assert.Equal("–", InfoFormat.LossPercent(0, 0));
        Assert.Equal("0.3 %", InfoFormat.LossPercent(997, 3));
    }
}

public class ServerInfoTests
{
    [Fact]
    public void FromLibneosProto()
    {
        var p = new Libneo.V1.ServerInfo
        {
            Name = "neo",
            Version = "1.2.3",
            InfoProtocol = 1,
            SessionProtocol = 2,
            PasswordRequired = true,
            MaxUsers = 50,
            WebtransportUrl = "https://h:8443/neo/v1",
            HasRelay = true,
            CertNotAfterUnix = 1_900_000_000,
        };
        var hash = Enumerable.Repeat((byte)0xab, 32).ToArray();
        p.CertHashes.Add(ByteString.CopyFrom(hash));
        var i = ServerInfoSummary.From(p);
        Assert.Equal([Convert.ToBase64String(hash)], i.CertHashes);
        Assert.Equal(1_900_000_000_000, i.CertNotAfter);
        Assert.True(i.HasRelay && i.PasswordRequired && i.SessionProtocol == 2);
        p.CertNotAfterUnix = 0;
        Assert.Null(ServerInfoSummary.From(p).CertNotAfter);
    }

    [Fact]
    public void RowsAsTheWebDialog()
    {
        const double now = 1_800_000_000_000;
        var info = new ServerInfoSummary("neo", "1.2.3", MaxUsers: 0, WebtransportUrl: "https://h:8443/neo/v1",
            CertHashes: ["AAA=", "BBB="], CertNotAfter: now + 3 * 24 * 3_600_000.0);
        var c = new ServerConfig { MaxUsers = 20 };
        var rows = ServerInfoRows.Server(info, 4, c, now);
        string? V(string k) => rows.FirstOrDefault(r => r.Label == k)?.Value;
        Assert.Equal("4 / 20", V("Online"));
        Assert.Equal("none", V("Password"));
        Assert.StartsWith("self-signed, pinned by hash · expires in 3 days", V("Certificate"));
        Assert.True(V("Current hash") == "AAA=" && V("Next hash") == "BBB=");
        Assert.True(rows.First(r => r.Label == "Address").Copyable);
        var ca = ServerInfoRows.Server(new ServerInfoSummary("n", "v", MaxUsers: 9), 1, null, now);
        Assert.Equal("CA-signed", ca.First(r => r.Label == "Certificate").Value);
        Assert.Equal("1 / 9", ca.First(r => r.Label == "Online").Value);

        Assert.Equal("Server", ServerInfoRows.Title(null, null));
        Assert.Equal("neo", ServerInfoRows.Title(c, info));
        Assert.Equal("mumble-neo 1.2.3 · protocol 1", ServerInfoRows.Subtitle(info));
    }

    [Fact]
    public void Limits()
    {
        var c = FakeEngine.Config with { ChannelNestingLimit = 0, MaxListenersPerUser = 0, SuggestPushToTalk = true };
        var rows = ServerInfoRows.Limits(c);
        string? V(string k) => rows.FirstOrDefault(r => r.Label == k)?.Value;
        Assert.Equal("∞", V("Channel depth"));
        Assert.Equal("unlimited", V("Listeners"));
        Assert.Equal("push to talk", V("Suggests"));
        Assert.EndsWith("kbit/s per speaker", V("Bandwidth"));
    }

    [Fact]
    public void TheFakeEngineKnowsItOnlyWhileConnected()
    {
        var clock = new ManualScheduler();
        var engine = new FakeEngine(new FakeEngineOptions { Script = false }, clock);
        Assert.Null(engine.ServerInfo);
        engine.Connect(new ConnectOptions("a:1", "Zed"));
        clock.Advance(1000);
        Assert.Equal("Fake Server", engine.ServerInfo?.Name);
    }
}

public class EncryptionInfoTests
{
    private static AppState Synced(Func<AppState, AppState>? edit = null)
    {
        var s = H.Synced();
        return edit is null ? s : edit(s);
    }

    [Fact]
    public void ClassicRowsAudienceFirst()
    {
        // Frank (classic) is in Gaming; Zed is in Lobby: not in the audience.
        var s = Synced();
        var rows = EncryptionInfo.Rows(s);
        Assert.Equal(["Frank"], rows.Select(r => r.User.Name));
        Assert.True(rows[0].Via is null && rows[0].Tag == "not in your audience");
        Assert.Equal("In Root / Gaming", rows[0].WhereText);
        Assert.Equal("Voice in this channel is end-to-end encrypted.", EncryptionInfo.Description(s));

        // Zed moves to Music, linked to Gaming: Frank can hear.
        s = Synced(x => x.WithUser(1, u => u with { Channel = 4 }));
        rows = EncryptionInfo.Rows(s);
        Assert.True(rows[0].Via == ClassicVia.Linked && rows[0].Tag == "can hear you");
        Assert.Equal("In Root / Gaming, linked to this channel", rows[0].WhereText);
        Assert.Equal("Voice in this channel is not end-to-end encrypted.", EncryptionInfo.Description(s));

        // A second classic user listening to Lobby comes first while Zed is in Lobby.
        s = Synced(x => x.WithUser(3, u => u with { Bridged = true, Channel = 5, Listening = [1] }));
        rows = EncryptionInfo.Rows(s);
        Assert.Equal(["Bob", "Frank"], rows.Select(r => r.User.Name));
        Assert.Equal("Listening to Root / Lobby", rows[0].WhereText);
    }

    [Fact]
    public void NoClassicUsers()
    {
        var s = Synced(x => x.WithUser(6, u => u with { Bridged = false }));
        Assert.Empty(EncryptionInfo.Rows(s));
    }
}

public class UserInfoTests
{
    private static UserStats Stats(uint recv, uint lost, uint srecv, uint slost, float rtt = 20, uint bw = 40_000) => new(
        2, "ab", "c", "1", "x", 60, 0, bw, true,
        FromClient: new PingStats(recv, lost, 0, 0, rtt, 1),
        FromServer: new UserStatsFromServer(srecv, slost, 15_000));

    [Fact]
    public void HistoryComputesLossPerInterval()
    {
        var h = new UserStatsHistory(3);
        h.Add(Stats(100, 0, 100, 0), 0);
        Assert.Null(h.Samples[0].LossToClient); // no interval yet
        Assert.True(h.Samples[0].PingMs == 20 && h.Samples[0].ServerPingMs == 15 && h.Samples[0].Kbps == 40);
        h.Add(Stats(190, 10, 200, 0), 2);
        Assert.Equal(10, h.Samples[1].LossToClient);
        Assert.Equal(0, h.Samples[1].LossToServer);
        // A reconnect resets the counters: no loss figure for that interval.
        h.Add(Stats(5, 0, 5, 0), 4);
        Assert.Null(h.Samples[2].LossToClient);
        h.Add(Stats(10, 0, 10, 0), 6);
        Assert.True(h.Samples.Count == 3 && h.Samples[0].T == 2);
    }

    [Fact]
    public void RowsAndFlags()
    {
        var s = Stats(997, 3, 10, 0);
        var packets = UserInfoModel.PacketRows(s);
        Assert.Equal("3 (0.3 %)", packets.First(p => p.Measure == "Lost").ToClient);
        Assert.Equal("20.0 ms ± 1.0", packets.First(p => p.Measure == "Ping").ToClient);
        Assert.Equal("15.0 ms", packets.First(p => p.Measure == "Ping").ToServer);
        Assert.Equal("–", packets.First(p => p.Measure == "Late").ToServer);
        var u = new User(2, "A", 1, UserId: 7);
        var id = UserInfoModel.IdentityRows(s, u);
        Assert.Equal("yes (#7)", id.First(r => r.Label == "Registered").Value);
        Assert.DoesNotContain(id, r => r.Label == "Address");
        Assert.Equal("40.0 kbit/s", UserInfoModel.ConnectionRows(s).First(r => r.Label == "Bandwidth").Value);
        u = u with { Mute = true, PrioritySpeaker = true };
        Assert.Equal(["server muted", "priority speaker"], UserInfoModel.Flags(u));
    }

    [Fact]
    public async Task PollsTheEngine()
    {
        var (model, _, _) = ModelRig.Connected();
        var m = new UserInfoModel(model, 2);
        Assert.Equal("Alice", m.Name);
        await m.RefreshAsync();
        await m.RefreshAsync();
        Assert.Equal("mumble-neo-web", m.Stats?.ClientName);
        Assert.Equal(2, m.History.Samples.Count);
        Assert.Null(m.Error);
        var gone = new UserInfoModel(model, 99);
        Assert.Equal("session 99", gone.Name);
        await gone.RefreshAsync();
        Assert.Null(gone.Stats);
    }
}

public class IdentityModelTests
{
    [Fact]
    public async Task RegisterThenLinkCodeAndKeys()
    {
        var (model, _, _) = ModelRig.Connected();
        var m = new IdentityModel(model);
        Assert.False(m.Registered);
        Assert.Equal("not registered", m.AccountLine);
        await m.LoadKeysAsync();
        Assert.Null(m.Keys); // nothing to list while unregistered

        await m.RegisterAsync();
        Assert.True(m.Registered);
        Assert.StartsWith("registered as Zed (#", m.AccountLine);
        Assert.StartsWith("You are registered", model.Toasts[^1].Message);

        await m.LoadKeysAsync();
        Assert.Equal([FakeEngine.Fingerprint], m.Keys);
        Assert.False(m.CanRemove); // the last key

        await m.CreateCodeAsync();
        var code = Assert.IsType<KeyLinkCode>(m.Code);
        Assert.Equal("FAKE-1234-5678", code.Code);
        Assert.Equal(5000, m.CodeLeft(code.ExpiresAt - 5000));
        Assert.Equal(0, m.CodeLeft(code.ExpiresAt + 1));
    }

    [Fact]
    public async Task RemoveAsksFirst()
    {
        var (model, _, _) = ModelRig.Connected();
        var m = new IdentityModel(model);
        await m.RegisterAsync();
        await m.LoadKeysAsync();
        var fp = FakeEngine.Fingerprint;
        // The fake answers IdentityAsync synchronously, so the identity is known already.
        Assert.NotNull(model.Identity);
        Assert.Equal("Remove", m.RemoveLabel(fp));
        await m.PressRemoveAsync(fp);
        Assert.Equal(fp, m.ConfirmKey);
        Assert.Equal("Sign this PC out?", m.RemoveLabel(fp));
        await m.PressRemoveAsync(fp); // the fake refuses the last key
        Assert.Null(m.ConfirmKey);
        Assert.Equal([fp], m.Keys);
        Assert.Equal(ToastKind.Error, model.Toasts[^1].Kind);
    }

    [Fact]
    public void SelfRegisterPermission()
    {
        var (model, _, _) = ModelRig.Connected();
        var m = new IdentityModel(model);
        Assert.True(m.CanSelfRegister); // the sync carries root's permissions
    }
}
