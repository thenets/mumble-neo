// Test mode's chat half (Phase 3 lane 1), the desktop's part on Linux (the
// Windows TestMode.Chat.cs). The model's words (say, dm; the chat, sent and
// unread lines) are Neo.Shell's TestModeCore.Chat.cs.
//
//   neotest badge count=<n> shown=0|1     the launcher badge (shown: the desktop took it)
//   neotest notify kind=direct|mention from=<name> line=<id> posted=0|1
//                                         a notification (posted: one went out; test
//                                         mode posts none unless asked)
//   neotest sound kind=message|join|leave played=0|1   a cue (played: PulseAudio took it)
//   neotest focus focused=0|1             after "focus"
//   neotest notify-mode post=0|1 supported=0|1 elevated=0
//   neotest opened conversation=<room|direct:key> ok=0|1
//                                         a notification was clicked (or "notify-open")
//   neotest toast-click found=0|1         after "toast-click"
//   neotest desktop-shot path=<path> width= height= bytes=
//
//   focus on|off|auto          pretend the window has (or lost) focus; auto: the real one
//   notify post|report         post real notifications from now on, or only report them
//   notify-open [conversation] what a click on the last notification (or one for
//                              that conversation) does, without the click
//   toast-click                what gnome-shell does on a click of the last notification
//                              that went out: org.freedesktop.Application.ActivateAction
//                              ("open-conversation", its target) on the app's own D-Bus
//                              object, so the activation comes back through GApplication
//                              (found=0 when none went out or the call failed)
//   desktop-shot <path>        a PNG of the whole screen (the VM's neo-shot
//                              extension, org.mumbleneo.Shot, over the session bus)

using System.Diagnostics;
using Neo.Core;

namespace Neo.Linux.App;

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
            Say("notify-mode", ("post", d.PostNotifications ? "1" : "0"), ("supported", d.NotificationsSupported ? "1" : "0"), ("elevated", "0"));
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
        Command("toast-click", _ => ToastClick());
        Command("desktop-shot", DesktopShot);
    }

    private void ToastClick()
    {
        var gapp = _host.GApp;
        var target = ChatDesktop.Current?.LastPosted;
        var bus = gapp.GetDbusConnection()?.GetUniqueName();
        var path = gapp.GetDbusObjectPath();
        if (target is null || bus is null || path is null)
        {
            Say("toast-click", ("found", "0"));
            return;
        }
        // From another process, as gnome-shell calls it (a call to ourselves
        // would wait on the main loop it has to be answered on).
        var arg = $"[<'{target.Replace("\\", "\\\\").Replace("'", "\\'")}'>]";
        _ = Task.Run(() =>
        {
            try
            {
                var psi = new ProcessStartInfo("gdbus")
                {
                    ArgumentList =
                    {
                        "call", "--session", "--timeout", "10", "--dest", bus, "--object-path", path,
                        "--method", "org.freedesktop.Application.ActivateAction", Neo.Platform.Linux.Desktop.ChatNotifications.ActionName, arg, "{}",
                    },
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                };
                using var p = Process.Start(psi)!;
                var err = p.StandardError.ReadToEnd();
                p.WaitForExit(15000);
                if (p.ExitCode != 0) Log.Info($"toast-click: {err.Trim()}");
                return p.ExitCode == 0;
            }
            catch (Exception e)
            {
                Log.Error("toast-click", e);
                return false;
            }
        }).ContinueWith(t => Say("toast-click", ("found", t.Result ? "1" : "0")), TaskScheduler.FromCurrentSynchronizationContext());
    }

    private void DesktopShot(string path)
    {
        if (path.Length == 0)
        {
            Error("usage: desktop-shot <path>");
            return;
        }
        var full = Path.GetFullPath(path);
        _ = Task.Run(() =>
        {
            try
            {
                if (Path.GetDirectoryName(full) is { } dir) Directory.CreateDirectory(dir);
                var psi = new ProcessStartInfo("gdbus")
                {
                    ArgumentList =
                    {
                        "call", "--session", "--timeout", "30", "--dest", "org.mumbleneo.Shot", "--object-path", "/org/mumbleneo/Shot",
                        "--method", "org.mumbleneo.Shot.Screenshot", full,
                    },
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                };
                using var p = Process.Start(psi)!;
                var err = p.StandardError.ReadToEnd();
                p.WaitForExit(35000);
                if (p.ExitCode != 0 || !File.Exists(full)) return NeoTest.Line("error", ("what", $"desktop-shot: {err.Trim()}"));
                using var tex = Gdk.Texture.NewFromFilename(full);
                return NeoTest.Line("desktop-shot", ("path", path), ("width", tex.GetWidth().ToString()), ("height", tex.GetHeight().ToString()),
                    ("bytes", new FileInfo(full).Length.ToString()));
            }
            catch (Exception e)
            {
                return NeoTest.Line("error", ("what", $"desktop-shot: {e.Message}"));
            }
        }).ContinueWith(t => _io.Say(t.Result), TaskScheduler.FromCurrentSynchronizationContext());
    }
}
