// Port of macos/Tests/NeoAudioTests/ReorderTests.swift (itself web/src/audio/reorder.test.ts).
namespace Neo.Audio.Tests;

internal sealed class ReorderHarness : IReorderSink
{
    private static readonly byte[] P = [1, 2, 3];
    public const double Hold = ReorderTuning.HoldMs;

    public readonly List<string> Trace = [];
    public readonly Reorder R;

    public ReorderHarness() => R = new Reorder(this);

    public void Push(int seq, double at = 0, bool terminator = false, byte[]? payload = null) =>
        R.Push((ushort)(seq & 0xffff), payload ?? P, terminator, at);

    public void Spurt(ushort seq) => Trace.Add($"s{seq}");
    public void Frame(ushort seq, ReadOnlySpan<byte> payload) => Trace.Add($"f{seq}");
    public void Lost(ushort seq) => Trace.Add($"l{seq}");
    public void End() => Trace.Add("end");
}

public class SeqDiffTests
{
    [Fact]
    public void IsRfc1982SerialArithmeticOnU16()
    {
        Assert.Equal(2, Seq.Diff(0, 2));
        Assert.Equal(-2, Seq.Diff(2, 0));
        Assert.Equal(2, Seq.Diff(65534, 0));
        Assert.Equal(-2, Seq.Diff(0, 65534));
    }
}

public class ReorderTests
{
    private static readonly byte[] Empty = [];
    private const double Hold = ReorderHarness.Hold;

    [Fact]
    public void PassesInOrderPacketsStraightThrough()
    {
        var h = new ReorderHarness();
        for (var s = 100; s < 110; s += 2) h.Push(s);
        Assert.Equal(["s100", "f100", "f102", "f104", "f106", "f108"], h.Trace);
    }

    [Fact]
    public void DropsDuplicatesAndLatePackets()
    {
        var h = new ReorderHarness();
        h.Push(0); h.Push(2); h.Push(2); h.Push(4); h.Push(0);
        Assert.Equal(["s0", "f0", "f2", "f4"], h.Trace);
        Assert.Equal(2, h.R.Stats.Dup);
        h.Push(8, 0);
        h.R.Poll(Hold);
        h.Push(6, Hold + 1);
        Assert.Equal(["s0", "f0", "f2", "f4", "l6", "f8"], h.Trace);
        Assert.Equal(1, h.R.Stats.Late);
    }

    [Fact]
    public void FixesASwapWithoutLoss()
    {
        var h = new ReorderHarness();
        h.Push(0, 0); h.Push(4, 1); h.Push(2, 2); h.Push(6, 3);
        Assert.Equal(["s0", "f0", "f2", "f4", "f6"], h.Trace);
        Assert.Equal(0, h.R.Stats.Lost);
        Assert.Null(h.R.Deadline());
    }

    [Fact]
    public void DeclaresAGapLostAfterHoldMs()
    {
        var h = new ReorderHarness();
        h.Push(0, 0); h.Push(4, 10);
        Assert.Equal(["s0", "f0"], h.Trace);
        Assert.Equal(10 + Hold, h.R.Deadline());
        h.R.Poll(10 + Hold - 1);
        Assert.Equal(["s0", "f0"], h.Trace);
        h.R.Poll(10 + Hold);
        Assert.Equal(["s0", "f0", "l2", "f4"], h.Trace);
    }

    [Fact]
    public void DeclaresAGapLostOnceTwoLaterPacketsAreHeld()
    {
        var h = new ReorderHarness();
        h.Push(0, 0); h.Push(4, 1); h.Push(6, 2);
        Assert.Equal(["s0", "f0", "l2", "f4", "f6"], h.Trace);
    }

    [Fact]
    public void MarksEveryFrameOfABurstLoss()
    {
        var h = new ReorderHarness();
        h.Push(0); h.Push(2); h.Push(12); h.Push(14);
        Assert.Equal(["s0", "f0", "f2", "l4", "l6", "l8", "l10", "f12", "f14"], h.Trace);
        Assert.Equal(4, h.R.Stats.Lost);
    }

    [Fact]
    public void WrapsAt16Bits()
    {
        var h = new ReorderHarness();
        h.Push(65532); h.Push(65534); h.Push(2); h.Push(0); h.Push(4);
        Assert.Equal(["s65532", "f65532", "f65534", "f0", "f2", "f4"], h.Trace);
        Assert.Equal(0, h.R.Stats.Lost);
        Assert.Equal(0, h.R.Stats.Late);
    }

    [Fact]
    public void StartsANewSpurtOnAJumpOfMoreThanTenFrames()
    {
        var h = new ReorderHarness();
        h.Push(0); h.Push(2); h.Push(500); h.Push(502); h.Push(40000);
        Assert.Equal(["s0", "f0", "f2", "s500", "f500", "f502", "s40000", "f40000"], h.Trace);
        Assert.Equal(3, h.R.Stats.Spurts);
        Assert.Equal(0, h.R.Stats.Lost);
    }

    [Fact]
    public void EndsOnATerminatorAndResetsForTheNextSpurt()
    {
        var h = new ReorderHarness();
        h.Push(10); h.Push(12);
        h.Push(14, 0, true, Empty);
        h.Push(14, 20, true, Empty); // the repeated terminator
        h.Push(12, 21); // straggler
        h.Push(9000, 30);
        h.Push(9002, 31);
        Assert.Equal(["s10", "f10", "f12", "end", "s9000", "f9000", "f9002"], h.Trace);
        Assert.Equal(2, h.R.Stats.Dup);
    }

    [Fact]
    public void ATerminatorWithAudioEmitsItsFrameFirst()
    {
        var h = new ReorderHarness();
        h.Push(0); h.Push(2, 0, true);
        Assert.Equal(["s0", "f0", "f2", "end"], h.Trace);
    }

    [Fact]
    public void ATerminatorHeldBehindAGapStillEndsTheSpurt()
    {
        var h = new ReorderHarness();
        h.Push(0, 0);
        h.Push(4, 1, true, Empty);
        h.R.Poll(1 + Hold);
        Assert.Equal(["s0", "f0", "l2", "end"], h.Trace);
    }

    [Fact]
    public void ResetForgetsTheSpurt()
    {
        var h = new ReorderHarness();
        h.Push(0);
        h.R.Reset();
        h.Push(2);
        Assert.Equal(["s0", "f0", "s2", "f2"], h.Trace);
    }

    // Beyond the Swift suite: held payloads are copies in preallocated slots,
    // so a held packet's bytes must come out intact after the caller's buffer changed.
    [Fact]
    public void HeldPayloadsAreCopies()
    {
        var got = new List<(ushort, byte[])>();
        var sink = new CollectingSink(got);
        var r = new Reorder(sink);
        var buf = new byte[] { 7, 7 };
        r.Push(0, buf, false, 0);
        buf = [9, 9, 9];
        var held = new byte[] { 4, 4, 4, 4 };
        r.Push(4, held, false, 1);
        held[0] = 0; // the caller reuses its buffer
        r.Push(2, buf, false, 2);
        Assert.Equal([(ushort)0, (ushort)2, (ushort)4], got.Select(g => g.Item1));
        Assert.Equal([4, 4, 4, 4], got[2].Item2);
    }

    private sealed class CollectingSink(List<(ushort, byte[])> got) : IReorderSink
    {
        public void Spurt(ushort seq) { }
        public void Frame(ushort seq, ReadOnlySpan<byte> payload) => got.Add((seq, payload.ToArray()));
        public void Lost(ushort seq) { }
        public void End() { }
    }
}
