// The context menus of the channel tree and the roster, and the toolbar's
// Server and Whisper menus, as data. A port of web/src/components/menus.ts
// and the menus of CommandBar.tsx: items are filtered (disabled or left out)
// by what the state knows of your permissions; the server still has the last
// word and a denied request shows as an error toast.
//
// Pure: each builder takes the state and returns entries whose actions are
// values (MenuAction), so the permission filter is unit-tested without a UI.
// MenuActions.perform runs them against an AppModel.

import Foundation
import NeoKit

public enum MenuAction: Equatable, Sendable {
    case joinChannel(ChannelID)
    case toggleListening(ChannelID)
    case openDialog(DialogRoute)
    case command(ClientCommand)
    case messageUser(SessionID)
    case disconnect
    case whisperTarget(UInt32)
    case whisperTo(SessionID)
    case openSettings
}

public struct MenuEntry: Equatable, Sendable, Identifiable {
    public enum Kind: Equatable, Sendable {
        case item
        case separator
        /// A line of text, not selectable.
        case note
        case radio(checked: Bool)
        case checkbox(checked: Bool)
    }
    public var id: Int = 0
    public var kind: Kind
    public var label: String
    public var hint: String?
    public var disabled: Bool
    public var danger: Bool
    public var action: MenuAction?

    public init(_ label: String, hint: String? = nil, disabled: Bool = false, danger: Bool = false, kind: Kind = .item, action: MenuAction?) {
        self.kind = kind
        self.label = label
        self.hint = hint
        self.disabled = disabled
        self.danger = danger
        self.action = action
    }

    public static let separator = MenuEntry("", kind: .separator, action: nil)
    public static func note(_ label: String) -> MenuEntry { MenuEntry(label, disabled: true, kind: .note, action: nil) }

    public var isSeparator: Bool { kind == .separator }
}

/// Number the entries (stable ids for SwiftUI and the toolbar's NSMenu tags).
func numbered(_ entries: [MenuEntry]) -> [MenuEntry] {
    entries.enumerated().map { i, e in
        var x = e
        x.id = i
        return x
    }
}

public enum Menus {
    /// What the channel menus need beyond the app state.
    public static func channel(_ s: AppState, _ channel: ChannelID) -> [MenuEntry] {
        guard let ch = s.channels[channel], let me = s.selfUser else { return [] }
        let can = { (p: UInt32) in Reducer.can(s, channel, p) }
        let listening = me.listening.contains(channel)
        let write = can(Perm.write)
        var out: [MenuEntry] = [
            MenuEntry(
                me.channel == channel ? "You are here" : "Join channel", disabled: me.channel == channel || !ch.canEnter,
                action: .joinChannel(channel)),
            MenuEntry(
                listening ? "Stop listening" : "Listen to channel",
                disabled: !listening && (me.channel == channel || !can(Perm.listen)), action: .toggleListening(channel)),
            .separator,
            MenuEntry(
                "Create subchannel…", disabled: !can(Perm.makeChannel) && !can(Perm.makeTempChannel),
                action: .openDialog(.channelEdit(channel: nil, parent: channel))),
            MenuEntry("Edit channel…", disabled: !write, action: .openDialog(.channelEdit(channel: channel, parent: nil))),
            MenuEntry("Link channels…", disabled: !can(Perm.linkChannel), action: .openDialog(.channelLink(channel: channel))),
            MenuEntry("Access control…", disabled: !write, action: .openDialog(.acl(channel: channel))),
            .separator,
        ]
        if ch.parent == nil {
            out += server(s)
        } else {
            out.append(MenuEntry("Remove channel", disabled: !write, danger: true, action: .command(.channelRemove(channel: channel))))
        }
        return numbered(out)
    }

    /// The server's own dialogs, as far as your permissions go.
    public static func server(_ s: AppState) -> [MenuEntry] {
        var out = [MenuEntry("Server info…", action: .openDialog(.serverInfo))]
        if Reducer.can(s, rootChannel, Perm.register) { out.append(MenuEntry("Registered users…", action: .openDialog(.registeredUsers))) }
        if Reducer.can(s, rootChannel, Perm.ban) { out.append(MenuEntry("Ban list…", action: .openDialog(.banList))) }
        return out
    }

    public static func user(_ s: AppState, _ session: SessionID) -> [MenuEntry] {
        guard let u = s.users[session], let me = s.selfUser else { return [] }
        let isSelf = session == me.session
        let muteDeafen = Reducer.can(s, u.channel, Perm.muteDeafen)
        let resetContent = Reducer.can(s, rootChannel, Perm.resetUserContent)
        // Mumble's rule: suppressing (and lifting it) needs MuteDeafen in the user's channel.
        let suppress = MenuEntry(
            u.suppress ? "Unsuppress" : "Suppress", disabled: !muteDeafen,
            action: .command(.userState(UserStateChange(session: isSelf ? nil : session, suppress: !u.suppress))))

        if isSelf {
            var out: [MenuEntry] = [
                MenuEntry("Edit comment…", action: .openDialog(.comment(session: nil))),
                MenuEntry("Change avatar…", action: .openDialog(.avatar)),
                MenuEntry(
                    u.userId == nil ? "Register" : "Registered",
                    disabled: u.userId != nil || !(Reducer.can(s, rootChannel, Perm.selfRegister) || Reducer.can(s, rootChannel, Perm.register)),
                    action: .command(.register())),
                MenuEntry("Identity and linked devices…", action: .openDialog(.identity)),
            ]
            if s.config?.allowRecording == true || u.recording {
                out.append(MenuEntry(
                    u.recording ? "Stop recording" : "Start recording",
                    action: .command(.userState(UserStateChange(recording: !u.recording)))))
            }
            out.append(.separator)
            out.append(MenuEntry(
                u.prioritySpeaker ? "Clear priority speaker" : "Priority speaker", disabled: !muteDeafen,
                action: .command(.userState(UserStateChange(prioritySpeaker: !u.prioritySpeaker)))))
            // Only offered when it applies: you cannot suppress yourself in Mumble either.
            if u.suppress { out.append(suppress) }
            out.append(MenuEntry("Information…", action: .openDialog(.userInfo(session: session))))
            return numbered(out)
        }

        var out: [MenuEntry] = [
            MenuEntry("Send direct message", disabled: !Reducer.can(s, u.channel, Perm.textMessage), action: .messageUser(session)),
            MenuEntry("Local volume…", action: .openDialog(.localVolume(session: session))),
            .separator,
            MenuEntry(u.mute ? "Unmute" : "Mute", disabled: !muteDeafen, action: .command(.userState(UserStateChange(session: session, mute: !u.mute)))),
            MenuEntry(u.deaf ? "Undeafen" : "Deafen", disabled: !muteDeafen, action: .command(.userState(UserStateChange(session: session, deaf: !u.deaf)))),
            suppress,
            MenuEntry(
                u.prioritySpeaker ? "Clear priority speaker" : "Priority speaker", disabled: !muteDeafen,
                action: .command(.userState(UserStateChange(session: session, prioritySpeaker: !u.prioritySpeaker)))),
            .separator,
            MenuEntry("Register", disabled: u.userId != nil || !Reducer.can(s, rootChannel, Perm.register), action: .command(.register(session: session))),
            MenuEntry("Information…", action: .openDialog(.userInfo(session: session))),
        ]
        if u.comment != nil || u.commentHash != nil {
            out.append(MenuEntry("View comment…", action: .openDialog(.comment(session: session))))
        }
        if resetContent {
            out.append(MenuEntry(
                "Reset comment", disabled: u.comment == nil && u.commentHash == nil,
                action: .command(.userState(UserStateChange(session: session, comment: "")))))
            out.append(MenuEntry(
                "Reset avatar", disabled: u.avatarHash == nil,
                action: .command(.userState(UserStateChange(session: session, resetAvatar: true)))))
        }
        out.append(.separator)
        out.append(MenuEntry("Kick…", disabled: !Reducer.can(s, rootChannel, Perm.kick), danger: true, action: .openDialog(.kickBan(session: session, ban: false))))
        out.append(MenuEntry("Ban…", disabled: !Reducer.can(s, rootChannel, Perm.ban), danger: true, action: .openDialog(.kickBan(session: session, ban: true))))
        return numbered(out)
    }

    /// The toolbar's Server menu (CommandBar.tsx useServerMenu).
    public static func serverMenu(_ s: AppState, address: String) -> [MenuEntry] {
        numbered(
            server(s) + [
                .separator,
                MenuEntry("Identity and linked devices…", action: .openDialog(.identity)),
                MenuEntry("Encryption details…", action: .openDialog(.encryption)),
                MenuEntry("Edit comment…", action: .openDialog(.comment(session: nil))),
                MenuEntry("Change avatar…", action: .openDialog(.avatar)),
                .separator,
                MenuEntry("Disconnect", hint: address.isEmpty ? nil : address, action: .disconnect),
            ])
    }

    /// The dialogs of a later milestone (moderation, ACLs, admin): their
    /// menu entries are seams that open nothing in M1. The toast for one, or
    /// nil for a dialog this build draws or stubs.
    public static func laterMilestone(_ d: DialogRoute) -> String? {
        let what: String
        switch d {
        case .channelEdit(let channel, _): what = channel == nil ? "Creating channels" : "Editing channels"
        case .channelLink: what = "Linking channels"
        case .acl: what = "Access control"
        case .kickBan(_, let ban): what = ban ? "Banning" : "Kicking"
        case .banList: what = "The ban list"
        case .registeredUsers: what = "The registered users list"
        case .serverStatus: what = "Server status"
        default: return nil
        }
        return "\(what) comes in a later version of the Mac app; the web client has it today."
    }

    /// The Whisper button's text: "Whisper", or the latched target.
    public static func whisperLabel(_ latched: VoiceTargetBinding?) -> String {
        guard let latched else { return "Whisper" }
        return "Whisper: " + (latched.label.isEmpty ? "target \(latched.id)" : latched.label)
    }

    /// What a binding talks to, for the Whisper menu's hint.
    static func targetKind(_ b: VoiceTargetBinding) -> String {
        let shout = b.targets.contains { $0.channel != nil || $0.currentChannel }
        let whisper = b.targets.contains { $0.fingerprints?.isEmpty == false }
        return shout && whisper ? "shout + whisper" : shout ? "shout" : whisper ? "whisper" : "empty"
    }

    /// The toolbar's Whisper menu (CommandBar.tsx useWhisperMenu).
    public static func whisperMenu(_ s: AppState, bindings: [VoiceTargetBinding], target: UInt32, selected: SessionID?) -> [MenuEntry] {
        var out: [MenuEntry] = [
            .note("Hold a target’s key to talk only to it"),
            MenuEntry("Your channel", hint: "normal talk", kind: .radio(checked: target == 0), action: .whisperTarget(0)),
        ]
        for b in bindings {
            let hint = targetKind(b) + (b.key.isEmpty ? "" : " · \(KeyNames.label(b.key))")
            out.append(MenuEntry(
                b.label.isEmpty ? "Target \(b.id)" : b.label, hint: hint, kind: .radio(checked: target == UInt32(b.id)),
                action: .whisperTarget(UInt32(b.id))))
        }
        out.append(.separator)
        if let sel = selected, sel != s.session, let u = s.users[sel], u.fingerprint != nil {
            out.append(MenuEntry("Whisper to \(u.name)", hint: "selected user", action: .whisperTo(sel)))
        }
        out.append(MenuEntry("Edit voice targets…", action: .openDialog(.voiceTargets)))
        return numbered(out)
    }
}

/// KeyboardEvent.code names as people read them ("KeyF" -> "F").
public enum KeyNames {
    public static func label(_ code: String) -> String {
        if code.hasPrefix("Key"), code.count == 4 { return String(code.dropFirst(3)) }
        if code.hasPrefix("Digit"), code.count == 6 { return String(code.dropFirst(5)) }
        switch code {
        case "Space": return "Space"
        case "ShiftLeft", "ShiftRight": return "⇧"
        case "ControlLeft", "ControlRight": return "⌃"
        case "AltLeft", "AltRight": return "⌥"
        case "MetaLeft", "MetaRight": return "⌘"
        case "Backquote": return "`"
        default: return code
        }
    }
}
