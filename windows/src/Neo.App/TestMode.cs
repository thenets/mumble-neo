// Test mode, for the end-to-end suites (windows/test/e2e-voice.mjs through
// web/integration/native-e2e.mjs): a port of macos/Sources/NeoTestMode/TestMode.swift.
// Nothing drives a WinUI window from outside, so the app joins by itself,
// says what happens ("neotest <word> k=v" lines) and takes commands
// (Neo.Shell's TestModeIO: stdin, or TCP with NEO_TEST_CONTROL=tcp:<host>:<port>).
//
// The variables, the lines and the words that need only the model are
// Neo.Shell's TestModeCore (TestModeCore*.cs: the core, chat, voice controls,
// identity, blobs, whisper); this class adds what only the WinUI window and
// Windows can do, each lane in its own file (TestMode.<Lane>.cs) through a
// Register* partial method:
//
//   neotest window id=<HWND>
//   neotest shot path=<path> width= height= bytes=
//   shot <path>             a PNG of this window (PrintWindow)
//
// Chat (badge, notify, sound, focus, toast-click, desktop-shot), voice
// controls (sendkey, tray, tray-menu, tray-pick, window, open-settings,
// close-settings, dock-menu), identity (menu, press, menushot), blobs
// (blobs), whisper (whisper-menu, shot-screen) and the camera grid
// (camera-tiles, camera-shot, camera-menu; the camera words themselves are
// TestModeCore's).
//
// Test mode keeps everything in memory (NEO_EPHEMERAL): a fresh identity, no
// Credential Manager, no saved settings.

using Neo.Core;

namespace Neo.App;

public sealed partial class TestMode : TestModeCore
{
    private readonly nint _hwnd;

    /// <param name="quit">Quits the app (after "neotest quit" is out).</param>
    public TestMode(TestModeOptions options, AppServices app, nint hwnd, Action quit)
        : base(options, app, quit)
    {
        _hwnd = hwnd;
        Start(_hwnd.ToString());
    }

    protected override void RegisterPlatform()
    {
        Command("shot", Shot);
        RegisterChat();
        RegisterVoiceControls();
        RegisterIdentity();
        RegisterBlobs();
        RegisterWhisper();
        RegisterCamera();
    }

    // Each lane implements its own in TestMode.<Lane>.cs.
    partial void RegisterChat();
    partial void RegisterVoiceControls();
    partial void RegisterIdentity();
    partial void RegisterBlobs();
    partial void RegisterWhisper();
    partial void RegisterCamera();

    private void Shot(string path)
    {
        if (path.Length == 0)
        {
            Error("usage: shot <path>");
            return;
        }
        if (WindowShot.Capture(_hwnd) is not { } image)
        {
            Error("shot: PrintWindow failed");
            return;
        }
        // WIC's encoder awaits WinRT operations: off the UI thread.
        _ = Task.Run(() =>
        {
            try
            {
                var (ok, detail) = WindowShot.Save(image, path);
                return ok ? NeoTest.Line("shot", ("path", path), ("width", image.Width.ToString()), ("height", image.Height.ToString()), ("bytes", detail))
                    : NeoTest.Line("error", ("what", $"shot: {detail}"));
            }
            catch (Exception e)
            {
                return NeoTest.Line("error", ("what", $"shot: {e.Message}"));
            }
        }).ContinueWith(t => _io.Say(t.Result), TaskScheduler.FromCurrentSynchronizationContext());
    }
}
