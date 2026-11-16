namespace Neo.Linux.App.Tests;

public class ChartScaleTests
{
    [Theory]
    [InlineData(0, 1)]
    [InlineData(-5, 1)]
    [InlineData(3, 1)]
    [InlineData(5, 2)]
    [InlineData(14, 5)]
    [InlineData(30, 10)]
    [InlineData(250, 100)]
    [InlineData(0.3, 0.1)]
    public void NiceStepIsOneTwoOrFiveTimesAPowerOfTen(double max, double step) =>
        Assert.Equal(step, ChartScale.NiceStep(max), 9);

    [Fact]
    public void AxesStartAtZeroAndRoundTheTopUpToAStep()
    {
        var a = ChartScale.For([(0, 12), (2, 47), (4, null)]);
        Assert.Equal(0, a.MinX);
        Assert.Equal(4, a.MaxX);
        Assert.Equal(20, a.Step);
        Assert.Equal(60, a.Top);
        Assert.Equal([0.0, 20, 40, 60], a.YTicks());
    }

    [Fact]
    public void AxesWithoutDataStillHaveARange()
    {
        var a = ChartScale.For([]);
        Assert.Equal(0, a.MinX);
        Assert.Equal(1, a.MaxX);
        Assert.Equal(1, a.Top);
        // Only nulls: no y yet.
        var b = ChartScale.For([(5, null), (7, null)]);
        Assert.Equal(1, b.Top);
        Assert.Equal(5, b.MinX);
        Assert.Equal(7, b.MaxX);
    }

    [Fact]
    public void XTicksFallInsideTheRange()
    {
        var a = ChartScale.For([(3, 1), (118, 2)]);
        var xs = a.XTicks().ToList();
        Assert.Equal([50.0, 100], xs);
    }

    [Fact]
    public void PositionsMapIntoThePlotArea()
    {
        var a = ChartScale.For([(10, 0), (20, 50)]);
        Assert.Equal(34, a.X(10, 34, 100));
        Assert.Equal(134, a.X(20, 34, 100));
        Assert.Equal(4 + 80, a.Y(0, 4, 80));
        Assert.Equal(4, a.Y(a.Top, 4, 80));
    }

    [Theory]
    [InlineData(0, "0")]
    [InlineData(20, "20")]
    [InlineData(0.5, "0.5")]
    [InlineData(1000, "1k")]
    [InlineData(1500, "1.5k")]
    public void Labels(double v, string text) => Assert.Equal(text, ChartScale.Format(v));

    [Fact]
    public void RunsSplitAtGapsAndDropLonePoints()
    {
        var runs = ChartScale.Runs([(0, 1), (1, 2), (2, null), (3, 4), (4, null), (5, 6), (6, 7), (7, 8)]);
        Assert.Equal(2, runs.Count);
        Assert.Equal([(0.0, 1.0), (1, 2)], runs[0]);
        Assert.Equal([(5.0, 6.0), (6, 7), (7, 8)], runs[1]);
    }
}

public class CairoPixelsTests
{
    [Fact]
    public void OpaquePixelsBecomeNativeArgbWords()
    {
        byte[] rgba = [0x11, 0x22, 0x33, 0xff, 0xaa, 0xbb, 0xcc, 0xff];
        var dest = new byte[8];
        CairoPixels.FromRgba(rgba, 2, 1, dest, 8);
        Assert.Equal(0xff112233u, BitConverter.ToUInt32(dest, 0));
        Assert.Equal(0xffaabbccu, BitConverter.ToUInt32(dest, 4));
    }

    [Fact]
    public void AlphaIsPremultiplied()
    {
        byte[] rgba = [200, 100, 0, 128, 255, 255, 255, 0];
        var dest = new byte[8];
        CairoPixels.FromRgba(rgba, 2, 1, dest, 8);
        Assert.Equal(0x80643200u, BitConverter.ToUInt32(dest, 0));
        Assert.Equal(0u, BitConverter.ToUInt32(dest, 4));
    }

    [Fact]
    public void RowsFollowTheStride()
    {
        byte[] rgba = [1, 2, 3, 255, 4, 5, 6, 255];
        var dest = new byte[2 * 8];
        CairoPixels.FromRgba(rgba, 1, 2, dest, 8);
        Assert.Equal(0xff010203u, BitConverter.ToUInt32(dest, 0));
        Assert.Equal(0u, BitConverter.ToUInt32(dest, 4));
        Assert.Equal(0xff040506u, BitConverter.ToUInt32(dest, 8));
    }

    [Fact]
    public void ASurfaceTooSmallIsRefused() =>
        Assert.Throws<ArgumentException>(() => CairoPixels.FromRgba(new byte[16], 2, 2, new byte[8], 8));
}
