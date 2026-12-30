use crate::driver::streams::unilocal::StreamUniLocalH3;
use crate::driver::streams::uniremote::StreamUniRemoteH3;
use crate::driver::streams::ProtoReadError;
use crate::driver::streams::ProtoWriteError;
use crate::driver::DriverError;
use crate::error::StreamWriteError;
use crate::VarInt;
use std::future::pending;
use tokio::sync::watch;
use wtransport_proto::bytes;
use wtransport_proto::error::ErrorCode;
use wtransport_proto::frame::Frame;
use wtransport_proto::frame::FrameKind;
use wtransport_proto::settings::Settings;
use wtransport_proto::stream_header::StreamKind;

pub struct LocalSettingsStream {
    stream: Option<StreamUniLocalH3>,
    /// The SETTINGS frame's payload (see [`local_settings_payload`]).
    payload: Vec<u8>,
}

/// The WebTransport settings of the current drafts, which
/// `wtransport_proto::settings::SettingsBuilder` cannot write (local patch,
/// PATCH.md). They are the ones webtransport-go's `ConfigureHTTP3Server`
/// sends besides the draft-06 `ENABLE_WEBTRANSPORT`: `SETTINGS_WT_ENABLED`
/// (webtransport-go's client refuses a server without it),
/// `SETTINGS_WT_MAX_SESSIONS` (Safari wants it at least 1) and, required
/// with more than one session, the initial WebTransport flow-control limits.
pub const WT_SETTINGS: [(u64, u64); 5] = [
    (0x2c7c_f000, 1),             // SETTINGS_WT_ENABLED
    (0x14e9_cd29, (1 << 62) - 1), // SETTINGS_WT_MAX_SESSIONS
    (0x2b64, 1 << 60),            // SETTINGS_WT_INITIAL_MAX_STREAMS_UNI
    (0x2b65, 1 << 60),            // SETTINGS_WT_INITIAL_MAX_STREAMS_BIDI
    (0x2b61, 1 << 60),            // SETTINGS_WT_INITIAL_MAX_DATA
];

/// The SETTINGS payload: upstream's settings (QPACK off, Extended CONNECT,
/// draft-06 `ENABLE_WEBTRANSPORT`, H3 datagrams, the old
/// `WEBTRANSPORT_MAX_SESSIONS`), then [`WT_SETTINGS`].
pub fn local_settings_payload() -> Vec<u8> {
    use wtransport_proto::bytes::BytesWriter;
    let upstream = Settings::builder()
        .qpack_max_table_capacity(VarInt::from_u32(0))
        .qpack_blocked_streams(VarInt::from_u32(0))
        .enable_connect_protocol() // TODO(biagio): it would be nice to have this only for server
        .enable_webtransport()
        .enable_h3_datagrams()
        .webtransport_max_sessions(VarInt::from_u32(1))
        .build();
    let mut payload = upstream.generate_frame().payload().to_vec();
    for (id, value) in WT_SETTINGS {
        let id = VarInt::try_from_u64(id).expect("setting id is a varint");
        let value = VarInt::try_from_u64(value).expect("setting value is a varint");
        payload.put_varint(id).expect("Vec does not have EOF");
        payload.put_varint(value).expect("Vec does not have EOF");
    }
    payload
}

impl LocalSettingsStream {
    pub fn empty() -> Self {
        Self {
            stream: None,
            payload: local_settings_payload(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.stream.is_none()
    }

    pub fn set_stream(&mut self, stream: StreamUniLocalH3) {
        assert!(matches!(stream.kind(), StreamKind::Control));
        self.stream = Some(stream);
    }

    pub async fn send_settings(&mut self) -> Result<(), DriverError> {
        match self
            .stream
            .as_mut()
            .expect("Cannot send settings on empty stream")
            .write_frame(Frame::new_settings(std::borrow::Cow::Borrowed(
                &self.payload,
            )))
            .await
        {
            Ok(()) => Ok(()),
            Err(ProtoWriteError::NotConnected) => Err(DriverError::NotConnected),
            Err(ProtoWriteError::Stopped) => {
                Err(DriverError::Proto(ErrorCode::ClosedCriticalStream))
            }
        }
    }

    pub async fn run(&mut self) -> DriverError {
        match self.stream.as_mut() {
            Some(stream) => match stream.stopped().await {
                StreamWriteError::NotConnected => DriverError::NotConnected,
                StreamWriteError::Closed | StreamWriteError::Stopped(_) => {
                    DriverError::Proto(ErrorCode::ClosedCriticalStream)
                }
                StreamWriteError::QuicProto => DriverError::Proto(ErrorCode::ClosedCriticalStream),
            },
            None => pending().await,
        }
    }
}

pub struct RemoteSettingsStream {
    stream: Option<StreamUniRemoteH3>,
    settings: watch::Sender<Option<Settings>>,
}

impl RemoteSettingsStream {
    pub fn empty() -> Self {
        Self {
            stream: None,
            settings: watch::channel(None).0,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.stream.is_none()
    }

    pub fn set_stream(&mut self, stream: StreamUniRemoteH3) {
        assert!(matches!(stream.kind(), StreamKind::Control));
        self.stream = Some(stream);
    }

    pub fn subscribe(&self) -> RemoteSettingsWatcher {
        RemoteSettingsWatcher(self.settings.subscribe())
    }

    pub async fn run(&mut self) -> DriverError {
        loop {
            let frame = match self.read_frame().await {
                Ok(frame) => frame,
                Err(driver_error) => return driver_error,
            };

            if self.settings.borrow().is_none() {
                if !matches!(frame.kind(), FrameKind::Settings) {
                    return DriverError::Proto(ErrorCode::MissingSettings);
                }

                let settings = match Settings::with_frame(&frame) {
                    Ok(settings) => settings,
                    Err(error_code) => return DriverError::Proto(error_code),
                };

                self.settings.send_replace(Some(settings));
            } else if !matches!(frame.kind(), FrameKind::Exercise(_)) {
                return DriverError::Proto(ErrorCode::FrameUnexpected);
            }
        }
    }

    async fn read_frame<'a>(&mut self) -> Result<Frame<'a>, DriverError> {
        let Some(stream) = self.stream.as_mut() else {
            return pending().await;
        };

        match stream.read_frame().await {
            Ok(frame) => Ok(frame),
            Err(ProtoReadError::H3(error_code)) => Err(DriverError::Proto(error_code)),
            Err(ProtoReadError::IO(io_error)) => match io_error {
                bytes::IoReadError::ImmediateFin
                | bytes::IoReadError::UnexpectedFin
                | bytes::IoReadError::Reset => {
                    Err(DriverError::Proto(ErrorCode::ClosedCriticalStream))
                }
                bytes::IoReadError::NotConnected => Err(DriverError::NotConnected),
            },
        }
    }
}

pub struct RemoteSettingsWatcher(watch::Receiver<Option<Settings>>);

impl RemoteSettingsWatcher {
    pub async fn accept_settings(&mut self) -> Option<Settings> {
        self.0.changed().await.ok()?;

        Some(
            self.0
                .borrow()
                .clone()
                .expect("On change settings must be set"),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wtransport_proto::bytes::{BufferReader, BytesReader};

    /// Every setting once, upstream's and the current drafts' WebTransport
    /// ones as webtransport-go's server sends them.
    #[test]
    fn the_settings_include_the_current_webtransport_ones() {
        let payload = local_settings_payload();
        let mut r = BufferReader::new(&payload);
        let mut got = std::collections::HashMap::new();
        while let Some(id) = r.get_varint() {
            let value = r.get_varint().expect("a value for every id");
            assert!(
                got.insert(id.into_inner(), value.into_inner()).is_none(),
                "setting {:#x} twice",
                id.into_inner()
            );
        }
        for (id, value) in [
            (0x01, 0),
            (0x07, 0),
            (0x08, 1),
            (0x33, 1),
            (0x2b60_3742, 1),
            (0xc671_706a, 1),
        ]
        .into_iter()
        .chain(WT_SETTINGS)
        {
            assert_eq!(got.get(&id), Some(&value), "setting {id:#x}");
        }
        assert_eq!(got.len(), 11);
        // The peer's parser takes it (unknown ids are skipped).
        let frame = Frame::new_settings(std::borrow::Cow::Borrowed(&payload));
        let s = Settings::with_frame(&frame).expect("valid SETTINGS");
        assert_eq!(
            s.get(wtransport_proto::settings::SettingId::EnableWebTransport),
            Some(VarInt::from_u32(1))
        );
    }
}
