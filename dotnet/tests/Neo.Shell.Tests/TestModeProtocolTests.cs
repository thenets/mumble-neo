// Test mode's launch variables, line format and helpers (Logic/TestModeProtocol.cs).

using Neo.Core;

namespace Neo.Shell.Tests;

public class TestModeProtocolTests
{
    private static Func<string, string?> Env(params (string, string)[] kv)
    {
        var d = kv.ToDictionary(p => p.Item1, p => p.Item2);
        return k => d.GetValueOrDefault(k);
    }

    [Fact]
    public void NoJoinIsNoTestMode() => Assert.Null(TestModeOptions.Parse(Env(), 7));

    [Fact]
    public void JoinWithChannelAndDefaults()
    {
        var o = TestModeOptions.Parse(Env(("NEO_TEST_JOIN", "192.168.64.1:8443/Side%20room")), 42)!;
        Assert.Equal("192.168.64.1:8443", o.Address);
        Assert.Equal("Side room", o.Channel);
        Assert.Equal("win-42", o.Name);
        Assert.Null(o.Transport);
        Assert.False(o.AcceptCertificate);
        Assert.Same(TestControl.Stdin, o.Control);
    }

    [Fact]
    public void EveryVariable()
    {
        var o = TestModeOptions.Parse(Env(
            ("NEO_TEST_JOIN", "h:1/"), ("NEO_TEST_NAME", "winrelay"), ("NEO_TEST_TRANSPORT", "relay"),
            ("NEO_TEST_TOFU", "accept"), ("NEO_TEST_CONTROL", "tcp:0.0.0.0:47120")), 1)!;
        Assert.Equal("h:1", o.Address);
        Assert.Null(o.Channel);
        Assert.Equal("winrelay", o.Name);
        Assert.Equal(TransportPath.Relay, o.Transport);
        Assert.True(o.AcceptCertificate);
        Assert.Equal(new TestControl("0.0.0.0", 47120), o.Control);
        Assert.True(o.Control.IsTcp);
    }

    [Fact]
    public void AnHttpsAddressKeepsItsPath()
    {
        var o = TestModeOptions.Parse(Env(("NEO_TEST_JOIN", "https://example.org/neo")), 1)!;
        Assert.Equal("https://example.org/neo", o.Address);
        Assert.Null(o.Channel);
    }

    [Theory]
    [InlineData("tcp:[::]:5000", "::", 5000)]
    [InlineData("tcp:127.0.0.1:0", "127.0.0.1", 0)]
    public void ControlEndpoints(string raw, string host, int port) => Assert.Equal(new TestControl(host, port), TestControl.Parse(raw));

    [Theory]
    [InlineData("tcp:nohost")]
    [InlineData("udp:1.2.3.4:5")]
    [InlineData("tcp:1.2.3.4:99999")]
    public void BadControlEndpoints(string raw) => Assert.Throws<FormatException>(() => TestControl.Parse(raw));

    [Fact]
    public void LinesUnderscoreSpaces()
    {
        Assert.Equal("neotest quit", NeoTest.Line("quit"));
        Assert.Equal("neotest error what=no_channel_named_x_y", NeoTest.Line("error", ("what", "no channel named x\ny")));
        Assert.Equal("neotest channel id=3 name=Side", NeoTest.Line("channel", ("id", "3"), ("name", "Side")));
    }

    [Fact]
    public void CommandSplit()
    {
        Assert.Null(NeoTest.Split("   "));
        Assert.Equal(("quit", ""), NeoTest.Split(" quit "));
        Assert.Equal(("say", "hello  there"), NeoTest.Split("say hello  there"));
    }

    [Fact]
    public void ChannelsByName()
    {
        var s = W.World();
        Assert.Equal(Channel.RootId, NeoTest.ChannelNamed(s, "root")!.Id);
        var other = s.Channels.Values.First(c => c.Parent is not null);
        Assert.Equal(other.Id, NeoTest.ChannelNamed(s, other.Name.ToUpperInvariant())!.Id);
        Assert.Null(NeoTest.ChannelNamed(s, "no such channel"));
        Assert.Equal("Root", NeoTest.ChannelLabel(s, Channel.RootId));
        Assert.Equal(other.Name, NeoTest.ChannelLabel(s, other.Id));
    }

    [Fact]
    public void WavTailOfAGrowingFile()
    {
        using var ms = new MemoryStream();
        var head = new byte[44];
        BitConverter.GetBytes(48_000).CopyTo(head, 24);
        ms.Write(head);
        Assert.Null(NeoTest.WavTail(ms, 1));
        for (var i = 0; i < 100; i++) ms.Write(BitConverter.GetBytes((float)i));
        var (rate, tail) = NeoTest.WavTail(ms, 10.0 / 48_000)!.Value;
        Assert.Equal(48_000, rate);
        Assert.Equal(40, tail.Length);
        Assert.Equal(90f, BitConverter.ToSingle(tail, 0));
        Assert.Equal(99f, BitConverter.ToSingle(tail, 36));
        Assert.Equal(400, NeoTest.WavTail(ms, 60)!.Value.Samples.Length);
    }

    [Fact]
    public void RecordTailAsS16IsHalfTheBytesAndClamped()
    {
        float[] v = [0f, 0.5f, -0.5f, 1f, -1f, 2f, -2f];
        var f32 = new byte[v.Length * 4];
        for (var i = 0; i < v.Length; i++) BitConverter.GetBytes(v[i]).CopyTo(f32, i * 4);
        var s16 = NeoTest.ToS16(f32);
        Assert.Equal(v.Length * 2, s16.Length);
        short At(int i) => BitConverter.ToInt16(s16, i * 2);
        Assert.Equal(0, At(0));
        Assert.Equal(16384, At(1));
        Assert.Equal(-16384, At(2));
        Assert.Equal(32767, At(3));
        Assert.Equal(-32767, At(4));
        Assert.Equal(32767, At(5));
        Assert.Equal(-32768, At(6));
    }
}
