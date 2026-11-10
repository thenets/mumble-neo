import Foundation
import NeoProto
import Testing

@testable import NeoKit

@Suite("Mapping: server -> app")
struct MappingTests {
    @Test func userDeltaKeepsOnlyPresentFields() {
        var u = Neo_V1_UserState()
        u.session = 4
        u.selfMute = false
        u.listeningAdd = [3]
        u.actor = 2
        var m = Neo_V1_ServerMessage()
        m.stateVersion = 12
        m.userState = u
        guard case let .userState(d, actor, version)? = Mapping.serverEvent(m) else {
            Issue.record("not a userState")
            return
        }
        #expect(actor == 2 && version == 12)
        #expect(d.session == 4 && d.selfMute == false && d.listeningAdd == [3])
        #expect(d.name == nil && d.channel == nil && d.mute == nil && d.bridged == nil)
        #expect(d.screenShare == nil)  // absent, not "ended"
    }

    @Test func screenShareZeroMeansEnded() {
        var u = Neo_V1_UserState()
        u.session = 4
        u.screenShare = Neo_V1_ScreenShareInfo()
        let d = Mapping.userDelta(u)
        #expect(d.screenShare == .some(nil))
        var s = Neo_V1_ScreenShareInfo()
        s.shareID = 9
        s.width = 640
        s.height = 360
        s.temporalLayers = 7
        u.screenShare = s
        let info = Mapping.userDelta(u).screenShare ?? nil
        #expect(info?.layers == [ScreenShareLayer(width: 640, height: 360, bitrate: 0)])
        #expect(info?.temporalLayers == 3)
    }

    @Test func channelFullDefaultsAndRootHasNoParent() {
        var c = Neo_V1_ChannelState()
        c.channelID = 0
        c.parent = 5
        c.name = "Root"
        #expect(Mapping.channelFull(c).parent == nil)
        var d = Neo_V1_ChannelState()
        d.channelID = 7
        let ch = Mapping.channelFull(d)
        #expect(ch.parent == rootChannel && ch.canEnter && !ch.enterRestricted && ch.description == nil)
    }

    @Test func otherEvents() {
        var m = Neo_V1_ServerMessage()
        var r = Neo_V1_UserRemoved()
        r.session = 3
        r.reason = .kicked
        r.actor = 2
        r.message = "spam"
        m.stateVersion = 4
        m.userRemoved = r
        #expect(Mapping.serverEvent(m) == .userRemoved(3, reason: .kicked, actor: 2, message: "spam", version: 4))

        var t = Neo_V1_TextMessage()
        t.actor = 2
        t.channelIds = [1]
        t.message = "hi"
        m.text = t
        #expect(Mapping.serverEvent(m) == .text(TextMessage(actor: 2, channels: [1], message: "hi")))

        var p = Neo_V1_PermissionInfo()
        p.channelID = 2
        p.permissions = UInt64(Perm.enter)
        p.flush = true
        m.permission = p
        #expect(Mapping.serverEvent(m) == .permission(channel: 2, permissions: Perm.enter, flush: true))

        var c = Neo_V1_ServerConfig()
        c.serverName = "X"
        c.welcomeText = ""
        c.actor = 2
        m.serverConfig = c
        guard case let .config(cfg, welcome, actor)? = Mapping.serverEvent(m) else {
            Issue.record("not a config")
            return
        }
        #expect(cfg.serverName == "X" && welcome == "" && actor == 2)
        #expect(!cfg.screenShare.enabled)

        m.pong = Neo_V1_Pong()
        #expect(Mapping.serverEvent(m) == nil)
    }

    @Test func removeReasons() {
        #expect(RemoveReason(wire: 6) == .slowConsumer)
        #expect(RemoveReason(wire: 99) == .left)
    }

    @Test func addresses() {
        #expect(AddressText.text(Data([10, 0, 0, 1])) == "10.0.0.1")
        #expect(AddressText.text(Data([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 192, 168, 1, 2])) == "192.168.1.2")
        let v6 = AddressText.bytes("2001:db8::1")
        #expect(v6.count == 16)
        #expect(AddressText.text(v6) == "2001:db8::1")
        #expect(AddressText.text(AddressText.bytes("fe80:0:0:1:0:0:0:1")) == "fe80:0:0:1::1")
        #expect(AddressText.bytes("300.1.1.1").isEmpty)
        #expect(AddressText.bytes("nope").isEmpty)
        #expect(AddressText.bytes("1::2::3").isEmpty)
        #expect(AddressText.text(Data([1, 2, 3])) == nil)
    }
}

@Suite("SyncAssembler")
struct SyncAssemblerTests {
    func msg(_ edit: (inout Neo_V1_ServerMessage) -> Void) -> Neo_V1_ServerMessage {
        var m = Neo_V1_ServerMessage()
        edit(&m)
        return m
    }

    @Test func collectsTheSnapshotThenMapsEachMessage() {
        var a = SyncAssembler()
        var cfg = Neo_V1_ServerConfig()
        cfg.serverName = "Neo"
        #expect(a.feed(msg { $0.serverConfig = cfg }).isEmpty)
        var root = Neo_V1_ChannelState()
        root.channelID = 0
        root.name = "Root"
        var lobby = Neo_V1_ChannelState()
        lobby.channelID = 1
        lobby.parent = 0
        lobby.name = "Lobby"
        #expect(a.feed(msg { $0.channelState = root }).isEmpty)
        #expect(a.feed(msg { $0.channelState = lobby }).isEmpty)
        var me = Neo_V1_UserState()
        me.session = 3
        me.name = "alex"
        me.channelID = 1
        #expect(a.feed(msg { $0.userState = me }).isEmpty)
        var sync = Neo_V1_ServerSync()
        sync.session = 3
        sync.welcomeText = "hi"
        sync.rootPermissions = UInt64(Perm.all)
        let out = a.feed(msg {
            $0.stateVersion = 9
            $0.serverSync = sync
        })
        guard out.count == 1, case .sync(let snap) = out[0] else {
            Issue.record("expected one sync, got \(out)")
            return
        }
        #expect(snap.session == 3 && snap.welcomeText == "hi" && snap.version == 9)
        #expect(snap.config.serverName == "Neo")
        #expect(snap.channels.map(\.name) == ["Root", "Lobby"])
        #expect(snap.users.map(\.name) == ["alex"])
        #expect(a.synced)
        var t = Neo_V1_TextMessage()
        t.actor = 3
        t.message = "x"
        #expect(a.feed(msg { $0.text = t }) == [.text(TextMessage(actor: 3, message: "x"))])
        a.reset()
        #expect(!a.synced)
        #expect(a.feed(msg { $0.text = t }).isEmpty)
    }
}

@Suite("Errors")
struct ErrorsTests {
    @Test func rejectsAndCloses() {
        let e = ClientError.fromReject(3)
        #expect(e.code == .wrongPassword && e.field == .password && !e.retriable)
        let b = ClientError.fromReject(6, message: "", banExpiresUnix: 10)
        #expect(b.code == .banned && b.banExpires == 10_000)
        #expect(ClientError.fromReject(42).code == .protocolError)
        #expect(ClientError.fromClose(104).code == .nameTaken)
        #expect(ClientError.fromClose(201).code == .kicked)
        #expect(ClientError.fromClose(205, reason: "bye").message == "bye")
        #expect(ClientError.fromClose(205).retriable)
        #expect(ClientError.fromClose(4).code == .unimplemented)
        #expect(ClientError.fromClose(999).code == .closed)
    }

    @Test func joinFieldDefaults() {
        #expect(ClientError(code: .unreachable, message: "", retriable: true).joinField == .address)
        #expect(ClientError(code: .certUntrusted, message: "", retriable: false).joinField == .address)
        #expect(ClientError(code: .banned, message: "", retriable: false).joinField == nil)
    }
}
