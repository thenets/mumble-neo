// Wave 2 (agent 10: UI core) owns this file.
//
// What this browser can do. Hard requirements fail to the UnsupportedScreen;
// a missing Opus encoder only means listen-only (you can hear, not talk).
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
  if (typeof env.WebTransport !== 'function') missing.push('WebTransport')
  else if (!('datagrams' in (env.WebTransport as { prototype: object }).prototype)) missing.push('WebTransport datagrams')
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
