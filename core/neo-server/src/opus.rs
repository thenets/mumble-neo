//! Opus packet durations, read from the packet header (Go:
//! `server/internal/opus`).
//!
//! The duration is readable without decoding anything. RFC 6716 section 3.1
//! puts the mode, bandwidth and per-frame duration in the top five bits of
//! the packet's first byte, and the number of frames in the next two, so
//! the whole packet's length follows from a header. The classic gateway
//! uses [`duration`] to check what [`crate::opusnorm`] sends to neo
//! receivers (one 20 ms packet), and [`frame_units`] where a position
//! counter must always move.

use std::fmt;
use std::time::Duration;

/// Why [`duration`] refused a packet.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpusError {
    /// A zero-length packet has no table of contents.
    Empty,
    /// The table of contents (or the frame count byte after it) violates
    /// RFC 6716 section 3.2.
    Malformed,
}

impl fmt::Display for OpusError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            OpusError::Empty => "opus: empty packet",
            OpusError::Malformed => "opus: malformed packet",
        })
    }
}

impl std::error::Error for OpusError {}

/// The longest packet RFC 6716 allows (section 3.2.5).
pub const MAX_PACKET_DURATION: Duration = Duration::from_millis(120);

/// The largest Opus packet the voice protocol carries: one 20 ms packet, at
/// most RFC 6716's 1275-byte frame limit (section 3.2.1), TOC byte
/// included.
pub const MAX_PACKET_BYTES: usize = 1275;

/// The duration assumed for a packet whose table of contents cannot be
/// read: one 20 ms frame.
pub const DEFAULT_FRAME_UNITS: u64 = 2;

/// Each configuration's per-frame duration in tenths of a millisecond (100
/// is 10 ms, 25 is 2.5 ms): RFC 6716 Table 2, transcribed from the RFC's own
/// grouping.
const FRAME_TENTHS: [u64; 32] = [
    100, 200, 400, 600, // 0-3    SILK, narrowband
    100, 200, 400, 600, // 4-7    SILK, medium bandwidth
    100, 200, 400, 600, // 8-11   SILK, wideband
    100, 200, // 12-13 hybrid, super wideband
    100, 200, // 14-15 hybrid, full bandwidth
    25, 50, 100, 200, // 16-19 CELT, narrowband
    25, 50, 100, 200, // 20-23 CELT, wideband
    25, 50, 100, 200, // 24-27 CELT, super wideband
    25, 50, 100, 200, // 28-31 CELT, full bandwidth
];

/// The duration of each frame in a packet whose table of contents byte is
/// `toc` (RFC 6716 table 2): 2.5 ms up to 60 ms.
pub fn frame_duration(toc: u8) -> Duration {
    Duration::from_micros(FRAME_TENTHS[usize::from(toc >> 3)] * 100)
}

/// The exact audio duration of an Opus packet, read from its table of
/// contents (RFC 6716 section 3.1) without decoding anything.
///
/// Strict, unlike [`frame_units`]: it checks what the header can tell --
/// the frame count framing (code 1 needs an even body, code 2 a length
/// byte, code 3 a non-zero count) and the 120 ms ceiling -- not the frames
/// themselves.
pub fn duration(packet: &[u8]) -> Result<Duration, OpusError> {
    let Some(&toc) = packet.first() else {
        return Err(OpusError::Empty);
    };
    let per = frame_duration(toc);
    let frames = match toc & 0x3 {
        0 => 1,
        // Two frames of equal size: the remaining bytes must split evenly (R3).
        1 if !(packet.len() - 1).is_multiple_of(2) => return Err(OpusError::Malformed),
        1 => 2,
        // Two frames, the first one's length coded after the TOC (R4).
        2 if packet.len() < 2 => return Err(OpusError::Malformed),
        2 => 2,
        // Arbitrary count in the low six bits of the next byte (R5, R6).
        _ => match packet.get(1) {
            Some(&c) if c & 0x3F != 0 => u32::from(c & 0x3F),
            _ => return Err(OpusError::Malformed),
        },
    };
    let d = per * frames;
    if d > MAX_PACKET_DURATION {
        return Err(OpusError::Malformed);
    }
    Ok(d)
}

/// How many 10 ms units of audio an Opus packet holds, forgiving: a packet
/// shorter than 10 ms counts as one unit, and one without a readable table
/// of contents as [`DEFAULT_FRAME_UNITS`].
pub fn frame_units(packet: &[u8]) -> u64 {
    let Some(&toc) = packet.first() else {
        return DEFAULT_FRAME_UNITS;
    };
    let tenths = FRAME_TENTHS[usize::from(toc >> 3)];
    let frames = match toc & 0x3 {
        0 => 1,
        1 | 2 => 2,
        _ => packet.get(1).map_or(1, |c| u64::from(c & 0x3F)),
    }
    .max(1);
    ((frames * tenths + 50) / 100).max(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    const MS: Duration = Duration::from_millis(1);

    #[test]
    fn durations() {
        let cases: &[(&str, &[u8], Result<Duration, OpusError>)] = &[
            ("empty", &[], Err(OpusError::Empty)),
            ("SILK WB 20ms", &[9 << 3, 1, 2], Ok(20 * MS)),
            ("SILK WB 10ms", &[8 << 3, 1], Ok(10 * MS)),
            ("SILK WB 60ms", &[11 << 3, 1], Ok(60 * MS)),
            (
                "CELT FB 2.5ms",
                &[28 << 3, 1],
                Ok(Duration::from_micros(2500)),
            ),
            ("CELT FB 20ms toc only", &[31 << 3], Ok(20 * MS)),
            ("code 1 even body", &[18 << 3 | 1, 1, 2], Ok(20 * MS)),
            (
                "code 1 odd body",
                &[18 << 3 | 1, 1, 2, 3],
                Err(OpusError::Malformed),
            ),
            ("code 2", &[18 << 3 | 2, 1, 2], Ok(20 * MS)),
            (
                "code 2 no length",
                &[18 << 3 | 2],
                Err(OpusError::Malformed),
            ),
            ("code 3 no count", &[18 << 3 | 3], Err(OpusError::Malformed)),
            (
                "code 3 zero count",
                &[18 << 3 | 3, 0],
                Err(OpusError::Malformed),
            ),
            ("code 3 four 5ms", &[17 << 3 | 3, 4], Ok(20 * MS)),
            ("code 3 two 60ms", &[11 << 3 | 3, 2], Ok(120 * MS)),
            (
                "code 3 three 60ms (too long)",
                &[11 << 3 | 3, 3],
                Err(OpusError::Malformed),
            ),
            ("stereo bit ignored", &[31 << 3 | 4], Ok(20 * MS)),
        ];
        for (name, packet, want) in cases {
            assert_eq!(duration(packet), *want, "{name}");
        }
    }

    /// On every valid packet the strict and the forgiving reader agree once
    /// both are in 10 ms units (frame_units rounds half up and floors at one).
    #[test]
    fn duration_agrees_with_frame_units() {
        for toc in 0..=255u8 {
            for count in 1..64u8 {
                let p = [toc, count, 0];
                let Ok(d) = duration(&p) else { continue };
                let want = ((d + 5 * MS).as_micros() / 10_000).max(1) as u64;
                assert_eq!(frame_units(&p), want, "toc {toc:#04x} count {count}: {d:?}");
            }
        }
    }

    /// The duration table against RFC 6716 section 3.1, exhaustively.
    #[test]
    fn opus_frame_units() {
        let cases: &[(&str, u8, u8, u64)] = &[
            ("SILK NB 10ms", 0 << 3, 0, 1),
            ("SILK NB 20ms", 1 << 3, 0, 2),
            ("SILK NB 40ms", 2 << 3, 0, 4),
            ("SILK NB 60ms", 3 << 3, 0, 6),
            ("SILK MB 20ms", 5 << 3, 0, 2),
            ("SILK MB 60ms", 7 << 3, 0, 6),
            ("SILK WB 10ms", 8 << 3, 0, 1),
            ("SILK WB 20ms", 9 << 3, 0, 2),
            ("SILK WB 40ms", 10 << 3, 0, 4),
            ("SILK WB 60ms", 11 << 3, 0, 6),
            ("hybrid SWB 10ms", 12 << 3, 0, 1),
            ("hybrid SWB 20ms", 13 << 3, 0, 2),
            ("hybrid FB 10ms", 14 << 3, 0, 1),
            ("hybrid FB 20ms", 15 << 3, 0, 2),
            ("CELT NB 2.5ms", 16 << 3, 0, 1),
            ("CELT NB 5ms", 17 << 3, 0, 1),
            ("CELT NB 10ms", 18 << 3, 0, 1),
            ("CELT NB 20ms", 19 << 3, 0, 2),
            ("CELT WB 20ms", 23 << 3, 0, 2),
            ("CELT SWB 10ms", 26 << 3, 0, 1),
            ("CELT FB 20ms", 31 << 3, 0, 2),
            ("two equal 20ms frames", 9 << 3 | 1, 0, 4),
            ("two different 20ms frames", 9 << 3 | 2, 0, 4),
            ("arbitrary, one frame", 9 << 3 | 3, 0x01, 2),
            ("arbitrary, two frames", 15 << 3 | 3, 0x02, 4),
            ("arbitrary, three frames", 15 << 3 | 3, 0x03, 6),
            ("arbitrary, six 2.5ms frames", 16 << 3 | 3, 0x06, 2),
            ("arbitrary, 63 2.5ms frames", 16 << 3 | 3, 0x3F, 16),
            ("stereo CELT NB 20ms", 19 << 3 | 4, 0, 2),
        ];
        for (name, toc, count, units) in cases {
            assert_eq!(
                frame_units(&[*toc, *count, 0x11, 0x22, 0x33]),
                *units,
                "{name}"
            );
        }
    }

    /// The two cases where there is nothing to read.
    #[test]
    fn opus_frame_units_fallback() {
        assert_eq!(frame_units(&[]), DEFAULT_FRAME_UNITS);
        // The arbitrary-count code without its count byte: one frame of the
        // configuration (configuration 9 is one 20 ms frame).
        assert_eq!(frame_units(&[9 << 3 | 3]), 2);
    }

    /// The table against the encoder a real client uses (Go:
    /// TestOpusFrameUnitsAgainstLibopus, there through opusprobe, here
    /// through the libopus that opusnorm links).
    #[test]
    fn opus_frame_units_against_libopus() {
        use crate::opusnorm::libopus::{APP_VOIP, CTL_SET_BITRATE, Decoder, Encoder};
        for channels in [1usize, 2] {
            for bitrate in [16000, 32000, 64000] {
                let mut enc = Encoder::new(channels, APP_VOIP).unwrap();
                enc.ctl(CTL_SET_BITRATE, bitrate).unwrap();
                let mut dec = Decoder::new(channels).unwrap();
                for millis in [10usize, 20, 40, 60] {
                    let pcm: Vec<i16> = (0..millis * 48 * channels)
                        .map(|i| {
                            (0.3 * 32767.0
                                * (2.0 * std::f64::consts::PI * 300.0 * i as f64 / 48000.0).sin())
                                as i16
                        })
                        .collect();
                    for _ in 0..4 {
                        let mut packet = Vec::new();
                        enc.encode(&pcm, &mut packet).unwrap();
                        let mut out = Vec::new();
                        let samples = dec.decode(&mut out, Some(&packet), 5760, false).unwrap();
                        let want = ((samples as u64 + 240) / 480).max(1);
                        assert_eq!(
                            frame_units(&packet),
                            want,
                            "{channels} channels at {bitrate} bps, {millis} ms, toc {:#04x}",
                            packet[0]
                        );
                    }
                }
            }
        }
    }
}
