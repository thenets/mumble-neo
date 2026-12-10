// Lane 3.4's part of the test mode, the AppModel part: identity, link codes,
// the admin token (in Start's join), the info dialogs, for the suites'
// identity step. A port of macos/Sources/NeoTestMode/TestModeIdentity.swift, plus
// "serverinfo" and "userinfo" (what the info dialogs show, from the live
// engine). The dialogs and menus as drawn are the shell's (Windows:
// TestMode.Identity.cs: menu, press, menushot).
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
//   neotest dialog kind=<kind> window=<window id|->   a dialog opened (in the main window)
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
//   serverinfo            the server info dialog's rows, as data
//   userinfo <name>       the user info dialog's model, polled three times

using System.Globalization;
using Neo.Core;

namespace Neo.Shell;

public abstract partial class TestModeCore
{
    private string? _lastSelf;

    private void RegisterIdentityCore()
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
        Command("serverinfo", _ => ServerInfoLine());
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
        // A dialog inside the main window: give it a moment to open (and lay out).
        AppServices.After(1000, () => Say("dialog", ("kind", route.Kind), ("window", _model.Dialog is null ? "-" : WindowId)));
    }
}
