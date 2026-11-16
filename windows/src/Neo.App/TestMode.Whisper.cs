// Test mode, lane 3 (whisper, shout, voice targets, listening, local
// volume, priority speaker). The Mac's words for this lane (whisper, shout,
// listen, unlisten, volume, localmute, hold, release; macos/Sources/NeoApp/
// TestMode.swift) are core commands in TestMode.cs, shared with the Mac's
// suite step. These are the Windows suite's extras: they put the lane's UI
// on screen for a screenshot (nothing drives a WinUI window from outside),
// list the bindings, and toggle priority speaker.
//
//   whisper-menu open|close|probe   the title bar's Whisper menu, as a click opens it
//                               -> neotest whisper-menu open=0|1 (probe: is it open now)
//   targets-editor open|close   the voice targets editor (Edit voice targets…)
//                               -> neotest targets-editor open=0|1
//   volume-popover <name> [sidebar|inspector] | off
//                               the local volume popover on that user's row
//                               -> neotest volume-popover session=<n>|- place=…
//   shot-screen <path>          a PNG of the screen over the window (an open menu
//                               is a popup window of its own, not in PrintWindow)
//                               -> neotest shot path= width= height= bytes=
//   targets                     -> neotest targets list=<id:label:key:kind,…|->
//   priority <name>|me on|off   ask the server to set or clear priority speaker
//                               -> neotest priority session= on=0|1 result=ok|<error code>
//
// Also said on its own: neotest priority session= on=0|1 when a user's
// priority speaker flag changes (the star in the lists).

using System.Runtime.InteropServices;
using Neo.Core;

namespace Neo.App;

public sealed partial class TestMode
{
    private Dictionary<uint, bool>? _priority;

    partial void RegisterWhisper()
    {
        Command("whisper-menu", arg =>
        {
            if (arg == "probe")
            {
                Say("whisper-menu", ("open", TitleBar.Current?.WhisperMenuOpen == true ? "1" : "0"), ("probe", "1"));
                return;
            }
            var open = arg != "close";
            // A flyout of a window that is not in front light-dismisses or is never drawn: bring it forward first.
            if (open) SetForegroundWindow(_hwnd);
            if (TitleBar.Current is not { } bar || !(open ? bar.OpenWhisperMenu() : CloseMenu(bar)))
            {
                Say("whisper-menu", ("open", "0"));
                Error("whisper-menu: the title bar is not up (not connected?)");
                return;
            }
            // Whether it is still open a moment later (a flyout can light-dismiss at once in a window that is not in front).
            AppServices.After(400, () => Say("whisper-menu", ("open", bar.WhisperMenuOpen ? "1" : "0"),
                ("foreground", GetForegroundWindow() == _hwnd ? "1" : "0")));
        });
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
        Command("shot-screen", ShotScreen);
        ModelChanges += ReportPriority;
    }

    /// <summary>A label inside the targets list: no separators of its own.</summary>
    private static string Part(string v) => v.Length == 0 ? "-" : v.Replace(',', '_').Replace(':', '_');

    /// <summary>shot-screen &lt;path&gt;: the screen over the window (WindowShot.CaptureScreen), for an open menu; answered like shot.</summary>
    private void ShotScreen(string path)
    {
        if (path.Length == 0 || WindowShot.CaptureScreen(_hwnd) is not { } image)
        {
            Error(path.Length == 0 ? "usage: shot-screen <path>" : "shot-screen: BitBlt failed");
            return;
        }
        _ = Task.Run(() =>
        {
            try
            {
                var (ok, detail) = WindowShot.Save(image, path);
                return ok ? NeoTest.Line("shot", ("path", path), ("width", image.Width.ToString()), ("height", image.Height.ToString()), ("bytes", detail))
                    : NeoTest.Line("error", ("what", $"shot-screen: {detail}"));
            }
            catch (Exception e)
            {
                return NeoTest.Line("error", ("what", $"shot-screen: {e.Message}"));
            }
        }).ContinueWith(t => _io.Say(t.Result), TaskScheduler.FromCurrentSynchronizationContext());
    }

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(nint hwnd);

    [DllImport("user32.dll")]
    private static extern nint GetForegroundWindow();

    private static bool CloseMenu(TitleBar bar)
    {
        bar.CloseWhisperMenu();
        return true;
    }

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
