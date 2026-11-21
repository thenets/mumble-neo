// Test mode, lane 3 (whisper, shout, voice targets, listening, local volume,
// priority speaker), the Linux part (the Windows TestMode.Whisper.cs). The
// Mac's words are core commands in Neo.Shell's TestModeCore.cs, the
// model-driven extras (targets-editor, volume-popover, targets, priority) in
// TestModeCore.Whisper.cs. This puts the header bar's Whisper menu on screen
// for a screenshot ("shot-screen", in TestMode.cs, draws it over the window).
//
//   whisper-menu open|close|probe   the header bar's Whisper menu, as a click opens it
//                               -> neotest whisper-menu open=0|1 (probe: is it open now)
//   volume-popover-where        where the open local volume popover points and where its
//                               row is, in the list's coordinates
//                               -> neotest volume-popover-where open=0|1 pointing=x,y,w,h row=x,y,w,h|-

namespace Neo.Linux.App;

public sealed partial class TestMode
{
    partial void RegisterWhisper()
    {
        Command("volume-popover-where", _ =>
        {
            var ws = Main?.Workspace;
            var w = ws?.Sidebar.VolumePopoverWhere() ?? ws?.Members.VolumePopoverWhere();
            if (w is not { } at)
            {
                Say("volume-popover-where", ("open", "0"));
                return;
            }
            static string R(Gdk.Rectangle r) => $"{r.X},{r.Y},{r.Width},{r.Height}";
            Say("volume-popover-where", ("open", "1"), ("pointing", R(at.Pointing)), ("row", at.Row is { } r ? R(r) : "-"));
        });
        Command("whisper-menu", arg =>
        {
            var bar = Main?.TitleBar;
            if (arg == "probe")
            {
                Say("whisper-menu", ("open", bar?.WhisperMenuOpen == true ? "1" : "0"), ("probe", "1"));
                return;
            }
            var open = arg != "close";
            if (open) _host.ShowWindow();
            if (bar is null || (open && !bar.OpenWhisperMenu()))
            {
                Say("whisper-menu", ("open", "0"));
                Error("whisper-menu: the header bar's menu is not up (not connected?)");
                return;
            }
            if (!open) bar.CloseWhisperMenu();
            AppServices.After(400, () => Say("whisper-menu", ("open", bar.WhisperMenuOpen ? "1" : "0"),
                ("foreground", Main?.Window.IsActive == true ? "1" : "0")));
        });
    }
}
