// The pure parts of test mode (TestMode.cs): the launch variables, the
// "neotest <word> k=v" line format, the control endpoint and the command
// split. A port of TestModeOptions in macos/Sources/NeoTestMode/TestMode.swift,
// compiled into dotnet/tests/Neo.Shell.Tests so it is checked on the host.

using System.Text;
using Neo.Core;

namespace Neo.Shell;

/// <summary>What NEO_TEST_* asks of this launch (null options: not in test mode).</summary>
public sealed record TestModeOptions(
    string Address,
    string? Channel,
    string Name,
    TransportPath? Transport,
    bool AcceptCertificate,
    TestControl Control)
{
    /// <summary>
    /// The options from the environment, or null without NEO_TEST_JOIN.
    /// NEO_TEST_JOIN=host:port[/channel] (the channel percent-encoded),
    /// NEO_TEST_NAME (default win-&lt;pid&gt;), NEO_TEST_TRANSPORT=quic|relay,
    /// NEO_TEST_TOFU=accept, NEO_TEST_CONTROL=stdin|tcp:&lt;host&gt;:&lt;port&gt;.
    /// </summary>
    public static TestModeOptions? Parse(Func<string, string?> env, int pid)
    {
        string? Value(string k) => env(k) is { Length: > 0 } v ? v : null;
        if (Value("NEO_TEST_JOIN") is not { } join) return null;
        var address = join;
        string? channel = null;
        var slash = join.IndexOf('/');
        if (slash >= 0 && !join.StartsWith("https://", StringComparison.Ordinal))
        {
            address = join[..slash];
            channel = Uri.UnescapeDataString(join[(slash + 1)..]);
            if (channel.Length == 0) channel = null;
        }
        TransportPath? transport = Value("NEO_TEST_TRANSPORT") switch
        {
            "quic" => TransportPath.Quic,
            "relay" => TransportPath.Relay,
            _ => null,
        };
        return new TestModeOptions(
            address, channel, Value("NEO_TEST_NAME") ?? $"win-{pid}", transport,
            Value("NEO_TEST_TOFU") == "accept", TestControl.Parse(Value("NEO_TEST_CONTROL")));
    }
}

/// <summary>Where test mode's commands come from and its lines go (besides stdout).</summary>
public sealed record TestControl(string? Host, int Port)
{
    /// <summary>Commands on stdin (the Mac's way; stdin closing quits).</summary>
    public static readonly TestControl Stdin = new(null, 0);

    public bool IsTcp => Host is not null;

    /// <summary>"stdin" (or nothing), or "tcp:host:port" (port 0: any free one, reported on stdout).</summary>
    public static TestControl Parse(string? raw)
    {
        if (raw is null || raw == "stdin") return Stdin;
        if (raw.StartsWith("tcp:", StringComparison.Ordinal))
        {
            var rest = raw[4..];
            var colon = rest.LastIndexOf(':');
            if (colon > 0 && int.TryParse(rest[(colon + 1)..], out var port) && port is >= 0 and <= 65535)
            {
                var host = rest[..colon].Trim('[', ']');
                return new TestControl(host, port);
            }
        }
        throw new FormatException($"NEO_TEST_CONTROL must be stdin or tcp:<host>:<port>, not {raw}");
    }
}

/// <summary>The line format the suites parse (web/integration/native-e2e.mjs).</summary>
public static class NeoTest
{
    /// <summary>"neotest word k=v ...": spaces in values become underscores, newlines too.</summary>
    public static string Line(string word, params (string Key, string Value)[] fields)
    {
        var b = new StringBuilder("neotest ").Append(word);
        foreach (var (k, v) in fields)
        {
            b.Append(' ').Append(k).Append('=').Append(Clean(v));
        }
        return b.ToString();
    }

    /// <summary>A value as a line carries it (spaces and newlines as underscores).</summary>
    public static string Value(string v) => Clean(v);

    private static string Clean(string v) => v.Replace(' ', '_').Replace('\n', '_').Replace('\r', '_');

    /// <summary>A command line: the word and the rest ("" when none), whitespace-trimmed.</summary>
    public static (string Word, string Arg)? Split(string line)
    {
        var text = line.Trim();
        if (text.Length == 0) return null;
        var space = text.IndexOf(' ');
        return space < 0 ? (text, "") : (text[..space], text[(space + 1)..].Trim());
    }

    /// <summary>The channel a command names: by name (any case), "Root" for the root.</summary>
    public static Channel? ChannelNamed(AppState state, string name)
    {
        var want = name.ToLowerInvariant();
        return state.Channels.Values.FirstOrDefault(c => c.Name.ToLowerInvariant() == want || (want == "root" && c.Id == Channel.RootId));
    }

    /// <summary>The channel's name as the suite says it ("Root" for the root).</summary>
    public static string ChannelLabel(AppState state, uint id) =>
        state.Channels.Get(id) is { } c ? (c.Parent is null ? "Root" : c.Name) : id.ToString();

    public static string Raw(VoiceContext c) => c.ToString().ToLowerInvariant();

    /// <summary>
    /// The last `seconds` of a float32 mono WAV that is still being written
    /// (its header may say 0 bytes): (rate, samples), or null when there is no audio yet.
    /// </summary>
    public static (int Rate, byte[] Samples)? WavTail(Stream wav, double seconds)
    {
        if (wav.Length <= 44) return null;
        var head = new byte[44];
        wav.Seek(0, SeekOrigin.Begin);
        wav.ReadExactly(head);
        var rate = BitConverter.ToInt32(head, 24);
        if (rate <= 0) return null;
        var frames = (wav.Length - 44) / 4;
        var take = Math.Min(frames, (long)(rate * seconds));
        var bytes = new byte[take * 4];
        wav.Seek(44 + (frames - take) * 4, SeekOrigin.Begin);
        wav.ReadExactly(bytes);
        return (rate, bytes);
    }

    /// <summary>float32le samples as int16le (clamped): half the bytes of a record-tail answer ("record-tail &lt;s&gt; s16").</summary>
    public static byte[] ToS16(byte[] float32)
    {
        var n = float32.Length / 4;
        var o = new byte[n * 2];
        for (var i = 0; i < n; i++)
        {
            var v = BitConverter.ToSingle(float32, i * 4);
            var s = (short)Math.Clamp(MathF.Round(v * 32767f), -32768, 32767);
            BitConverter.TryWriteBytes(o.AsSpan(i * 2), s);
        }
        return o;
    }
}
