use std::io;
use tokio::io::{AsyncRead, AsyncReadExt};

pub(super) const UP: u8 = 0x05;
pub(super) const DOWN: u8 = 0x15;
pub(super) const INVALID: u32 = 0x10;
pub(super) const SUPERSEDED: u32 = 0x11;
pub(super) const CONGESTION: u32 = 0x12;
pub(super) const ENDED: u32 = 0x13;
pub(super) const BANDWIDTH: u32 = 0x14;

pub(super) struct Header {
    pub sender: u32,
    pub share: u32,
    pub layer: u8,
    pub gop: u32,
}

pub(super) struct Frame {
    pub key: bool,
    pub temporal: u8,
    pub elapsed: u32,
    pub data: Vec<u8>,
}

pub(super) fn upload_header(share: u32, layer: u8, gop: u32) -> [u8; 9] {
    let mut bytes = [0; 9];
    bytes[..4].copy_from_slice(&share.to_be_bytes());
    bytes[4] = layer;
    bytes[5..].copy_from_slice(&gop.to_be_bytes());
    bytes
}

pub(super) fn encode(data: &[u8], key: bool, temporal: u8, elapsed: u32) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(data.len() + 10);
    let mut len = data.len();
    while len >= 128 {
        bytes.push(len as u8 | 128);
        len >>= 7;
    }
    bytes.push(len as u8);
    bytes.push(u8::from(key) | (temporal << 1));
    bytes.extend_from_slice(&elapsed.to_be_bytes());
    bytes.extend_from_slice(data);
    bytes
}

async fn varint(r: &mut (impl AsyncRead + Unpin)) -> io::Result<Option<u64>> {
    let mut result = 0;
    for shift in (0..=63).step_by(7) {
        let b = match r.read_u8().await {
            Err(err) if shift == 0 && err.kind() == io::ErrorKind::UnexpectedEof => {
                return Ok(None);
            }
            value => value?,
        };
        if shift == 63 && b > 1 {
            break;
        }
        result |= u64::from(b & 127) << shift;
        if b < 128 {
            return Ok(Some(result));
        }
    }
    Err(io::ErrorKind::InvalidData.into())
}

pub(super) async fn header(r: &mut (impl AsyncRead + Unpin)) -> io::Result<Header> {
    let sender = u32::try_from(varint(r).await?.ok_or(io::ErrorKind::UnexpectedEof)?)
        .map_err(|_| io::ErrorKind::InvalidData)?;
    Ok(Header {
        sender,
        share: r.read_u32().await?,
        layer: r.read_u8().await?,
        gop: r.read_u32().await?,
    })
}

pub(super) async fn frame(
    r: &mut (impl AsyncRead + Unpin),
    limit: usize,
) -> io::Result<Option<Frame>> {
    let Some(len) = varint(r).await? else {
        return Ok(None);
    };
    if len == 0 || len > limit as u64 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let flags = r.read_u8().await?;
    if flags & 0xf8 != 0 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let elapsed = r.read_u32().await?;
    let mut data = vec![0; len as usize];
    r.read_exact(&mut data).await?;
    Ok(Some(Frame {
        key: flags & 1 != 0,
        temporal: (flags >> 1) & 3,
        elapsed,
        data,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn wire_round_trip_and_truncation() {
        let bytes = encode(&[7; 129], false, 2, 0x0102_0304);
        assert_eq!(&bytes[..7], &[0x81, 1, 4, 1, 2, 3, 4]);
        let parsed = frame(&mut &bytes[..], 129).await.unwrap().unwrap();
        assert_eq!(
            (parsed.key, parsed.temporal, parsed.elapsed),
            (false, 2, 0x0102_0304)
        );
        assert_eq!(parsed.data, [7; 129]);
        assert!(frame(&mut &bytes[..], 128).await.is_err());
        assert!(frame(&mut &bytes[..bytes.len() - 1], 129).await.is_err());
        assert!(frame(&mut &[][..], 129).await.unwrap().is_none());
    }
}
