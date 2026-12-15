use bytes::{Buf, BufMut, Bytes, BytesMut};

use crate::put_varint;

pub(super) const MAX_CREDIT: u64 = (1 << 53) - 1;
pub(super) const MAX_DATA: usize = 65_536;
pub(super) const MAX_REASON: usize = 1024;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Frame {
    Datagram(Bytes),
    Open { id: u64, uni: bool },
    Data { id: u64, payload: Bytes },
    Fin(u64),
    Reset { id: u64, code: u32 },
    Stop { id: u64, code: u32 },
    Close { code: u32, reason: String },
    Ping(u64),
    Pong(u64),
    Window { id: u64, increment: u64 },
    SessionWindow(u64),
}

impl Frame {
    pub(super) fn decode(mut bytes: Bytes) -> Result<Self, &'static str> {
        if bytes.is_empty() || bytes.len() > super::MAX_RELAY_MESSAGE_SIZE {
            return Err("invalid relay message size");
        }
        let kind = bytes.get_u8();
        let frame = match kind {
            0x00 => return Ok(Self::Datagram(bytes)),
            0x01 => {
                let id = id(&mut bytes)?;
                let uni = match &bytes[..] {
                    [0] => false,
                    [1] => true,
                    _ => return Err("invalid OPEN direction"),
                };
                return Ok(Self::Open { id, uni });
            }
            0x02 => {
                let id = id(&mut bytes)?;
                if bytes.is_empty() || bytes.len() > MAX_DATA {
                    return Err("invalid DATA size");
                }
                return Ok(Self::Data { id, payload: bytes });
            }
            0x03 => Self::Fin(id(&mut bytes)?),
            0x04 | 0x05 => {
                let id = id(&mut bytes)?;
                let code = code(&mut bytes)?;
                if kind == 0x04 {
                    Self::Reset { id, code }
                } else {
                    Self::Stop { id, code }
                }
            }
            0x06 => {
                let code = code(&mut bytes)?;
                if bytes.len() > MAX_REASON {
                    return Err("CLOSE reason exceeds limit");
                }
                let reason = std::str::from_utf8(&bytes).map_err(|_| "invalid CLOSE reason")?;
                return Ok(Self::Close {
                    code,
                    reason: reason.to_owned(),
                });
            }
            0x07 | 0x08 => {
                if bytes.len() != 8 {
                    return Err("invalid PING or PONG token");
                }
                let token = bytes.get_u64();
                if kind == 0x07 {
                    Self::Ping(token)
                } else {
                    Self::Pong(token)
                }
            }
            0x09 => Self::Window {
                id: id(&mut bytes)?,
                increment: credit(&mut bytes)?,
            },
            0x0a => Self::SessionWindow(credit(&mut bytes)?),
            _ => return Err("unknown relay frame type"),
        };
        if !bytes.is_empty() {
            return Err("trailing bytes in relay frame");
        }
        Ok(frame)
    }

    pub(super) fn encode(self) -> Bytes {
        let size = match &self {
            Self::Data { payload, .. } | Self::Datagram(payload) => payload.len(),
            Self::Close { reason, .. } => reason.len(),
            _ => 0,
        };
        let mut bytes = BytesMut::with_capacity(size + 12);
        match self {
            Self::Datagram(payload) => {
                bytes.put_u8(0x00);
                bytes.extend_from_slice(&payload);
            }
            Self::Open { id, uni } => {
                bytes.put_u8(0x01);
                put_varint(&mut bytes, id);
                bytes.put_u8(u8::from(uni));
            }
            Self::Data { id, payload } => {
                bytes.put_u8(0x02);
                put_varint(&mut bytes, id);
                bytes.extend_from_slice(&payload);
            }
            Self::Fin(id) => {
                bytes.put_u8(0x03);
                put_varint(&mut bytes, id);
            }
            Self::Reset { id, code } => put_pair(&mut bytes, 0x04, id, u64::from(code)),
            Self::Stop { id, code } => put_pair(&mut bytes, 0x05, id, u64::from(code)),
            Self::Close { code, reason } => {
                bytes.put_u8(0x06);
                put_varint(&mut bytes, u64::from(code));
                bytes.extend_from_slice(truncate_reason(&reason).as_bytes());
            }
            Self::Ping(token) => {
                bytes.put_u8(0x07);
                bytes.put_u64(token);
            }
            Self::Pong(token) => {
                bytes.put_u8(0x08);
                bytes.put_u64(token);
            }
            Self::Window { id, increment } => put_pair(&mut bytes, 0x09, id, increment),
            Self::SessionWindow(increment) => {
                bytes.put_u8(0x0a);
                put_varint(&mut bytes, increment);
            }
        }
        bytes.freeze()
    }
}

pub(super) fn truncate_reason(reason: &str) -> &str {
    let mut end = reason.len().min(MAX_REASON);
    while !reason.is_char_boundary(end) {
        end -= 1;
    }
    &reason[..end]
}

fn put_pair(bytes: &mut BytesMut, kind: u8, a: u64, b: u64) {
    bytes.put_u8(kind);
    put_varint(bytes, a);
    put_varint(bytes, b);
}

fn varint(bytes: &mut Bytes) -> Result<u64, &'static str> {
    let mut value = 0;
    for shift in (0..=63).step_by(7) {
        if bytes.is_empty() {
            break;
        }
        let next = bytes.get_u8();
        if shift == 63 && next > 1 {
            break;
        }
        value |= u64::from(next & 0x7f) << shift;
        if next & 0x80 == 0 {
            return Ok(value);
        }
    }
    Err("invalid relay varint")
}

fn id(bytes: &mut Bytes) -> Result<u64, &'static str> {
    let value = varint(bytes)?;
    if value > MAX_CREDIT {
        Err("invalid stream id")
    } else {
        Ok(value)
    }
}

fn credit(bytes: &mut Bytes) -> Result<u64, &'static str> {
    let value = varint(bytes)?;
    if (1..=MAX_CREDIT).contains(&value) {
        Ok(value)
    } else {
        Err("invalid credit increment")
    }
}

fn code(bytes: &mut Bytes) -> Result<u32, &'static str> {
    u32::try_from(varint(bytes)?).map_err(|_| "invalid error code")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_shared_wire_fixtures() {
        let vectors: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../server/internal/transport/relaymux/testdata/frames.json"
        ))
        .unwrap();
        for case in vectors["valid"].as_array().unwrap() {
            let hex = case["hex"].as_str().unwrap();
            let bytes = decode_hex(hex);
            let decoded =
                Frame::decode(bytes.clone()).unwrap_or_else(|error| panic!("{hex}: {error}"));
            assert_eq!(decoded.encode(), bytes, "{hex}");
        }
        for case in vectors["invalid"].as_array().unwrap() {
            let hex = case["hex"].as_str().unwrap();
            assert!(Frame::decode(decode_hex(hex)).is_err(), "{hex}");
        }
    }

    fn decode_hex(hex: &str) -> Bytes {
        (0..hex.len())
            .step_by(2)
            .map(|offset| u8::from_str_radix(&hex[offset..offset + 2], 16).unwrap())
            .collect::<Vec<_>>()
            .into()
    }
}
