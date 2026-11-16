using Neo.Platform.Shell;

namespace Neo.Platform.Tests;

public class TaskbarBadgeTests
{
    /// <summary>A window with a taskbar button gets and loses the overlay (the desktop session).</summary>
    [DesktopFact]
    public void SetsAndClearsTheOverlayIcon()
    {
        using var win = new TestWindow("Neo badge test");
        Assert.True(win.WaitForTaskbarButton(TimeSpan.FromSeconds(10)), "no TaskbarButtonCreated");
        var (set, cleared) = win.Run(() =>
        {
            using var badge = new TaskbarBadge(win.Hwnd);
            var a = badge.SetCount(12);
            var b = badge.SetCount(0);
            return (a, b);
        });
        Assert.Equal(0, set);
        Assert.Equal(0, cleared);
    }
}
