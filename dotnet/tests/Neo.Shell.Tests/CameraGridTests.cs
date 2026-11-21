// The camera grid and badge as data, and the frame store the shells draw
// from, on FakeEngine with a manual clock.

using Neo.Core;

namespace Neo.Shell.Tests;

public class CameraGridTests
{
    private sealed class Rig
    {
        public readonly ManualScheduler Clock = new();
        public readonly FakeEngine Engine;
        public readonly MemoryBlobStorage Storage = new();
        public readonly AppModel Model;

        public Rig(int extra = 0)
        {
            Engine = new FakeEngine(new FakeEngineOptions { Script = false, ExtraCameras = extra }, Clock);
            Model = new AppModel(Engine, new SettingsStore(Storage), new RecentServers(Storage), Storage, timers: Clock);
            Model.Join(new ConnectOptions("a:1", "Zed"));
            Clock.Advance(1000);
        }
    }

    [Fact]
    public void OneTileFillsAsMuchAsItsShapeAllows()
    {
        var r = Assert.Single(CameraGrid.Layout(1, 1000, 400));
        Assert.Equal(new CameraTileRect((1000 - 400 * 16.0 / 9) / 2, 0, 400 * 16.0 / 9, 400), r);
        Assert.Empty(CameraGrid.Layout(0, 100, 100));
        Assert.Empty(CameraGrid.Layout(3, 0, 100));
    }

    [Fact]
    public void ManyTilesPickTheColumnsThatMakeThemBiggest()
    {
        // Four in a wide area: one row of four beats two by two.
        var wide = CameraGrid.Layout(4, 1600, 300);
        Assert.All(wide, t => Assert.Equal(wide[0].Y, t.Y));
        // Four in a square area: two by two.
        var square = CameraGrid.Layout(4, 800, 800);
        Assert.Equal(2, square.Select(t => t.Y).Distinct().Count());
        // Five: the short last row is centred, tiles never overlap or leave the area.
        var five = CameraGrid.Layout(5, 900, 500);
        Assert.Equal(5, five.Count);
        foreach (var t in five)
        {
            Assert.InRange(t.X, -1e-6, 900 - t.Width + 1e-6);
            Assert.InRange(t.Y, -1e-6, 500 - t.Height + 1e-6);
            Assert.Equal(16.0 / 9, t.Width / t.Height, 6);
        }
        for (var i = 0; i < five.Count; i++)
        {
            for (var j = i + 1; j < five.Count; j++)
            {
                var (a, b) = (five[i], five[j]);
                Assert.False(a.X < b.X + b.Width && b.X < a.X + a.Width && a.Y < b.Y + b.Height && b.Y < a.Y + a.Height, $"{i} and {j} overlap");
            }
        }
        var lastRow = five.Where(t => t.Y == five[^1].Y).ToList();
        var left = lastRow.Min(t => t.X);
        var right = 900 - lastRow.Max(t => t.X + t.Width);
        Assert.Equal(left, right, 6);
    }

    [Fact]
    public void AnEnlargedTileTakesTheTopAndTheOthersARowUnderIt()
    {
        var l = CameraGrid.Layout(4, 1000, 600, focus: 2);
        var big = l[2];
        Assert.True(big.Height > 400);
        var others = l.Where((_, i) => i != 2).ToList();
        Assert.All(others, t => Assert.True(t.Y >= big.Y + big.Height));
        Assert.Single(others.Select(t => t.Y).Distinct());
        // A focus out of range is the plain grid.
        Assert.Equal(CameraGrid.Layout(4, 1000, 600), CameraGrid.Layout(4, 1000, 600, focus: 9));
    }

    [Fact]
    public void PicturesAreLetterboxedInTheirTile()
    {
        var tile = new CameraTileRect(0, 0, 160, 90);
        Assert.Equal(new CameraTileRect(0, 0, 160, 90), CameraGrid.Contain(tile, 1280, 720));
        // A portrait camera in a landscape tile.
        Assert.Equal(new CameraTileRect(54.6875, 0, 50.625, 90), CameraGrid.Contain(tile, 720, 1280));
    }

    [Fact]
    public async Task TheTilesAreYourPreviewThenYourChannelByName()
    {
        var r = new Rig(extra: 2);
        var tiles = CameraGrid.Tiles(r.Model);
        Assert.Equal(["Alice", "Grace", "Heidi"], tiles.Select(t => t.Name));
        Assert.All(tiles, t => Assert.False(t.Self));
        var start = r.Model.StartCameraAsync();
        Assert.True(CameraGrid.Tiles(r.Model)[0] is { Self: true, Live: false, FrameSession: CameraFrames.Self });
        r.Clock.Advance(200);
        await start;
        tiles = CameraGrid.Tiles(r.Model);
        Assert.True(tiles[0] is { Self: true, Live: true, Name: "Zed" });
        r.Model.FocusCamera(tiles[2].Session);
        Assert.Equal(2, CameraGrid.FocusIndex(tiles, r.Model.CameraFocus));
        Assert.Null(CameraGrid.FocusIndex(tiles, 999));
        Assert.Null(CameraGrid.FocusIndex(tiles, null));
    }

    [Fact]
    public void TheBadgeShowsEnlargesOrSaysWhyNot()
    {
        var r = new Rig();
        var alice = r.Model.State.Users.Get(2u)!;
        var carol = r.Model.State.Users.Get(4u)!; // in Gaming
        Assert.Null(CameraGrid.Badge(r.Model, r.Model.State.Users.Get(3u)!)); // Bob has no camera
        var b = CameraGrid.Badge(r.Model, alice)!;
        Assert.Equal(CameraBadgeAction.Enlarge, b.Action);
        Assert.Equal("Camera on (720p, 30 fps): enlarge Alice’s camera", b.Tooltip);
        CameraGrid.Act(r.Model, alice.Session, b.Action);
        Assert.Equal(alice.Session, r.Model.CameraFocus);
        b = CameraGrid.Badge(r.Model, alice)!;
        Assert.True(b.Pressed);
        Assert.Equal(CameraBadgeAction.Unfocus, b.Action);
        CameraGrid.Act(r.Model, alice.Session, b.Action);
        Assert.Null(r.Model.CameraFocus);
        Assert.Equal("Camera on (360p, 30 fps). Join their channel to see it", CameraGrid.Badge(r.Model, carol)!.Tooltip);
        r.Model.SetCameraAutoShow(false);
        b = CameraGrid.Badge(r.Model, alice)!;
        Assert.Equal((CameraBadgeAction.Show, false), (b.Action, b.Pressed));
        CameraGrid.Act(r.Model, alice.Session, b.Action);
        Assert.Contains(alice.Session, r.Model.CameraShown);
        Assert.Equal(CameraBadgeAction.Hide, CameraGrid.Badge(r.Model, alice)!.Action);
    }

    [Fact]
    public void TheStoreKeepsTheNewestPictureAndCounts()
    {
        using var store = new CameraFrameStore();
        var updated = new List<uint>();
        var ended = new List<uint>();
        store.Updated += updated.Add;
        store.Ended += ended.Add;
        var a = SyntheticFrames.Make(16, 8, 1, 0);
        var b = SyntheticFrames.Make(16, 8, 1, 1);
        store.CameraFrame(5, a);
        store.CameraFrame(5, b);
        Assert.True(a.IsDisposed); // replaced before it was drawn
        Assert.Same(b, store.Take(5));
        Assert.Null(store.Take(5));
        Assert.Equal(new CameraFrameCounters(2, 16, 8, false, CameraFrameStore.SampledLuma(b)), store.Counters(5));
        Assert.Equal([5u, 5u], updated);
        store.CameraFrame(6, SyntheticFrames.Make(4, 4, 2, 0));
        store.CameraEnded(6);
        Assert.Null(store.Take(6));
        Assert.Equal([6u], ended);
        Assert.Equal(2, store.AllCounters.Count);
        b.Dispose();
    }

    [Fact]
    public void TheSampledLumaIsTheMeanOfEveryEighthSample()
    {
        using var f = new VideoFrame(16, 16);
        f.Y.Fill(200);
        Assert.Equal(200, CameraFrameStore.SampledLuma(f));
        // Rows 0 and 8, columns 0 and 8 are sampled: darken only those in row 0.
        f.Y[0] = 0;
        f.Y[8] = 0;
        Assert.Equal(100, CameraFrameStore.SampledLuma(f));
    }

    [Fact]
    public void AppServicesHandsTheEngineItsStore()
    {
        var launch = new LaunchOptions { Fake = FakeScenario.Cameras, Ephemeral = true };
        using var app = new AppServices(launch, PlatformServices.None);
        Assert.NotNull(app.CameraFrames);
        Assert.True(app.Model.CameraSupport.Encode);
        // Test mode sends the synthetic camera; outside it, the platform's (none here).
        Assert.IsType<Neo.Video.SyntheticCameraDevices>(EngineFactory.Cameras(new LaunchOptions { Test = new TestModeOptions("a:1", null, "t", null, false, TestControl.Stdin) }, PlatformServices.None));
        Assert.Null(EngineFactory.Cameras(new LaunchOptions(), PlatformServices.None));
    }
}
