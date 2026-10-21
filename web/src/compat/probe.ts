// What this browser can do. Hard requirements fail to the UnsupportedScreen;
// a missing Opus encoder only means listen-only (you can hear, not talk).
// WebTransport is not one of them: without it (or without its datagrams) the
// client connects over the WebSocket relay, so only having neither fails.
// The probe reads everything off an injectable global so it is testable in
// Node.

export interface CompatReport {
  /** Hard requirements that are missing (empty = supported). */
  missing: string[]
  /** True when everything works except sending voice. */
  listenOnly: boolean
}

type Codecs = {
  isConfigSupported(c: Record<string, unknown>): Promise<{ supported?: boolean }>
}

/** The globals the probe reads (window in the app). */
export interface ProbeEnv {
  isSecureContext?: boolean
  WebTransport?: unknown
  WebSocket?: unknown
  AudioWorkletNode?: unknown
  AudioEncoder?: Codecs
  AudioDecoder?: Codecs
  crypto?: { subtle?: unknown }
  indexedDB?: unknown
}

const OPUS = { codec: 'opus', sampleRate: 48000, numberOfChannels: 1 }

async function supported(codec: Codecs | undefined, config: Record<string, unknown>): Promise<boolean> {
  if (!codec || typeof codec.isConfigSupported !== 'function') return false
  try {
    return Boolean((await codec.isConfigSupported(config)).supported)
  } catch {
    return false
  }
}

export async function probeCompat(env: ProbeEnv = globalThis as unknown as ProbeEnv): Promise<CompatReport> {
  const missing: string[] = []
  if (!env.isSecureContext) missing.push('a secure context (HTTPS)')
  const quic = typeof env.WebTransport === 'function' && 'datagrams' in (env.WebTransport as { prototype: object }).prototype
  if (!quic && typeof env.WebSocket !== 'function') {
    missing.push(typeof env.WebTransport === 'function' ? 'WebTransport datagrams or WebSocket' : 'WebTransport or WebSocket')
  }
  if (typeof env.AudioWorkletNode !== 'function') missing.push('AudioWorklet')
  if (!env.crypto?.subtle) missing.push('Web Crypto')
  if (!env.indexedDB) missing.push('IndexedDB')
  const [decode, encode] = await Promise.all([
    supported(env.AudioDecoder, OPUS),
    supported(env.AudioEncoder, { ...OPUS, bitrate: 40000 }),
  ])
  if (!decode) missing.push('an Opus decoder (WebCodecs AudioDecoder)')
  return { missing, listenOnly: missing.length === 0 && !encode }
}

// ─── screen sharing ─────────────────────────────────────────────────────────

/** What screen sharing needs, read off the page (see shareProbeEnv in engine/client.ts). */
export interface ShareProbeEnv {
  VideoEncoder?: Codecs
  VideoDecoder?: Codecs
  /** navigator.mediaDevices.getDisplayMedia exists (or a debug capture source is set). */
  displayCapture?: boolean
  /** Frames can be taken off a track: MediaStreamTrackProcessor or requestVideoFrameCallback. */
  frameSource?: boolean
  /** HTMLCanvasElement.transferControlToOffscreen exists. */
  offscreenCanvas?: boolean
}

const VP9_PROBE = { codec: 'vp09.00.10.08', width: 1280, height: 720, bitrate: 2_500_000, framerate: 30, latencyMode: 'realtime' }
const VP9_DECODE_PROBE = { codec: 'vp09.00.10.08', codedWidth: 1280, codedHeight: 720 }

/**
 * VP9 encode/decode probe. No encoder (or no way to capture): view-only; no
 * decoder: cannot watch. Never takes longer than timeoutMs.
 */
export async function probeShare(
  env: ShareProbeEnv,
  timeoutMs = 2000,
): Promise<{ encode: boolean; decode: boolean; reason?: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<boolean>((r) => {
    timer = setTimeout(() => r(false), timeoutMs)
  })
  const [enc, dec] = await Promise.all([
    Promise.race([supported(env.VideoEncoder, VP9_PROBE), late]),
    Promise.race([supported(env.VideoDecoder, VP9_DECODE_PROBE), late]),
  ])
  clearTimeout(timer)
  const decode = dec && env.offscreenCanvas === true
  const encode = enc && env.displayCapture === true && env.frameSource === true
  const out: { encode: boolean; decode: boolean; reason?: string } = { encode, decode }
  if (!decode) out.reason = dec ? 'This browser cannot draw video off the main thread (OffscreenCanvas).' : 'This browser cannot decode VP9 video.'
  else if (!encode) {
    out.reason = !env.displayCapture
      ? 'This browser cannot capture the screen.'
      : !enc
        ? 'This browser cannot encode VP9 video.'
        : 'This browser cannot read frames from a screen capture.'
  }
  return out
}
