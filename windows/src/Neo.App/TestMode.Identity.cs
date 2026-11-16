// Lane 3.4's part of the test mode (TestMode.cs), the Windows part: the
// context menus and dialogs as drawn, for the VM suite's identity step. The
// Mac's words and the info dialogs' data (register, linkcode, keys, admin,
// dialog, serverinfo, userinfo; the self line; NEO_TEST_ADMIN_TOKEN and
// NEO_TEST_LINK_CODE) are Neo.Shell's TestModeCore.Identity.cs.
//
// Lines:
//
//   neotest menu kind=user|channel|off target=<name> open=0|1 items=<label>:<0|1>,…
//                                  a context menu opened on that row, as drawn
//                                  (labels with _ for spaces; 1 = enabled)
//   neotest pressed text=<label>     a button was pressed ("press")
//
// Commands:
//
//   menu user <name> | menu channel <name> | menu off
//                         open (close) the roster's context menu of that user
//                         or channel, as a right click would
//   menushot <path>       "shot" with the open menu's popup window laid over
//   press <label>         press the button reading <label> (in the open dialog first)

using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Automation.Provider;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Neo.Core;

namespace Neo.App;

public sealed partial class TestMode
{
    private FlyoutBase? _openMenu;

    partial void RegisterIdentity()
    {
        Command("menu", OpenMenu);
        Command("press", Press);
        Command("menushot", MenuShot);
    }

    /// <summary>Press a button by its text, as a click would: the open dialog's first, then the window's.</summary>
    private void Press(string text)
    {
        if (global::Neo.App.App.Current.Main?.Content is not FrameworkElement root || root.XamlRoot is null)
        {
            Error("press: no window");
            return;
        }
        var scopes = VisualTreeHelper.GetOpenPopupsForXamlRoot(root.XamlRoot).Select(p => p.Child).OfType<DependencyObject>().Append(root);
        foreach (var scope in scopes)
        {
            if (ButtonReading(scope, text) is not { } b) continue;
            if (!b.IsEnabled)
            {
                Error($"press: {text} is disabled");
                return;
            }
            ((IInvokeProvider)new ButtonAutomationPeer(b)).Invoke();
            Say("pressed", ("text", text));
            return;
        }
        Error($"press: no button {text}");
    }

    private static Button? ButtonReading(DependencyObject node, string text)
    {
        if (node is Button b && (b.Content as string == text || (b.Content is DependencyObject c && HasText(c, text)))) return b;
        var n = VisualTreeHelper.GetChildrenCount(node);
        for (var i = 0; i < n; i++)
        {
            if (ButtonReading(VisualTreeHelper.GetChild(node, i), text) is { } found) return found;
        }
        return null;
    }

    private void OpenMenu(string arg)
    {
        var parts = arg.Split(' ', 2, StringSplitOptions.RemoveEmptyEntries);
        var kind = parts.Length > 0 ? parts[0] : "";
        var name = parts.Length > 1 ? parts[1] : "";
        _openMenu?.Hide();
        _openMenu = null;
        if (kind == "off")
        {
            Say("menu", ("kind", "off"), ("target", "-"), ("items", "-"));
            return;
        }
        string label;
        uint permsFor;
        switch (kind)
        {
            case "user" when _model.State.Users.Values.FirstOrDefault(u => u.Name == name) is { } u:
                label = u.Name;
                permsFor = u.Channel;
                break;
            case "channel" when ChannelNamed(name) is { } ch:
                // The sidebar shows the root as the server's name.
                label = ch.Parent is null && _model.State.Config?.ServerName is { Length: > 0 } sn ? sn : ch.Name;
                permsFor = ch.Id;
                break;
            case "channel":
                return; // ChannelNamed said why
            default:
                Error($"usage: menu user|channel <name> | menu off ({arg})");
                return;
        }
        // The rows ask for permissions as the menu opens; ask first, so the
        // menu is drawn with what the server answers, as a second right click would.
        _model.EnsurePermissions(Channel.RootId);
        _model.EnsurePermissions(permsFor);
        AppServices.After(700, () =>
        {
            if (global::Neo.App.App.Current.Main?.Content is not FrameworkElement root || RowWithMenu(root, label) is not { } row)
            {
                Error($"menu: no row for {kind} {name}");
                return;
            }
            var flyout = row.ContextFlyout;
            // Inside the main window where WinUI allows it (a MenuFlyout is
            // still a popup window of its own: "menushot" lays it over),
            // without the open animation, and in front: a light-dismiss
            // popup closes when its window is not the active one.
            flyout.ShouldConstrainToRootBounds = true;
            flyout.AreOpenCloseAnimationsEnabled = false;
            // Anchored on the window's root at the row's place, not on the
            // row: the sidebar redraws its rows (talking rings, permission
            // answers), and a flyout whose target leaves the tree closes.
            global::Neo.App.App.Current.Main?.Activate();
            var at = row.TransformToVisual(root).TransformPoint(new Windows.Foundation.Point(24, 12));
            flyout.ShowAt(root, new FlyoutShowOptions
            {
                Placement = FlyoutPlacementMode.BottomEdgeAlignedLeft,
                Position = at,
                ShowMode = FlyoutShowMode.Standard,
            });
            _openMenu = flyout;
            // The items are filled as it opens (MenuBuilder.Dynamic); read them once it is up.
            AppServices.After(300, () =>
                Say("menu", ("kind", kind), ("target", name), ("open", flyout.IsOpen ? "1" : "0"),
                    ("items", flyout is MenuFlyout mf ? MenuSummary(mf.Items) : "-")));
        });
    }

    /// <summary>"Label:1,Other:0" for the items as drawn (1 = enabled; separators left out).</summary>
    private static string MenuSummary(IEnumerable<MenuFlyoutItemBase> items) =>
        string.Join(",", items.OfType<MenuFlyoutItem>().Select(i => $"{i.Text.Replace(' ', '_').Replace(',', '_')}:{(i.IsEnabled ? 1 : 0)}"));

    /// <summary>The first element (in tree order) with a context menu that shows a TextBlock reading text.</summary>
    private static FrameworkElement? RowWithMenu(DependencyObject node, string text)
    {
        if (node is FrameworkElement { ContextFlyout: MenuFlyout } fe && HasText(fe, text)) return fe;
        var n = VisualTreeHelper.GetChildrenCount(node);
        for (var i = 0; i < n; i++)
        {
            if (RowWithMenu(VisualTreeHelper.GetChild(node, i), text) is { } found) return found;
        }
        return null;
    }

    private static bool HasText(DependencyObject node, string text)
    {
        if (node is TextBlock { Text: var t } && t == text) return true;
        var n = VisualTreeHelper.GetChildrenCount(node);
        for (var i = 0; i < n; i++)
        {
            if (HasText(VisualTreeHelper.GetChild(node, i), text)) return true;
        }
        return false;
    }

    /// <summary>
    /// "menushot &lt;path&gt;": "shot" plus the app's other visible top-level
    /// windows over it. A MenuFlyout is its own popup window (WinUI's windowed
    /// popups), which PrintWindow of the main window leaves out; each one is
    /// printed and laid over at its place. Answers like "shot".
    /// </summary>
    private void MenuShot(string path)
    {
        if (path.Length == 0 || WindowShot.Capture(_hwnd) is not { } image || !GetWindowRect(_hwnd, out var main))
        {
            Error("menushot: PrintWindow failed");
            return;
        }
        var pid = (uint)Environment.ProcessId;
        var others = new List<nint>();
        EnumWindows((h, _) =>
        {
            if (h != _hwnd && IsWindowVisible(h) && GetWindowThreadProcessId(h, out var p) != 0 && p == pid) others.Add(h);
            return true;
        }, 0);
        others.Reverse(); // EnumWindows is top first: lay the bottom one first
        foreach (var h in others)
        {
            if (!GetWindowRect(h, out var r) || WindowShot.Capture(h) is not { } top) continue;
            for (var y = 0; y < top.Height; y++)
            {
                var dy = r.Top - main.Top + y;
                if (dy < 0 || dy >= image.Height) continue;
                for (var x = 0; x < top.Width; x++)
                {
                    var dx = r.Left - main.Left + x;
                    if (dx < 0 || dx >= image.Width) continue;
                    top.Pixel(x, y).CopyTo(image.Pixel(dx, dy));
                }
            }
        }
        var layers = others.Count;
        _ = Task.Run(() =>
        {
            try
            {
                var (ok, detail) = WindowShot.Save(image, path);
                return ok ? NeoTest.Line("shot", ("path", path), ("width", image.Width.ToString()), ("height", image.Height.ToString()),
                        ("bytes", detail), ("layers", layers.ToString()))
                    : NeoTest.Line("error", ("what", $"menushot: {detail}"));
            }
            catch (Exception e)
            {
                return NeoTest.Line("error", ("what", $"menushot: {e.Message}"));
            }
        }).ContinueWith(t => _io.Say(t.Result), TaskScheduler.FromCurrentSynchronizationContext());
    }

    private delegate bool EnumWindowsProc(nint hwnd, nint lParam);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    private static extern bool EnumWindows(EnumWindowsProc proc, nint lParam);


    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(nint hwnd, out uint pid);
}
