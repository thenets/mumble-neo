using Neo.Core;
using Neo.Linux.App;

namespace Neo.Linux.App.Tests;

public sealed class CameraPixelsTests
{
    private static VideoFrame Frame()
    {
        // 2x2: a black pixel on the left, white on the right; neutral chroma.
        var f = new VideoFrame(2, 2);
        f.Y[0] = 16;
        f.Y[1] = 235;
        f.Y[2] = 16;
        f.Y[3] = 235;
        f.U[0] = 128;
        f.V[0] = 128;
        return f;
    }

    [Fact]
    public void ConvertsToOpaqueBgraAsVideoFrameDoes()
    {
        using var f = Frame();
        var mine = new byte[16];
        var core = new byte[16];
        CameraPixels.ToBgra(f, mine, mirror: false);
        f.ToBgra(core);
        Assert.Equal(core, mine);
        Assert.Equal([0, 0, 0, 255, 255, 255, 255, 255], mine[..8]);
    }

    [Fact]
    public void MirrorsLeftToRight()
    {
        using var f = Frame();
        var dst = new byte[16];
        CameraPixels.ToBgra(f, dst, mirror: true);
        Assert.Equal([255, 255, 255, 255, 0, 0, 0, 255], dst[..8]);
        Assert.Equal([255, 255, 255, 255, 0, 0, 0, 255], dst[8..]);
    }

    [Fact]
    public void ARedPictureStaysRed()
    {
        using var f = new VideoFrame(2, 2);
        f.Y.Fill(81);
        f.U.Fill(90);
        f.V.Fill(240);
        var dst = new byte[16];
        CameraPixels.ToBgra(f, dst, mirror: false);
        Assert.True(dst[2] > 240 && dst[1] < 10 && dst[0] < 10, $"{dst[2]} {dst[1]} {dst[0]}");
    }

    [Fact]
    public void TheGridTakesItsShareOfTheColumn()
    {
        Assert.Equal(270, CameraPixels.GridHeight(600, focused: false));
        Assert.Equal(372, CameraPixels.GridHeight(600, focused: true));
        Assert.Equal(160, CameraPixels.GridHeight(330, focused: false));
        Assert.Equal(40, CameraPixels.GridHeight(200, focused: false));
        Assert.Equal(0, CameraPixels.GridHeight(0, focused: false));
    }
}
