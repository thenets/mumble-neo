// A field-by-field model of a VP9 uncompressed header (VP9 bitstream spec
// section 6.2), used by gen-vectors.mjs to build malformed test vectors from
// real frames: parse a frame into its ordered list of header fields plus the
// bytes after the header, change, insert or remove fields, and write it back
// (trailing bits recomputed). It assumes a well-formed input and only knows
// what the generator needs; the validators live in server/internal/vp9 and
// web/src/video/validate.ts.

export class Header {
  constructor(fields, tail) {
    /** @type {{name: string, bits: number, value: number}[]} */
    this.fields = fields
    /** Bytes after the byte-aligned uncompressed header. */
    this.tail = tail
  }

  clone() {
    return new Header(
      this.fields.map((f) => ({ ...f })),
      this.tail,
    )
  }

  index(name) {
    const i = this.fields.findIndex((f) => f.name === name)
    if (i < 0) throw new Error(`no field ${name}`)
    return i
  }

  has(name) {
    return this.fields.some((f) => f.name === name)
  }

  get(name) {
    return this.fields[this.index(name)].value
  }

  set(name, value) {
    this.fields[this.index(name)].value = value
    return this
  }

  insertAfter(name, ...fields) {
    this.fields.splice(this.index(name) + 1, 0, ...fields)
    return this
  }

  insertBefore(name, ...fields) {
    this.fields.splice(this.index(name), 0, ...fields)
    return this
  }

  remove(...names) {
    for (const n of names) this.fields.splice(this.index(n), 1)
    return this
  }

  /** Bit position of a field in the serialised header. */
  bitOffset(name) {
    return this.fields.slice(0, this.index(name)).reduce((n, f) => n + f.bits, 0)
  }

  /** Number of header bits (without trailing bits). */
  bitLength() {
    return this.fields.reduce((n, f) => n + f.bits, 0)
  }

  /** Serialise; padBits fills the trailing bits (spec: zero). */
  bytes({ padBits = 0, tail = this.tail } = {}) {
    const w = new BitWriter()
    for (const f of this.fields) w.write(f.value, f.bits)
    const pad = (8 - (w.n % 8)) % 8
    w.write(padBits & ((1 << pad) - 1), pad)
    const head = w.finish()
    const out = new Uint8Array(head.length + tail.length)
    out.set(head)
    out.set(tail, head.length)
    return out
  }
}

/** Field constructor shorthand. */
export const fld = (name, bits, value) => ({ name, bits, value })

class BitWriter {
  constructor() {
    this.out = []
    this.n = 0
  }
  write(v, bits) {
    if (!Number.isInteger(v) || v < 0 || v >= 2 ** bits) throw new Error(`${v} does not fit in ${bits} bits`)
    for (let i = bits - 1; i >= 0; i--) {
      const bit = Math.floor(v / 2 ** i) % 2
      if (this.n % 8 === 0) this.out.push(0)
      this.out[this.out.length - 1] |= bit << (7 - (this.n % 8))
      this.n++
    }
  }
  finish() {
    return Uint8Array.from(this.out)
  }
}

/**
 * Parse the uncompressed header of a real frame. {width, height} is the size
 * of every reference (the generator feeds frames of one size), used when an
 * inter frame takes its size from a reference.
 */
export function parseHeader(b, { width, height }) {
  let pos = 0
  const fields = []
  const f = (name, bits) => {
    let v = 0
    for (let i = 0; i < bits; i++) {
      if (pos >= b.length * 8) throw new Error(`header runs past the frame at ${name}`)
      v = v * 2 + ((b[pos >> 3] >> (7 - (pos & 7))) & 1)
      pos++
    }
    fields.push(fld(name, bits, v))
    return v
  }
  if (f('frame_marker', 2) !== 2) throw new Error('frame_marker')
  const profile = f('profile_low_bit', 1) | (f('profile_high_bit', 1) << 1)
  if (profile === 3) f('reserved_zero', 1)
  if (f('show_existing_frame', 1)) {
    f('frame_to_show_map_idx', 3)
    return new Header(fields, b.subarray(Math.ceil(pos / 8)))
  }
  const frameType = f('frame_type', 1)
  const showFrame = f('show_frame', 1)
  const errorRes = f('error_resilient_mode', 1)
  const sync = () => {
    f('sync_code_0', 8)
    f('sync_code_1', 8)
    f('sync_code_2', 8)
  }
  const colorConfig = () => {
    if (profile >= 2) f('ten_or_twelve_bit', 1)
    const cs = f('color_space', 3)
    if (cs !== 7) {
      f('color_range', 1)
      if (profile === 1 || profile === 3) {
        f('subsampling_x', 1)
        f('subsampling_y', 1)
        f('color_reserved_zero', 1)
      }
    } else if (profile === 1 || profile === 3) f('color_reserved_zero', 1)
  }
  const frameSize = () => {
    width = f('frame_width_minus_1', 16) + 1
    height = f('frame_height_minus_1', 16) + 1
  }
  const renderSize = () => {
    if (f('render_and_frame_size_different', 1)) {
      f('render_width_minus_1', 16)
      f('render_height_minus_1', 16)
    }
  }
  if (frameType === 0) {
    sync()
    colorConfig()
    frameSize()
    renderSize()
  } else {
    const intraOnly = showFrame ? 0 : f('intra_only', 1)
    if (!errorRes) f('reset_frame_context', 2)
    if (intraOnly) {
      sync()
      if (profile > 0) colorConfig()
      f('refresh_frame_flags', 8)
      frameSize()
      renderSize()
    } else {
      f('refresh_frame_flags', 8)
      for (let i = 0; i < 3; i++) {
        f(`ref_frame_idx[${i}]`, 3)
        f(`ref_frame_sign_bias[${i}]`, 1)
      }
      let found = 0
      for (let i = 0; i < 3 && !found; i++) found = f(`found_ref[${i}]`, 1)
      if (!found) frameSize()
      renderSize()
      f('allow_high_precision_mv', 1)
      if (!f('is_filter_switchable', 1)) f('raw_interpolation_filter', 2)
    }
  }
  if (!errorRes) {
    f('refresh_frame_context', 1)
    f('frame_parallel_decoding_mode', 1)
  }
  f('frame_context_idx', 2)
  // loop_filter_params
  f('loop_filter_level', 6)
  f('loop_filter_sharpness', 3)
  if (f('loop_filter_delta_enabled', 1)) {
    if (f('loop_filter_delta_update', 1)) {
      for (let i = 0; i < 4; i++) {
        if (f(`update_ref_delta[${i}]`, 1)) {
          f(`loop_filter_ref_deltas[${i}]`, 6)
          f(`loop_filter_ref_deltas_sign[${i}]`, 1)
        }
      }
      for (let i = 0; i < 2; i++) {
        if (f(`update_mode_delta[${i}]`, 1)) {
          f(`loop_filter_mode_deltas[${i}]`, 6)
          f(`loop_filter_mode_deltas_sign[${i}]`, 1)
        }
      }
    }
  }
  // quantization_params
  f('base_q_idx', 8)
  for (const n of ['delta_q_y_dc', 'delta_q_uv_dc', 'delta_q_uv_ac']) {
    if (f(`${n}_coded`, 1)) {
      f(n, 4)
      f(`${n}_sign`, 1)
    }
  }
  // segmentation_params
  if (f('segmentation_enabled', 1)) {
    if (f('segmentation_update_map', 1)) {
      for (let i = 0; i < 7; i++) if (f(`tree_prob_coded[${i}]`, 1)) f(`tree_prob[${i}]`, 8)
      if (f('segmentation_temporal_update', 1)) {
        for (let i = 0; i < 3; i++) if (f(`pred_prob_coded[${i}]`, 1)) f(`pred_prob[${i}]`, 8)
      }
    }
    if (f('segmentation_update_data', 1)) {
      f('segmentation_abs_or_delta_update', 1)
      const bits = [8, 6, 2, 0]
      const signed = [1, 1, 0, 0]
      for (let i = 0; i < 8; i++) {
        for (let j = 0; j < 4; j++) {
          if (f(`feature_enabled[${i}][${j}]`, 1)) {
            if (bits[j]) f(`feature_value[${i}][${j}]`, bits[j])
            if (signed[j]) f(`feature_sign[${i}][${j}]`, 1)
          }
        }
      }
    }
  }
  // tile_info
  const sb64Cols = (((width + 7) >> 3) + 7) >> 3
  let minLog2 = 0
  while (64 << minLog2 < sb64Cols) minLog2++
  let maxLog2 = 1
  while (sb64Cols >> maxLog2 >= 4) maxLog2++
  maxLog2--
  let cols = minLog2
  while (cols < maxLog2) {
    if (f(`increment_tile_cols_log2[${cols}]`, 1)) cols++
    else break
  }
  if (f('tile_rows_log2', 1)) f('increment_tile_rows_log2', 1)
  f('header_size_in_bytes', 16)
  return new Header(fields, b.subarray(Math.ceil(pos / 8)))
}
