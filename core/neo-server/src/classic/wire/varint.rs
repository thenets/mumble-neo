//! Mumble's varint (upstream PacketDataStream), used by the legacy UDP
//! format. The prefix of the first byte selects the form; values are big
//! endian:
//!
//! ```text
//! 0xxxxxxx                       7-bit positive
//! 10xxxxxx + 1 byte              14-bit positive
//! 110xxxxx + 2 bytes             21-bit positive
//! 1110xxxx + 3 bytes             28-bit positive
//! 111100__ + 4 bytes             32-bit positive
//! 111101__ + 8 bytes             64-bit
//! 111110__ + varint              negative: !(the following varint)
//! 111111xx                       negative two-bit: !xx (-1 to -4)
//! ```
//!
//! The encoder uses the negative forms only for a value whose top bit is set
//! and whose complement fits in 32 bits (the sign extension of a negative
//! i32 or i64 down to -2^32); every other value is written as positive,
//! using the 64-bit form when it needs more than 32 bits.

use std::fmt;

/// A truncated or invalid varint (Go: `ErrVarint`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VarintError;

impl fmt::Display for VarintError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("mumblewire: bad varint")
    }
}

impl std::error::Error for VarintError {}

/// The longest encoding: the 64-bit form.
pub const MAX_VARINT_LEN: usize = 9;

/// Appends the Mumble varint encoding of `v`. For a signed value pass
/// `x as i64 as u64`: negative numbers then take the negative forms.
pub fn append_varint(dst: &mut Vec<u8>, v: u64) {
    let mut i = v;
    if i & 0x8000_0000_0000_0000 != 0 && !i < 0x1_0000_0000 {
        i = !i;
        if i <= 0x3 {
            dst.push(0xFC | i as u8);
            return;
        }
        dst.push(0xF8);
    }
    if i < 0x80 {
        dst.push(i as u8);
    } else if i < 0x4000 {
        dst.extend_from_slice(&[(i >> 8) as u8 | 0x80, i as u8]);
    } else if i < 0x20_0000 {
        dst.extend_from_slice(&[(i >> 16) as u8 | 0xC0, (i >> 8) as u8, i as u8]);
    } else if i < 0x1000_0000 {
        dst.extend_from_slice(&[
            (i >> 24) as u8 | 0xE0,
            (i >> 16) as u8,
            (i >> 8) as u8,
            i as u8,
        ]);
    } else if i < 0x1_0000_0000 {
        dst.push(0xF0);
        dst.extend_from_slice(&(i as u32).to_be_bytes());
    } else {
        dst.push(0xF4);
        dst.extend_from_slice(&i.to_be_bytes());
    }
}

/// Decodes one varint from the front of `b`, returning the value and the
/// number of bytes used. A negative value comes back as its two's
/// complement (`v as i64` recovers it).
pub fn read_varint(b: &[u8]) -> Result<(u64, usize), VarintError> {
    read(b, 0)
}

fn read(b: &[u8], depth: usize) -> Result<(u64, usize), VarintError> {
    let Some(&c) = b.first() else {
        return Err(VarintError);
    };
    // The k bytes after the first, big endian.
    let be = |k: usize| -> Result<u64, VarintError> {
        let s = b.get(1..1 + k).ok_or(VarintError)?;
        Ok(s.iter().fold(0u64, |r, &x| (r << 8) | u64::from(x)))
    };
    if c & 0x80 == 0x00 {
        Ok((u64::from(c & 0x7F), 1))
    } else if c & 0xC0 == 0x80 {
        Ok((u64::from(c & 0x3F) << 8 | be(1)?, 2))
    } else if c & 0xF0 == 0xF0 {
        match c & 0xFC {
            0xF0 => Ok((be(4)?, 5)),
            0xF4 => Ok((be(8)?, 9)),
            0xF8 => {
                // Upstream gives up past 8 levels; one is all an encoder writes.
                if depth >= 8 {
                    return Err(VarintError);
                }
                let (r, k) = read(&b[1..], depth + 1)?;
                Ok((!r, 1 + k))
            }
            _ => Ok((!u64::from(c & 0x03), 1)), // 0xFC
        }
    } else if c & 0xF0 == 0xE0 {
        Ok((u64::from(c & 0x0F) << 24 | be(3)?, 4))
    } else {
        // 110xxxxx
        Ok((u64::from(c & 0x1F) << 16 | be(2)?, 3))
    }
}
