// Lane 3.4's part of the test mode (TestMode.swift): identity, link codes,
// the admin token and the info dialogs, for the VM suite's identity step.
//
//   NEO_TEST_ADMIN_TOKEN=<token>   join with the admin bootstrap token
//   NEO_TEST_LINK_CODE=<code>      join redeeming an account link code
//
// stdout:
//
//   neotest self session=<n> name=<name> registered=0|1 user_id=<n|->
//                                  after each sync, and when your registration changes
//   neotest linkcode code=<code> expires_in=<s>
//   neotest keys count=<n> this=0|1 the account's keys; this: yours is among them
//   neotest admin register=0|1 ban=0|1 userlist=ok|<error code> count=<n>
//                                  root's Register and Ban bits (PermissionQuery),
//                                  and whether UserListGet (needs Register) works
//   neotest dialog kind=<kind> window=<CGWindowID|->   a dialog sheet opened
//
// stdin:
//
//   register              register yourself
//   linkcode              create a link code for another device
//   keys                  list your account's keys
//   admin                 the admin checks above
//   dialog <kind> [name]  open identity, encryption, serverInfo, classicWarning,
//                         or userInfo <user name>; "dialog off" closes it

import AppKit
import Foundation
import NeoKit

@MainActor
final class TestModeIdentity {
    private let model: AppModel
    private var subscription: EngineSubscription?
    private var lastSelf: String?

    init(model: AppModel) {
        self.model = model
        subscription = model.engine.subscribe { [weak self] e in self?.event(e) }
    }

    /// The join's options with the token or code from the environment.
    static func joinOptions(_ o: ConnectOptions) -> ConnectOptions {
        var o = o
        if let t = LaunchOptions.value("NEO_TEST_ADMIN_TOKEN"), !t.isEmpty { o.adminToken = t }
        if let c = LaunchOptions.value("NEO_TEST_LINK_CODE"), !c.isEmpty { o.linkCode = c }
        return o
    }

    private func say(_ word: String, _ fields: KeyValuePairs<String, String> = [:]) { TestMode.say(word, fields) }

    private func event(_ e: EngineEvent) {
        // AppModel subscribed first, so its state already includes the event.
        switch e {
        case .server(.sync): reportSelf(force: true)
        case .server(.userState): reportSelf(force: false)
        case .status(.idle): lastSelf = nil
        default: break
        }
    }

    private func reportSelf(force: Bool) {
        guard let me = model.selfUser else { return }
        let line = "\(me.session) \(me.name) \(me.userId.map(String.init) ?? "-")"
        if !force && line == lastSelf { return }
        lastSelf = line
        say("self", [
            "session": "\(me.session)", "name": me.name, "registered": me.userId == nil ? "0" : "1",
            "user_id": me.userId.map(String.init) ?? "-",
        ])
    }

    func command(_ word: String, _ arg: String) {
        switch word {
        case "register":
            Task {
                if case .failure(let e) = await model.engine.send(.register()) { say("error", ["what": "register:\(e.code.rawValue)"]) }
            }
        case "linkcode":
            Task {
                switch await model.engine.send(.keyLinkCreate) {
                case .success(.keyLinkCode(let c)):
                    say("linkcode", ["code": c.code, "expires_in": "\(Int(((c.expiresAt - Reducer.now()) / 1000).rounded()))"])
                case .failure(let e): say("error", ["what": "linkcode:\(e.code.rawValue)"])
                default: say("error", ["what": "linkcode:unexpected"])
                }
            }
        case "keys":
            Task {
                let mine = await model.engine.identity()?.fingerprint
                switch await model.engine.send(.keyList()) {
                case .success(.keys(let k)): say("keys", ["count": "\(k.count)", "this": k.contains { $0 == mine } ? "1" : "0"])
                case .failure(let e): say("error", ["what": "keys:\(e.code.rawValue)"])
                default: say("error", ["what": "keys:unexpected"])
                }
            }
        case "admin":
            Task {
                var register = "0"
                var ban = "0"
                if case .success(.permission(_, let p)) = await model.engine.send(.permissionQuery(channel: rootChannel)) {
                    register = p & Perm.register != 0 ? "1" : "0"
                    ban = p & Perm.ban != 0 ? "1" : "0"
                }
                switch await model.engine.send(.userListGet) {
                case .success(.users(let u)): say("admin", ["register": register, "ban": ban, "userlist": "ok", "count": "\(u.count)"])
                case .failure(let e): say("admin", ["register": register, "ban": ban, "userlist": e.code.rawValue, "count": "0"])
                default: say("admin", ["register": register, "ban": ban, "userlist": "unexpected", "count": "0"])
                }
            }
        case "dialog":
            openDialog(arg)
        default:
            say("error", ["what": "unknown command \(word)"])
        }
    }

    private func openDialog(_ arg: String) {
        let parts = arg.split(separator: " ", maxSplits: 1).map(String.init)
        let kind = parts.first ?? ""
        let route: DialogRoute?
        switch kind {
        case "off":
            model.closeDialog()
            say("dialog", ["kind": "off", "window": "-"])
            return
        case "identity": route = .identity
        case "encryption": route = .encryption
        case "serverInfo": route = .serverInfo
        case "classicWarning": route = .classicWarning
        case "userInfo":
            let name = parts.count > 1 ? parts[1] : ""
            route = model.state.users.values.first { $0.name == name }.map { .userInfo(session: $0.session) }
        default: route = nil
        }
        guard let route else {
            say("error", ["what": "no dialog \(arg)"])
            return
        }
        model.openDialog(route)
        // The sheet is its own window; give SwiftUI a moment to put it up.
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in
            let sheet = NSApp.windows.first { $0.isSheet && $0.isVisible }
            self?.say("dialog", ["kind": route.kind, "window": sheet.map { "\($0.windowNumber)" } ?? "-"])
        }
    }
}
