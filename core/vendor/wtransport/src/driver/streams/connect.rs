use super::session::StreamSession;
use super::ProtoReadError;
use crate::driver::DriverError;
use crate::error::ApplicationClose;
use std::future::Future;
use wtransport_proto::bytes::{BytesReader, IoReadError};
use wtransport_proto::error::ErrorCode;
use wtransport_proto::frame::{Frame, FrameKind};
use wtransport_proto::varint::VarInt;

pub async fn run(mut stream: StreamSession) -> DriverError {
    match read_close(&mut stream).await {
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
    const CLOSE_WEBTRANSPORT_SESSION: VarInt = VarInt::from_u32(0x2843);
    const MAX_REASON_LEN: u64 = 1024;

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
