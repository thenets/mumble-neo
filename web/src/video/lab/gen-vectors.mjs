#!/usr/bin/env node
// Builds the VP9 golden vectors in server/internal/vp9/testdata/ (docs/protocol.md
// section 9, "Frame validation"):
//
//   real/*.bin     frames encoded by Chromium's WebCodecs VideoEncoder
//                  (vp09.00.10.08) from a canvas with a moving pattern
//   bad/*.bin      malformed or edge cases built from those real frames
//   manifest.json  every vector with its declared share, expected verdict and
//                  Info, plus GOP sequences with per-frame verdicts
//
//   node src/video/lab/gen-vectors.mjs             (from web/) encode + build
//   node src/video/lab/gen-vectors.mjs --no-encode rebuild bad/ and the
//                                                  manifest from committed real/
//
// The vectors are committed; tests never need Chromium. Re-encoding gives
// different (equally valid) bytes, so only re-encode on purpose.
//
// Chromium does not emit superframes (no alt-ref in its realtime libvpx
// setup, and WebCodecs offers no spatial layers for VP9), so the superframes
// here are assembled from real frames per the VP9 spec, Annex B.
//
// The page is served by Playwright's request interception on a 127.0.0.1
// URL (a secure context, which WebCodecs needs); nothing listens on a port.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fld, parseHeader } from './gen-vectors-header.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const outDir = resolve(here, '../../../../server/internal/vp9/testdata')
const CODEC = 'vp09.00.10.08'

// Sequences to encode. keys: frame indices with keyFrame: true forced.
const SEQUENCES = [
  { name: 's320', width: 320, height: 180, frames: 12, keys: [0, 8], bitrate: 300_000 },
  { name: 's642', width: 642, height: 362, frames: 5, keys: [0], bitrate: 600_000 },
  { name: 's720', width: 1280, height: 720, frames: 8, keys: [0, 5], bitrate: 1_500_000 },
  { name: 's1080', width: 1920, height: 1080, frames: 3, keys: [0], bitrate: 2_000_000 },
  { name: 's2160', width: 3840, height: 2160, frames: 2, keys: [0], bitrate: 2_000_000 },
  // Temporal layers: error_resilient_mode frames.
  { name: 'svc', width: 320, height: 180, frames: 6, keys: [0], bitrate: 300_000, scalabilityMode: 'L1T3' },
]

async function encodeAll() {
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    await page.route('http://127.0.0.1:5300/**', (r) =>
      r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>vp9 vectors</title>' }),
    )
    await page.goto('http://127.0.0.1:5300/')
    return await page.evaluate(
      async ({ seqs, codec }) => {
        const b64 = (u8) => {
          let s = ''
          for (const x of u8) s += String.fromCharCode(x)
          return btoa(s)
        }
        // A screen-like picture: gradient background, a grid of "text" bars
        // that scroll, and a moving box.
        const draw = (g, w, h, i) => {
          const grad = g.createLinearGradient(0, 0, w, h)
          grad.addColorStop(0, `hsl(${(i * 7) % 360},60%,35%)`)
          grad.addColorStop(1, `hsl(${(i * 7 + 120) % 360},60%,55%)`)
          g.fillStyle = grad
          g.fillRect(0, 0, w, h)
          const line = Math.max(6, Math.round(h / 30))
          g.fillStyle = '#f0f0f0'
          for (let y = (-(i * 3) % line) + line; y < h; y += line) {
            for (let x = line; x < w - line; x += line * 5) {
              g.fillRect(x, y, ((x * 31 + y * 17) % (line * 4)) + line, Math.max(2, line >> 2))
            }
          }
          g.fillStyle = '#d02040'
          const s = Math.round(h / 4)
          g.fillRect((i * Math.round(w / 40)) % (w - s), Math.round(h / 3), s, s)
        }
        const out = {}
        for (const seq of seqs) {
          const cfg = {
            codec,
            width: seq.width,
            height: seq.height,
            bitrate: seq.bitrate,
            framerate: 30,
            latencyMode: 'realtime',
            ...(seq.scalabilityMode ? { scalabilityMode: seq.scalabilityMode } : {}),
          }
          const sup = await VideoEncoder.isConfigSupported(cfg)
          if (!sup.supported) throw new Error(`unsupported: ${JSON.stringify(cfg)}`)
          const chunks = []
          let err = null
          const enc = new VideoEncoder({
            output: (c) => {
              const b = new Uint8Array(c.byteLength)
              c.copyTo(b)
              chunks.push({ type: c.type, data: b64(b) })
            },
            error: (e) => (err = String(e)),
          })
          enc.configure(cfg)
          const canvas = new OffscreenCanvas(seq.width, seq.height)
          const g = canvas.getContext('2d')
          for (let i = 0; i < seq.frames; i++) {
            draw(g, seq.width, seq.height, i)
            const fr = new VideoFrame(canvas, { timestamp: i * 33_333 })
            enc.encode(fr, { keyFrame: seq.keys.includes(i) })
            fr.close()
          }
          await enc.flush()
          enc.close()
          if (err) throw new Error(err)
          out[seq.name] = chunks
        }
        return out
      },
      { seqs: SEQUENCES, codec: CODEC },
    )
  } finally {
    await browser.close()
  }
}

// --- vector building -------------------------------------------------------

const manifest = { codecs: [], vectors: [], gops: [] }
const files = new Map() // relative path -> bytes

function decl(width, height) {
  return { codec: CODEC, width, height }
}

function vector(name, bytes, d, verdict, info, note) {
  const file = name.includes('/') ? `${name}.bin` : `bad/${name}.bin`
  if (!files.has(file)) files.set(file, bytes)
  const v = { name, file, decl: d, verdict }
  if (verdict === 'ok') v.info = info
  if (note) v.note = note
  manifest.vectors.push(v)
}
const ok = (name, bytes, d, info, note) => vector(name, bytes, d, 'ok', info, note)
const bad = (name, bytes, d, note) => vector(name, bytes, d, 'invalid', undefined, note)

const key = { keyframe: true, shown: true, frames: 1 }
const delta = { keyframe: false, shown: true, frames: 1 }

// Deterministic PRNG (mulberry32).
function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

/** A superframe per Annex B; overrides bend the index for malformed cases. */
function superframe(frames, { bpf, sizes, marker, firstMarker } = {}) {
  sizes ??= frames.map((f) => f.length)
  bpf ??= Math.max(...sizes.map((s) => (s < 0x100 ? 1 : s < 0x10000 ? 2 : s < 0x1000000 ? 3 : 4)))
  marker ??= 0xc0 | ((bpf - 1) << 3) | (sizes.length - 1)
  const index = [firstMarker ?? marker]
  for (const s of sizes) for (let i = 0; i < bpf; i++) index.push((s >>> (8 * i)) & 0xff)
  index.push(marker)
  return cat(...frames, Uint8Array.from(index))
}

function build(real) {
  rmSync(resolve(outDir, 'bad'), { recursive: true, force: true })

  manifest.codecs = [
    { codec: 'vp09.00.10.08', allowed: true },
    { codec: 'vp09.00.41.08', allowed: true },
    { codec: 'vp09.00.10.10', allowed: false },
    { codec: 'vp09.01.10.08', allowed: false },
    { codec: 'vp09.02.10.10', allowed: false },
    { codec: 'vp09.00.1.08', allowed: false },
    { codec: 'vp09.00.10.08.01', allowed: false },
    { codec: 'vp8', allowed: false },
    { codec: 'VP09.00.10.08', allowed: false },
    { codec: ' vp09.00.10.08', allowed: false },
    { codec: '', allowed: false },
  ]

  // Every real frame is a vector, and each sequence's GOPs are GOP vectors.
  const frame = {}
  for (const seq of SEQUENCES) {
    const chunks = real[seq.name]
    const d = decl(seq.width, seq.height)
    let gop = null
    chunks.forEach((c, i) => {
      const name = `real/${seq.name}-${String(i).padStart(2, '0')}`
      const isKey = c.type === 'key'
      ok(name, c.bytes, d, isKey ? key : delta, isKey ? 'Chromium keyframe' : 'Chromium delta frame')
      frame[`${seq.name}-${i}`] = { file: `${name}.bin`, bytes: c.bytes, key: isKey }
      if (isKey) {
        gop = { name: `${seq.name}-gop${manifest.gops.filter((g) => g.name.startsWith(seq.name)).length}`, decl: d, frames: [] }
        manifest.gops.push(gop)
      }
      gop.frames.push({ file: `${name}.bin`, k: isKey, verdict: 'ok' })
    })
  }

  const d320 = decl(320, 180)
  const K = frame['s320-0'].bytes
  const D1 = frame['s320-1'].bytes
  const D2 = frame['s320-2'].bytes
  const K720 = frame['s720-0'].bytes
  const D720 = frame['s720-1'].bytes
  const hK = parseHeader(K, d320)
  const hD = parseHeader(D1, d320)
  const hD2 = parseHeader(D2, d320)
  const hK720 = parseHeader(K720, decl(1280, 720))
  const kHeaderBytes = K.length - hK.tail.length

  // --- byte-level damage
  bad('empty', new Uint8Array(0), d320)
  for (const n of [1, 2, 4, 8, kHeaderBytes - 1, kHeaderBytes, kHeaderBytes + 1]) {
    bad(`k320-trunc-${n}`, K.subarray(0, n), d320, `keyframe truncated to ${n} bytes`)
  }
  const dHeaderBytes = D1.length - hD.tail.length
  for (const n of [1, 3, dHeaderBytes - 1, dHeaderBytes + 1]) {
    bad(`d320-trunc-${n}`, D1.subarray(0, n), d320, `delta truncated to ${n} bytes`)
  }
  {
    const hs = hK.get('header_size_in_bytes')
    bad('k320-trunc-compressed-header', K.subarray(0, kHeaderBytes + hs - 1), d320, 'ends inside the compressed header')
    bad('k320-trunc-no-tile-data', K.subarray(0, kHeaderBytes + hs), d320, 'compressed header but no tile data')
    ok('k320-trunc-one-tile-byte', K.subarray(0, kHeaderBytes + hs + 1), d320, key, 'one byte of tile data: the header parser cannot tell')
  }
  const r = rng(9)
  for (const n of [1, 16, 1000]) {
    const g = Uint8Array.from({ length: n }, () => Math.floor(r() * 256))
    g[0] = (g[0] & 0x3f) | (r() < 0.5 ? 0x00 : 0xc0) // frame_marker 0 or 3
    if (n === 1) g[0] = 0x3f
    bad(`garbage-${n}`, g, d320, 'random bytes')
  }
  bad('zeros-64', new Uint8Array(64), d320)
  bad('ones-64', new Uint8Array(64).fill(0xff), d320, 'ends in 0xff: also not a superframe')
  {
    const m0 = K.slice()
    m0[0] &= 0x3f
    bad('k320-marker-0', m0, d320, 'frame_marker 0')
    const m3 = K.slice()
    m3[0] |= 0xc0
    bad('k320-marker-3', m3, d320, 'frame_marker 3')
    const m1 = K.slice()
    m1[0] = (m1[0] & 0x3f) | 0x40
    bad('k320-marker-1', m1, d320, 'frame_marker 1')
  }

  // --- profile and color config
  bad('k320-profile1-444', hK.clone().set('profile_low_bit', 1).insertAfter('color_range', fld('subsampling_x', 1, 0), fld('subsampling_y', 1, 0), fld('color_reserved_zero', 1, 0)).bytes(), d320, 'profile 1, 4:4:4')
  bad('k320-profile1-420', hK.clone().set('profile_low_bit', 1).insertAfter('color_range', fld('subsampling_x', 1, 1), fld('subsampling_y', 1, 1), fld('color_reserved_zero', 1, 0)).bytes(), d320, 'profile 1 header claiming 4:2:0')
  bad('k320-profile2-10bit', hK.clone().set('profile_high_bit', 1).insertBefore('color_space', fld('ten_or_twelve_bit', 1, 0)).bytes(), d320, 'profile 2, 10-bit')
  bad('k320-profile3', hK.clone().set('profile_low_bit', 1).set('profile_high_bit', 1).insertAfter('profile_high_bit', fld('reserved_zero', 1, 0)).insertBefore('color_space', fld('ten_or_twelve_bit', 1, 1)).insertAfter('color_range', fld('subsampling_x', 1, 0), fld('subsampling_y', 1, 0), fld('color_reserved_zero', 1, 0)).bytes(), d320, 'profile 3, 12-bit 4:4:4')
  bad('k320-profile-bits-only', (() => {
    const b = K.slice()
    b[0] |= 0x20
    return b
  })(), d320, 'profile_low_bit set, rest unchanged')
  bad('k320-rgb', hK.clone().set('color_space', 7).remove('color_range').bytes(), d320, 'color_space RGB in profile 0')
  bad('k320-cs-reserved', hK.clone().set('color_space', 6).bytes(), d320, 'color_space 6 (reserved)')
  for (const cs of [0, 1, 2, 5]) ok(`k320-cs-${cs}`, hK.clone().set('color_space', cs).bytes(), d320, key, `color_space ${cs}`)
  ok('k320-full-range', hK.clone().set('color_range', 1 - hK.get('color_range')).bytes(), d320, key, 'color_range flipped')

  // --- sizes
  bad('k320-decl-640x360', K, decl(640, 360), 'keyframe smaller than declared')
  bad('k320-decl-320x182', K, decl(320, 182), 'height differs')
  bad('k320-decl-0x0', K, decl(0, 0), 'nothing declared')
  bad('k320-width-336', hK.clone().set('frame_width_minus_1', 335).bytes(), d320, 'coded width 336, declared 320')
  bad('k320-height-1', hK.clone().set('frame_height_minus_1', 0).bytes(), d320)
  bad('k320-render-larger-w', hK.clone().set('render_and_frame_size_different', 1).insertAfter('render_and_frame_size_different', fld('render_width_minus_1', 16, 320), fld('render_height_minus_1', 16, 179)).bytes(), d320, 'render width 321 > coded 320')
  bad('k320-render-larger-h', hK.clone().set('render_and_frame_size_different', 1).insertAfter('render_and_frame_size_different', fld('render_width_minus_1', 16, 319), fld('render_height_minus_1', 16, 180)).bytes(), d320, 'render height 181 > coded 180')
  ok('k320-render-smaller', hK.clone().set('render_and_frame_size_different', 1).insertAfter('render_and_frame_size_different', fld('render_width_minus_1', 16, 159), fld('render_height_minus_1', 16, 89)).bytes(), d320, key, 'render 160x90 inside coded 320x180')
  ok('k320-render-equal', hK.clone().set('render_and_frame_size_different', 1).insertAfter('render_and_frame_size_different', fld('render_width_minus_1', 16, 319), fld('render_height_minus_1', 16, 179)).bytes(), d320, key, 'render size given and equal')

  // --- sync code
  bad('k320-sync-0', hK.clone().set('sync_code_0', 0x48).bytes(), d320, 'bad sync code byte 0')
  bad('k320-sync-2', hK.clone().set('sync_code_2', 0x43).bytes(), d320, 'bad sync code byte 2')

  // --- show_existing_frame
  for (const idx of [0, 7]) ok(`show-existing-${idx}`, Uint8Array.of(0x88 | idx), d320, { keyframe: false, shown: true, frames: 1 }, `show_existing_frame of slot ${idx}`)
  bad('show-existing-trailing', Uint8Array.of(0x88, 0x00), d320, 'show_existing_frame plus a zero byte')
  bad('show-existing-trailing-frame', cat(Uint8Array.of(0x88), D1), d320, 'show_existing_frame followed by a frame')
  bad('show-existing-profile1', Uint8Array.of(0xa8), d320, 'show_existing_frame in profile 1')
  bad('show-existing-profile3', Uint8Array.of(0xb4, 0x00), d320, 'profile 3 show_existing_frame (reserved bit, 2 bytes)')

  // --- trailing bits, header_size_in_bytes
  if (hK.bitLength() % 8) bad('k320-trailing-bits', hK.bytes({ padBits: 1 }), d320, 'non-zero trailing bit after the uncompressed header')
  if (hD.bitLength() % 8) bad('d320-trailing-bits', hD.bytes({ padBits: 1 }), d320, 'non-zero trailing bit after the uncompressed header')
  bad('k320-header-size-0', hK.clone().set('header_size_in_bytes', 0).bytes(), d320)
  bad('k320-header-size-remaining', hK.clone().set('header_size_in_bytes', hK.tail.length).bytes(), d320, 'compressed header takes every byte, no tile data')
  bad('k320-header-size-over', hK.clone().set('header_size_in_bytes', hK.tail.length + 1).bytes(), d320)
  bad('k320-header-size-max', hK.clone().set('header_size_in_bytes', 0xffff).bytes(), d320)
  bad('d320-header-size-0', hD.clone().set('header_size_in_bytes', 0).bytes(), d320)
  ok('k320-header-size-remaining-1', hK.clone().set('header_size_in_bytes', hK.tail.length - 1).bytes(), d320, key, 'last byte left for tile data')

  // --- frame type / show / error resilience variants
  {
    // A hidden inter frame (show_frame 0 adds intra_only).
    const hidden = hD.clone().set('show_frame', 0).insertAfter('error_resilient_mode', fld('intra_only', 1, 0))
    const HD = hidden.bytes()
    ok('d320-hidden', HD, d320, { keyframe: false, shown: false, frames: 1 }, 'inter frame with show_frame 0')
    // Hidden keyframe.
    const HK = hK.clone().set('show_frame', 0).bytes()
    ok('k320-hidden', HK, d320, { keyframe: true, shown: false, frames: 1 }, 'keyframe with show_frame 0')
    ok('k320-error-resilient', hK.clone().set('error_resilient_mode', 1).remove('refresh_frame_context', 'frame_parallel_decoding_mode').bytes(), d320, key)
    ok('d320-error-resilient', hD.clone().set('error_resilient_mode', 1).remove('reset_frame_context', 'refresh_frame_context', 'frame_parallel_decoding_mode').bytes(), d320, delta)

    // Intra-only frames: from a keyframe, frame_type 1, show_frame 0.
    const intra = (h, w, hh) => {
      const x = h.clone().set('frame_type', 1).set('show_frame', 0)
      x.insertAfter('error_resilient_mode', fld('intra_only', 1, 1))
      if (!h.get('error_resilient_mode')) x.insertAfter('intra_only', fld('reset_frame_context', 2, 0))
      x.remove('color_space', 'color_range')
      x.insertBefore('frame_width_minus_1', fld('refresh_frame_flags', 8, 0x01))
      if (w !== undefined) x.set('frame_width_minus_1', w - 1).set('frame_height_minus_1', hh - 1)
      return x
    }
    ok('intra320', intra(hK).bytes(), d320, { keyframe: false, shown: false, frames: 1 }, 'intra-only frame, profile 0')
    bad('intra320-size', intra(hK, 640, 360).bytes(), d320, 'intra-only frame of another size')
    bad('intra320-sync', intra(hK).set('sync_code_1', 0x84).bytes(), d320, 'intra-only frame, bad sync code')
    bad('intra320-profile1', intra(hK).set('profile_low_bit', 1).insertBefore('refresh_frame_flags', fld('color_space', 3, 1), fld('color_range', 1, 0), fld('subsampling_x', 1, 1), fld('subsampling_y', 1, 1), fld('color_reserved_zero', 1, 0)).bytes(), d320, 'intra-only frame in profile 1')
    bad('intra320-render-larger', intra(hK).set('render_and_frame_size_different', 1).insertAfter('render_and_frame_size_different', fld('render_width_minus_1', 16, 320), fld('render_height_minus_1', 16, 0)).bytes(), d320)

    // --- inter frame size from references or explicit
    const explicit = (h, w, hh) => {
      const x = h.clone()
      const found = [0, 1, 2].find((i) => x.has(`found_ref[${i}]`) && x.get(`found_ref[${i}]`))
      if (found !== undefined) {
        for (let i = 0; i <= found; i++) x.remove(`found_ref[${i}]`)
        x.insertBefore('render_and_frame_size_different', fld('found_ref[0]', 1, 0), fld('found_ref[1]', 1, 0), fld('found_ref[2]', 1, 0), fld('frame_width_minus_1', 16, w - 1), fld('frame_height_minus_1', 16, hh - 1))
      } else x.set('frame_width_minus_1', w - 1).set('frame_height_minus_1', hh - 1)
      return x
    }
    const refFirst = (h, which) => {
      const x = explicit(h, 320, 180)
      x.remove('found_ref[0]', 'found_ref[1]', 'found_ref[2]', 'frame_width_minus_1', 'frame_height_minus_1')
      const add = []
      for (let i = 0; i <= which; i++) add.push(fld(`found_ref[${i}]`, 1, i === which ? 1 : 0))
      x.insertBefore('render_and_frame_size_different', ...add)
      return x
    }
    ok('d320-explicit-size', explicit(hD, 320, 180).bytes(), d320, delta, 'no found_ref, explicit size == declared')
    bad('d320-explicit-640x360', explicit(hD, 640, 360).bytes(), d320, 'no found_ref, explicit size != declared')
    bad('d320-explicit-320x179', explicit(hD, 320, 179).bytes(), d320)
    ok('d320-found-ref-2', refFirst(hD, 2).bytes(), d320, delta, 'size from the third reference')
    ok('d320-found-ref-1', refFirst(hD, 1).bytes(), d320, delta, 'size from the second reference')
    ok('d320-ref-idx-7', hD.clone().set('ref_frame_idx[0]', 7).set('ref_frame_idx[1]', 7).set('ref_frame_idx[2]', 7).bytes(), d320, delta, 'ref_frame_idx is 3 bits, so always in range')
    bad('d320-render-larger', hD.clone().set('render_and_frame_size_different', 1).insertAfter('render_and_frame_size_different', fld('render_width_minus_1', 16, 400), fld('render_height_minus_1', 16, 179)).bytes(), d320)
    {
      const x = hD.clone()
      if (x.get('is_filter_switchable')) x.set('is_filter_switchable', 0).insertAfter('is_filter_switchable', fld('raw_interpolation_filter', 2, 3))
      else x.set('raw_interpolation_filter', 3)
      ok('d320-interp-bilinear', x.bytes(), d320, delta, 'fixed interpolation filter 3')
    }

    // --- loop filter, quantizer, segmentation, tiles
    {
      const x = hK.clone()
      // Rewrite the loop filter deltas: every update present, extreme values.
      const start = x.index('loop_filter_delta_enabled')
      const end = x.index('base_q_idx')
      const lf = [fld('loop_filter_delta_enabled', 1, 1), fld('loop_filter_delta_update', 1, 1)]
      for (let i = 0; i < 4; i++) lf.push(fld(`update_ref_delta[${i}]`, 1, 1), fld(`loop_filter_ref_deltas[${i}]`, 6, 63), fld(`loop_filter_ref_deltas_sign[${i}]`, 1, i & 1))
      for (let i = 0; i < 2; i++) lf.push(fld(`update_mode_delta[${i}]`, 1, 1), fld(`loop_filter_mode_deltas[${i}]`, 6, 63), fld(`loop_filter_mode_deltas_sign[${i}]`, 1, 1))
      x.fields.splice(start, end - start, ...lf)
      x.set('loop_filter_level', 63).set('loop_filter_sharpness', 7)
      ok('k320-lf-deltas', x.bytes(), d320, key, 'every loop filter delta updated, extreme values')
      bad('k320-lf-deltas-trunc', x.bytes().subarray(0, Math.floor(x.bitOffset('base_q_idx') / 8) - 1), d320, 'truncated inside the loop filter deltas')
      const y = hK.clone()
      const s2 = y.index('loop_filter_delta_enabled')
      y.fields.splice(s2, y.index('base_q_idx') - s2, fld('loop_filter_delta_enabled', 1, 0))
      ok('k320-lf-no-deltas', y.bytes(), d320, key, 'loop filter deltas disabled')
    }
    {
      const x = hK.clone()
      const start = x.index('delta_q_y_dc_coded')
      const end = x.index('segmentation_enabled')
      x.fields.splice(start, end - start, fld('delta_q_y_dc_coded', 1, 1), fld('delta_q_y_dc', 4, 15), fld('delta_q_y_dc_sign', 1, 1), fld('delta_q_uv_dc_coded', 1, 1), fld('delta_q_uv_dc', 4, 0), fld('delta_q_uv_dc_sign', 1, 1), fld('delta_q_uv_ac_coded', 1, 1), fld('delta_q_uv_ac', 4, 7), fld('delta_q_uv_ac_sign', 1, 0))
      ok('k320-delta-q', x.bytes(), d320, key, 'all three delta_q coded')
      ok('k320-lossless', hK.clone().set('base_q_idx', 0).bytes(), d320, key, 'base_q_idx 0 (lossless when no delta_q)')
    }
    const withSeg = (h, temporal) => {
      const x = h.clone()
      const start = x.index('segmentation_enabled')
      const end = x.fields.findIndex((f) => f.name.startsWith('increment_tile_cols_log2') || f.name === 'tile_rows_log2')
      const seg = [fld('segmentation_enabled', 1, 1), fld('segmentation_update_map', 1, 1)]
      for (let i = 0; i < 7; i++) seg.push(fld(`tree_prob_coded[${i}]`, 1, i & 1), ...(i & 1 ? [fld(`tree_prob[${i}]`, 8, 17 * i)] : []))
      seg.push(fld('segmentation_temporal_update', 1, temporal ? 1 : 0))
      if (temporal) for (let i = 0; i < 3; i++) seg.push(fld(`pred_prob_coded[${i}]`, 1, 1), fld(`pred_prob[${i}]`, 8, 200 + i))
      seg.push(fld('segmentation_update_data', 1, 1), fld('segmentation_abs_or_delta_update', 1, 1))
      const bits = [8, 6, 2, 0]
      const signed = [1, 1, 0, 0]
      for (let i = 0; i < 8; i++) {
        for (let j = 0; j < 4; j++) {
          const on = (i + j) % 3 !== 0 ? 1 : 0
          seg.push(fld(`feature_enabled[${i}][${j}]`, 1, on))
          if (on && bits[j]) seg.push(fld(`feature_value[${i}][${j}]`, bits[j], ((1 << bits[j]) - 1 - i) & ((1 << bits[j]) - 1)))
          if (on && signed[j]) seg.push(fld(`feature_sign[${i}][${j}]`, 1, i & 1))
        }
      }
      x.fields.splice(start, end - start, ...seg)
      return x
    }
    ok('k320-segmentation', withSeg(hK, false).bytes(), d320, key, 'segmentation map + data with every feature kind')
    ok('d320-segmentation-temporal', withSeg(hD, true).bytes(), d320, delta, 'segmentation with temporal update probabilities')
    bad('k320-segmentation-trunc', withSeg(hK, false).bytes().subarray(0, 20), d320, 'truncated inside segmentation data')
    {
      // Tile columns at 1280 wide: log2 0..2 (two increment bits at most).
      const x = hK720.clone()
      const start = x.fields.findIndex((f) => f.name.startsWith('increment_tile_cols_log2') || f.name === 'tile_rows_log2')
      const end = x.index('header_size_in_bytes')
      const k720 = decl(1280, 720)
      const tiles = (cols, rows) => {
        const t = []
        for (let i = 0; i < 2; i++) {
          t.push(fld(`increment_tile_cols_log2[${i}]`, 1, i < cols ? 1 : 0))
          if (i >= cols) break
        }
        t.push(fld('tile_rows_log2', 1, rows > 0 ? 1 : 0))
        if (rows > 0) t.push(fld('increment_tile_rows_log2', 1, rows > 1 ? 1 : 0))
        const y = x.clone()
        y.fields.splice(start, end - start, ...t)
        return y.bytes()
      }
      for (const [c, rr] of [[0, 0], [1, 1], [2, 2]]) ok(`k720-tiles-c${c}-r${rr}`, tiles(c, rr), k720, key, `tile_cols_log2 ${c}, tile_rows_log2 ${rr}`)
    }

    // --- superframes (assembled per Annex B: Chromium never emits one)
    const SE = Uint8Array.of(0x88)
    ok('sf-hidden-showexisting', superframe([HD, SE]), d320, { keyframe: false, shown: true, frames: 2 }, 'alt-ref style: hidden inter frame + show_existing_frame')
    ok('sf-hidden-shown', superframe([HD, D2]), d320, { keyframe: false, shown: true, frames: 2 }, 'hidden inter frame + shown inter frame')
    ok('sf-hiddenkey-showexisting', superframe([HK, SE]), d320, { keyframe: true, shown: true, frames: 2 }, 'hidden keyframe + show_existing_frame')
    ok('sf-key-hidden', superframe([K, HD]), d320, { keyframe: true, shown: true, frames: 2 }, 'shown keyframe + hidden inter frame')
    ok('sf-one-frame', superframe([D1]), d320, delta, 'superframe of one frame')
    ok('sf-bpf4', superframe([HD, SE], { bpf: 4 }), d320, { keyframe: false, shown: true, frames: 2 }, '4-byte frame sizes')
    ok('sf-8-frames', superframe([HD, HD, HD, HD, HD, HD, HD, D2]), d320, { keyframe: false, shown: true, frames: 8 }, 'eight frames, the most an index can hold')
    ok('sf-all-hidden', superframe([HD, HD]), d320, { keyframe: false, shown: false, frames: 2 }, 'nothing shown')
    bad('sf-two-shown', superframe([D1, D2]), d320, 'two shown frames')
    bad('sf-two-showexisting', superframe([HD, SE, SE]), d320, 'two shown (show_existing) frames')
    bad('sf-key-second', superframe([HD, K]), d320, 'keyframe after the first sub-frame')
    bad('sf-size-plus1', superframe([HD, SE], { sizes: [HD.length + 1, 1] }), d320, 'sizes sum past the data')
    bad('sf-size-minus1', superframe([HD, SE], { sizes: [HD.length - 1, 1] }), d320, 'sizes sum short of the data')
    bad('sf-size-zero', superframe([HD, SE, new Uint8Array(0)]), d320, 'a zero-size frame')
    bad('sf-size-huge', superframe([HD, SE], { sizes: [0xffffffff, 1], bpf: 4 }), d320, 'size 2^32-1')
    const m = superframe([HD, SE]).at(-1)
    bad('sf-count-mismatch', superframe([HD, SE], { marker: m + 1 }), d320, 'marker says 3 frames, index holds 2')
    bad('sf-first-marker', superframe([HD, SE], { firstMarker: m ^ 0x01 }), d320, 'frame count differs between the two marker bytes')
    bad('sf-bpf-mismatch', superframe([HD, SE], { firstMarker: m ^ 0x08 }), d320, 'bytes_per_framesize differs between the two marker bytes')
    bad('sf-index-only', superframe([], { sizes: [], marker: 0xc0 }).subarray(0, 1), d320, 'a lone marker byte')
    bad('sf-index-longer-than-data', Uint8Array.of(0xc0 | (3 << 3) | 7), d320, 'marker of an index longer than the data')
    bad('sf-nested', superframe([superframe([HD, HD, HD, HD, HD]), superframe([HD, HD, HD, D2])]), d320, 'superframes inside a superframe (9 frames)')
    bad('sf-bad-subframe', superframe([hD.clone().set('profile_low_bit', 1).bytes(), SE]), d320, 'a profile 1 sub-frame')
    bad('sf-subframe-wrong-size', superframe([explicit(hD, 640, 360).set('show_frame', 0).insertAfter('error_resilient_mode', fld('intra_only', 1, 0)).bytes(), SE]), d320, 'hidden sub-frame of another size')
    bad('sf-garbage-subframe', superframe([HD, Uint8Array.of(0x12, 0x34, 0x56)]), d320)
    ok('sf-trailing-after-index', cat(superframe([HD, SE]), Uint8Array.of(0)), d320, { keyframe: false, shown: false, frames: 1 }, 'a byte after the index: no marker at the end, so this is one hidden frame whose tile data the parser cannot see into')
    // The last frame of an unindexed packet must not end in a marker-like byte.
    bad('d320-ends-like-marker', cat(D1, Uint8Array.of(0xc0)), d320, 'last byte 0xc0 but no index')

    // --- GOP sequences
    const g = (name, d, frames) => manifest.gops.push({ name, decl: d, frames })
    const fr = (file, k, verdict) => ({ file, k, verdict })
    const f0 = frame['s320-0'].file
    const f1 = frame['s320-1'].file
    const f2 = frame['s320-2'].file
    const fK2 = frame['s320-8'].file
    g('gop-first-not-key', d320, [fr(f1, false, 'not-keyframe'), fr(f2, false, 'invalid-stream')])
    g('gop-delta-marked-k', d320, [fr(f1, true, 'not-keyframe')])
    g('gop-key-not-marked', d320, [fr(f0, false, 'not-keyframe'), fr(f1, false, 'invalid-stream')])
    g('gop-second-key-marked', d320, [fr(f0, true, 'ok'), fr(f1, false, 'ok'), fr(fK2, true, 'unexpected-keyframe'), fr(f2, false, 'invalid-stream')])
    g('gop-second-key-unmarked', d320, [fr(f0, true, 'ok'), fr(f1, false, 'ok'), fr(fK2, false, 'unexpected-keyframe')])
    g('gop-delta-marked-k-later', d320, [fr(f0, true, 'ok'), fr(f1, true, 'unexpected-keyframe')])
    g('gop-invalid-frame', d320, [fr(f0, true, 'ok'), fr(f1, false, 'ok'), fr('bad/d320-header-size-0.bin', false, 'invalid'), fr(f2, false, 'invalid-stream')])
    g('gop-wrong-decl', decl(640, 360), [fr(f0, true, 'invalid')])
    g('gop-superframes', d320, [fr(f0, true, 'ok'), fr('bad/sf-hidden-showexisting.bin', false, 'ok'), fr('bad/show-existing-0.bin', false, 'ok'), fr('bad/sf-hidden-shown.bin', false, 'ok')])
    g('gop-superframe-key', d320, [fr('bad/sf-hiddenkey-showexisting.bin', true, 'ok'), fr(f1, false, 'ok'), fr('bad/sf-key-hidden.bin', false, 'unexpected-keyframe')])
    g('gop-intra-only', d320, [fr(f0, true, 'ok'), fr('bad/intra320.bin', false, 'ok'), fr(f1, false, 'ok')])
    g('gop-show-existing-first', d320, [fr('bad/show-existing-0.bin', true, 'not-keyframe')])

    // --- Flag T (screen-share-v2): below max(temporalLayers, 1), 0 on a
    // keyframe; checked after the frame and the K rules (server TestGOPTemporal).
    const dT = (n) => ({ ...d320, temporalLayers: n })
    const ft = (i, k, t, verdict) => ({ file: frame[`s320-${i}`].file, k, t, verdict })
    g('gop-t-l1t3', dT(3), [ft(0, true, 0, 'ok'), ft(1, false, 2, 'ok'), ft(2, false, 1, 'ok'), ft(3, false, 2, 'ok'), ft(4, false, 0, 'ok')])
    g('gop-t-l1t2', dT(2), [ft(0, true, 0, 'ok'), ft(1, false, 1, 'ok'), ft(2, false, 2, 'bad-temporal'), ft(3, false, 0, 'invalid-stream')])
    g('gop-t-none-0', dT(0), [ft(0, true, 0, 'ok'), ft(1, false, 1, 'bad-temporal')])
    g('gop-t-none-1', dT(1), [ft(0, true, 0, 'ok'), ft(1, false, 1, 'bad-temporal')])
    g('gop-t3-never', dT(3), [ft(0, true, 0, 'ok'), ft(1, false, 3, 'bad-temporal')])
    g('gop-t-key-t1', dT(3), [ft(0, true, 1, 'bad-temporal'), ft(1, false, 0, 'invalid-stream')])
    g('gop-t-delta-first-t1', dT(3), [ft(1, false, 1, 'not-keyframe')])
    g('gop-t-second-key-t1', dT(3), [ft(0, true, 0, 'ok'), ft(8, true, 1, 'unexpected-keyframe')])
  }
}

// --- main ------------------------------------------------------------------

const encode = !process.argv.includes('--no-encode')
let real
if (encode) {
  const enc = await encodeAll()
  rmSync(resolve(outDir, 'real'), { recursive: true, force: true })
  mkdirSync(resolve(outDir, 'real'), { recursive: true })
  real = {}
  const index = {}
  for (const [name, chunks] of Object.entries(enc)) {
    real[name] = chunks.map((c, i) => {
      const bytes = Uint8Array.from(Buffer.from(c.data, 'base64'))
      writeFileSync(resolve(outDir, `real/${name}-${String(i).padStart(2, '0')}.bin`), bytes)
      return { type: c.type, bytes }
    })
    index[name] = chunks.map((c) => c.type)
  }
  writeFileSync(resolve(outDir, 'real/chunks.json'), JSON.stringify(index, null, 1) + '\n')
} else {
  const index = JSON.parse(readFileSync(resolve(outDir, 'real/chunks.json'), 'utf8'))
  real = {}
  for (const [name, types] of Object.entries(index)) {
    real[name] = types.map((type, i) => ({ type, bytes: new Uint8Array(readFileSync(resolve(outDir, `real/${name}-${String(i).padStart(2, '0')}.bin`))) }))
  }
}

build(real)
mkdirSync(resolve(outDir, 'bad'), { recursive: true })
for (const [file, bytes] of files) if (file.startsWith('bad/')) writeFileSync(resolve(outDir, file), bytes)
// One entry per line: readable diffs when vectors change.
const lines = (xs) => xs.map((x) => `  ${JSON.stringify(x)}`).join(',\n')
writeFileSync(
  resolve(outDir, 'manifest.json'),
  `{\n "codecs": [\n${lines(manifest.codecs)}\n ],\n "vectors": [\n${lines(manifest.vectors)}\n ],\n "gops": [\n${lines(manifest.gops)}\n ]\n}\n`,
)
const total = [...files.values()].reduce((n, b) => n + b.length, 0)
console.log(`${manifest.vectors.length} vectors (${files.size} files, ${total} bytes), ${manifest.gops.length} GOP sequences -> ${outDir}`)
