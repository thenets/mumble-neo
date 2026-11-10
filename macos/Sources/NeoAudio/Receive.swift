// The decode thread's work: received frames from the inbox, per speaker
// Reorder -> Opus decode / FEC / PLC -> PlayoutBuffer -> the speaker's mixer
// slot ring, plus talking edges and the per-slot gains.
//
// Loss handling: Reorder emits a lost mark only when a later packet is
// already held, and drains that packet right after; so a run of lost marks is
// followed by the packet that ended it. The last lost frame of the run is
// recovered from that packet's in-band FEC, earlier ones by Opus PLC
// (opus_decode(NULL)); a run ended by a bare terminator gets PLC only.
//
// The playout buffer still conceals render-time underruns (plc.swift), as on
// the web. Not thread-safe: owned by the decode thread (tests drive it
// directly with their own clock).

import Synchronization

/// Per-session listening settings, set from the main actor.
public struct ListenSettings: Sendable, Equatable {
    /// Local volume per session (linear, 1 = unchanged).
    public var volume: [UInt32: Float] = [:]
    /// Locally muted sessions.
    public var muted: Set<UInt32> = []
    /// Sessions that are priority speakers.
    public var priority: Set<UInt32> = []
    /// Jitter buffer bounds, ms.
    public var playoutMinMs: Double = PlayoutTuning.defaultMinMs
    public var playoutMaxMs: Double = PlayoutTuning.defaultMaxMs
    public var deafened = false

    public init() {}
}

public struct SpeakerStats: Sendable, Equatable {
    public var session: UInt32
    public var slot: Int
    public var framesDecoded = 0
    public var fecRecovered = 0
    public var plcFrames = 0
    public var decodeErrors = 0
    public var reorder = ReorderStats()
    public var playout = PlayoutStats()
}

final class Speaker {
    let session: UInt32
    let slot: Int
    var reorder: Reorder!
    let decoder: OpusVoiceDecoder
    let playout: PlayoutBuffer
    var lastActive: Double
    /// Lost marks waiting for the packet that ends the run (its FEC).
    var pendingLost: [UInt16] = []
    var stats: SpeakerStats
    unowned let owner: ReceivePipeline

    init(session: UInt32, slot: Int, outputRate: Double, settings: ListenSettings, now: Double,
         owner: ReceivePipeline) throws {
        self.session = session
        self.slot = slot
        self.owner = owner
        decoder = try OpusVoiceDecoder()
        playout = PlayoutBuffer(outputRate: outputRate, minMs: settings.playoutMinMs, maxMs: settings.playoutMaxMs)
        lastActive = now
        stats = SpeakerStats(session: session, slot: slot)
        pendingLost.reserveCapacity(16)
        reorder = Reorder { [unowned self] e in self.onReorder(e) }
    }

    private func onReorder(_ e: ReorderEvent) {
        let now = owner.now
        switch e {
        case .spurt:
            concealPending(now)
        case .lost(let seq):
            pendingLost.append(seq)
        case .frame(let seq, let payload):
            payload.withUnsafeBufferPointer { p in
                if !pendingLost.isEmpty {
                    let last = pendingLost.removeLast()
                    concealPending(now)
                    let ok = (try? decoder.decodeFEC(from: p, into: owner.pcm)) ?? 0
                    if ok == OpusVoice.frameSamples {
                        stats.fecRecovered += 1
                        playout.pushPcm(last, owner.pcm, count: ok, now)
                    } else {
                        playout.pushLost(last, now)
                    }
                }
                // A packet that is not one 20 ms frame (the only size the protocol carries) plays as lost.
                let n = OpusVoiceDecoder.samples(in: p) == Int32(OpusVoice.frameSamples)
                    ? ((try? decoder.decode(p, into: owner.pcm)) ?? -1) : -1
                if n == OpusVoice.frameSamples {
                    stats.framesDecoded += 1
                    playout.pushPcm(seq, owner.pcm, count: n, now)
                } else {
                    stats.decodeErrors += 1
                    concealOne(seq, now)
                }
            }
        case .end:
            concealPending(now)
            playout.end()
        }
    }

    /// PLC for every pending lost mark.
    private func concealPending(_ now: Double) {
        for seq in pendingLost { concealOne(seq, now) }
        pendingLost.removeAll(keepingCapacity: true)
    }

    private func concealOne(_ seq: UInt16, _ now: Double) {
        if let n = try? decoder.conceal(into: owner.pcm), n == OpusVoice.frameSamples {
            stats.plcFrames += 1
            playout.pushPcm(seq, owner.pcm, count: n, now)
        } else {
            playout.pushLost(seq, now)
        }
    }

    func reset() {
        reorder.reset()
        decoder.reset()
        pendingLost.removeAll(keepingCapacity: true)
        playout.reset()
    }
}

public final class ReceivePipeline {
    public static let idleMs: Double = 30_000
    /// Render granularity when filling slot rings.
    static let chunk = 128

    public let mixer: MixerStorage
    public let board: TalkingBoard
    private(set) var now: Double = 0
    private var speakers: [UInt32: Speaker] = [:]
    private var freeSlots: [Int]
    private var settings = ListenSettings()
    private var tracker: TalkingTracker!
    private var outputRate: Double
    /// Decode output scratch (one frame).
    let pcm: UnsafeMutablePointer<Float>
    private let renderBuf: UnsafeMutablePointer<Float>
    private var priorityTalking = false
    private var gainsDirty = true
    /// Edges since the last call to takeEdges (tests, stats).
    public private(set) var edges: [TalkingTracker.Edge] = []
    private var dropped = 0

    public init(mixer: MixerStorage, board: TalkingBoard, outputRate: Double = 48_000) {
        self.mixer = mixer
        self.board = board
        self.outputRate = outputRate
        freeSlots = Array((0..<mixer.slotCount).reversed())
        pcm = .allocate(capacity: OpusVoice.frameSamples)
        pcm.initialize(repeating: 0, count: OpusVoice.frameSamples)
        renderBuf = .allocate(capacity: Self.chunk)
        renderBuf.initialize(repeating: 0, count: Self.chunk)
        tracker = TalkingTracker { [unowned self] e in self.onEdge(e) }
    }

    deinit {
        pcm.deallocate()
        renderBuf.deallocate()
    }

    public func setOutputRate(_ rate: Double) {
        outputRate = rate
        for s in speakers.values { s.playout.setOutputRate(rate) }
    }

    public func apply(_ new: ListenSettings) {
        let old = settings
        settings = new
        if new.playoutMinMs != old.playoutMinMs || new.playoutMaxMs != old.playoutMaxMs {
            for s in speakers.values { s.playout.configure(minMs: new.playoutMinMs, maxMs: new.playoutMaxMs) }
        }
        if new.deafened && !old.deafened { silenceAll() }
        // A locally muted speaker's buffered spurt is no longer wanted.
        for session in new.muted.subtracting(old.muted) {
            if let s = speakers[session] { s.reset(); tracker.off(session) }
        }
        gainsDirty = true
    }

    /// One received frame (from the inbox).
    public func receive(_ v: ReceivedVoice, now: Double) {
        self.now = now
        if settings.deafened || settings.muted.contains(v.sender) { return }
        guard let s = speaker(v.sender, now) else { dropped += 1; return }
        s.lastActive = now
        tracker.frame(session: v.sender, context: v.context, seq: v.seq,
                      terminator: v.flags.contains(.terminator), now: now)
        s.reorder.push(VoicePacket(seq: v.seq, payload: v.opus, terminator: v.flags.contains(.terminator)), now)
    }

    /// Timers: reorder holds, talking timeouts, idle speakers; then gains.
    public func tick(now: Double) {
        self.now = now
        for s in speakers.values { s.reorder.poll(now) }
        tracker.tick(now: now)
        for (id, s) in speakers where now - s.lastActive > Self.idleMs && s.playout.isSilent { remove(id, s) }
        if gainsDirty { updateGains() }
    }

    /// Keep each active slot's ring `ahead` samples ahead of the mixer.
    public func fill(ahead: Int, now: Double) {
        self.now = now
        for s in speakers.values {
            let ring = mixer.core.ring(s.slot)
            while ring.availableToRead() < ahead && !s.playout.isSilent {
                let n = min(Self.chunk, ring.availableToWrite())
                if n <= 0 { break }
                s.playout.render(renderBuf, n, now)
                ring.write(renderBuf, n)
            }
        }
    }

    /// The session left the server.
    public func removeSession(_ session: UInt32) {
        tracker.remove(session)
        if let s = speakers[session] { remove(session, s) }
    }

    public func stats() -> [SpeakerStats] {
        speakers.values.map { s in
            var st = s.stats
            st.reorder = s.reorder.stats
            st.playout = s.playout.stats()
            return st
        }.sorted { $0.session < $1.session }
    }

    public func takeEdges() -> [TalkingTracker.Edge] {
        defer { edges.removeAll(keepingCapacity: true) }
        return edges
    }

    public var droppedNoSlot: Int { dropped }

    // MARK: - internals

    private func speaker(_ session: UInt32, _ now: Double) -> Speaker? {
        if let s = speakers[session] { return s }
        guard let slot = freeSlots.popLast() else { return nil }
        guard let s = try? Speaker(session: session, slot: slot, outputRate: outputRate, settings: settings,
                                   now: now, owner: self) else {
            freeSlots.append(slot)
            return nil
        }
        speakers[session] = s
        board.set(slot: slot, session: session, talking: false, context: .normal)
        mixer.activate(slot: slot, gain: gainFor(session))
        return s
    }

    private func remove(_ session: UInt32, _ s: Speaker) {
        tracker.off(session)
        mixer.deactivate(slot: s.slot)
        board.set(slot: s.slot, session: 0, talking: false, context: .normal)
        speakers[session] = nil
        freeSlots.append(s.slot)
    }

    private func silenceAll() {
        for s in speakers.values { s.reset() }
        tracker.clear()
    }

    private func onEdge(_ e: TalkingTracker.Edge) {
        edges.append(e)
        if edges.count > 1024 { edges.removeFirst(edges.count - 1024) }
        if let s = speakers[e.session] {
            board.set(slot: s.slot, session: e.session, talking: e.on, context: e.context)
        }
        if settings.priority.contains(e.session) { gainsDirty = true }
    }

    private func gainFor(_ session: UInt32) -> Float {
        speakerGain(volume: settings.volume[session] ?? 1, muted: settings.muted.contains(session),
                    priorityTalking: priorityTalking, isPriority: settings.priority.contains(session))
    }

    private func updateGains() {
        gainsDirty = false
        priorityTalking = settings.priority.contains { tracker.isTalking($0) }
        for (id, s) in speakers { mixer.setGain(slot: s.slot, gainFor(id)) }
    }
}
