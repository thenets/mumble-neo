// AppModel: whisper and shout (the AppModel part of
// macos/Sources/NeoKit/State/VoiceTargets.swift), and sending the
// VoiceTargetSets the stored bindings resolve to.

namespace Neo.Core;

public sealed partial class AppModel
{
    /// <summary>
    /// Send the VoiceTargetSets whose resolution changed (after a sync, a
    /// roster change or an edit of the bindings).
    /// </summary>
    public void SyncVoiceTargets() => _ = SyncVoiceTargetsNowAsync();

    /// <summary>
    /// SyncVoiceTargets, returning once the server answered every
    /// VoiceTargetSet sent. libneo refuses voice to a target it has not seen a
    /// definition for (NEO_EWAIT, the frame is dropped), so latching a newly
    /// defined target after this loses nothing.
    /// </summary>
    public async Task SyncVoiceTargetsNowAsync()
    {
        // In order, one at a time: a handful at most, and the order is the server's anyway.
        foreach (var cmd in _targetSync.Changes(Settings.Settings.VoiceTargets, State))
        {
            if (cmd is not ClientCommand.VoiceTarget vt) continue;
            var r = await Engine.SendAsync(cmd);
            if (r is CommandResult.Failure { Error: var e } && e.Code != ResultCode.Disconnected)
            {
                _targetSync.Failed(vt.Id);
                var label = Settings.Settings.VoiceTargets.FirstOrDefault(b => (uint)b.Id == vt.Id)?.Label ?? $"{vt.Id}";
                ShowToast(Describe(e, $"Setting voice target “{label}”"), ToastKind.Error);
            }
        }
    }

    /// <summary>
    /// Talk to voice target target (1-30) while it is held: a whisper or
    /// shout hotkey went down. It transmits like push to talk in any mic mode;
    /// the most recently started target wins until it stops.
    /// </summary>
    public void StartWhisper(uint target)
    {
        if (State.Status is not ConnectionStatus.Connected || target < 1 || target > 30
            || !Settings.Settings.VoiceTargets.Any(b => (uint)b.Id == target)) return;
        TransmitArbiter.Press(target);
        FlushTransmit();
    }

    /// <summary>The hotkey of target went up; null releases every held target.</summary>
    public void StopWhisper(uint? target = null)
    {
        TransmitArbiter.Release(target);
        FlushTransmit();
    }

    /// <summary>
    /// The push-to-talk key went down or up (ignored in the vad mode). It goes
    /// through the same arbiter as the target keys, so releasing one never
    /// cuts the other.
    /// </summary>
    public void SetPushToTalk(bool down)
    {
        TransmitArbiter.Ptt = down;
        FlushTransmit();
    }

    /// <summary>
    /// The audio diagnostics' loopback test on or off (target 31, mic open).
    /// It goes through the arbiter like the keys, so push to talk can't send
    /// the test voice to your channel instead.
    /// </summary>
    public void SetLoopback(bool on)
    {
        TransmitArbiter.Loopback = on;
        FlushTransmit();
    }

    /// <summary>Where voice goes now: 0 your channel, 1-30 a voice target, 31 the loopback test.</summary>
    public uint TransmitTarget => TransmitArbiter.Sent.Target;

    /// <summary>Send the transmit state when it changed.</summary>
    private void FlushTransmit()
    {
        var output = TransmitArbiter.OutputFor(Settings.Settings.MicMode);
        if (output == TransmitArbiter.Sent) return;
        TransmitArbiter.Sent = output;
        Engine.SetTransmit(new TransmitState(PttDown: output.PttDown, Target: output.Target));
        OnPropertyChanged(nameof(TransmitTarget));
    }

    /// <summary>The bindings changed: a latched or held target whose binding is gone goes back to your channel.</summary>
    private void PruneWhisper()
    {
        var ids = Settings.Settings.VoiceTargets.Select(b => (uint)b.Id).ToHashSet();
        TransmitArbiter.Keep(ids);
        if (WhisperTarget != 0 && !ids.Contains(WhisperTarget)) WhisperTarget = 0;
        else FlushTransmit();
    }

    /// <summary>The session ended: nothing stays held, and a new one starts on normal talk.</summary>
    private void ResetWhisper()
    {
        TransmitArbiter.ReleaseAll();
        if (WhisperTarget != 0) WhisperTarget = 0;
        else FlushTransmit();
    }

    /// <summary>
    /// "Whisper to user": latch the target that whispers to exactly them (an
    /// existing one, or a new one named after them). Returns its id.
    /// </summary>
    public async Task<uint?> WhisperToAsync(uint session)
    {
        if (State.Users.Get(session) is not { Fingerprint: { } fp } u) return null;
        return await LatchAsync(new StoredVoiceTarget(Fingerprints: new[] { fp }), u.Name);
    }

    /// <summary>Shout into a channel: latch the target that talks to exactly it.</summary>
    public async Task<uint?> ShoutToAsync(uint channel)
    {
        if (State.Channels.Get(channel) is not { } ch) return null;
        return await LatchAsync(new StoredVoiceTarget(Channel: channel), $"Shout {(ch.Parent is null ? "Root" : ch.Name)}");
    }

    private async Task<uint?> LatchAsync(StoredVoiceTarget entry, string label)
    {
        var bindings = Settings.Settings.VoiceTargets;
        if (VoiceTargetEditing.Binding(bindings, entry, label) is not { } r)
        {
            ShowToast("All 30 voice targets are in use. Remove one in Edit voice targets… first.", ToastKind.Error);
            return null;
        }
        if (r.Bindings != bindings) Settings.Update(s => s with { VoiceTargets = r.Bindings });
        // Sent before the latch (libneo refuses voice to a target it has not
        // seen defined, so nothing is lost either way).
        await SyncVoiceTargetsNowAsync();
        WhisperTarget = (uint)r.Id;
        return (uint)r.Id;
    }
}
