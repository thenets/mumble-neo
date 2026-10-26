/**
 * End-to-end encryption checks shared by the browser suites (docs/e2ee.md).
 *
 * run.sh starts the server with NEO_E2E_VOICE_TAP, a test hook that
 * appends every voice and share audio body the server relays to a file
 * ("<sender session> <body hex>" per line), and exports its path as
 * E2E_VOICE_TAP. So a suite can look at exactly what the server forwarded
 * and play the eavesdropper: hand those bytes to a real Opus decoder
 * (WebCodecs, in a browser) and listen for the speaker's fixture tones. A
 * listener with the key hears them; the server's copy must not.
 */
import { existsSync, readFileSync } from 'node:fs'
import { SIGNATURES } from './wav.mjs'

/**
 * Every c->s datagram the server relayed so far, split as the server sees it
 * (docs/protocol.md section 5): [{ sender, type (0 voice, 2 share audio),
 * body (the encrypted frame: key id, counter, ciphertext and tag) }], or null
 * without the tap.
 */
export function readVoiceTap() {
  const path = process.env.E2E_VOICE_TAP
  if (!path || !existsSync(path)) return null
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sender, hex = ''] = line.split(' ')
      const d = Uint8Array.from(Buffer.from(hex, 'hex'))
      const type = d[0] >> 4
      // voice: [hdr][target][seq u16][sealed position 28 if P][body]; share audio: [hdr][seq u16][body]
      const off = type === 2 ? 3 : 4 + (d[0] & 0x2 ? 28 : 0)
      return { sender: Number(sender), type, body: d.subarray(off) }
    })
}

/** A user's session as `peer` sees it (by name), or 0. */
export async function sessionOf(peer, name) {
  return peer.page.evaluate((n) => (window.mumbleNeo?.getUsers() ?? []).find((u) => u.name === n)?.session ?? 0, name)
}

/**
 * In `page`, decode each body as Opus (whole, and without the 8-byte key id
 * and counter header, in case the payload sat behind it in clear) and
 * measure every decoded 20 ms frame at `freqs` (Goertzel, 48 kHz) against
 * the median of a spread of other frequencies. Returns how many packets
 * decoded, how many the decoder refused, and per frequency the median and
 * the 90th percentile of that ratio over the frames: a speaker's tone in
 * the clear shows in most frames, garbage in none.
 *
 * The positive control: the same measurement over real Opus that the page
 * encodes from a pure tone at freqs[0] must find it (`control`), or the
 * check would prove nothing.
 */
export const EAVESDROP = async ({ bodies, freqs }) => {
  const frames = []
  let decoded = 0
  let refused = 0
  const decodeOne = (bytes) =>
    new Promise((resolve) => {
      let done = false
      const finish = (ok) => {
        if (done) return
        done = true
        try {
          dec.close()
        } catch {
          /* closed by the error */
        }
        resolve(ok)
      }
      const dec = new AudioDecoder({
        output: (d) => {
          const n = d.numberOfFrames
          const buf = new Float32Array(n)
          try {
            d.copyTo(buf, { planeIndex: 0, format: 'f32-planar' })
            frames.push(buf)
          } catch {
            /* an odd format: skip */
          }
          d.close()
        },
        error: () => finish(false),
      })
      try {
        dec.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 })
        dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: 0, data: bytes }))
        dec.flush().then(() => finish(true), () => finish(false))
      } catch {
        finish(false)
      }
    })
  const mag = (x, f) => {
    const w = (2 * Math.PI * f) / 48000
    const c = 2 * Math.cos(w)
    let s1 = 0
    let s2 = 0
    for (let i = 0; i < x.length; i++) {
      const s = (Number.isFinite(x[i]) ? x[i] : 0) + c * s1 - s2
      s2 = s1
      s1 = s
    }
    return Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - c * s1 * s2))
  }
  /** Per frequency: the median and 90th percentile, over frames, of tone / median of other frequencies. */
  const measure = (list) => {
    const per = Object.fromEntries(freqs.map((f) => [f, []]))
    for (const x of list) {
      if (x.length < 480) continue
      // Against the spectrum right around the tone (a 20 ms frame resolves
      // 50 Hz): a tone is a peak there, while broadband noise with a
      // spectral tilt is not.
      for (const f of freqs) {
        const reference = [-200, -150, -100, 100, 150, 200].map((d) => mag(x, f + d)).sort((a, b) => a - b)
        const floor = Math.max(1e-9, (reference[2] + reference[3]) / 2)
        per[f].push(mag(x, f) / floor)
      }
    }
    const q = (v, p) => (v.length ? [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * p))] : 0)
    return Object.fromEntries(freqs.map((f) => [f, { median: q(per[f], 0.5), p90: q(per[f], 0.9) }]))
  }
  for (const hex of bodies) {
    const b = new Uint8Array(hex.match(/../g).map((x) => parseInt(x, 16)))
    for (const v of [b, b.subarray(8)]) {
      if (v.length === 0) continue
      if (await decodeOne(v)) decoded++
      else refused++
    }
  }
  const ratios = measure(frames)
  const heardFrames = frames.length

  // Positive control: real Opus of a tone at freqs[0], through the same decoder and measure.
  frames.length = 0
  const packets = []
  const enc = new AudioEncoder({ output: (c) => {
    const b = new Uint8Array(c.byteLength)
    c.copyTo(b)
    packets.push(b)
  }, error: () => undefined })
  enc.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 40000 })
  for (let k = 0; k < 25; k++) {
    const s = new Float32Array(960)
    for (let i = 0; i < 960; i++) s[i] = 0.3 * Math.sin((2 * Math.PI * freqs[0] * (k * 960 + i)) / 48000)
    enc.encode(new AudioData({ format: 'f32-planar', sampleRate: 48000, numberOfFrames: 960, numberOfChannels: 1, timestamp: k * 20000, data: s }))
  }
  await enc.flush()
  enc.close()
  for (const p of packets) await decodeOne(p)
  const control = measure(frames.slice(5))[freqs[0]]
  return { decoded, refused, frames: heardFrames, ratios, control }
}

/**
 * The server-side check: what the server relayed for `speaker` (session
 * `session`) is encrypted. Structure (every body is key id, counter and at
 * least a tag; counters never repeat under a key id) and content (a real
 * Opus decoder in `decoderPeer`'s page cannot get the speaker's tones out of
 * it). Returns false when the tap is not available.
 */
export async function checkServerSawCiphertext(h, decoderPeer, speaker, session, { max = 120, label = 'voice', type = 0 } = {}) {
  const tap = readVoiceTap()
  if (!tap) {
    console.log('   (no E2E_VOICE_TAP: skipping the server capture check)')
    return false
  }
  const mine = tap.filter((t) => t.sender === session && t.type === type)
  h.check(`the server relayed ${speaker.name}'s ${label} (captured by the test hook)`, mine.length > 0, `${mine.length} bodies`)
  if (mine.length === 0) return true
  const seen = new Map()
  const dups = []
  let short = 0
  let reused = 0
  let resent = 0
  for (const { body } of mine) {
    if (body.length < 24) short++
    const id = Buffer.from(body.subarray(0, 8)).toString('hex')
    const before = seen.get(id)
    if (before !== undefined) {
      // The same bytes twice is a copy (harmless); different bytes under one nonce would be fatal.
      if (Buffer.compare(Buffer.from(before), Buffer.from(body)) === 0) resent++
      else {
        reused++
        dups.push(`${id} (${before.length} and ${body.length} bytes)`)
      }
    }
    seen.set(id, body)
  }
  h.check(`every relayed ${label} body is an encrypted frame (key id, counter, ciphertext and tag)`, short === 0, `${short} shorter than 24 bytes`)
  h.check(`no (key id, counter) seals two different frames: no nonce reuse`, reused === 0, `${reused} reused, ${resent} identical copies in ${mine.length}${dups.length ? `: ${dups.join('; ')}` : ''}`)
  // The biggest bodies are the talking ones (terminators are 24 bytes).
  const sample = [...mine].sort((a, b) => b.body.length - a.body.length).slice(0, max)
  const freqs = speaker.signature.length ? speaker.signature : SIGNATURES[speaker.voice] ?? []
  const r = await decoderPeer.page.evaluate(EAVESDROP, { bodies: sample.map((t) => Buffer.from(t.body).toString('hex')), freqs })
  const best = Math.max(0, ...Object.values(r.ratios).map((x) => x.median))
  h.check(
    `the eavesdropping check works: the same decoder and measure find a tone in real Opus`,
    r.control.median >= 8,
    `${freqs[0]} Hz in clear Opus: median ${r.control.median.toFixed(1)}x`,
  )
  h.check(
    `an Opus decoder fed what the server relayed does not recover ${speaker.name}'s ${label}`,
    best < 3,
    `${r.decoded} decoded, ${r.refused} refused (${r.frames} frames); tone/noise median (p90): ${Object.entries(r.ratios).map(([f, x]) => `${f} Hz ${x.median.toFixed(1)}x (${x.p90.toFixed(1)}x)`).join(', ')}`,
  )
  return true
}

/**
 * window.__mumbleNeo.stats.e2ee of a peer (counters only), or null. The hook
 * gets stats once a second, so a peer that connected a moment ago has none
 * yet: wait for the first (up to 5 s) rather than read too early.
 */
export async function e2eeStats(peer) {
  await peer.page.waitForFunction(() => Boolean(window.__mumbleNeo?.stats?.e2ee), null, { timeout: 5000 }).catch(() => undefined)
  return peer.page.evaluate(() => window.__mumbleNeo?.stats?.e2ee ?? null)
}

/** The hook's e2ee counters never carry anything that looks like key material. */
export async function checkHookHasNoKeys(h, peer) {
  const hook = await peer.hook()
  const text = JSON.stringify(hook ?? {})
  const e2ee = hook?.stats?.e2ee
  h.check(`${peer.name}'s debug hook reports end-to-end encryption counters`, Boolean(e2ee) && typeof e2ee.framesOpened === 'number')
  h.check(
    `${peer.name}'s debug hook holds no key material`,
    !/"(?:raw|key|fk|wrap|secret|dh|privateKey)"\s*:/i.test(JSON.stringify(e2ee ?? {})) && !/[0-9a-f]{64,}/i.test(text.replace(/"fingerprint":"[0-9a-f]{64}"/g, '')),
  )
}
