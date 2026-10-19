// Wave 1 (agent 7: web audio/**) owns this file.
//
// One WebCodecs AudioDecoder per speaker, on the engine worker, fed in sequence
// order by reorder.ts. Each Opus packet comes out as one 48 kHz mono
// Float32Array frame of FRAME_SAMPLES, ready to transfer to the playback
// worklet.
//
// The protocol carries 20 ms Opus frames only (docs/protocol.md: seq advances
// by 2 per frame, and reorder.ts, the playout buffer and PLC all count in 20 ms
// frames). A packet that decodes to any other length is not split or padded:
// it is skipped (onSkip), and the caller conceals it as a lost frame.
//
// Compiles under the app and worker tsconfigs.

import { FRAME_SAMPLES, SAMPLE_RATE } from '../contracts/worklet'

export const DECODER_CONFIG: AudioDecoderConfig = { codec: 'opus', sampleRate: SAMPLE_RATE, numberOfChannels: 1 }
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
  stats = { decoded: 0, errors: 0, skipped: 0 }

  constructor(private readonly options: VoiceDecoderOptions) {}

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
    dec.configure(DECODER_CONFIG)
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
      const pcm = new Float32Array(n)
      data.copyTo(pcm, { planeIndex: 0, format: 'f32-planar' })
      this.stats.decoded++
      this.options.onFrame(seq, pcm)
    } finally {
      data.close()
    }
  }
}
