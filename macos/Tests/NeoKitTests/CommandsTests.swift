import Foundation
import NeoProto
import SwiftProtobuf
import Testing

@testable import NeoKit

/// One sample of every command, with what its ClientMessage must hold.
@MainActor
let commandSamples: [(ClientCommand, (Neo_V1_ClientMessage) -> Bool)] = [
    (
        .userState(UserStateChange(
            session: 7, channel: 3, mute: true, selfDeaf: false, comment: "", listeningAdd: [4], listeningVolume: [4: 0.5],
            pluginContext: Data([1, 2]))),
        { m in
            guard case .userState(let v)? = m.msg else { return false }
            return v.session == 7 && v.channelID == 3 && v.hasMute && v.mute && v.hasSelfDeaf && !v.selfDeaf
                && !v.hasDeaf && !v.hasSelfMute && v.hasComment && v.comment == "" && !v.hasRecording
                && v.listeningAdd == [4] && v.listeningRemove.isEmpty && v.listeningVolume == [4: 0.5]
                && v.pluginContext == Data([1, 2]) && !v.hasPluginIdentity
        }
    ),
    (
        .channelCreate(parent: 2, name: "New", temporary: true),
        { m in
            guard case .channelCreate(let v)? = m.msg else { return false }
            return v.parent == 2 && v.name == "New" && v.description_p == "" && v.position == 0 && v.temporary && v.maxUsers == 0
        }
    ),
    (
        .channelUpdate(channel: 5, name: "Renamed", position: -1, linksAdd: [1], linksRemove: [2]),
        { m in
            guard case .channelUpdate(let v)? = m.msg else { return false }
            return v.channelID == 5 && v.hasName && v.name == "Renamed" && v.hasPosition && v.position == -1
                && !v.hasParent && !v.hasDescription_p && !v.hasMaxUsers && v.linksAdd == [1] && v.linksRemove == [2]
        }
    ),
    (
        .channelRemove(channel: 9),
        { m in
            guard case .channelRemove(let v)? = m.msg else { return false }
            return v.channelID == 9
        }
    ),
    (
        .text(sessions: [3], channels: [1], trees: [0], message: "hi **there**", attachments: [Data([0xab])]),
        { m in
            guard case .text(let v)? = m.msg else { return false }
            return v.sessions == [3] && v.channelIds == [1] && v.treeIds == [0] && v.message == "hi **there**"
                && v.attachments == [Data([0xab])]
        }
    ),
    (
        .voiceTarget(id: 3, targets: [VoiceTargetEntry(sessions: [4, 5]), VoiceTargetEntry(channel: 2, group: "admin", links: true, children: true)]),
        { m in
            guard case .voiceTarget(let v)? = m.msg, v.id == 3, v.targets.count == 2 else { return false }
            let a = v.targets[0]
            let b = v.targets[1]
            return a.sessions == [4, 5] && !a.hasChannelID && a.group == "" && !a.links
                && b.hasChannelID && b.channelID == 2 && b.group == "admin" && b.links && b.children
        }
    ),
    (
        .tokens(["alpha", "beta"]),
        { m in
            guard case .tokens(let v)? = m.msg else { return false }
            return v.tokens == ["alpha", "beta"]
        }
    ),
    (
        .permissionQuery(channel: 4),
        { m in
            guard case .permissionQuery(let v)? = m.msg else { return false }
            return v.channelID == 4
        }
    ),
    (
        .aclGet(channel: 2),
        { m in
            guard case .aclGet(let v)? = m.msg else { return false }
            return v.channelID == 2
        }
    ),
    (
        .aclSet(AclState(
            channel: 2, inheritAcls: false, groups: [Group(name: "mods", add: [1], remove: [2], inheritedMembers: [9])],
            acls: [AclEntry(applyHere: true, applySubs: false, group: "mods", grant: Perm.kick, deny: Perm.speak),
                   AclEntry(userId: 4, grant: Perm.enter)])),
        { m in
            guard case .aclSet(let v)? = m.msg, v.channelID == 2, !v.inheritAcls, v.groups.count == 1, v.acls.count == 2 else { return false }
            let g = v.groups[0]
            let a = v.acls[0]
            let b = v.acls[1]
            return g.name == "mods" && g.add == [1] && g.remove == [2] && g.inheritedMembers.isEmpty
                && a.applyHere && !a.applySubs && a.hasGroup && a.group == "mods" && !a.hasUserID
                && a.grant == UInt64(Perm.kick) && a.deny == UInt64(Perm.speak)
                && b.hasUserID && b.userID == 4 && !b.hasGroup && b.grant == UInt64(Perm.enter)
        }
    ),
    (
        .queryUsers(ids: [1], names: ["Alice"]),
        { m in
            guard case .queryUsers(let v)? = m.msg else { return false }
            return v.ids == [1] && v.names == ["Alice"]
        }
    ),
    (
        .kick(session: 3, reason: "spam", ban: true, banDurationS: 3600),
        { m in
            guard case .kick(let v)? = m.msg else { return false }
            return v.session == 3 && v.reason == "spam" && v.ban && v.banDurationS == 3600
        }
    ),
    (
        .banListGet,
        { m in
            if case .banListGet? = m.msg { return true }
            return false
        }
    ),
    (
        .banListSet([
            Ban(address: "203.0.113.7", maskBits: 32, name: "spammer", reason: "spam", start: 1_700_000_000_500, durationS: 60, bannedBy: "Alice"),
            Ban(address: "2001:db8::1", maskBits: 128, fingerprint: "ab", name: "v6", reason: "", start: 0),
        ]),
        { m in
            guard case .banListSet(let v)? = m.msg, v.bans.count == 2 else { return false }
            let a = v.bans[0]
            let b = v.bans[1]
            return a.address == Data([203, 0, 113, 7]) && a.maskBits == 32 && a.fingerprint == "" && a.name == "spammer"
                && a.reason == "spam" && a.startUnix == 1_700_000_000 && a.durationS == 60 && a.bannedBy == ""
                && b.address.count == 16 && b.address.first == 0x20 && b.address.last == 1 && b.fingerprint == "ab"
        }
    ),
    (
        .register(),
        { m in
            guard case .register(let v)? = m.msg else { return false }
            return v.session == 0
        }
    ),
    (
        .userListGet,
        { m in
            if case .userListGet? = m.msg { return true }
            return false
        }
    ),
    (
        .userListUpdate(userId: 4, name: "Bob2"),
        { m in
            guard case .userListUpdate(let v)? = m.msg else { return false }
            return v.userID == 4 && v.hasName && v.name == "Bob2" && !v.remove
        }
    ),
    (
        .keyLinkCreate,
        { m in
            if case .keyLinkCreate? = m.msg { return true }
            return false
        }
    ),
    (
        .keyList(userId: 9),
        { m in
            guard case .keyList(let v)? = m.msg else { return false }
            return v.hasUserID && v.userID == 9
        }
    ),
    (
        .keyRemove(fingerprint: "abc"),
        { m in
            guard case .keyRemove(let v)? = m.msg else { return false }
            return v.fingerprint == "abc"
        }
    ),
    (
        .userStatsGet(session: 5, statsOnly: true),
        { m in
            guard case .userStatsGet(let v)? = m.msg else { return false }
            return v.session == 5 && v.statsOnly
        }
    ),
    (
        .pluginData(receivers: [2, 3], dataId: "game", data: Data([7])),
        { m in
            guard case .pluginData(let v)? = m.msg else { return false }
            return v.receivers == [2, 3] && v.dataID == "game" && v.data == Data([7])
        }
    ),
    (
        .screenShareStart(codec: "vp09.00.10.08", width: 1280, height: 720, framerate: 30, hasAudio: true, audioChannels: 2,
                          layers: [ScreenShareLayer(width: 1280, height: 720, bitrate: 3_000_000, transcoded: true)], temporalLayers: 3),
        { m in
            guard case .screenShareStart(let v)? = m.msg, v.layers.count == 1 else { return false }
            return v.codec == "vp09.00.10.08" && v.codedWidth == 1280 && v.codedHeight == 720 && v.framerate == 30
                && v.hasAudio_p && v.audioChannels == 2 && v.layers[0].bitrate == 3_000_000 && !v.layers[0].transcoded
                && v.temporalLayers == 3
        }
    ),
    (
        .screenShareUpdate(hasAudio: true),
        { m in
            guard case .screenShareUpdate(let v)? = m.msg else { return false }
            return v.hasAudio_p
        }
    ),
    (
        .screenShareStop,
        { m in
            if case .screenShareStop? = m.msg { return true }
            return false
        }
    ),
    (
        .screenShareWatch(session: 4, watch: true),
        { m in
            guard case .screenShareWatch(let v)? = m.msg else { return false }
            return v.session == 4 && v.watch
        }
    ),
    (
        {
            var c = ServerConfigChanges()
            c.serverName = "Den"
            c.maxUsers = 3
            c.welcomeText = ""
            return ClientCommand.serverConfigSet(c, reset: [.maxBandwidth, .maxBandwidth, .allowRecording])
        }(),
        { m in
            guard case .serverConfigSet(let v)? = m.msg else { return false }
            return v.hasServerName && v.serverName == "Den" && v.hasMaxUsers && v.maxUsers == 3 && v.hasWelcomeText
                && v.welcomeText == "" && !v.hasRegisteredOnly && !v.hasMaxBandwidth
                && v.resetFields == ["max_bandwidth", "allow_recording"]
        }
    ),
    (
        .serverStatusGet,
        { m in
            if case .serverStatusGet? = m.msg { return true }
            return false
        }
    ),
]

/// The ClientMessage oneof's field names, read from neo.proto.
func protoClientMessageFields() throws -> [String] {
    let here = URL(fileURLWithPath: #filePath)
    let proto = here.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().appendingPathComponent("proto/neo/v1/neo.proto")
    let text = try String(contentsOf: proto, encoding: .utf8)
    guard let start = text.range(of: "message ClientMessage {"), let end = text.range(of: "\n}\n", range: start.upperBound..<text.endIndex)
    else { return [] }
    var out: [String] = []
    for line in text[start.upperBound..<end.lowerBound].split(separator: "\n") {
        let t = line.trimmingCharacters(in: .whitespaces)
        if t.hasPrefix("//") || !t.hasSuffix(";") || t.hasPrefix("uint32 req") { continue }
        let parts = t.split(separator: " ")
        if parts.count == 4, parts[2] == "=" { out.append(String(parts[1])) }
    }
    return out
}

func camel(_ snake: String) -> String {
    let parts = snake.split(separator: "_")
    return parts.enumerated().map { $0.offset == 0 ? String($0.element) : $0.element.prefix(1).uppercased() + $0.element.dropFirst() }.joined()
}

@Suite("Commands")
@MainActor
struct CommandsTests {
    @Test func thereAre28CommandsOnePerType() {
        #expect(ClientCommand.allTypes.count == 28)
        #expect(Set(ClientCommand.allTypes).count == 28)
        #expect(commandSamples.count == 28)
        #expect(Set(commandSamples.map(\.0.type)) == Set(ClientCommand.allTypes))
    }

    @Test func theTypesAreExactlyTheProtoCasesTheUiMaySend() throws {
        let fields = try protoClientMessageFields().map(camel)
        // The handshake, pings and E2EE are libneo's; so are the camera
        // messages (neo_send refuses them: neo_camera_* send them).
        let engineOwned: Set<String> = ["hello", "authenticate", "ping", "senderKeys", "keyRequest", "cameraStart", "cameraStop", "cameraWatch"]
        #expect(fields.count == 36)
        #expect(Set(fields).subtracting(engineOwned) == Set(ClientCommand.allTypes))
    }

    @Test(arguments: 0..<28)
    func eachCommandMapsToItsClientMessage(_ i: Int) throws {
        let (cmd, check) = commandSamples[i]
        let m = CommandMapping.clientMessage(cmd)
        #expect(m.req == 0)
        #expect(check(m), "\(cmd.type) mapped wrong: \(m.textFormatString())")
        // The text form names the oneof field: it must be the command's type.
        let field = m.textFormatString().split(whereSeparator: { $0 == " " || $0 == "{" || $0 == "\n" }).first.map(String.init) ?? ""
        #expect(camel(field) == cmd.type)
        // And it survives the wire.
        let back = try Neo_V1_ClientMessage(serializedBytes: try m.serializedBytes() as [UInt8])
        #expect(back == m)
    }

    @Test func resultsMapRepliesAndErrors() {
        var ok = Neo_V1_ServerMessage()
        var r = Neo_V1_Result()
        r.code = .ok
        r.channelID = 77
        r.session = 5
        ok.result = r
        #expect(CommandMapping.result(for: .channelCreate(parent: 0, name: "x"), reply: ok) == .success(.channel(77)))
        #expect(CommandMapping.result(for: .register(), reply: ok) == .success(.session(5)))
        #expect(CommandMapping.result(for: .kick(session: 2), reply: ok) == .success(.none))

        var bad = Neo_V1_ServerMessage()
        var e = Neo_V1_Result()
        e.code = .permissionDenied
        e.permission = UInt64(Perm.kick)
        e.channelID = 3
        e.message = "permission denied: Kick"
        bad.result = e
        #expect(CommandMapping.result(for: .kick(session: 2), reply: bad)
            == .failure(CommandError(code: .permissionDenied, message: "permission denied: Kick", permission: Perm.kick, channel: 3)))

        var perm = Neo_V1_ServerMessage()
        var p = Neo_V1_PermissionInfo()
        p.channelID = 4
        p.permissions = UInt64(Perm.enter | Perm.cached) | (1 << 40)
        perm.permission = p
        #expect(CommandMapping.result(for: .permissionQuery(channel: 4), reply: perm)
            == .success(.permission(channel: 4, permissions: Perm.enter | Perm.cached)))
        // A reply of the wrong shape is an internal error, not a success.
        guard case .failure(let err) = CommandMapping.result(for: .permissionQuery(channel: 4), reply: ok) else {
            Issue.record("expected a failure")
            return
        }
        #expect(err.code == .internal)

        var keys = Neo_V1_ServerMessage()
        var k = Neo_V1_KeyListResult()
        k.fingerprints = ["a", "b"]
        keys.keys = k
        #expect(CommandMapping.result(for: .keyList(), reply: keys) == .success(.keys(["a", "b"])))
    }

    @Test func resultCodesByNumber() {
        #expect(ResultCode(wire: 0) == nil)
        #expect(ResultCode(wire: 1) == .permissionDenied)
        #expect(ResultCode(wire: 19) == .internal)
        #expect(ResultCode(wire: 20) == nil)
    }
}
