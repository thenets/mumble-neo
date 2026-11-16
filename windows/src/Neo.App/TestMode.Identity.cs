// Lane 3.4's part of the test mode (TestMode.cs): identity, link codes, the
// admin token, the info dialogs and the context menus, for the VM suite's
// identity step. A port of macos/Sources/NeoApp/TestModeIdentity.swift, plus
// Windows-only words the step checks on Windows: "menu" (the permission
// filter as drawn), "press" (a dialog's button), "serverinfo" and "userinfo"
// (what the info dialogs show, from the live engine).
//
//   NEO_TEST_ADMIN_TOKEN=<token>   join with the admin bootstrap token
//   NEO_TEST_LINK_CODE=<code>      join redeeming an account link code
//
// Lines:
//
//   neotest self session=<n> name=<name> registered=0|1 user_id=<n|->
//                                  after each sync, and when your registration changes
//   neotest linkcode code=<code> expires_in=<s>
//   neotest keys count=<n> this=0|1 the account's keys; this: yours is among them
//   neotest admin register=0|1 ban=0|1 userlist=ok|<error code> count=<n>
//                                  root's Register and Ban bits (PermissionQuery),
//                                  and whether UserListGet (needs Register) works
//   neotest dialog kind=<kind> window=<HWND|->   a dialog opened (in the main window)
//   neotest menu kind=user|channel|off target=<name> open=0|1 items=<label>:<0|1>,…
//                                  a context menu opened on that row, as drawn
//                                  (labels with _ for spaces; 1 = enabled)
//   neotest pressed text=<label>     a button was pressed ("press")
//   neotest serverinfo name= version= protocol= hashes=<n> relay=0|1 online=<n/max> title=
//   neotest userinfo name= samples=<n> ping_ms= server_ping_ms= kbps= transport= registered=0|1 fingerprint=
//                                  three of the user info dialog's polls (2 s apart)
//
// Commands:
//
//   register              register yourself
//   linkcode              create a link code for another device
//   keys                  list your account's keys
//   admin                 the admin checks above
//   dialog <kind> [name]  open identity, encryption, serverInfo, classicWarning,
//                         or userInfo <user name>; "dialog off" closes it
//   menu user <name> | menu channel <name> | menu off
//                         open (close) the roster's context menu of that user
//                         or channel, as a right click would
//   menushot <path>       "shot" with the open menu's popup window laid over
//   press <label>         press the button reading <label> (in the open dialog first)
//   serverinfo            the server info dialog's rows, as data
//   userinfo <name>       the user info dialog's model, polled three times

using System.Globalization;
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
    private string? _lastSelf;
    private FlyoutBase? _openMenu;

    partial void JoinOptions(ref ConnectOptions options)
    {
        if (LaunchOptions.Value("NEO_TEST_ADMIN_TOKEN") is { Length: > 0 } t) options = options with { AdminToken = t };
        if (LaunchOptions.Value("NEO_TEST_LINK_CODE") is { Length: > 0 } c) options = options with { LinkCode = c };
    }

    partial void RegisterIdentity()
    {
        EngineEvents += e =>
        {
            switch (e)
            {
                // The model applies the event in its own handler: report on the next turn.
                case EngineEvent.Server { Event: ServerEvent.Sync }:
                    AppServices.After(0, () => ReportSelf(force: true));
                    break;
                case EngineEvent.Status { Value: ConnectionStatus.Idle }:
                    _lastSelf = null;
                    break;
            }
        };
        ModelChanges += name =>
        {
            if (name == nameof(AppModel.State)) ReportSelf(force: false);
        };
        Command("register", a => _ = RegisterAsync());
        Command("linkcode", a => _ = LinkCodeAsync());
        Command("keys", a => _ = KeysAsync());
        Command("admin", a => _ = AdminAsync());
        Command("dialog", OpenDialog);
        Command("menu", OpenMenu);
        Command("press", Press);
        Command("serverinfo", _ => ServerInfoLine());
        Command("menushot", MenuShot);
        Command("userinfo", arg => _ = UserInfoAsync(arg));
    }

    private void ServerInfoLine()
    {
        var s = _model.State;
        if (_model.ServerInfo is not { } i)
        {
            Error("serverinfo: not known (not connected?)");
            return;
        }
        var rows = ServerInfoRows.Server(i, s.Users.Count, s.Config, Reducer.Now());
        Say("serverinfo", ("name", i.Name.Length == 0 ? "-" : i.Name), ("version", i.Version.Length == 0 ? "-" : i.Version),
            ("protocol", i.InfoProtocol.ToString()), ("hashes", i.CertHashes.Count.ToString()), ("relay", i.HasRelay ? "1" : "0"),
            ("online", rows.First(r => r.Label == "Online").Value.Replace(" ", "")), ("title", ServerInfoRows.Title(s.Config, i)));
    }

    private async Task UserInfoAsync(string name)
    {
        if (_model.State.Users.Values.FirstOrDefault(u => u.Name == name) is not { } user)
        {
            Error($"no user named {name}");
            return;
        }
        var m = new UserInfoModel(_model, user.Session);
        for (var n = 0; n < 3; n++)
        {
            if (n > 0) await Task.Delay(TimeSpan.FromMilliseconds(UserInfoModel.RefreshMs));
            await m.RefreshAsync();
        }
        if (m.Stats is not { } st)
        {
            Error($"userinfo: {m.Error ?? "no statistics"}");
            return;
        }
        static string Num(double? v) => v is { } x ? x.ToString("F1", CultureInfo.InvariantCulture) : "-";
        var last = m.History.Samples.Count > 0 ? m.History.Samples[^1] : null;
        Say("userinfo", ("name", m.Name), ("samples", m.History.Samples.Count.ToString()), ("ping_ms", Num(last?.PingMs)),
            ("server_ping_ms", Num(last?.ServerPingMs)), ("kbps", Num(last?.Kbps)),
            ("transport", st.Transport?.ToString().ToLowerInvariant() ?? "-"), ("registered", st.Registered ? "1" : "0"),
            ("fingerprint", st.Fingerprint.Length == 0 ? "-" : st.Fingerprint));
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

    private void ReportSelf(bool force)
    {
        if (_model.SelfUser is not { } me || !_model.State.Synced) return;
        var line = $"{me.Session} {me.Name} {me.UserId?.ToString() ?? "-"}";
        if (!force && line == _lastSelf) return;
        _lastSelf = line;
        Say("self", ("session", me.Session.ToString()), ("name", me.Name), ("registered", me.UserId is null ? "0" : "1"),
            ("user_id", me.UserId?.ToString() ?? "-"));
    }

    private async Task RegisterAsync()
    {
        if (await _model.Engine.SendAsync(new ClientCommand.Register()) is CommandResult.Failure f)
            Error($"register:{f.Error.Code.RawValue()}");
    }

    private async Task LinkCodeAsync()
    {
        switch (await _model.Engine.SendAsync(new ClientCommand.KeyLinkCreate()))
        {
            case CommandResult.Success { Reply: CommandReply.KeyLinkCode c }:
                Say("linkcode", ("code", c.Code.Code), ("expires_in", ((long)Math.Round((c.Code.ExpiresAt - Reducer.Now()) / 1000)).ToString()));
                break;
            case CommandResult.Failure f:
                Error($"linkcode:{f.Error.Code.RawValue()}");
                break;
            default:
                Error("linkcode:unexpected");
                break;
        }
    }

    private async Task KeysAsync()
    {
        var mine = (await _model.Engine.IdentityAsync())?.Fingerprint;
        switch (await _model.Engine.SendAsync(new ClientCommand.KeyList()))
        {
            case CommandResult.Success { Reply: CommandReply.Keys k }:
                Say("keys", ("count", k.Fingerprints.Count.ToString()), ("this", k.Fingerprints.Contains(mine ?? "") ? "1" : "0"));
                break;
            case CommandResult.Failure f:
                Error($"keys:{f.Error.Code.RawValue()}");
                break;
            default:
                Error("keys:unexpected");
                break;
        }
    }

    private async Task AdminAsync()
    {
        var register = "0";
        var ban = "0";
        if (await _model.Engine.SendAsync(new ClientCommand.PermissionQuery(Channel.RootId)) is CommandResult.Success { Reply: CommandReply.Permission p })
        {
            register = (p.Permissions & Perm.Register) != 0 ? "1" : "0";
            ban = (p.Permissions & Perm.Ban) != 0 ? "1" : "0";
        }
        switch (await _model.Engine.SendAsync(new ClientCommand.UserListGet()))
        {
            case CommandResult.Success { Reply: CommandReply.Users u }:
                Say("admin", ("register", register), ("ban", ban), ("userlist", "ok"), ("count", u.List.Count.ToString()));
                break;
            case CommandResult.Failure f:
                Say("admin", ("register", register), ("ban", ban), ("userlist", f.Error.Code.RawValue()), ("count", "0"));
                break;
            default:
                Say("admin", ("register", register), ("ban", ban), ("userlist", "unexpected"), ("count", "0"));
                break;
        }
    }

    private void OpenDialog(string arg)
    {
        var parts = arg.Split(' ', 2, StringSplitOptions.RemoveEmptyEntries);
        var kind = parts.Length > 0 ? parts[0] : "";
        DialogRoute? route = kind switch
        {
            "off" => null,
            "identity" => new DialogRoute.Identity(),
            "encryption" => new DialogRoute.Encryption(),
            "serverInfo" => new DialogRoute.ServerInfo(),
            "classicWarning" => new DialogRoute.ClassicWarning(),
            "userInfo" => _model.State.Users.Values.FirstOrDefault(u => u.Name == (parts.Length > 1 ? parts[1] : "")) is { } u
                ? new DialogRoute.UserInfo(u.Session) : null,
            _ => null,
        };
        if (kind == "off")
        {
            _model.CloseDialog();
            Say("dialog", ("kind", "off"), ("window", "-"));
            return;
        }
        if (route is null)
        {
            Error($"no dialog {arg}");
            return;
        }
        _model.OpenDialog(route);
        // A ContentDialog inside the main window: give it a moment to open (and lay out).
        AppServices.After(1000, () => Say("dialog", ("kind", route.Kind), ("window", _model.Dialog is null ? "-" : _hwnd.ToString())));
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

    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    private struct WinRect
    {
        public int Left, Top, Right, Bottom;
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    private static extern bool EnumWindows(EnumWindowsProc proc, nint lParam);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    private static extern bool IsWindowVisible(nint hwnd);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(nint hwnd, out uint pid);

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    private static extern bool GetWindowRect(nint hwnd, out WinRect rect);
}
