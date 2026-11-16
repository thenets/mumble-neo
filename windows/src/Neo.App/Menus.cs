// The context menus of the channel tree and the roster, and the title bar's
// Server and Whisper menus, as data. A port of macos/Sources/NeoUI/Menus.swift
// and MenuViews.swift (web/src/components/menus.ts and the menus of
// CommandBar.tsx): items are filtered (disabled or left out) by what the
// state knows of your permissions; the server still has the last word and a
// denied request shows as an error toast. MenuActions.Perform runs a pick;
// MenuBuilder draws entries as a MenuFlyout.

using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Neo.Core;

namespace Neo.App;

public abstract record MenuAction
{
    private MenuAction() { }

    public sealed record JoinChannel(uint Channel) : MenuAction;
    public sealed record ToggleListening(uint Channel) : MenuAction;
    public sealed record OpenDialog(DialogRoute Route) : MenuAction;
    public sealed record Command(ClientCommand Cmd) : MenuAction;
    public sealed record MessageUser(uint Session) : MenuAction;
    public sealed record Disconnect : MenuAction;
    public sealed record WhisperTarget(uint Target) : MenuAction;
    public sealed record WhisperTo(uint Session) : MenuAction;
    public sealed record OpenSettings : MenuAction;
}

public enum MenuKind { Item, Separator, Note, Radio, Checkbox }

public sealed record MenuEntry(
    string Label, MenuAction? Action, string? Hint = null, bool Disabled = false, bool Danger = false,
    MenuKind Kind = MenuKind.Item, bool Checked = false)
{
    public static readonly MenuEntry Separator = new("", null, Kind: MenuKind.Separator);

    public static MenuEntry Note(string label) => new(label, null, Disabled: true, Kind: MenuKind.Note);
}

public static class Menus
{
    public static List<MenuEntry> Channel(AppState s, uint channel)
    {
        if (s.Channels.Get(channel) is not { } ch || s.SelfUser is not { } me) return [];
        bool Can(uint p) => Reducer.Can(s, channel, p);
        var listening = me.Listening.Contains(channel);
        var write = Can(Perm.Write);
        var output = new List<MenuEntry>
        {
            new(me.Channel == channel ? "You are here" : "Join channel", new MenuAction.JoinChannel(channel),
                Disabled: me.Channel == channel || !ch.CanEnter),
            new(listening ? "Stop listening" : "Listen to channel", new MenuAction.ToggleListening(channel),
                Disabled: !listening && (me.Channel == channel || !Can(Perm.Listen))),
            MenuEntry.Separator,
            new("Create subchannel…", new MenuAction.OpenDialog(new DialogRoute.ChannelEdit(null, channel)),
                Disabled: !Can(Perm.MakeChannel) && !Can(Perm.MakeTempChannel)),
            new("Edit channel…", new MenuAction.OpenDialog(new DialogRoute.ChannelEdit(channel, null)), Disabled: !write),
            new("Link channels…", new MenuAction.OpenDialog(new DialogRoute.ChannelLink(channel)), Disabled: !Can(Perm.LinkChannel)),
            new("Access control…", new MenuAction.OpenDialog(new DialogRoute.Acl(channel)), Disabled: !write),
            MenuEntry.Separator,
        };
        if (ch.Parent is null) output.AddRange(Server(s));
        else output.Add(new("Remove channel", new MenuAction.Command(new ClientCommand.ChannelRemove(channel)), Disabled: !write, Danger: true));
        return output;
    }

    /// <summary>The server's own dialogs, as far as your permissions go.</summary>
    public static List<MenuEntry> Server(AppState s)
    {
        var output = new List<MenuEntry> { new("Server info…", new MenuAction.OpenDialog(new DialogRoute.ServerInfo())) };
        if (Reducer.Can(s, Neo.Core.Channel.RootId, Perm.Register))
            output.Add(new("Registered users…", new MenuAction.OpenDialog(new DialogRoute.RegisteredUsers())));
        if (Reducer.Can(s, Neo.Core.Channel.RootId, Perm.Ban))
            output.Add(new("Ban list…", new MenuAction.OpenDialog(new DialogRoute.BanList())));
        return output;
    }

    public static List<MenuEntry> User(AppState s, uint session)
    {
        if (s.Users.Get(session) is not { } u || s.SelfUser is not { } me) return [];
        var root = Neo.Core.Channel.RootId;
        var isSelf = session == me.Session;
        var muteDeafen = Reducer.Can(s, u.Channel, Perm.MuteDeafen);
        var resetContent = Reducer.Can(s, root, Perm.ResetUserContent);
        // Mumble's rule: suppressing (and lifting it) needs MuteDeafen in the user's channel.
        var suppress = new MenuEntry(u.Suppress ? "Unsuppress" : "Suppress",
            new MenuAction.Command(new ClientCommand.UserState(new UserStateChange(Session: isSelf ? null : session, Suppress: !u.Suppress))),
            Disabled: !muteDeafen);

        if (isSelf)
        {
            var mine = new List<MenuEntry>
            {
                new("Edit comment…", new MenuAction.OpenDialog(new DialogRoute.Comment(null))),
                new("Change avatar…", new MenuAction.OpenDialog(new DialogRoute.Avatar())),
                new(u.UserId is null ? "Register" : "Registered", new MenuAction.Command(new ClientCommand.Register()),
                    Disabled: u.UserId is not null || !(Reducer.Can(s, root, Perm.SelfRegister) || Reducer.Can(s, root, Perm.Register))),
                new("Identity and linked devices…", new MenuAction.OpenDialog(new DialogRoute.Identity())),
            };
            if (s.Config?.AllowRecording == true || u.Recording)
            {
                mine.Add(new(u.Recording ? "Stop recording" : "Start recording",
                    new MenuAction.Command(new ClientCommand.UserState(new UserStateChange(Recording: !u.Recording)))));
            }
            mine.Add(MenuEntry.Separator);
            mine.Add(new(u.PrioritySpeaker ? "Clear priority speaker" : "Priority speaker",
                new MenuAction.Command(new ClientCommand.UserState(new UserStateChange(PrioritySpeaker: !u.PrioritySpeaker))), Disabled: !muteDeafen));
            // Only offered when it applies: you cannot suppress yourself in Mumble either.
            if (u.Suppress) mine.Add(suppress);
            mine.Add(new("Information…", new MenuAction.OpenDialog(new DialogRoute.UserInfo(session))));
            return mine;
        }

        var output = new List<MenuEntry>
        {
            new("Send direct message", new MenuAction.MessageUser(session), Disabled: !Reducer.Can(s, u.Channel, Perm.TextMessage)),
            new("Local volume…", new MenuAction.OpenDialog(new DialogRoute.LocalVolume(session))),
            MenuEntry.Separator,
            new(u.Mute ? "Unmute" : "Mute",
                new MenuAction.Command(new ClientCommand.UserState(new UserStateChange(Session: session, Mute: !u.Mute))), Disabled: !muteDeafen),
            new(u.Deaf ? "Undeafen" : "Deafen",
                new MenuAction.Command(new ClientCommand.UserState(new UserStateChange(Session: session, Deaf: !u.Deaf))), Disabled: !muteDeafen),
            suppress,
            new(u.PrioritySpeaker ? "Clear priority speaker" : "Priority speaker",
                new MenuAction.Command(new ClientCommand.UserState(new UserStateChange(Session: session, PrioritySpeaker: !u.PrioritySpeaker))),
                Disabled: !muteDeafen),
            MenuEntry.Separator,
            new("Register", new MenuAction.Command(new ClientCommand.Register(session)),
                Disabled: u.UserId is not null || !Reducer.Can(s, root, Perm.Register)),
            new("Information…", new MenuAction.OpenDialog(new DialogRoute.UserInfo(session))),
        };
        if (u.Comment is not null || u.CommentHash is not null)
            output.Add(new("View comment…", new MenuAction.OpenDialog(new DialogRoute.Comment(session))));
        if (resetContent)
        {
            output.Add(new("Reset comment",
                new MenuAction.Command(new ClientCommand.UserState(new UserStateChange(Session: session, Comment: ""))),
                Disabled: u.Comment is null && u.CommentHash is null));
            output.Add(new("Reset avatar",
                new MenuAction.Command(new ClientCommand.UserState(new UserStateChange(Session: session, ResetAvatar: true))),
                Disabled: u.AvatarHash is null));
        }
        output.Add(MenuEntry.Separator);
        output.Add(new("Kick…", new MenuAction.OpenDialog(new DialogRoute.KickBan(session, false)), Disabled: !Reducer.Can(s, root, Perm.Kick), Danger: true));
        output.Add(new("Ban…", new MenuAction.OpenDialog(new DialogRoute.KickBan(session, true)), Disabled: !Reducer.Can(s, root, Perm.Ban), Danger: true));
        return output;
    }

    /// <summary>The title bar's Server menu (CommandBar.tsx useServerMenu).</summary>
    public static List<MenuEntry> ServerMenu(AppState s, string address) =>
    [
        .. Server(s),
        MenuEntry.Separator,
        new("Identity and linked devices…", new MenuAction.OpenDialog(new DialogRoute.Identity())),
        new("Encryption details…", new MenuAction.OpenDialog(new DialogRoute.Encryption())),
        new("Edit comment…", new MenuAction.OpenDialog(new DialogRoute.Comment(null))),
        new("Change avatar…", new MenuAction.OpenDialog(new DialogRoute.Avatar())),
        MenuEntry.Separator,
        new("Disconnect", new MenuAction.Disconnect(), Hint: address.Length == 0 ? null : address),
    ];

    /// <summary>
    /// The dialogs of a later milestone (moderation, ACLs, admin): their menu
    /// entries are seams that open nothing yet. The toast for one, or null for
    /// a dialog this build draws or stubs.
    /// </summary>
    public static string? LaterMilestone(DialogRoute d)
    {
        string what;
        switch (d)
        {
            case DialogRoute.ChannelEdit e: what = e.Channel is null ? "Creating channels" : "Editing channels"; break;
            case DialogRoute.ChannelLink: what = "Linking channels"; break;
            case DialogRoute.Acl: what = "Access control"; break;
            case DialogRoute.KickBan k: what = k.Ban ? "Banning" : "Kicking"; break;
            case DialogRoute.BanList: what = "The ban list"; break;
            case DialogRoute.RegisteredUsers: what = "The registered users list"; break;
            case DialogRoute.ServerStatus: what = "Server status"; break;
            default: return null;
        }
        return $"{what} comes in a later version of the Windows app; the web client has it today.";
    }

    /// <summary>The Whisper button's text: "Whisper", or the latched target.</summary>
    public static string WhisperLabel(VoiceTargetBinding? latched) =>
        latched is null ? "Whisper" : "Whisper: " + (latched.Label.Length == 0 ? $"target {latched.Id}" : latched.Label);

    /// <summary>The title bar's Whisper menu (CommandBar.tsx useWhisperMenu).</summary>
    public static List<MenuEntry> WhisperMenu(AppState s, IEnumerable<VoiceTargetBinding> bindings, uint target, uint? selected)
    {
        var output = new List<MenuEntry>
        {
            MenuEntry.Note("Hold a target’s key to talk only to it"),
            new("Your channel", new MenuAction.WhisperTarget(0), Hint: "normal talk", Kind: MenuKind.Radio, Checked: target == 0),
        };
        foreach (var b in bindings)
        {
            var hint = VoiceTargetEditing.Kind(b) + (b.Key.Length == 0 ? "" : $" · {KeyCodes.Label(b.Key)}");
            output.Add(new(b.Label.Length == 0 ? $"Target {b.Id}" : b.Label, new MenuAction.WhisperTarget((uint)b.Id), Hint: hint,
                Kind: MenuKind.Radio, Checked: target == (uint)b.Id));
        }
        output.Add(MenuEntry.Separator);
        if (selected is { } sel && sel != s.Session && s.Users.Get(sel) is { Fingerprint: not null } u)
            output.Add(new($"Whisper to {u.Name}", new MenuAction.WhisperTo(sel), Hint: "selected user"));
        output.Add(new("Edit voice targets…", new MenuAction.OpenDialog(new DialogRoute.VoiceTargets())));
        return output;
    }
}

public static class MenuActions
{
    /// <summary>Run a menu pick against the model.</summary>
    public static void Perform(MenuAction action, AppModel model, Action? openSettings = null)
    {
        switch (action)
        {
            case MenuAction.JoinChannel(var c): model.JoinChannel(c); break;
            case MenuAction.ToggleListening(var c): model.ToggleListening(c); break;
            case MenuAction.OpenDialog(var d):
                // Moderation and admin dialogs are a later milestone: their
                // entries are shown where the web shows them, and open nothing.
                if (Menus.LaterMilestone(d) is { } later) model.ShowToast(later);
                else model.OpenDialog(d);
                break;
            case MenuAction.Command(var cmd): _ = model.RunAsync(cmd); break;
            case MenuAction.MessageUser(var s):
                model.ChatTarget = ChatTarget.User(s);
                model.SelectedUser = s;
                break;
            case MenuAction.Disconnect: model.Disconnect(); break;
            case MenuAction.WhisperTarget(var t): model.WhisperTarget = t; break;
            case MenuAction.WhisperTo(var s): _ = model.WhisperToAsync(s); break;
            case MenuAction.OpenSettings: openSettings?.Invoke(); break;
        }
    }
}

/// <summary>Menu entries as WinUI menu items.</summary>
public static class MenuBuilder
{
    /// <summary>
    /// Fill a flyout with entries. pick runs a chosen entry (MenuActions.Perform
    /// unless the caller handles some itself, like the local volume popover).
    /// </summary>
    public static void Fill(IList<MenuFlyoutItemBase> items, IEnumerable<MenuEntry> entries, Action<MenuEntry> pick)
    {
        items.Clear();
        MenuEntry? prev = null;
        foreach (var e in entries)
        {
            // No leading, trailing or doubled separators (a filtered menu can leave them).
            if (e.Kind == MenuKind.Separator && (prev is null || prev.Kind == MenuKind.Separator)) continue;
            prev = e;
            items.Add(Item(e, pick));
        }
        if (items.Count > 0 && items[^1] is MenuFlyoutSeparator) items.RemoveAt(items.Count - 1);
    }

    private static MenuFlyoutItemBase Item(MenuEntry e, Action<MenuEntry> pick)
    {
        switch (e.Kind)
        {
            case MenuKind.Separator:
                return new MenuFlyoutSeparator();
            case MenuKind.Note:
                return new MenuFlyoutItem { Text = e.Label, IsEnabled = false, FontSize = 12 };
        }
        MenuFlyoutItem item = e.Kind switch
        {
            MenuKind.Radio => new RadioMenuFlyoutItem { IsChecked = e.Checked, GroupName = "neo" },
            MenuKind.Checkbox => new ToggleMenuFlyoutItem { IsChecked = e.Checked },
            _ => new MenuFlyoutItem(),
        };
        item.Text = e.Hint is null ? e.Label : $"{e.Label}";
        item.IsEnabled = !e.Disabled;
        if (e.Hint is not null) item.KeyboardAcceleratorTextOverride = e.Hint;
        if (e.Danger) item.Foreground = Brand.DangerBrush;
        item.Click += (_, _) =>
        {
            if (e.Action is not null) pick(e);
        };
        return item;
    }

    /// <summary>A flyout whose entries are computed each time it opens.</summary>
    public static MenuFlyout Dynamic(Func<IEnumerable<MenuEntry>> entries, Action<MenuEntry> pick)
    {
        var f = new MenuFlyout();
        f.Opening += (_, _) => Fill(f.Items, entries(), pick);
        return f;
    }

    /// <summary>A plain menu item.</summary>
    public static MenuFlyoutItem Item(string text, Action click, bool enabled = true)
    {
        var i = new MenuFlyoutItem { Text = text, IsEnabled = enabled };
        i.Click += (_, _) => click();
        return i;
    }

    public static MenuFlyoutItem Radio(string text, bool on, Action click, string group, string? hint = null)
    {
        var i = new RadioMenuFlyoutItem { Text = text, IsChecked = on, GroupName = group };
        if (hint is not null) i.KeyboardAcceleratorTextOverride = hint;
        i.Click += (_, _) => click();
        return i;
    }

    public static MenuFlyoutItem Header(string text) => new() { Text = text, IsEnabled = false, FontSize = 12 };
}
