// Lane 3.4's part of the test mode, the Linux part (the Windows
// TestMode.Identity.cs): the context menus and dialogs as drawn, for the VM
// suite's identity step. The model's words and the info dialogs' data are
// Neo.Shell's TestModeCore.Identity.cs.
//
//   neotest menu kind=user|channel|off target=<name> open=0|1 items=<label>:<0|1>,…
//                                  a context menu opened on that row, as drawn
//                                  (labels with _ for spaces; 1 = enabled)
//   neotest pressed text=<label>   a button was pressed ("press")
//
//   menu user <name> | menu channel <name> | menu off
//                         open (close) the channel tree's context menu of that
//                         user or channel, as a right click would
//   menushot <path>       "shot" with the open popovers laid over (answered as a
//                         shot line with layers=<n>)
//   press <label>         press the button reading <label> (in the open dialog first)

using Neo.Core;

namespace Neo.Linux.App;

public sealed partial class TestMode
{
    private Gtk.Popover? _openMenu;

    partial void RegisterIdentity()
    {
        Command("menu", OpenMenu);
        Command("press", Press);
        Command("menushot", path => Shot(path, "menushot", withPopovers: true, sayLayers: true));
        Command("dialog-size", _ => DialogSize());
    }

    /// <summary>
    /// neotest dialog-size width= height= window_width= window_height= content_height=:
    /// the open AdwDialog as allocated, against the window, and its body's natural
    /// height (what it would take to show it all; "-" when no dialog is up).
    /// </summary>
    private void DialogSize()
    {
        if (Main is not { } main || main.Window.VisibleDialog is not { } d)
        {
            Say("dialog-size", ("width", "-"), ("height", "-"), ("window_width", "-"), ("window_height", "-"), ("content_height", "-"));
            return;
        }
        var w = main.Window;
        var content = main.Dialogs.OpenBody?.Root;
        var natural = 0;
        if (content is not null)
        {
            content.Measure(Gtk.Orientation.Vertical, Math.Max(1, content.GetWidth()), out _, out natural, out _, out _);
        }
        // The dialog's child (the frame's toolbar view) is the sheet as drawn; the AdwDialog itself may span the window.
        var sheet = (Gtk.Widget?)d.Child ?? d;
        Say("dialog-size", ("width", sheet.GetWidth().ToString()), ("height", sheet.GetHeight().ToString()),
            ("window_width", w.GetWidth().ToString()), ("window_height", w.GetHeight().ToString()),
            ("content_height", content is null ? "-" : natural.ToString()));
    }

    /// <summary>Press a button by its text, as a click would: the open dialog's first (Settings, a route dialog), then the window's.</summary>
    private void Press(string text)
    {
        if (Main is not { } main)
        {
            Error("press: no window");
            return;
        }
        var scopes = new List<Gtk.Widget>();
        if (main.Window.VisibleDialog is { } dialog) scopes.Add(dialog);
        scopes.AddRange(WindowShot.OpenPopovers(main.Window));
        scopes.Add(main.Window);
        foreach (var scope in scopes)
        {
            if (ButtonReading(scope, text) is not { } b) continue;
            if (!b.Sensitive)
            {
                Error($"press: {text} is disabled");
                return;
            }
            b.Activate();
            Say("pressed", ("text", text));
            return;
        }
        Error($"press: no button {text}");
    }

    private static Gtk.Button? ButtonReading(Gtk.Widget root, string text) =>
        WindowShot.Tree(root).OfType<Gtk.Button>().FirstOrDefault(b => b.GetMapped() && WindowShot.Texts(b).Contains(text));

    private void OpenMenu(string arg)
    {
        var parts = arg.Split(' ', 2, StringSplitOptions.RemoveEmptyEntries);
        var kind = parts.Length > 0 ? parts[0] : "";
        var name = parts.Length > 1 ? parts[1] : "";
        // A context menu is released once it closes (MenuPopover.ShowAt,
        // GirLifetime): touch only one that is still open.
        if (_openMenu is { } was)
        {
            _openMenu = null;
            was.Popdown();
        }
        if (kind == "off")
        {
            Say("menu", ("kind", "off"), ("target", "-"), ("items", "-"));
            return;
        }
        uint id;
        uint permsFor;
        switch (kind)
        {
            case "user" when _model.State.Users.Values.FirstOrDefault(u => u.Name == name) is { } u:
                id = u.Session;
                permsFor = u.Channel;
                break;
            case "channel" when ChannelNamed(name) is { } ch:
                id = ch.Id;
                permsFor = ch.Id;
                break;
            case "channel":
                return; // ChannelNamed said why
            default:
                Error($"usage: menu user|channel <name> | menu off ({arg})");
                return;
        }
        // The menus ask for permissions as they open; ask first, so the menu is
        // drawn with what the server answers, as a second right click would.
        _model.EnsurePermissions(Channel.RootId);
        _model.EnsurePermissions(permsFor);
        Gtk.Popover? Open()
        {
            if (Main?.Workspace?.Sidebar.OpenMenu(kind == "user", id) is not { } m) return null;
            _openMenu = m;
            var opened = Environment.TickCount64;
            var activeAtOpen = Main?.Window.IsActive == true;
            m.OnClosed += (_, _) =>
            {
                if (ReferenceEquals(_openMenu, m))
                {
                    _openMenu = null;
                    // Not closed by "menu" itself: say how (diagnostics for a menu dismissed as it opens).
                    Say("menu-closed", ("kind", kind), ("target", name), ("after_ms", (Environment.TickCount64 - opened).ToString()),
                        ("active_at_open", activeAtOpen ? "1" : "0"), ("active", Main?.Window.IsActive == true ? "1" : "0"));
                }
            };
            return m;
        }
        void Report(Gtk.Popover m)
        {
            var open = ReferenceEquals(_openMenu, m) && m.GetMapped();
            Say("menu", ("kind", kind), ("target", name), ("open", open ? "1" : "0"), ("items", open ? MenuSummary(m) : "-"),
                ("active", Main?.Window.IsActive == true ? "1" : "0"));
        }
        AppServices.After(700, () =>
        {
            if (Open() is not { } menu)
            {
                Error($"menu: no row for {kind} {name}");
                return;
            }
            AppServices.After(300, () =>
            {
                // NEO_TEST_MENU_RETRY=0 reports a dismissed menu as it is.
                if (ReferenceEquals(_openMenu, menu) || LaunchOptions.Value("NEO_TEST_MENU_RETRY") == "0")
                {
                    Report(menu);
                    return;
                }
                // Dismissed as it opened: seen once (the admin's user menu, a
                // full gate in Nov 2026), not reproduced since. Ruled out in the
                // VM: the tree rebuilding under it, the permission
                // answers, the window losing, gaining or lacking focus, a
                // minimise, another instance's or app's window, a notification,
                // CPU load (the menu maps at once, in under 12 ms); three identity
                // runs without this retry kept every menu. It says menu-closed
                // (with the window's focus) when it happens. Open it again, once,
                // as a second right click would (a closed menu is released).
                if (Open() is not { } again)
                {
                    Report(menu);
                    return;
                }
                AppServices.After(300, () => Report(again));
            });
        });
    }

    /// <summary>"Label:1,Other:0" for the items as drawn (1 = enabled; separators and headings left out).</summary>
    private static string MenuSummary(Gtk.Popover menu)
    {
        var items = WindowShot.Tree(menu).OfType<Gtk.Button>().Where(b => b.HasCssClass("neo-menu-item"))
            .Select(b => (Label: WindowShot.Texts(b).FirstOrDefault() ?? "?", b.Sensitive))
            .Select(i => $"{i.Label.Replace(' ', '_').Replace(',', '_')}:{(i.Sensitive ? 1 : 0)}");
        var s = string.Join(",", items);
        return s.Length == 0 ? "-" : s;
    }
}
