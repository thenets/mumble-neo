// The identity dialog's state and actions (a port of
// web/src/components/dialogs/IdentityDialog.tsx): this Mac's key, registering
// yourself, a one-time link code to add another device to your account, and
// your account's keys (with a two-step remove).
//
// Bringing a web account over goes the other way: the web client creates the
// link code, and the Mac redeems it on the join form ("Admin token or account
// link code"), which sends it as ConnectOptions.linkCode.

import Foundation
import Observation

@MainActor
@Observable
public final class IdentityModel {
    /// Your account's key fingerprints (nil until loaded, or while unregistered).
    public private(set) var keys: [String]?
    public private(set) var keysError: String?
    /// The last link code created.
    public private(set) var code: KeyLinkCode?
    /// The key whose Remove was pressed once (the second press removes it).
    public var confirmKey: String?
    public private(set) var busy = false
    @ObservationIgnored private let model: AppModel
    @ObservationIgnored private var keysFor: UserID?

    public init(model: AppModel) { self.model = model }

    public var identity: IdentityInfo? { model.identity }
    public var me: User? { model.selfUser }
    public var registered: Bool { me?.userId != nil }

    /// Whether you may register yourself: nil while root's permissions are unknown.
    public var canSelfRegister: Bool? {
        Reducer.permissionKnown(model.state, rootChannel)
            ? Reducer.can(model.state, rootChannel, Perm.selfRegister) || Reducer.can(model.state, rootChannel, Perm.register) : nil
    }

    /// The Account line.
    public var accountLine: String {
        guard let me else { return "not connected" }
        guard let id = me.userId else { return "not registered" }
        return "registered as \(me.name) (#\(id))"
    }

    /// Load the key list (once per account; again with force).
    public func loadKeys(force: Bool = false) async {
        guard let uid = me?.userId else {
            keys = nil
            keysError = nil
            keysFor = nil
            return
        }
        if !force, keysFor == uid, keys != nil { return }
        keysFor = uid
        switch await model.engine.send(.keyList()) {
        case .success(.keys(let k)):
            keys = k
            keysError = nil
        case .success:
            keysError = "Loading your keys: unexpected reply."
        case .failure(let e):
            keysError = AppModel.describe(e, what: "Loading your keys")
        }
    }

    public func register() async {
        busy = true
        defer { busy = false }
        if case .success = await model.run(.register(), what: "Registering") {
            model.toast("You are registered. This \(ClientIdentity.device())’s key now signs in as you.")
        }
    }

    public func createCode() async {
        busy = true
        defer { busy = false }
        if case .success(.keyLinkCode(let c)) = await model.run(.keyLinkCreate, what: "Creating a link code") { code = c }
    }

    /// The code's time left, ms (0 when expired or none).
    public func codeLeft(now: Double = Reducer.now()) -> Double {
        guard let code else { return 0 }
        return max(0, code.expiresAt - now)
    }

    /// Remove pressed: the first press asks, the second removes.
    public func pressRemove(_ fp: String) async {
        guard confirmKey == fp else {
            confirmKey = fp
            return
        }
        busy = true
        defer {
            busy = false
            confirmKey = nil
        }
        if case .success = await model.run(.keyRemove(fingerprint: fp), what: "Removing the key") {
            model.toast("Key removed.")
            keys = keys?.filter { $0 != fp }
        }
    }

    /// The Remove button's label for a key.
    public func removeLabel(_ fp: String) -> String {
        guard confirmKey == fp else { return "Remove" }
        return fp == identity?.fingerprint ? "Sign this \(ClientIdentity.device()) out?" : "Really?"
    }

    /// The last key cannot be removed.
    public var canRemove: Bool { (keys?.count ?? 0) > 1 && !busy }
}
