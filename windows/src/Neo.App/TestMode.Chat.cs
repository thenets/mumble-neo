// Test mode's chat half (Phase 3 lane 1), the desktop's part: what only
// Windows can say. The Mac's words (say, dm; the chat, sent and unread
// lines) are Neo.Shell's TestModeCore.Chat.cs.
//
// Lines:
//
//   neotest badge count=<n> shown=0|1     the taskbar badge (shown: the taskbar took it)
//   neotest notify kind=direct|mention from=<name> line=<id> posted=0|1
//                                         a notification (posted: a real toast went
//                                         out; test mode posts none unless asked)
//   neotest sound kind=message|join|leave played=0|1   a cue (played: PlaySound took it)
//   neotest focus focused=0|1             after "focus"
//   neotest opened conversation=<room|direct:key> ok=0|1
//                                         a toast was clicked (or "notify-open")
//   neotest toast-click found=0|1         after "toast-click"
//   neotest desktop-shot path=<path> width= height= bytes=
//
// Commands:
//
//   focus on|off|auto          pretend the window has (or lost) focus; auto: the real one
//   notify post|report         post real toasts from now on (clearing earlier ones), or only report them
//   notify-open [conversation] what a click on the last toast (or on one for
//                              that conversation) does, without the click
//   toast-click                click the toast on screen (the real activation path)
//   desktop-shot <path>        a PNG of the whole screen (toasts, the taskbar)

using System.Runtime.InteropServices;
using Neo.Core;

namespace Neo.App;

public sealed partial class TestMode
{
    private string? _lastNoticeThread;

    partial void RegisterChat()
    {
        if (ChatDesktop.Current is { } desktop)
        {
            desktop.BadgeChanged += (n, ok) => Say("badge", ("count", n.ToString()), ("shown", ok ? "1" : "0"));
            desktop.EffectRun += (e, ok) =>
            {
                switch (e)
                {
                    case ChatEffect.Sound(var s):
                        Say("sound", ("kind", ChatDesktopLogic.Raw(s)), ("played", ok ? "1" : "0"));
                        break;
                    case ChatEffect.Notify(var n):
                        _lastNoticeThread = ChatDesktopLogic.Thread(n.Conversation);
                        Say("notify", ("kind", ChatDesktopLogic.Raw(n.Kind)), ("from", n.From), ("line", n.LineId.ToString()), ("posted", ok ? "1" : "0"));
                        break;
                }
            };
            desktop.NotificationOpened += (thread, ok) => Say("opened", ("conversation", thread.Length == 0 ? "-" : thread), ("ok", ok ? "1" : "0"));
        }
        else
        {
            Error("no chat desktop");
        }
        Command("focus", arg =>
        {
            if (ChatDesktop.Current is not { } d)
            {
                Error("no chat desktop");
                return;
            }
            d.FocusOverride = arg switch { "on" => true, "off" => false, _ => null };
            Say("focus", ("focused", _model.WindowFocused ? "1" : "0"));
        });
        Command("notify", arg =>
        {
            if (ChatDesktop.Current is not { } d)
            {
                Error("no chat desktop");
                return;
            }
            d.PostNotifications = arg == "post";
            // Starting to post: no toast of an earlier run may still be queued or on screen.
            var cleared = d.PostNotifications && d.ClearNotifications();
            Say("notify-mode", ("post", d.PostNotifications ? "1" : "0"), ("supported", ChatNotifier.Supported ? "1" : "0"),
                ("elevated", ChatNotifier.Elevated ? "1" : "0"), ("cleared", cleared ? "1" : "0"));
        });
        Command("notify-open", arg =>
        {
            if (ChatDesktop.Current is not { } d || (arg.Length == 0 ? _lastNoticeThread : arg) is not { } thread)
            {
                Error("notify-open: no notification yet");
                return;
            }
            d.Open(thread);
        });
        Command("toast-click", _ => Say("toast-click", ("found", ToastClick() ? "1" : "0")));
        Command("desktop-shot", DesktopShot);
    }

    // toast-click: the toast's own window (ShellExperienceHost's), clicked in
    // its middle, so the activation goes through Windows like a person's click.

    private static bool ToastClick()
    {
        var w = FindWindowW("Windows.UI.Core.CoreWindow", "New notification");
        // The window stays around (hidden) between toasts: only a visible one is a toast on screen.
        if (w == 0 || !IsWindowVisible(w) || !GetWindowRect(w, out var r) || r.Right <= r.Left) return false;
        var x = (r.Left + r.Right) / 2;
        // Above the middle: clear of the buttons a toast may have at the bottom.
        var y = r.Top + (r.Bottom - r.Top) / 3;
        if (!SetCursorPos(x, y)) return false;
        mouse_event(0x0002 /* LEFTDOWN */, 0, 0, 0, 0);
        mouse_event(0x0004 /* LEFTUP */, 0, 0, 0, 0);
        return true;
    }

    // desktop-shot: the virtual screen from the screen DC (toasts and the
    // taskbar are other processes' windows, which "shot" does not see).

    private void DesktopShot(string path)
    {
        if (path.Length == 0)
        {
            Error("usage: desktop-shot <path>");
            return;
        }
        if (CaptureScreen() is not { } image)
        {
            Error("desktop-shot: capture failed");
            return;
        }
        _ = Task.Run(() =>
        {
            try
            {
                var (ok, detail) = WindowShot.Save(image, path);
                return ok ? NeoTest.Line("desktop-shot", ("path", path), ("width", image.Width.ToString()), ("height", image.Height.ToString()), ("bytes", detail))
                    : NeoTest.Line("error", ("what", $"desktop-shot: {detail}"));
            }
            catch (Exception e)
            {
                return NeoTest.Line("error", ("what", $"desktop-shot: {e.Message}"));
            }
        }).ContinueWith(t => _io.Say(t.Result), TaskScheduler.FromCurrentSynchronizationContext());
    }

    private static RgbaImage? CaptureScreen()
    {
        int x = GetSystemMetrics(76), y = GetSystemMetrics(77), w = GetSystemMetrics(78), h = GetSystemMetrics(79);
        if (w < 1 || h < 1) return null;
        var screen = GetDC(0);
        var dc = CreateCompatibleDC(screen);
        var bmp = CreateCompatibleBitmap(screen, w, h);
        var old = SelectObject(dc, bmp);
        try
        {
            if (!BitBlt(dc, 0, 0, w, h, screen, x, y, 0x00CC0020 /* SRCCOPY */ | 0x40000000 /* CAPTUREBLT */)) return null;
            SelectObject(dc, old);
            var info = new ShotBitmapInfo { Size = 40, Width = w, Height = -h, Planes = 1, BitCount = 32 };
            var bgra = new byte[w * h * 4];
            if (GetDIBits(dc, bmp, 0, (uint)h, bgra, ref info, 0) != h) return null;
            for (var i = 0; i < bgra.Length; i += 4)
            {
                (bgra[i], bgra[i + 2]) = (bgra[i + 2], bgra[i]);
                bgra[i + 3] = 255;
            }
            return new RgbaImage(w, h, bgra);
        }
        finally
        {
            SelectObject(dc, old);
            DeleteObject(bmp);
            DeleteDC(dc);
            ReleaseDC(0, screen);
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ShotRect
    {
        public int Left, Top, Right, Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ShotBitmapInfo
    {
        public uint Size;
        public int Width;
        public int Height;
        public ushort Planes;
        public ushort BitCount;
        public uint Compression, SizeImage;
        public int XPelsPerMeter, YPelsPerMeter;
        public uint ClrUsed, ClrImportant;
        public uint Colors0, Colors1, Colors2;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern nint FindWindowW(string? className, string? windowName);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetWindowRect(nint hwnd, out ShotRect rect);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetCursorPos(int x, int y);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowVisible(nint hwnd);

    [DllImport("user32.dll")]
    private static extern void mouse_event(uint flags, int dx, int dy, uint data, nint extra);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    [DllImport("user32.dll")]
    private static extern nint GetDC(nint hwnd);

    [DllImport("user32.dll")]
    private static extern int ReleaseDC(nint hwnd, nint hdc);

    [DllImport("gdi32.dll")]
    private static extern nint CreateCompatibleDC(nint hdc);

    [DllImport("gdi32.dll")]
    private static extern nint CreateCompatibleBitmap(nint hdc, int w, int h);

    [DllImport("gdi32.dll")]
    private static extern nint SelectObject(nint hdc, nint obj);

    [DllImport("gdi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool BitBlt(nint dest, int x, int y, int w, int h, nint src, int sx, int sy, uint rop);

    [DllImport("gdi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DeleteObject(nint obj);

    [DllImport("gdi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DeleteDC(nint hdc);

    [DllImport("gdi32.dll")]
    private static extern int GetDIBits(nint hdc, nint bmp, uint start, uint lines, [Out] byte[] bits, ref ShotBitmapInfo info, uint usage);
}
