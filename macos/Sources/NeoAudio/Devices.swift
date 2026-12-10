// Audio devices on macOS, through the CoreAudio HAL, and the macOS side of
// the platform seam (AudioPlatform.swift). Listing devices needs no
// microphone permission (it opens no stream), so it is safe on the host.

#if os(macOS)
import AVFAudio
import AudioToolbox
import CoreAudio
import Foundation

public enum AudioDevices {
    public static func all() -> [AudioDevice] {
        var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices,
                                              mScope: kAudioObjectPropertyScopeGlobal,
                                              mElement: kAudioObjectPropertyElementMain)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr else {
            return []
        }
        var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids) == noErr else {
            return []
        }
        return ids.compactMap(device)
    }

    public static func inputs() -> [AudioDevice] { all().filter(\.hasInput) }
    public static func outputs() -> [AudioDevice] { all().filter(\.hasOutput) }

    public static func defaultInput() -> AudioDeviceID? { systemDevice(kAudioHardwarePropertyDefaultInputDevice) }
    public static func defaultOutput() -> AudioDeviceID? { systemDevice(kAudioHardwarePropertyDefaultOutputDevice) }

    /// The device with this UID, if connected.
    public static func id(forUID uid: String) -> AudioDeviceID? { all().first { $0.uid == uid }?.id }

    public static func device(_ id: AudioDeviceID) -> AudioDevice? {
        guard let uid = string(id, kAudioDevicePropertyDeviceUID) else { return nil }
        let transport = uint32(id, kAudioDevicePropertyTransportType) ?? 0
        return AudioDevice(id: id, transport: transport, uid: uid, name: string(id, kAudioObjectPropertyName) ?? uid,
                           inputChannels: channels(id, kAudioObjectPropertyScopeInput),
                           outputChannels: channels(id, kAudioObjectPropertyScopeOutput),
                           sampleRate: nominalRate(id),
                           isBluetooth: transport == kAudioDeviceTransportTypeBluetooth
                               || transport == kAudioDeviceTransportTypeBluetoothLE)
    }

    // MARK: - change notifications

    /// Calls `onChange` on `queue` when devices come or go or a default
    /// device changes. Keep the token; release it to stop. Not the main
    /// queue: what a device change leads to (reading the HAL, rebuilding the
    /// engine) waits on coreaudiod, which is busy with that very change.
    /// Release it on `queue` too, so the main thread never waits
    /// for the removal.
    public static func observe(queue: DispatchQueue, _ onChange: @escaping @Sendable () -> Void) -> DeviceObserver {
        DeviceObserver(queue: queue, onChange)
    }

    // MARK: - HAL helpers

    private static func systemDevice(_ selector: AudioObjectPropertySelector) -> AudioDeviceID? {
        var addr = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                                              mElement: kAudioObjectPropertyElementMain)
        var id = AudioDeviceID(0)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        let err = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &id)
        return err == noErr && id != 0 ? id : nil
    }

    private static func string(_ id: AudioDeviceID, _ selector: AudioObjectPropertySelector) -> String? {
        var addr = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                                              mElement: kAudioObjectPropertyElementMain)
        var value: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let err = withUnsafeMutablePointer(to: &value) {
            AudioObjectGetPropertyData(id, &addr, 0, nil, &size, $0)
        }
        guard err == noErr, let s = value?.takeRetainedValue() else { return nil }
        return s as String
    }

    private static func uint32(_ id: AudioDeviceID, _ selector: AudioObjectPropertySelector) -> UInt32? {
        var addr = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                                              mElement: kAudioObjectPropertyElementMain)
        var v: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        return AudioObjectGetPropertyData(id, &addr, 0, nil, &size, &v) == noErr ? v : nil
    }

    private static func nominalRate(_ id: AudioDeviceID) -> Double {
        var addr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyNominalSampleRate,
                                              mScope: kAudioObjectPropertyScopeGlobal,
                                              mElement: kAudioObjectPropertyElementMain)
        var v: Float64 = 0
        var size = UInt32(MemoryLayout<Float64>.size)
        return AudioObjectGetPropertyData(id, &addr, 0, nil, &size, &v) == noErr ? v : 0
    }

    private static func channels(_ id: AudioDeviceID, _ scope: AudioObjectPropertyScope) -> Int {
        var addr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreamConfiguration, mScope: scope,
                                              mElement: kAudioObjectPropertyElementMain)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(id, &addr, 0, nil, &size) == noErr, size > 0 else { return 0 }
        let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
        defer { raw.deallocate() }
        guard AudioObjectGetPropertyData(id, &addr, 0, nil, &size, raw) == noErr else { return 0 }
        let list = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
        return list.reduce(0) { $0 + Int($1.mNumberChannels) }
    }
}

/// Listens for device-list and default-device changes on the system object.
public final class DeviceObserver: @unchecked Sendable {
    private let block: AudioObjectPropertyListenerBlock
    private static let selectors: [AudioObjectPropertySelector] = [
        kAudioHardwarePropertyDevices,
        kAudioHardwarePropertyDefaultInputDevice,
        kAudioHardwarePropertyDefaultOutputDevice,
    ]

    private let queue: DispatchQueue

    init(queue: DispatchQueue, _ onChange: @escaping @Sendable () -> Void) {
        self.queue = queue
        block = { _, _ in onChange() }
        for s in Self.selectors {
            var addr = AudioObjectPropertyAddress(mSelector: s, mScope: kAudioObjectPropertyScopeGlobal,
                                                  mElement: kAudioObjectPropertyElementMain)
            AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, queue, block)
        }
    }

    deinit {
        for s in Self.selectors {
            var addr = AudioObjectPropertyAddress(mSelector: s, mScope: kAudioObjectPropertyScopeGlobal,
                                                  mElement: kAudioObjectPropertyElementMain)
            AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, queue, block)
        }
    }
}

// MARK: - the platform seam (AudioPlatform.swift)

enum AudioPlatform {
    static func devices() -> (inputs: [AudioDevice], outputs: [AudioDevice]) {
        let all = AudioDevices.all()
        return (all.filter(\.hasInput), all.filter(\.hasOutput))
    }

    static func signature(for config: EngineConfig) -> DeviceSignature {
        let all = AudioDevices.all()
        func id(_ uid: String?) -> AudioDeviceID? { uid.flatMap { u in all.first { $0.uid == u }?.id } }
        func token(_ id: AudioDeviceID?) -> String? { id.map { String($0) } }
        return DeviceSignature(defaultInput: token(config.captureEnabled ? AudioDevices.defaultInput() : nil),
                               defaultOutput: token(AudioDevices.defaultOutput()),
                               input: token(config.captureEnabled ? id(config.inputUID) : nil),
                               output: token(id(config.outputUID)))
    }

    /// The HAL listeners (AudioDevices.observe): every change is a
    /// device-list change. Keep the token; release it on `queue`.
    static func observe(queue: DispatchQueue, _ onEvent: @escaping @Sendable (AudioSystemEvent) -> Void) -> AnyObject & Sendable {
        AudioDevices.observe(queue: queue) { onEvent(.devicesChanged) }
    }

    /// Nothing to set up or tear down: the HAL has no session.
    static func activate(for config: EngineConfig, report: inout EngineReport) throws {}
    static func deactivate() {}

    /// The chosen devices on the engine's I/O units, by UID (input first: an
    /// error there is thrown before the output is touched). A device that is
    /// not connected leaves the unit on the default, with a note.
    static func selectDevices(_ engine: AVAudioEngine, input: AVAudioInputNode?, config: EngineConfig,
                              report: inout EngineReport) throws {
        if let input { try selectDevice(input, uid: config.inputUID, what: "input", report: &report) }
        try selectDevice(engine.outputNode, uid: config.outputUID, what: "output", report: &report)
    }

    /// What the units ended up on.
    static func readDevices(_ engine: AVAudioEngine, input: AVAudioInputNode?, report: inout EngineReport) {
        report.inputDevice = input.map { currentDevice($0) } ?? 0
        report.outputDevice = currentDevice(engine.outputNode)
    }

    private static func selectDevice(_ node: AVAudioIONode, uid: String?, what: String, report: inout EngineReport) throws {
        guard let uid else { return }
        guard let id = AudioDevices.id(forUID: uid) else {
            report.notes.append(EngineReport.notConnected(what, uid))
            return
        }
        guard let unit = node.audioUnit else { throw AudioEngineError.device(what, -1) }
        var dev = id
        let st = AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &dev,
                                      UInt32(MemoryLayout<AudioDeviceID>.size))
        if st != noErr { throw AudioEngineError.device(what, st) }
    }

    private static func currentDevice(_ node: AVAudioIONode) -> AudioDeviceID {
        guard let unit = node.audioUnit else { return 0 }
        var dev = AudioDeviceID(0)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        AudioUnitGetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &dev, &size)
        return dev
    }
}
#endif
