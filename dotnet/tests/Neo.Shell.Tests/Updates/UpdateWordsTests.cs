using Neo.Update;

namespace Neo.Shell.Tests.Updates;

public class UpdateWordsTests
{
    private static readonly StagedUpdate Staged = new("0.2.0", 900, "/x", null);

    [Fact]
    public void TheStatusLine()
    {
        Assert.Equal("Not checked yet.", UpdateWords.Status(UpdateStatus.Initial, null, false));
        Assert.Equal("Checking for updates…", UpdateWords.Status(new(UpdatePhase.Checking), Staged, false));
        Assert.Equal("Downloading 0.2.0… 42%", UpdateWords.Status(new(UpdatePhase.Downloading, "0.2.0", 900, 0.42), null, false));
        Assert.Equal("0.2.0 is ready to install.", UpdateWords.Status(new(UpdatePhase.Ready, "0.2.0", 900), Staged, false));
        Assert.Equal("0.2.0 installs when you disconnect.", UpdateWords.Status(new(UpdatePhase.Ready, "0.2.0", 900), Staged, true));
        // A failed later check still has the staged one ready.
        Assert.Equal("0.2.0 is ready to install.", UpdateWords.Status(new(UpdatePhase.Failed, Message: "x"), Staged, false));
        Assert.Equal("Up to date (0.1.0 is the newest).", UpdateWords.Status(new(UpdatePhase.UpToDate, "0.1.0", 848), null, false));
        Assert.Equal("No releases on the Stable channel yet.",
            UpdateWords.Status(new(UpdatePhase.NotPublished, Message: "No releases on the Stable channel yet."), null, false));
        Assert.Equal("0.2.0 is available. Not writable.", UpdateWords.Status(new(UpdatePhase.CannotInstall, "0.2.0", 900, Message: "Not writable."), null, false));
        Assert.Equal("The last check failed: offline", UpdateWords.Status(new(UpdatePhase.Failed, Message: "offline"), null, false));
    }

    [Fact]
    public void TheReadyBannerNamesTheSessionItWouldCut()
    {
        Assert.Equal("Mumble Neo 0.2.0 is ready to install.", UpdateWords.Ready(Staged, false, "voice.example:8443", false));
        Assert.Equal("Mumble Neo 0.2.0 is ready to install. Restarting now disconnects you from voice.example:8443.",
            UpdateWords.Ready(Staged, true, "voice.example:8443", false));
        Assert.Equal("Mumble Neo 0.2.0 is ready to install. Restarting now disconnects you from the server.", UpdateWords.Ready(Staged, true, "", false));
        Assert.Equal("Mumble Neo restarts to install 0.2.0 when you disconnect.", UpdateWords.Ready(Staged, true, "x", true));
    }

    [Fact]
    public void TheLastCheck()
    {
        var now = DateTimeOffset.Now;
        Assert.Equal("Never", UpdateWords.LastCheck(null, now));
        Assert.StartsWith("Today at ", UpdateWords.LastCheck(now, now));
        Assert.StartsWith("Yesterday at ", UpdateWords.LastCheck(now.AddDays(-1), now));
        Assert.Contains(" at ", UpdateWords.LastCheck(now.AddDays(-30), now));
    }
}
