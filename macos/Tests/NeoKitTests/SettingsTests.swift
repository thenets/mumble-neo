import Foundation
import Testing

@testable import NeoKit

private func coerce(_ v: JSONValue?) -> Settings { SettingsCoercion.coerce(v) }
private func migrate(_ version: JSONValue?, _ s: JSONValue?) -> Settings { SettingsCoercion.migrate(version: version, settings: s) }

/// The defaults as a JSON object, with edits.
private func defaults(_ edit: (inout [String: JSONValue]) -> Void = { _ in }) -> JSONValue {
    var o = Settings.defaults.json.object!
    edit(&o)
    return .object(o)
}

/// A v2 payload as the old client wrote it.
private let v2: JSONValue = [
    "displayName": "Ana", "defaultServerId": "lan-1", "rememberPassword": true, "micMode": "ptt",
    "openThresholdDb": -40, "holdOpenMs": 300, "releaseAfterMs": 600, "pttKey": "ShiftLeft", "inputDeviceId": "mic-1",
    "outputDeviceId": "out-1", "autoGain": false, "sendKey": "ctrl-enter", "notifySound": false,
    "highlightMentions": false, "groupMessages": false, "textScale": 2, "reduceMotion": true, "alwaysShowMembers": true,
]

@Suite("Settings schema v13")
struct SettingsSchemaTests {
    @Test func isVersion13AndCoercesGarbageToDefaults() {
        #expect(Settings.schemaVersion == 13)
        #expect(coerce(nil) == Settings.defaults)
        #expect(coerce("nope") == Settings.defaults)
        #expect(coerce([1, 2]) == Settings.defaults)
        let bad = coerce(["micMode": "shout", "openThresholdDb": 99, "textScale": 2.6, "pttKey": "<script>", "jitterMinMs": "x", "voiceTargets": "x"])
        #expect(bad.micMode == .vad)
        #expect(bad.openThresholdDb == -6)
        #expect(bad.textScale == 3)
        #expect(bad.pttKey == "Space")
        #expect(bad.jitterMinMs == 40)
        #expect(bad.voiceTargets == [])
    }

    @Test func defaultsToVoiceActivity() { #expect(Settings.defaults.micMode == .vad) }

    @Test func keepsTheJitterCeilingAboveTheFloor() {
        let s = coerce(["jitterMinMs": 200, "jitterMaxMs": 60])
        #expect(s.jitterMinMs == 200)
        #expect(s.jitterMaxMs == 220)
    }

    @Test func roundTripsAFullPayloadUnchanged() {
        var s = Settings.defaults
        s.displayName = "Bo"
        s.defaultAddress = "voice.example:8443"
        s.jitterMinMs = 60
        s.jitterMaxMs = 400
        s.voiceTargets = [VoiceTargetBinding(id: 1, label: "Shout", key: "KeyF", targets: [StoredVoiceTarget(currentChannel: true, children: true)])]
        s.pluginOrigins = ["https://game.example", "*"]
        s.accessTokens = ["voice.example:8443": ["alpha", "beta"]]
        s.positionalAudio = .off
        s.shareMode = .quality
        s.theme = .dark
        s.cameraDeviceId = "cam-1"
        s.cameraQuality = .low
        s.cameraViewQuality = .veryLow
        s.cameraAutoShow = false
        let wire = JSONValue.parse(s.json.serialized())
        #expect(migrate(4, wire) == s)
        #expect(migrate(12, wire) == s)
        #expect(migrate(13, wire) == s)
        #expect(wire?["cameraViewQuality"] == "verylow")
    }

    @Test func cameraSettingsDefaultAndCoerceAsTheWeb() {
        let d = Settings.defaults
        #expect(d.cameraDeviceId == "")
        #expect(d.cameraQuality == .auto)
        #expect(d.cameraViewQuality == .auto)
        #expect(d.cameraAutoShow)
        let v12 = migrate(12, ["displayName": "Bo"])
        #expect(v12.cameraQuality == .auto && v12.cameraAutoShow)
        let bad = coerce(["cameraQuality": "ultra", "cameraViewQuality": 3, "cameraAutoShow": "yes", "cameraDeviceId": 7])
        #expect(bad.cameraQuality == .auto)
        #expect(bad.cameraViewQuality == .auto)
        #expect(bad.cameraAutoShow)
        #expect(bad.cameraDeviceId == "")
        let ok = coerce(["cameraQuality": "verylow", "cameraViewQuality": "mid", "cameraAutoShow": false])
        #expect(ok.cameraQuality == .veryLow)
        #expect(ok.cameraViewQuality == .mid)
        #expect(!ok.cameraAutoShow)
    }

    @Test func keepsUnknownAndNotYetApplicableFields() {
        let raw = defaults {
            $0["futureThing"] = ["a": 1]
            $0["pluginOrigins"] = ["https://g.example"]
            $0["shareAudio"] = true
        }
        let s = coerce(raw)
        #expect(s.extra["futureThing"] == ["a": 1])
        #expect(s.pluginOrigins == ["https://g.example"])
        #expect(s.shareAudio)
        let back = s.json
        #expect(back["futureThing"] == ["a": 1])
        #expect(coerce(JSONValue.parse(back.serialized())) == s)
    }
}

@Suite("Settings migrations")
struct SettingsMigrationTests {
    @Test func v4PayloadTakesTheNewDefaults() {
        let s = migrate(4, defaults {
            $0["displayName"] = "Bo"
            $0["positionalAudio"] = nil
            $0["accessTokens"] = nil
        })
        #expect(s.positionalAudio == .auto)
        #expect(s.accessTokens == [:])
        #expect(s.displayName == "Bo")
    }

    @Test func positionalModeAndTokens() {
        #expect(coerce(["positionalAudio": "on"]).positionalAudio == .on)
        #expect(coerce(["positionalAudio": true]).positionalAudio == .auto)
        #expect(SettingsCoercion.accessTokens("x") == [:])
        #expect(SettingsCoercion.accessTokens([["a", ["b"]]]) == [:])
        let long = JSONValue.string(String(repeating: "x", count: 129))
        #expect(SettingsCoercion.accessTokens([
            "Voice.Example:8443": [" alpha ", "alpha", "", 5, long, "beta"], "empty:1": [], "bad:1": "alpha", "": ["z"],
        ]) == ["voice.example:8443": ["alpha", "beta"]])
        let many = JSONValue.array((0..<40).map { .string("t\($0)") })
        #expect(SettingsCoercion.accessTokens(["a": many])["a"]?.count == 32)
    }

    @Test func tokensByAddress() {
        #expect(Settings.serverKey(" Voice.Example:8443 ") == "voice.example:8443")
        let all = Settings.withTokens([:], "Voice.Example:8443", ["a", " a", "b"])
        #expect(all == ["voice.example:8443": ["a", "b"]])
        var s = Settings()
        s.accessTokens = all
        #expect(s.tokens(for: "voice.example:8443") == ["a", "b"])
        #expect(s.tokens(for: "other:1") == [])
        #expect(Settings.withTokens(all, "voice.example:8443", []) == [:])
    }

    @Test func v5StartsEveryoneInAutomaticAudioKeepingManualValues() {
        let v5 = defaults {
            $0["openThresholdDb"] = -38
            $0["releaseAfterMs"] = 800
            $0["autoGain"] = false
            $0["jitterMinMs"] = 60
            for k in ["audioAuto", "inputGainDb", "noiseSuppression", "echoCancellation"] { $0[k] = nil }
        }
        let s = migrate(5, v5)
        #expect(s.audioAuto && s.inputGainDb == 0 && s.noiseSuppression == .rnnoise && s.echoCancellation)
        #expect(s.openThresholdDb == -38 && s.releaseAfterMs == 800 && !s.autoGain && s.jitterMinMs == 60)
    }

    @Test func coercesTheAudioKeys() {
        let bad = coerce(["audioAuto": "yes", "inputGainDb": 99, "noiseSuppression": "magic", "echoCancellation": 0])
        #expect(bad.audioAuto && bad.inputGainDb == 24 && bad.noiseSuppression == .rnnoise && bad.echoCancellation)
        #expect(coerce(["inputGainDb": -40]).inputGainDb == -12)
        #expect(coerce(["noiseSuppression": "off"]).noiseSuppression == .off)
    }

    @Test func pluginOrigins() {
        #expect(coerce([:]).pluginOrigins == [])
        #expect(SettingsCoercion.pluginOrigins("x") == [])
        #expect(SettingsCoercion.pluginOrigins([
            "https://a.example", "https://a.example", "http://b.test:8080", "https://c.example/path", "nope", 3, "*",
        ]) == ["https://a.example", "http://b.test:8080", "*"])
    }

    @Test func v2CarriesFieldsAndFoldsHoldIntoRelease() {
        let s = migrate(2, v2)
        #expect(s.displayName == "Ana" && s.micMode == .ptt && s.openThresholdDb == -40 && s.pttKey == "ShiftLeft")
        #expect(s.inputDeviceId == "mic-1" && s.outputDeviceId == "out-1" && !s.autoGain && s.sendKey == .ctrlEnter)
        #expect(!s.notifySound && !s.highlightMentions && !s.groupMessages && s.textScale == 2 && s.reduceMotion && s.alwaysShowMembers)
        #expect(s.extra["defaultServerId"] == nil && s.extra["holdOpenMs"] == nil)
        #expect(s.defaultAddress == "")
        #expect(s.releaseAfterMs == 900)
        var untouched = v2.object!
        untouched["holdOpenMs"] = 200
        untouched["releaseAfterMs"] = 500
        #expect(migrate(2, .object(untouched)).releaseAfterMs == Settings.defaults.releaseAfterMs)
        #expect(s.jitterMinMs == 40 && s.voiceTargets == [] && s.pluginOrigins == [])
    }

    @Test func v1FixesItsShutGateThreshold() {
        var a = v2.object!
        a["openThresholdDb"] = -32
        #expect(migrate(1, .object(a)).openThresholdDb == -45)
        a["openThresholdDb"] = -38
        #expect(migrate(1, .object(a)).openThresholdDb == -38)
    }

    @Test func discardsUnknownVersions() {
        #expect(migrate(14, v2) == Settings.defaults)
        #expect(migrate(nil, v2) == Settings.defaults)
        #expect(migrate("12", v2) == Settings.defaults)
    }

    @Test func voiceTargetBindings() {
        let fp = String(repeating: "ab", count: 32)
        let out = SettingsCoercion.voiceTargets([
            ["id": 2, "label": "Team", "key": "KeyV", "targets": [["fingerprints": .array([.string(fp), "NOT-HEX"])], ["nothing": true]]],
            ["id": 2, "label": "dup", "key": "KeyB", "targets": []],
            ["id": 31, "label": "too big", "key": "KeyC", "targets": []],
            ["id": 1, "key": "bad key!", "targets": [["channel": 4, "group": "admin", "links": true]]],
        ])
        #expect(out == [
            VoiceTargetBinding(id: 1, label: "Target 1", key: "", targets: [StoredVoiceTarget(channel: 4, group: "admin", links: true)]),
            VoiceTargetBinding(id: 2, label: "Team", key: "KeyV", targets: [StoredVoiceTarget(fingerprints: [fp])]),
        ])
    }

    @Test func laterFields() {
        #expect(!Settings.defaults.shareAudio)
        #expect(coerce(["shareAudio": "yes"]).shareAudio == false)
        #expect(coerce(["shareMode": "ultra"]).shareMode == .fast)
        #expect(migrate(7, defaults { $0["shareMode"] = "quality" }).shareMode == .quality)
        #expect(coerce(["outputAuto": "no"]).outputAuto == false)
        #expect(coerce(["outputLevel": "no"]).outputLevel == true)
        #expect(coerce(["theme": "sepia"]).theme == .system)
        #expect(migrate(10, defaults { $0["theme"] = "dark" }).theme == .dark)
        #expect(coerce(["outputVolume": 250]).outputVolume == 200)
        #expect(coerce(["outputVolume": 72.6]).outputVolume == 73)
        #expect(coerce(["outputVolume": "loud"]).outputVolume == 100)
        #expect(Settings.defaults.rememberPassword && !Settings.defaults.outputAuto && Settings.defaults.outputVolume == 100)
    }

    @Test func globalPttKeyTakesOnlyAValidAccelerator() {
        #expect(Settings.defaults.globalPttKey == "")
        #expect(coerce(["globalPttKey": "Control+Shift+Space"]).globalPttKey == "Control+Shift+Space")
        #expect(coerce(["globalPttKey": "F13"]).globalPttKey == "F13")
        #expect(coerce(["globalPttKey": "Shift"]).globalPttKey == "")
        #expect(coerce(["globalPttKey": "Control+Control+A"]).globalPttKey == "")
        #expect(coerce(["globalPttKey": "<script>"]).globalPttKey == "")
        #expect(coerce(["globalPttKey": 7]).globalPttKey == "")
    }
}

@Suite("SettingsStore")
@MainActor
struct SettingsStoreTests {
    @Test func loadsSavesAndSurvivesGarbage() {
        let storage = MemoryStorage()
        let store = SettingsStore(storage: storage)
        #expect(store.settings == Settings.defaults)
        store.settings.displayName = "Zoe"
        store.update { $0.outputVolume = 900 }
        #expect(store.settings.outputVolume == 200)  // coerced on update
        let again = SettingsStore(storage: storage)
        #expect(again.settings.displayName == "Zoe")
        #expect(again.settings.outputVolume == 200)
        let blob = JSONValue.parse(storage.data(forKey: SettingsStore.key)!)
        #expect(blob?["version"] == 13)

        storage.set(Data("{not json".utf8), forKey: SettingsStore.key)
        #expect(SettingsStore(storage: storage).settings == Settings.defaults)
    }

    @Test func readsAWebShapedBlob() {
        let storage = MemoryStorage()
        let web: JSONValue = ["version": 11, "settings": ["displayName": "Web", "micMode": "ptt-mute", "extraWebThing": true]]
        storage.set(web.serialized(), forKey: SettingsStore.key)
        let store = SettingsStore(storage: storage)
        #expect(store.settings.displayName == "Web")
        #expect(store.settings.micMode == .pttMute)
        store.settings.displayName = "Native"
        let saved = JSONValue.parse(storage.data(forKey: SettingsStore.key)!)
        #expect(saved?["settings"]?["extraWebThing"] == true)
    }
}
