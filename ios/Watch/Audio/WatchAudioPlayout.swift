import Foundation

private final class WatchAudioSpeaker {
    private static let window = 48 // 24 frames, in 10 ms sequence units.
    private static let prebuffer = Duration.milliseconds(40)
    private let decoder: WatchOpusDecoder
    private var packets: [UInt16: Data] = [:]
    private var next: UInt16?
    private var lastPlayed: UInt16?
    private var readyAt: ContinuousClock.Instant?
    private var concealed = 0
    private var ended = false
    private(set) var lastArrival: ContinuousClock.Instant

    var hasWork: Bool { next != nil }

    init(now: ContinuousClock.Instant) throws {
        lastArrival = now
        decoder = try WatchOpusDecoder()
    }

    func push(seq: UInt16, packet: Data, now: ContinuousClock.Instant) {
        if now - lastArrival >= .milliseconds(200) {
            packets.removeAll(keepingCapacity: true)
            next = nil
            lastPlayed = nil
            ended = false
        }
        if let next {
            let delta = Self.distance(seq, from: next)
            guard abs(delta) <= Self.window, delta.isMultiple(of: 2),
                  delta >= 0 || readyAt != nil else { return }
        }
        if let lastPlayed {
            let delta = Self.distance(seq, from: lastPlayed)
            if ended && !packet.isEmpty && abs(delta) > Self.window {
                self.lastPlayed = nil
            } else if delta <= 0 {
                return
            }
        }
        guard packets[seq] == nil, packets.count < Self.window / 2 else { return }
        lastArrival = now
        packets[seq] = packet
        if let next {
            if Self.distance(seq, from: next) < 0 { self.next = seq }
        } else {
            begin(at: seq, now: now)
        }
    }

    func render(at now: ContinuousClock.Instant, into pcm: inout [Float]) -> Bool {
        guard let seq = next else { return false }
        if let readyAt {
            guard now >= readyAt else { return false }
            self.readyAt = nil
        }

        let following = seq &+ 2
        if let packet = packets.removeValue(forKey: seq) {
            lastPlayed = seq
            if packet.isEmpty {
                ended = true
                advanceToBufferedPacket(after: seq, now: now)
                return false
            }
            concealed = 0
            next = following
            if decoder.decode(packet, into: &pcm) { return true }
            return decoder.decode(nil, into: &pcm)
        }

        guard concealed < 3 else {
            advanceToBufferedPacket(after: seq, now: now)
            return false
        }
        concealed += 1
        next = following
        if let future = packets[following], !future.isEmpty, decoder.decode(future, fec: true, into: &pcm) {
            return true
        }
        return decoder.decode(nil, into: &pcm)
    }

    private func begin(at seq: UInt16, now: ContinuousClock.Instant) {
        decoder.reset()
        ended = false
        concealed = 0
        next = seq
        readyAt = now + Self.prebuffer
    }

    private func advanceToBufferedPacket(after seq: UInt16, now: ContinuousClock.Instant) {
        next = nil
        if let first = packets.keys.min(by: {
            Self.distance($0, from: seq) < Self.distance($1, from: seq)
        }) {
            begin(at: first, now: now)
        }
    }

    private static func distance(_ value: UInt16, from reference: UInt16) -> Int {
        Int(Int16(bitPattern: value &- reference))
    }
}

@WatchAudioActor
final class WatchAudioPlayout {
    private static let maxSpeakers = 16
    private var speakers: [UInt32: WatchAudioSpeaker] = [:]
    private var scratch = [Float](repeating: 0, count: WatchOpus.samples)

    var hasWork: Bool { speakers.values.contains(where: \.hasWork) }

    func enqueue(sender: UInt32, seq: UInt16, opus: Data, now: ContinuousClock.Instant) {
        guard opus.isEmpty || WatchOpus.isVoicePacket(opus) else { return }
        if let speaker = speakers[sender] {
            speaker.push(seq: seq, packet: opus, now: now)
            return
        }

        guard !opus.isEmpty else { return }
        speakers = speakers.filter { now - $0.value.lastArrival < .seconds(2) || $0.value.hasWork }
        if speakers.count == Self.maxSpeakers,
           let oldest = speakers.filter({ !$0.value.hasWork }).min(by: {
               $0.value.lastArrival < $1.value.lastArrival
           })?.key {
            speakers.removeValue(forKey: oldest)
        }
        guard speakers.count < Self.maxSpeakers, let speaker = try? WatchAudioSpeaker(now: now) else { return }
        speakers[sender] = speaker
        speaker.push(seq: seq, packet: opus, now: now)
    }

    @discardableResult
    func mix(at now: ContinuousClock.Instant, into output: UnsafeMutableBufferPointer<Float>) -> Bool {
        output.update(repeating: 0)
        var count = 0
        for speaker in speakers.values {
            if speaker.render(at: now, into: &scratch) {
                for index in scratch.indices {
                    output[index] += scratch[index]
                }
                count += 1
            }
        }
        guard count > 0 else { return false }
        let gain = 1 / sqrt(Float(count))
        for index in output.indices {
            output[index] = max(-1, min(1, output[index] * gain))
        }
        return true
    }
}
