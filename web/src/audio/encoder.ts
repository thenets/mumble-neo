// Opus encoding through WebCodecs AudioEncoder, on the engine worker. One
// encoder for the whole session: 48 kHz mono, 20 ms frames, in-band FEC on and
// DTX off (the transmit gate decides when to send, so DTX would only add
// gaps the receiver has to tell apart from loss).
//
// Sequence numbers count 10 ms units (docs/protocol.md), so each 20 ms frame
// advances seq by 2, wrapping at 16 bits. When the gate closes, end() flushes
// the encoder and then emits a terminator (empty payload, the next seq) twice,
// 20 ms apart; both copies carry the same seq, so a receiver that gets both
// drops the second as a duplicate. Frames encoded after end() are held back
// until that spurt's terminator has gone out, so packets always leave in seq
// order.
//
// encode() takes an opaque tag (the engine passes where the frame goes: voice
// target and position) that comes back on the frame's packet; a terminator
// carries the tag of its spurt's last frame. Encoding is asynchronous, so the
// route a frame was captured under must travel with it.
//
// Screen share audio uses a second instance with channels 2 (interleaved
// frames from a stereo capture worklet) and application 'audio' (music):
// same framing, seq rules and terminators.
//
// Compiles under the app and worker tsconfigs (WebCodecs is in both libs).

import { FRAME_SAMPLES, SAMPLE_RATE } from '../contracts/worklet'

export interface EncodedVoice {
  /** u16, 10 ms units. */
  seq: number
  /** Opus packet; empty on a terminator. */
  payload: Uint8Array
  terminator: boolean
  /** The tag passed to encode() for this frame (a terminator: its spurt's last). */
  tag?: unknown
}

export interface VoiceEncoderOptions {
  /** Requested Opus bitrate, bits/s (default 40 kbps). */
  bitrate?: number
  /** Server max_bandwidth, bits/s including headers (0 or absent: no cap). */
  maxBandwidth?: number
  /** First sequence number (default random). */
  seq?: number
  onPacket: (p: EncodedVoice) => void
  onError?: (e: Error) => void
  /** Delay between the two terminator copies, ms (default 20). */
  terminatorGapMs?: number
  /** 1 (default) or 2: encode() then takes interleaved stereo frames of 2 * FRAME_SAMPLES. */
  channels?: 1 | 2
  /** Opus application: 'voip' (default, voice) or 'audio' (music, screen share audio). */
  application?: OpusApplication
}

export type OpusApplication = 'voip' | 'audio'

export const DEFAULT_BITRATE = 40_000
export const MIN_BITRATE = 6_000
export const MAX_BITRATE = 128_000
/**
 * Per-packet overhead counted against max_bandwidth: IPv6 (40) + UDP (8) +
 * QUIC short header, datagram frame and AEAD tag (~28) + our voice header (4,
 * more with a position), rounded to 80 bytes, plus end-to-end encryption's
 * key id, counter and tag (24, docs/e2ee.md). 104 bytes; at 50 packets/s
 * that is 41.6 kbps. It also covers what the server charges a positional
 * frame (its body + 4 + a 28-byte sealed position + 40).
 */
export const PACKET_OVERHEAD_BYTES = 104
const FRAME_US = (FRAME_SAMPLES * 1_000_000) / SAMPLE_RATE
const FRAMES_PER_SECOND = SAMPLE_RATE / FRAME_SAMPLES

/** The Opus bitrate that fits a max_bandwidth (payload + per-packet overhead). */
export function bitrateFor(requested: number, maxBandwidth: number | undefined): number {
  let b = requested
  if (maxBandwidth && maxBandwidth > 0) b = Math.min(b, maxBandwidth - PACKET_OVERHEAD_BYTES * 8 * FRAMES_PER_SECOND)
  return Math.round(Math.max(MIN_BITRATE, Math.min(MAX_BITRATE, b)))
}

/**
 * Whether this browser encodes Opus at constant bitrate: with the audio end-to-end
 * encrypted, variable bitrate packet sizes would still say something about
 * what was said (docs/e2ee.md section 6.4). Probed once; until it answers,
 * and where the browser refuses, encoders use variable bitrate (with a
 * warning) rather than not talking at all.
 */
let constantBitrate: boolean | null = null
let constantProbe: Promise<boolean> | null = null

export function probeConstantBitrate(): Promise<boolean> {
  if (constantProbe) return constantProbe
  constantProbe = (async () => {
    // No WebCodecs (or a test double without the probe): nothing to warn about.
    if (typeof AudioEncoder === 'undefined' || typeof AudioEncoder.isConfigSupported !== 'function') return null
    try {
      const r = await AudioEncoder.isConfigSupported({ ...encoderConfig(DEFAULT_BITRATE, 1, 'voip', false), bitrateMode: 'constant' })
      return r.supported === true && r.config?.bitrateMode === 'constant'
    } catch {
      return false
    }
  })().then((r) => {
    const ok = r === true
    constantBitrate = ok
    if (r === false) console.warn('encoder: this browser cannot encode Opus at constant bitrate; packet sizes vary with the audio')
    return ok
  })
  return constantProbe
}

export function encoderConfig(
  bitrate: number,
  channels: 1 | 2 = 1,
  application: OpusApplication = 'voip',
  constant: boolean = constantBitrate === true,
): AudioEncoderConfig {
  const opus: OpusEncoderConfig & { application?: string; signal?: string } = {
    frameDuration: FRAME_US,
    useinbandfec: true,
    packetlossperc: 10,
    usedtx: false,
  }
  // Newer members of OpusEncoderConfig (not in every lib.dom yet); browsers
  // that do not know them ignore them.
  if (application === 'audio') {
    opus.application = 'audio'
    opus.signal = 'music'
  }
  const cfg: AudioEncoderConfig = { codec: 'opus', sampleRate: SAMPLE_RATE, numberOfChannels: channels, bitrate, opus }
  if (constant) cfg.bitrateMode = 'constant'
  return cfg
}

/** Whether this browser can encode Opus the way we need. */
export async function encoderSupported(): Promise<boolean> {
  if (typeof AudioEncoder === 'undefined') return false
  try {
    const r = await AudioEncoder.isConfigSupported(encoderConfig(DEFAULT_BITRATE))
    return r.supported === true
  } catch {
    return false
  }
}

interface Pending {
  p: EncodedVoice
  epoch: number
}

export class VoiceEncoder {
  private enc: AudioEncoder | null = null
  private requested: number
  private maxBandwidth: number | undefined
  private bitrate: number
  private nextSeq: number
  /** Frames encoded so far; timestamps are frameIndex * 20 ms. */
  private frameIndex = 0
  /** frameIndex -> seq for in-flight frames. */
  private readonly seqOf = new Map<number, number>()
  /** Encodes since the last end(): a spurt is in progress. */
  private talking = false
  /** Spurt counter; frames of spurt e wait until spurts 0..e-1 sent their terminators. */
  private epoch = 0
  /** Number of spurts whose terminator has been sent. */
  private flushedEpoch = 0
  private readonly epochOf = new Map<number, number>()
  private readonly tagOf = new Map<number, unknown>()
  /** Tag of the current spurt's latest frame, for its terminator. */
  private spurtTag: unknown = undefined
  private readonly held: Pending[] = []
  private timers = new Set<ReturnType<typeof setTimeout>>()
  private closed = false
  private readonly gapMs: number
  private readonly channels: 1 | 2
  private readonly application: OpusApplication

  stats = { framesEncoded: 0, bytes: 0, terminators: 0 }

  constructor(private readonly options: VoiceEncoderOptions) {
    this.requested = options.bitrate ?? DEFAULT_BITRATE
    this.maxBandwidth = options.maxBandwidth
    this.bitrate = bitrateFor(this.requested, this.maxBandwidth)
    this.nextSeq = (options.seq ?? Math.floor(Math.random() * 0x10000)) & 0xfffe
    this.gapMs = options.terminatorGapMs ?? 20
    this.channels = options.channels ?? 1
    this.application = options.application ?? 'voip'
    void probeConstantBitrate()
  }

  get currentBitrate(): number {
    return this.bitrate
  }

  /** Apply a new requested bitrate and/or server cap (from ServerConfig). */
  setBitrate(requested: number | undefined, maxBandwidth?: number): void {
    if (requested !== undefined) this.requested = requested
    if (maxBandwidth !== undefined) this.maxBandwidth = maxBandwidth
    const b = bitrateFor(this.requested, this.maxBandwidth)
    if (b === this.bitrate) return
    this.bitrate = b
    if (this.enc && this.enc.state === 'configured') this.enc.configure(this.config())
  }

  private config(): AudioEncoderConfig {
    return encoderConfig(this.bitrate, this.channels, this.application)
  }

  /** Encode one 20 ms 48 kHz frame: FRAME_SAMPLES samples per channel, interleaved when stereo. */
  encode(pcm: Float32Array, tag?: unknown): void {
    if (this.closed) return
    const enc = this.ensure()
    const idx = this.frameIndex++
    this.seqOf.set(idx, this.nextSeq)
    this.epochOf.set(idx, this.epoch)
    if (tag !== undefined) this.tagOf.set(idx, tag)
    this.spurtTag = tag
    this.nextSeq = (this.nextSeq + 2) & 0xffff
    this.talking = true
    const data = new AudioData({
      format: 'f32',
      sampleRate: SAMPLE_RATE,
      numberOfFrames: pcm.length / this.channels,
      numberOfChannels: this.channels,
      timestamp: idx * FRAME_US,
      data: pcm as Float32Array<ArrayBuffer>,
    })
    try {
      enc.encode(data)
    } finally {
      data.close()
    }
  }

  /** The gate closed: flush, then send the terminator twice. */
  end(): void {
    if (this.closed || !this.talking) return
    this.talking = false
    const seq = this.nextSeq
    this.nextSeq = (this.nextSeq + 2) & 0xffff
    const epoch = this.epoch++
    const tag = this.spurtTag
    const enc = this.enc
    const done = () => {
      if (this.closed) return
      this.flushedEpoch = Math.max(this.flushedEpoch, epoch + 1)
      this.emitTerminator(seq, tag)
      this.releaseHeld()
    }
    if (enc && enc.state === 'configured') enc.flush().then(done, done)
    else done()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
    if (this.enc && this.enc.state !== 'closed') this.enc.close()
    this.enc = null
  }

  private ensure(): AudioEncoder {
    if (this.enc && this.enc.state === 'configured') return this.enc
    const enc = new AudioEncoder({
      output: (chunk) => this.onChunk(chunk),
      error: (e) => {
        // A failed encoder is closed for good: start over on the next frame.
        this.enc = null
        this.options.onError?.(e instanceof Error ? e : new Error(String(e)))
      },
    })
    enc.configure(this.config())
    this.enc = enc
    return enc
  }

  private onChunk(chunk: EncodedAudioChunk): void {
    const idx = Math.round(chunk.timestamp / FRAME_US)
    const seq = this.seqOf.get(idx)
    const epoch = this.epochOf.get(idx) ?? this.epoch
    const tag = this.tagOf.get(idx)
    this.seqOf.delete(idx)
    this.epochOf.delete(idx)
    this.tagOf.delete(idx)
    if (seq === undefined) return
    const payload = new Uint8Array(chunk.byteLength)
    chunk.copyTo(payload)
    this.stats.framesEncoded++
    this.stats.bytes += payload.length
    const p: EncodedVoice = { seq, payload, terminator: false }
    if (tag !== undefined) p.tag = tag
    if (epoch > this.flushedEpoch) this.held.push({ p, epoch })
    else this.options.onPacket(p)
  }

  private emitTerminator(seq: number, tag: unknown): void {
    this.stats.terminators++
    const send = () =>
      this.options.onPacket({ seq, payload: new Uint8Array(0), terminator: true, ...(tag !== undefined ? { tag } : {}) })
    send()
    const t = setTimeout(() => {
      this.timers.delete(t)
      if (!this.closed) send()
    }, this.gapMs)
    this.timers.add(t)
  }

  private releaseHeld(): void {
    const keep: Pending[] = []
    for (const h of this.held) {
      if (h.epoch <= this.flushedEpoch) this.options.onPacket(h.p)
      else keep.push(h)
    }
    this.held.length = 0
    this.held.push(...keep)
  }
}
