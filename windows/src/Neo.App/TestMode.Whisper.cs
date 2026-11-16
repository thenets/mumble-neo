// Test mode, lane 3 (whisper, shout, voice targets, listening, local
// volume, priority speaker), the Windows part. The Mac's words for this lane
// are core commands in Neo.Shell's TestModeCore.cs, and the model-driven
// extras (targets-editor, volume-popover, targets, priority) are in
// TestModeCore.Whisper.cs. These put the title bar's menu on screen for a
// screenshot (nothing drives a WinUI window from outside).
//
//   whisper-menu open|close|probe   the title bar's Whisper menu, as a click opens it
//                               -> neotest whisper-menu open=0|1 (probe: is it open now)
//   shot-screen <path>          a PNG of the screen over the window (an open menu
//                               is a popup window of its own, not in PrintWindow)
//                               -> neotest shot path= width= height= bytes=

using System.Runtime.InteropServices;
using Neo.Core;

namespace Neo.App;

public sealed partial class TestMode
{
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
        Command("shot-screen", ShotScreen);
    }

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
}
