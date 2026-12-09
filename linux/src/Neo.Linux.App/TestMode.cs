// Test mode, for the end-to-end suites (linux/test/e2e-voice.mjs through
// web/integration/native-e2e.mjs's LinuxVm transport): the Windows TestMode
// (windows/src/Neo.App/TestMode*.cs) on GTK. The same NEO_TEST_* variables,
// "neotest" lines and command words: the ones that need only the model are
// Neo.Shell's TestModeCore (TestModeCore*.cs); this class adds what only the
// GTK window and the Linux desktop can do, each lane in its own file
// (TestMode.<Lane>.cs) through a Register* partial method.
//
//   neotest window id=main             (dialogs are drawn inside it)
//   neotest shot path=<path> width= height= bytes= [layers=<n>]
//   shot <path>             a PNG of the main window, drawn by GTK itself
//                           (WindowShot: GtkWidgetPaintable, GskRenderer.RenderTexture),
//                           with the open popovers laid over at their places (on
//                           Windows the flyouts are inside the window's PrintWindow)
//   shot-screen <path>      the same, answered with layers=<n> (the popovers drawn):
//                           the Windows word for "a menu on screen"
//
// Chat (badge, notify, sound, focus, notify-open, toast-click, desktop-shot),
// voice controls (sendkey, tray, tray-menu, tray-pick, window, open-settings,
// close-settings, dock-menu), identity (menu, press, menushot), blobs (blobs)
// whisper (whisper-menu), the camera grid (camera-tiles, camera-shot,
// camera-menu; the camera words themselves are TestModeCore's) and
// self-update (update).
//
// Control: stdin, or TCP with NEO_TEST_CONTROL=tcp:<host>:<port> (the VM suite
// drives the app from the Mac host), as on Windows. Test mode keeps everything
// in memory (NEO_EPHEMERAL): a fresh identity, no secret store, no saved
// settings, and Neo.Audio's virtual device instead of PulseAudio.

using Neo.Core;

namespace Neo.Linux.App;

public sealed partial class TestMode : TestModeCore
{
    private readonly NeoApp _host;

    /// <param name="quit">Quits the app (after "neotest quit" is out).</param>
    public TestMode(TestModeOptions options, NeoApp host, Action quit)
        : base(options, host.Services, quit)
    {
        _host = host;
        Start("main");
    }

    private MainWindow? Main => _host.Window;

    /// <summary>The GlobalShortcuts portal session is up (neotest hotkeys hook=).</summary>
    protected override bool GlobalKeysInstalled => _host.Desktop.GlobalKeys is not null;

    /// <summary>What the portal bound, "ptt:F13" (the trigger the desktop shows); null before the portal is up.</summary>
    protected override string? GlobalKeysBound => _host.Desktop.GlobalKeys is not { } p
        ? null
        : p.Bound.Count == 0 ? "-" : string.Join(",", p.Bound.Select(b => $"{b.Id}:{b.TriggerDescription.Replace(' ', '_').Replace(',', '_')}"));

    protected override void RegisterPlatform()
    {
        // Popovers are laid over in every shot: on Windows the open flyouts are
        // inside the window's PrintWindow, so a plain shot shows them too.
        Command("shot", path => Shot(path, "shot", withPopovers: true, sayLayers: false));
        Command("shot-screen", path => Shot(path, "shot-screen", withPopovers: true, sayLayers: true));
        RegisterChat();
        RegisterVoiceControls();
        RegisterIdentity();
        RegisterBlobs();
        RegisterWhisper();
        RegisterCamera();
        RegisterUpdates();
    }

    // Each lane implements its own in TestMode.<Lane>.cs.
    partial void RegisterChat();
    partial void RegisterVoiceControls();
    partial void RegisterIdentity();
    partial void RegisterBlobs();
    partial void RegisterWhisper();
    partial void RegisterCamera();
    partial void RegisterUpdates();

    /// <summary>"shot": the window to a PNG, answered with a shot line (or an error naming the word).</summary>
    private void Shot(string path, string word, bool withPopovers, bool sayLayers) => Shot(path, word, withPopovers, sayLayers, 0);

    private void Shot(string path, string word, bool withPopovers, bool sayLayers, int attempt)
    {
        if (path.Length == 0)
        {
            Error($"usage: {word} <path>");
            return;
        }
        if (Main is not { } main)
        {
            Error($"{word}: no window");
            return;
        }
        var (w, h, bytes, layers, error) = WindowShot.Save(main.Window, path, withPopovers);
        // Right after the window's content was rebuilt (the workspace coming
        // back after a reconnect) it has nothing drawn until its next frame:
        // try again a few frames later.
        if (error == WindowShot.NothingDrawn && attempt < 20)
        {
            main.Window.QueueDraw();
            AppServices.After(100, () => Shot(path, word, withPopovers, sayLayers, attempt + 1));
            return;
        }
        if (error is not null)
        {
            Error($"{word}: {error}");
            return;
        }
        if (sayLayers)
            Say("shot", ("path", path), ("width", w.ToString()), ("height", h.ToString()), ("bytes", bytes.ToString()), ("layers", layers.ToString()));
        else
            Say("shot", ("path", path), ("width", w.ToString()), ("height", h.ToString()), ("bytes", bytes.ToString()));
    }
}
