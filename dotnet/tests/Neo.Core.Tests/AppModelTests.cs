// A port of macos/Tests/NeoKitTests/AppModelTests.swift, plus the
// observation the WinUI layer binds to (INotifyPropertyChanged).

using Neo.Core;

namespace Neo.Core.Tests;

public class AppModelTests
{
    [Fact]
    public void JoinsSyncsAndRemembersTheServer()
    {
        var (model, _, clock) = ModelRig.Make();
        model.Join(new ConnectOptions("voice.example:8443", "Zed"));
        clock.Advance(1000);
        Assert.True(model.State.Synced);
        Assert.Equal("Zed", model.SelfUser?.Name);
        Assert.Equal("voice.example:8443", model.Recents.Servers.FirstOrDefault()?.Address);
        Assert.Equal("Zed", model.Settings.Settings.DisplayName);
        Assert.Equal(MicState.Open, model.Mic.State);
        model.Disconnect();
        Assert.False(model.State.Synced);
        Assert.Single(model.Recents.Servers);
    }

    [Fact]
    public void TalkingAndMuteDeafen()
    {
        var (model, engine, _) = ModelRig.Connected();
        engine.SetTalking(2, true);
        Assert.Equal(VoiceContext.Normal, model.Talking.Context(2));
        model.ToggleSelfDeaf();
        Assert.True(model.SelfUser?.SelfDeaf == true && model.SelfUser?.SelfMute == true);
        model.ToggleSelfMute(); // unmuting while deafened undeafens
        Assert.True(model.SelfUser?.SelfDeaf == false && model.SelfUser?.SelfMute == false);
    }

    [Fact]
    public void TofuTrustsAndRejoins()
    {
        var (model, _, clock) = ModelRig.Make(new FakeEngineOptions { Script = false, RequirePin = FakeEngine.CertFingerprint });
        model.Join(new ConnectOptions("a:1", "Zed"));
        clock.Advance(1000);
        Assert.Equal(FakeEngine.CertFingerprint, model.Untrusted?.Fingerprint);
        Assert.Equal(ErrorCode.CertUntrusted, model.State.JoinError?.Code);
        model.TrustCertificate();
        clock.Advance(1000);
        Assert.True(model.State.Synced);
        Assert.Equal(FakeEngine.CertFingerprint, model.Trust.Pinned("a:1"));
    }

    [Fact]
    public void LocalVolumesFollowTheFingerprint()
    {
        var (model, engine, _) = ModelRig.Connected();
        model.SetLocal(2, volume: 1.5);
        Assert.Equal(1.5, engine.Local[2].Volume);
        Assert.Equal(1.5, model.LocalSettingsFor(2).Volume);
        model.SetLocal(2, volume: 1);
        Assert.True(model.LocalVolumes.IsEmpty);
    }

    [Fact]
    public void VisibleChatFiltersByTarget()
    {
        var (model, engine, _) = ModelRig.Connected();
        engine.Inject(new ServerEvent.Text(new TextMessage(2, "chan", Channels: new uint[] { 1 })));
        engine.Inject(new ServerEvent.Text(new TextMessage(4, "dm", Sessions: new uint[] { 1 })));
        Assert.Contains("chan", model.VisibleChat.Select(l => l.Text));
        Assert.DoesNotContain("dm", model.VisibleChat.Select(l => l.Text));
        model.ChatTarget = ChatTarget.User(4);
        Assert.Equal(["dm"], model.VisibleChat.Select(l => l.Text));
        engine.Inject(new ServerEvent.UserRemoved(4, RemoveReason.Left, 0, "", 99));
        Assert.Equal(ChatTarget.Channel, model.ChatTarget);
    }

    [Fact]
    public void DescribesFailures()
    {
        Assert.Equal("Kicking: You don't have permission to do that.",
            AppModel.Describe(new CommandError(ResultCode.PermissionDenied, "x"), "Kicking"));
        Assert.Equal("no such user", AppModel.Describe(new CommandError(ResultCode.NotFound, "no such user"), null));
    }

    // Windows only: what the UI binds to changes with notifications.
    [Fact]
    public void RaisesPropertyChangedForWhatChanged()
    {
        var (model, engine, clock) = ModelRig.Make();
        var changed = new List<string?>();
        model.PropertyChanged += (_, e) => changed.Add(e.PropertyName);
        model.Join(new ConnectOptions("a:1", "Zed"));
        clock.Advance(1000);
        Assert.Contains(nameof(AppModel.State), changed);
        Assert.Contains(nameof(AppModel.Address), changed);
        Assert.Contains(nameof(AppModel.Mic), changed);
        changed.Clear();
        engine.SetTalking(2, true);
        Assert.Equal([nameof(AppModel.Talking)], changed);
        changed.Clear();
        model.OpenDialog(new DialogRoute.ServerInfo());
        Assert.Equal([nameof(AppModel.Dialog)], changed);
        model.ShowToast("hello");
        Assert.Single(model.Toasts);
        clock.Advance(4000);
        Assert.Empty(model.Toasts);
    }
}
