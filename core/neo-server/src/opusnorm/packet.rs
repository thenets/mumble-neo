//! Opus packet framing (RFC 6716 section 3.2), without decoding anything.

use std::ops::Range;

use crate::opus::{MAX_PACKET_BYTES, frame_duration};

use super::NormError;

/// Bounds the packets `push` accepts. A Mumble voice packet fits a UDP
/// datagram of about 1 KB; RFC 6716 would allow a 120 ms packet of 48
/// frames of 1275 bytes, which no voice client sends.
pub const MAX_INPUT_BYTES: usize = 8192;

/// A packet split into its frames.
#[derive(Debug, Default)]
pub(crate) struct Parsed {
    pub toc: u8,
    /// Where each frame is in the packet, padding excluded.
    pub frames: Vec<Range<usize>>,
    /// Each frame's duration at 48 kHz (120 for 2.5 ms up to 2880 for
    /// 60 ms).
    pub per_samples: usize,
}

impl Parsed {
    pub fn samples(&self) -> usize {
        self.frames.len() * self.per_samples
    }
}

/// The per-frame duration of a TOC configuration in samples at 48 kHz (480
/// for 10 ms).
pub(crate) fn frame_samples(toc: u8) -> usize {
    (frame_duration(toc).as_micros() * 48 / 1000) as usize
}

/// Splits a packet into frames following RFC 6716 section 3.2, checking
/// every requirement (R1 to R7) a decoder would: the repacketizer's parsing
/// (opus_packet_parse), so the fast paths can trust a packet they do not
/// decode.
pub(crate) fn parse(packet: &[u8], out: &mut Parsed) -> Result<(), NormError> {
    let bad = Err(NormError::InvalidPacket);
    if packet.is_empty() || packet.len() > MAX_INPUT_BYTES {
        return bad;
    }
    let toc = packet[0];
    out.toc = toc;
    out.per_samples = frame_samples(toc);
    out.frames.clear();
    // The rest of the packet, as a range of it.
    let (mut lo, mut hi) = (1usize, packet.len());

    match toc & 0x3 {
        0 => {
            // One frame (R2: at most 1275 bytes).
            if hi - lo > MAX_PACKET_BYTES {
                return bad;
            }
            out.frames.push(lo..hi);
        }
        1 => {
            // Two frames of equal size (R3).
            let n = hi - lo;
            if n % 2 != 0 || n / 2 > MAX_PACKET_BYTES {
                return bad;
            }
            out.frames.push(lo..lo + n / 2);
            out.frames.push(lo + n / 2..hi);
        }
        2 => {
            // Two frames, the first one's length coded (R4).
            let Some((n1, used)) = frame_length(&packet[lo..hi]) else {
                return bad;
            };
            lo += used;
            if n1 > hi - lo || hi - lo - n1 > MAX_PACKET_BYTES {
                return bad;
            }
            out.frames.push(lo..lo + n1);
            out.frames.push(lo + n1..hi);
        }
        _ => {
            // Arbitrary count (R5 to R7).
            if hi - lo < 1 {
                return bad;
            }
            let ch = packet[lo];
            lo += 1;
            let count = usize::from(ch & 0x3F);
            if count == 0 || count * out.per_samples > 5760 {
                // R5: at most 120 ms.
                return bad;
            }
            if ch & 0x40 != 0 {
                // Padding: 255 means 254 bytes and another length byte.
                let mut pad = 0;
                loop {
                    if hi - lo < 1 {
                        return bad;
                    }
                    let b = usize::from(packet[lo]);
                    lo += 1;
                    if b == 255 {
                        pad += 254;
                        continue;
                    }
                    pad += b;
                    break;
                }
                if pad > hi - lo {
                    return bad;
                }
                hi -= pad;
            }
            if ch & 0x80 != 0 {
                // VBR: every length but the last is coded (R6).
                let mut lengths = Vec::with_capacity(count);
                for _ in 0..count - 1 {
                    let Some((n, used)) = frame_length(&packet[lo..hi]) else {
                        return bad;
                    };
                    lo += used;
                    lengths.push(n);
                }
                for n in lengths {
                    if n > hi - lo {
                        return bad;
                    }
                    out.frames.push(lo..lo + n);
                    lo += n;
                }
                if hi - lo > MAX_PACKET_BYTES {
                    return bad;
                }
                out.frames.push(lo..hi);
            } else {
                // CBR: the rest splits evenly (R7).
                let len = hi - lo;
                if len % count != 0 || len / count > MAX_PACKET_BYTES {
                    return bad;
                }
                let n = len / count;
                for i in 0..count {
                    out.frames.push(lo + i * n..lo + (i + 1) * n);
                }
            }
        }
    }
    if out.frames.len() * out.per_samples > 5760 {
        return bad;
    }
    Ok(())
}

/// Reads a coded frame length (RFC 6716 section 3.2.1): one byte below 252,
/// else two bytes, the second counting fours.
fn frame_length(data: &[u8]) -> Option<(usize, usize)> {
    match *data {
        [] => None,
        [b, ..] if b < 252 => Some((usize::from(b), 1)),
        [_] => None,
        [b0, b1, ..] => Some((usize::from(b1) * 4 + usize::from(b0), 2)),
    }
}

/// A code-0 packet (one frame) of the given TOC configuration, mono or
/// stereo as the TOC says.
pub(crate) fn single(toc: u8, frame: &[u8]) -> Vec<u8> {
    let mut p = Vec::with_capacity(1 + frame.len());
    p.push(toc & !0x3);
    p.extend_from_slice(frame);
    p
}
