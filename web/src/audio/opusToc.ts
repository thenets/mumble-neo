// The duration of an Opus packet, read from its table of contents (RFC 6716
// section 3.1) without decoding anything. A port of the server's
// internal/opus Duration: the server used it to refuse voice frames that are
// not one 20 ms packet, and since audio is end-to-end encrypted
// (docs/e2ee.md) the server cannot read the TOC any more, so receivers apply
// the rule after decrypting.
//
// Pure module: compiles under the app, worker and worklet projects.

/** Per-frame duration of each TOC configuration, in tenths of a millisecond (RFC 6716 table 2). */
const FRAME_TENTHS = [
  100, 200, 400, 600, // 0-3    SILK, narrowband
  100, 200, 400, 600, // 4-7    SILK, medium bandwidth
  100, 200, 400, 600, // 8-11   SILK, wideband
  100, 200, // 12-13 hybrid, super wideband
  100, 200, // 14-15 hybrid, full bandwidth
  25, 50, 100, 200, // 16-19 CELT, narrowband
  25, 50, 100, 200, // 20-23 CELT, wideband
  25, 50, 100, 200, // 24-27 CELT, super wideband
  25, 50, 100, 200, // 28-31 CELT, full bandwidth
]

/** RFC 6716's 120 ms ceiling, in tenths of a millisecond. */
const MAX_TENTHS = 1200

/** The largest Opus packet the voice protocol carries (one 20 ms packet). */
export const MAX_OPUS_PACKET = 1275

/**
 * The packet's duration in tenths of a millisecond (200 = 20 ms), or -1 when
 * it is empty or its framing violates RFC 6716 section 3.2 (code 1 needs an
 * even body, code 2 a length byte, code 3 a non-zero count) or the 120 ms
 * ceiling.
 */
export function opusDurationTenths(p: Uint8Array): number {
  if (p.length === 0) return -1
  const toc = p[0]!
  const per = FRAME_TENTHS[toc >> 3]!
  let frames: number
  switch (toc & 0x3) {
    case 0:
      frames = 1
      break
    case 1:
      if ((p.length - 1) % 2 !== 0) return -1
      frames = 2
      break
    case 2:
      if (p.length < 2) return -1
      frames = 2
      break
    default:
      if (p.length < 2) return -1
      frames = p[1]! & 0x3f
      if (frames === 0) return -1
  }
  const d = frames * per
  return d > MAX_TENTHS ? -1 : d
}

/** One 20 ms packet of at most MAX_OPUS_PACKET bytes: the only kind a voice or share audio frame may carry. */
export function isVoicePacket(p: Uint8Array): boolean {
  return p.length <= MAX_OPUS_PACKET && opusDurationTenths(p) === 200
}
