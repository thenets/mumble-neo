// Test mode, lane 3 (whisper, shout, voice targets, listening, local
// volume, priority speaker), the AppModel part. The Mac's words for this lane
// (whisper, shout, listen, unlisten, volume, localmute, hold, release) are
// core commands in TestModeCore.cs. These extras put the lane's dialogs up
// through the model, list the bindings, and toggle priority speaker; the
// menus as drawn and screen shots are the shell's (Windows: TestMode.Whisper.cs).
//
//   targets-editor open|close   the voice targets editor (Edit voice targets…)
//                               -> neotest targets-editor open=0|1
//   volume-popover <name> [sidebar|inspector] | off
//                               the local volume popover on that user's row
//                               -> neotest volume-popover session=<n>|- place=…
//   targets                     -> neotest targets list=<id:label:key:kind,…|->
//   priority <name>|me on|off   ask the server to set or clear priority speaker
//                               -> neotest priority session= on=0|1 result=ok|<error code>
//
// Also said on its own: neotest priority session= on=0|1 when a user's
// priority speaker flag changes (the star in the lists).

using Neo.Core;

namespace Neo.Shell;

public abstract partial class TestModeCore
{
    private Dictionary<uint, bool>? _priority;

    private void RegisterWhisperCore()
    {
        Command("targets-editor", arg =>
        {
            if (arg == "close")
            {
                if (_model.Dialog is DialogRoute.VoiceTargets) _model.CloseDialog();
                Say("targets-editor", ("open", "0"));
                return;
            }
            _model.OpenDialog(new DialogRoute.VoiceTargets());
            Say("targets-editor", ("open", _model.Dialog is DialogRoute.VoiceTargets ? "1" : "0"));
        });
        Command("volume-popover", arg =>
        {
            var a = arg.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (a.Length == 0 || a[0] == "off")
            {
                _model.LocalVolumePopover = null;
                Say("volume-popover", ("session", "-"));
                return;
            }
            if (OtherUser(a[0]) is not { } u)
            {
                Error($"no user named {a[0]}");
                return;
            }
            var place = a.Length > 1 && a[1] == "inspector" ? LocalVolumeAnchor.PlaceKind.Inspector : LocalVolumeAnchor.PlaceKind.Sidebar;
            if (place == LocalVolumeAnchor.PlaceKind.Inspector) _model.ShowMembers = true;
            _model.SelectedUser = u.Session;
            _model.LocalVolumePopover = new LocalVolumeAnchor(u.Session, place);
            Say("volume-popover", ("session", u.Session.ToString()), ("place", place == LocalVolumeAnchor.PlaceKind.Inspector ? "inspector" : "sidebar"));
        });
        Command("targets", _ =>
        {
            var list = string.Join(",", _model.Settings.Settings.VoiceTargets.Select(b =>
                $"{b.Id}:{Part(b.Label)}:{(b.Key.Length == 0 ? "-" : b.Key)}:{Part(VoiceTargetEditing.Kind(b))}"));
            Say("targets", ("list", list.Length == 0 ? "-" : list));
        });
        Command("priority", arg => _ = PriorityAsync(arg));
        ModelChanges += ReportPriority;
    }

    /// <summary>A label inside the targets list: no separators of its own.</summary>
    private static string Part(string v) => v.Length == 0 ? "-" : v.Replace(',', '_').Replace(':', '_');

    private async Task PriorityAsync(string arg)
    {
        var a = arg.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        var me = _model.SelfUser;
        var user = a.Length == 2 ? (a[0] == "me" ? me : OtherUser(a[0])) : null;
        if (user is null || me is null)
        {
            Error("usage: priority <name>|me on|off");
            return;
        }
        var on = a[1] != "off";
        var self = user.Session == me.Session;
        var r = await _model.RunAsync(new ClientCommand.UserState(new UserStateChange(Session: self ? null : user.Session, PrioritySpeaker: on)));
        var result = r is CommandResult.Failure { Error: var e } ? e.Code.RawValue() : "ok";
        Say("priority", ("session", user.Session.ToString()),
            ("on", _model.State.Users.Get(user.Session)?.PrioritySpeaker == true ? "1" : "0"), ("result", result));
    }

    /// <summary>neotest priority session= on= when someone's flag changes (not for the first sight of a user).</summary>
    private void ReportPriority(string? property)
    {
        if (property is not nameof(AppModel.State) || !_model.State.Synced) return;
        var now = _model.State.Users.Values.ToDictionary(u => u.Session, u => u.PrioritySpeaker);
        if (_priority is { } before)
        {
            foreach (var (session, on) in now)
            {
                if (before.TryGetValue(session, out var was) ? was != on : on)
                    Say("priority", ("session", session.ToString()), ("on", on ? "1" : "0"));
            }
        }
        _priority = now;
    }
}
