// One WebCodecs AudioDecoder per speaker, on the engine worker, fed in sequence
// order by reorder.ts. Each Opus packet comes out as one 48 kHz mono
// Float32Array frame of FRAME_SAMPLES, ready to transfer to the playback
// worklet. Screen share audio declared stereo (audio_channels 2) uses a
// stereo decoder whose frames are 2 * FRAME_SAMPLES, interleaved L/R (the
// layout the capture worklet and the stereo playout buffer use).
//
// The protocol carries 20 ms Opus frames only (docs/protocol.md: seq advances
// by 2 per frame, and reorder.ts, the playout buffer and PLC all count in 20 ms
// frames). A packet that decodes to any other length is not split or padded:
// it is skipped (onSkip), and the caller conceals it as a lost frame.
//
// Compiles under the app and worker tsconfigs.

import { FRAME_SAMPLES, SAMPLE_RATE } from '../contracts/worklet'

export const DECODER_CONFIG: AudioDecoderConfig = { codec: 'opus', sampleRate: SAMPLE_RATE, numberOfChannels: 1 }
const STEREO_CONFIG: AudioDecoderConfig = { ...DECODER_CONFIG, numberOfChannels: 2 }
const FRAME_US = (FRAME_SAMPLES * 1_000_000) / SAMPLE_RATE
const SLOTS = 256

export async function decoderSupported(): Promise<boolean> {
  if (typeof AudioDecoder === 'undefined') return false
  try {
    const r = await AudioDecoder.isConfigSupported(DECODER_CONFIG)
    return r.supported === true
  } catch {
    return false
  }
}

export interface VoiceDecoderOptions {
  /** 1 (default) or 2: frames come out interleaved L/R. */
  channels?: 1 | 2
  /** A decoded 20 ms frame. pcm is fresh and may be transferred. */
  onFrame: (seq: number, pcm: Float32Array) => void
  /** The packet for seq decoded to `samples` != FRAME_SAMPLES and was dropped. */
  onSkip?: (seq: number, samples: number) => void
  onError?: (e: Error) => void
}

export class VoiceDecoder {
  private dec: AudioDecoder | null = null
  private counter = 0
  /** counter % SLOTS -> seq, recovered from the output timestamp. */
  private readonly seqs = new Int32Array(SLOTS)
  private closed = false
  readonly channels: 1 | 2
  /** One decoded plane, before interleaving (stereo only). */
  private plane: Float32Array | null = null
  stats = { decoded: 0, errors: 0, skipped: 0 }

  constructor(private readonly options: VoiceDecoderOptions) {
    this.channels = options.channels ?? 1
  }

  /** Number of packets queued inside the decoder. */
  get queueSize(): number {
    return this.dec?.decodeQueueSize ?? 0
  }

  decode(seq: number, payload: Uint8Array): void {
    if (this.closed || payload.length === 0) return
    const dec = this.ensure()
    const idx = this.counter++
    this.seqs[idx % SLOTS] = seq & 0xffff
    try {
      dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: idx * FRAME_US, data: payload }))
    } catch (e) {
      this.fail(e)
    }
  }

  /** Drop the decoder state (next spurt starts clean). */
  reset(): void {
    if (this.dec && this.dec.state !== 'closed') this.dec.close()
    this.dec = null
  }

  close(): void {
    this.closed = true
    this.reset()
  }

  private ensure(): AudioDecoder {
    if (this.dec && this.dec.state === 'configured') return this.dec
    const dec = new AudioDecoder({
      output: (data) => this.onData(data),
      error: (e) => this.fail(e),
    })
    dec.configure(this.channels === 2 ? STEREO_CONFIG : DECODER_CONFIG)
    this.dec = dec
    return dec
  }

  private fail(e: unknown): void {
    this.stats.errors++
    // WebCodecs errors close the codec: recreate it on the next packet.
    if (this.dec && this.dec.state !== 'closed') this.dec.close()
    this.dec = null
    this.options.onError?.(e instanceof Error ? e : new Error(String(e)))
  }

  private onData(data: AudioData): void {
    try {
      const idx = Math.round(data.timestamp / FRAME_US)
      const seq = this.seqs[((idx % SLOTS) + SLOTS) % SLOTS]!
      const n = data.numberOfFrames
      if (n !== FRAME_SAMPLES) {
        this.stats.skipped++
        this.options.onSkip?.(seq, n)
        return
      }
      const pcm = new Float32Array(n * this.channels)
      if (this.channels === 1) {
        data.copyTo(pcm, { planeIndex: 0, format: 'f32-planar' })
      } else {
        // f32-planar is the one conversion every implementation must offer,
        // so copy plane by plane and interleave. A mono stream plays on both.
        const plane = (this.plane ??= new Float32Array(FRAME_SAMPLES))
        const planes = Math.min(2, data.numberOfChannels || 1)
        for (let c = 0; c < 2; c++) {
          if (c < planes) data.copyTo(plane, { planeIndex: c, format: 'f32-planar' })
          for (let i = 0; i < n; i++) pcm[2 * i + c] = plane[i]!
        }
      }
      this.stats.decoded++
      this.options.onFrame(seq, pcm)
    } finally {
      data.close()
    }
  }
}
