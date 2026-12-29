use super::session::StreamSession;
use super::ProtoReadError;
use crate::driver::DriverError;
use crate::error::ApplicationClose;
use std::future::Future;
use wtransport_proto::bytes::{BytesReader, IoReadError};
use wtransport_proto::error::ErrorCode;
use wtransport_proto::frame::{Frame, FrameKind};
use wtransport_proto::varint::VarInt;

/// How long a session closed locally (`Driver::close_session`) waits for
/// the peer to end its side of the CONNECT stream before the QUIC
/// connection is closed anyway.
pub const CLOSE_LINGER: std::time::Duration = std::time::Duration::from_secs(3);

const CLOSE_WEBTRANSPORT_SESSION: VarInt = VarInt::from_u32(0x2843);
const MAX_REASON_LEN: u64 = 1024;

/// The CLOSE_WEBTRANSPORT_SESSION capsule: type, length, a 32-bit code and
/// the UTF-8 reason (cut to [`MAX_REASON_LEN`] at a character boundary).
pub fn close_capsule(code: VarInt, reason: &[u8]) -> Vec<u8> {
    use wtransport_proto::bytes::BytesWriter;
    let reason = std::str::from_utf8(reason).unwrap_or("");
    let mut end = reason.len().min(MAX_REASON_LEN as usize);
    while !reason.is_char_boundary(end) {
        end -= 1;
    }
    let reason = &reason.as_bytes()[..end];
    let mut out = Vec::with_capacity(16 + reason.len());
    out.put_varint(CLOSE_WEBTRANSPORT_SESSION)
        .expect("Vec does not have EOF");
    out.put_varint(VarInt::from_u32(4 + reason.len() as u32))
        .expect("Vec does not have EOF");
    // The code is 32 bits on the wire; larger values are cut as Go's
    // webtransport-go does (uint32 conversion).
    out.extend_from_slice(&(code.into_inner() as u32).to_be_bytes());
    out.extend_from_slice(reason);
    out
}

pub async fn run(
    mut stream: StreamSession,
    close: Option<tokio::sync::mpsc::Receiver<ApplicationClose>>,
) -> DriverError {
    let local = async {
        match close {
            Some(mut rx) => rx.recv().await,
            None => std::future::pending().await,
        }
    };
    let remote = tokio::select! {
        r = read_close(&mut stream) => r,
        Some(c) = local => {
            // Local patch (PATCH.md): close as webtransport-go does, with the
            // capsule and a FIN, and let the peer end its side.
            let capsule = close_capsule(c.code(), c.reason());
            if stream
                .write_frame(Frame::new_data(capsule.into()))
                .await
                .is_ok()
            {
                stream.finish().await;
                let _ = tokio::time::timeout(CLOSE_LINGER, async {
                    while stream.read_frame().await.is_ok() {}
                })
                .await;
            }
            return DriverError::ApplicationClosed(c);
        }
    };
    match remote {
        Ok(Some(close)) => {
            // Reset immediately after CLOSE_WEBTRANSPORT_SESSION.
            stream.reset(ErrorCode::NoError.to_code());
            DriverError::ApplicationClosed(close)
        }
        // A FIN between capsules, before a CLOSE_WEBTRANSPORT_SESSION, is an
        // orderly close with an empty reason and error code zero.
        Ok(None) => {
            DriverError::ApplicationClosed(ApplicationClose::new(VarInt::from_u32(0), Box::new([])))
        }
        Err(error) => error,
    }
}

async fn read_close(source: &mut impl ReadFrame) -> Result<Option<ApplicationClose>, DriverError> {
    let mut data = DataReader {
        source,
        frame: Frame::new_data((&[][..]).into()),
        offset: 0,
    };
    while let Some(kind) = data.read_varint().await? {
        let length = data
            .read_varint()
            .await?
            .ok_or(DriverError::Proto(ErrorCode::Message))?
            .into_inner();
        if kind != CLOSE_WEBTRANSPORT_SESSION {
            data.skip(length).await?;
            continue;
        }

        if !(4..=4 + MAX_REASON_LEN).contains(&length) {
            return Err(DriverError::Proto(ErrorCode::Datagram));
        }
        let mut payload = vec![0; length as usize];
        data.read_exact(&mut payload).await?;
        let (code, reason) = payload.split_at(4);
        let code = u32::from_be_bytes(code.try_into().expect("4-byte error code"));
        std::str::from_utf8(reason).map_err(|_| DriverError::Proto(ErrorCode::Datagram))?;
        return Ok(Some(ApplicationClose::new(
            VarInt::from_u32(code),
            reason.into(),
        )));
    }
    Ok(None)
}

// RFC 9297 section 3.1 defines capsules over the concatenated DATA frame bytes.
// Keep only the current frame and skip unrecognized capsules without buffering
// their payloads.
struct DataReader<'a, Source> {
    source: &'a mut Source,
    frame: Frame<'static>,
    offset: usize,
}

trait ReadFrame {
    fn read_frame(&mut self)
        -> impl Future<Output = Result<Frame<'static>, ProtoReadError>> + Send;
}

impl ReadFrame for StreamSession {
    async fn read_frame(&mut self) -> Result<Frame<'static>, ProtoReadError> {
        StreamSession::read_frame(self).await
    }
}

impl<Source: ReadFrame> DataReader<'_, Source> {
    async fn available(&mut self) -> Result<Option<&[u8]>, DriverError> {
        while self.offset == self.frame.payload().len() {
            match self.source.read_frame().await {
                Ok(frame) if matches!(frame.kind(), FrameKind::Data) => {
                    self.frame = frame;
                    self.offset = 0;
                }
                Ok(_) => continue,
                Err(ProtoReadError::H3(code)) => return Err(DriverError::Proto(code)),
                Err(ProtoReadError::IO(IoReadError::ImmediateFin)) => return Ok(None),
                Err(ProtoReadError::IO(IoReadError::UnexpectedFin | IoReadError::Reset)) => {
                    return Err(DriverError::Proto(ErrorCode::ClosedCriticalStream));
                }
                Err(ProtoReadError::IO(IoReadError::NotConnected)) => {
                    return Err(DriverError::NotConnected);
                }
            }
        }
        Ok(Some(&self.frame.payload()[self.offset..]))
    }

    async fn read_varint(&mut self) -> Result<Option<VarInt>, DriverError> {
        let Some(data) = self.available().await? else {
            return Ok(None);
        };
        let mut bytes = [0; 8];
        let encoded = &mut bytes[..VarInt::parse_size(data[0])];
        self.read_exact(encoded).await?;
        Ok((&*encoded).get_varint())
    }

    async fn read_exact(&mut self, mut output: &mut [u8]) -> Result<(), DriverError> {
        while !output.is_empty() {
            let bytes = self
                .available()
                .await?
                .ok_or(DriverError::Proto(ErrorCode::Message))?;
            let take = output.len().min(bytes.len());
            output[..take].copy_from_slice(&bytes[..take]);
            self.offset += take;
            output = &mut output[take..];
        }
        Ok(())
    }

    async fn skip(&mut self, mut remaining: u64) -> Result<(), DriverError> {
        while remaining != 0 {
            let bytes = self
                .available()
                .await?
                .ok_or(DriverError::Proto(ErrorCode::Message))?;
            let take = remaining.min(bytes.len() as u64);
            self.offset += take as usize;
            remaining -= take;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    impl ReadFrame for std::slice::Iter<'_, &'static [u8]> {
        async fn read_frame(&mut self) -> Result<Frame<'static>, ProtoReadError> {
            self.next()
                .map(|payload| Frame::new_data((*payload).into()))
                .ok_or(ProtoReadError::IO(IoReadError::ImmediateFin))
        }
    }

    #[tokio::test]
    async fn capsules_cross_data_frame_boundaries() {
        // An unknown capsule overlaps the start of the close capsule. The close
        // capsule splits its type, two-byte length, error code and UTF-8 reason.
        let frames: &[&[u8]] = &[
            &[0x11, 2, 1],
            &[2, 0x68],
            &[],
            &[0x43, 0x40],
            &[6, 0, 0],
            &[0, 1, 0xc3],
            &[0xa9],
        ];
        let close = read_close(&mut frames.iter()).await.unwrap().unwrap();
        assert_eq!(close.code(), VarInt::from_u32(1));
        assert_eq!(close.reason(), "é".as_bytes());
    }

    /// What `close_capsule` writes is what a peer's parser reads: the code,
    /// and the reason cut to 1024 bytes at a character boundary.
    #[tokio::test]
    async fn the_close_capsule_round_trips() {
        let long = "é".repeat(600); // 1200 bytes
        for (code, reason, want) in [
            (205, "server shutting down", "server shutting down"),
            (0, "", ""),
            (0x1_0000_00cd, "x", "x"), // 32 bits on the wire
            (101, long.as_str(), &long[..1024]),
        ] {
            let capsule = close_capsule(VarInt::try_from_u64(code).unwrap(), reason.as_bytes());
            let frame: &'static [u8] = Box::leak(capsule.into_boxed_slice());
            let close = read_close(&mut [frame].iter()).await.unwrap().unwrap();
            assert_eq!(close.code(), VarInt::from_u32(code as u32));
            assert_eq!(close.reason(), want.as_bytes());
        }
    }

    #[tokio::test]
    async fn fin_between_capsules_is_orderly() {
        assert!(read_close(&mut [&[0x11, 2, 1][..], &[2][..]].iter())
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn truncated_capsule_is_a_message_error() {
        for frames in [
            &[&[0x68][..]][..],
            &[&[0x68, 0x43][..]],
            &[&[0x68, 0x43, 4, 0, 0][..]],
            &[&[0x11, 2, 1][..]],
        ] {
            assert!(matches!(
                read_close(&mut frames.iter()).await,
                Err(DriverError::Proto(ErrorCode::Message))
            ));
        }
    }
}
