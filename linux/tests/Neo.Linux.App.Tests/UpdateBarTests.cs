using Neo.Platform.Linux.Updates;
using Neo.Update;

namespace Neo.Linux.App.Tests;

public class UpdateBarTests
{
    [Fact]
    public void AReadyUpdateOffersRestartAndLater()
    {
        Assert.Equal([UpdateBar.Button.RestartNow, UpdateBar.Button.Later], UpdateBar.ReadyButtons(busy: false, restartPending: false));
    }

    [Fact]
    public void DuringASessionItAlsoOffersWhenIDisconnect()
    {
        Assert.Equal([UpdateBar.Button.RestartNow, UpdateBar.Button.WhenIdle, UpdateBar.Button.Later], UpdateBar.ReadyButtons(busy: true, restartPending: false));
    }

    [Fact]
    public void OnceItWaitsForTheDisconnectLaterBecomesCancel()
    {
        Assert.Equal([UpdateBar.Button.RestartNow, UpdateBar.Button.Cancel], UpdateBar.ReadyButtons(busy: true, restartPending: true));
    }

    [Theory]
    [InlineData(UpdatePhase.UpToDate, UpdateBar.Say.UpToDate)]
    [InlineData(UpdatePhase.NotPublished, UpdateBar.Say.NotPublished)]
    [InlineData(UpdatePhase.Failed, UpdateBar.Say.Failed)]
    [InlineData(UpdatePhase.CannotInstall, UpdateBar.Say.Available)]
    [InlineData(UpdatePhase.Ready, UpdateBar.Say.Nothing)]
    public void ACheckByHandSaysWhatItFound(UpdatePhase phase, UpdateBar.Say say)
    {
        Assert.Equal(say, UpdateBar.AfterCheck(phase, manual: true, build: 900, noticedBuild: 0, staged: false));
    }

    [Fact]
    public void AFailedCheckByHandIsQuietWhileAnUpdateIsReady()
    {
        Assert.Equal(UpdateBar.Say.Nothing, UpdateBar.AfterCheck(UpdatePhase.Failed, manual: true, build: 0, noticedBuild: 0, staged: true));
    }

    [Theory]
    [InlineData(UpdatePhase.UpToDate)]
    [InlineData(UpdatePhase.NotPublished)]
    [InlineData(UpdatePhase.Failed)]
    public void AScheduledCheckIsQuiet(UpdatePhase phase)
    {
        Assert.Equal(UpdateBar.Say.Nothing, UpdateBar.AfterCheck(phase, manual: false, build: 900, noticedBuild: 0, staged: false));
    }

    [Fact]
    public void ANewerBundleTheFlatpakCannotInstallIsSaidOncePerBuild()
    {
        Assert.Equal(UpdateBar.Say.Available, UpdateBar.AfterCheck(UpdatePhase.CannotInstall, manual: false, build: 900, noticedBuild: 0, staged: false));
        Assert.Equal(UpdateBar.Say.Nothing, UpdateBar.AfterCheck(UpdatePhase.CannotInstall, manual: false, build: 900, noticedBuild: 900, staged: false));
        Assert.Equal(UpdateBar.Say.Available, UpdateBar.AfterCheck(UpdatePhase.CannotInstall, manual: false, build: 901, noticedBuild: 900, staged: false));
        // By hand it is said again.
        Assert.Equal(UpdateBar.Say.Available, UpdateBar.AfterCheck(UpdatePhase.CannotInstall, manual: true, build: 900, noticedBuild: 900, staged: false));
    }

    [Fact]
    public void TheFootnoteSaysWhatAnUpdateReplaces()
    {
        Assert.Contains("replace this AppImage", UpdateBar.Footnote(LinuxInstallKind.AppImage));
        Assert.Contains("new bundle from the download page", UpdateBar.Footnote(LinuxInstallKind.Flatpak));
        Assert.Contains("cannot replace itself", UpdateBar.Footnote(LinuxInstallKind.Flatpak));
        Assert.Contains("Only the AppImage", UpdateBar.Footnote(LinuxInstallKind.Other));
    }

    [Fact]
    public void EachToneHasItsStyleClass()
    {
        Assert.Equal(["info", "success", "warning", "error"], Enum.GetValues<UpdateBar.Tone>().Select(UpdateBar.Css));
    }
}
