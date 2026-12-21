use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::{Mutex as AsyncMutex, mpsc},
    time::timeout,
};

use super::*;
use crate::{Session, StreamError, read_message, write_message};

struct TestSocket {
    send: mpsc::Sender<Bytes>,
    receive: AsyncMutex<mpsc::Receiver<Bytes>>,
}

#[async_trait]
impl RelaySocket for TestSocket {
    async fn send(&self, message: Bytes) -> Result<(), Error> {
        self.send
            .send(message)
            .await
            .map_err(|_| Error::Connection("test peer disconnected".into()))
    }

    async fn receive(&self) -> Result<Bytes, Error> {
        self.receive
            .lock()
            .await
            .recv()
            .await
            .ok_or_else(|| Error::Connection("test peer disconnected".into()))
    }

    async fn close(&self) {}
}

fn pair() -> (Session, mpsc::Sender<Bytes>, mpsc::Receiver<Bytes>) {
    let (to_client, client_receive) = mpsc::channel(32);
    let (client_send, from_client) = mpsc::channel(32);
    let socket = TestSocket {
        send: client_send,
        receive: AsyncMutex::new(client_receive),
    };
    (
        Session::over_relay("localhost".into(), socket),
        to_client,
        from_client,
    )
}

async fn next_frame(receiver: &mut mpsc::Receiver<Bytes>) -> Frame {
    let bytes = timeout(Duration::from_secs(2), receiver.recv())
        .await
        .unwrap()
        .unwrap();
    Frame::decode(bytes).unwrap()
}

#[tokio::test]
async fn reads_framed_control_and_preserves_remote_close() {
    let (session, peer, mut sent) = pair();
    let (mut writer, mut reader) = session.open_bi(0).await.unwrap();
    assert_eq!(
        next_frame(&mut sent).await,
        Frame::Open { id: 0, uni: false }
    );
    assert_eq!(
        next_frame(&mut sent).await,
        Frame::Data {
            id: 0,
            payload: Bytes::from_static(&[0])
        }
    );

    let payload = Bytes::from_static(&[1, 9]);
    write_message(&mut writer, &payload).await.unwrap();
    assert_eq!(
        next_frame(&mut sent).await,
        Frame::Data {
            id: 0,
            payload: Bytes::from_static(&[2, 1, 9])
        }
    );
    writer.shutdown().await.unwrap();
    assert_eq!(next_frame(&mut sent).await, Frame::Fin(0));

    peer.send(
        Frame::Data {
            id: 0,
            payload: Bytes::from_static(&[1, 8]),
        }
        .encode(),
    )
    .await
    .unwrap();
    peer.send(
        Frame::Close {
            code: 17,
            reason: "gone".into(),
        }
        .encode(),
    )
    .await
    .unwrap();
    assert_eq!(
        read_message(&mut reader).await.unwrap(),
        Bytes::from_static(&[8])
    );
    assert!(
        matches!(session.closed().await, Error::Closed { code: 17, reason } if reason == "gone")
    );
}

#[tokio::test]
async fn limits_stream_data_to_credit_and_resumes_after_window() {
    let (session, peer, mut sent) = pair();
    let mut writer = session.open_uni(3).await.unwrap();
    let transfer = tokio::spawn(async move {
        writer
            .write_all(&vec![0x77; STREAM_WINDOW as usize])
            .await
            .unwrap();
        writer.shutdown().await.unwrap();
    });
    assert_eq!(
        next_frame(&mut sent).await,
        Frame::Open { id: 0, uni: true }
    );
    let mut count = 0;
    while count < STREAM_WINDOW as usize {
        let Frame::Data { id: 0, payload } = next_frame(&mut sent).await else {
            panic!("expected stream DATA");
        };
        assert!(payload.len() <= CHUNK);
        count += payload.len();
    }
    assert_eq!(count, STREAM_WINDOW as usize);
    assert!(
        timeout(Duration::from_millis(20), sent.recv())
            .await
            .is_err()
    );
    peer.send(
        Frame::Window {
            id: 0,
            increment: 1,
        }
        .encode(),
    )
    .await
    .unwrap();
    assert_eq!(
        next_frame(&mut sent).await,
        Frame::Data {
            id: 0,
            payload: Bytes::from_static(&[0x77])
        }
    );
    assert_eq!(next_frame(&mut sent).await, Frame::Fin(0));
    transfer.await.unwrap();
}

#[tokio::test]
async fn accepting_a_uni_stream_grants_credit_as_it_is_consumed() {
    let (session, peer, mut sent) = pair();
    peer.send(Frame::Datagram(Bytes::from_static(b"voice")).encode())
        .await
        .unwrap();
    assert_eq!(
        session.receive_datagram().await.unwrap(),
        Bytes::from_static(b"voice")
    );
    session
        .send_datagram(Bytes::from_static(b"outbound"))
        .unwrap();
    assert_eq!(
        next_frame(&mut sent).await,
        Frame::Datagram(Bytes::from_static(b"outbound"))
    );

    peer.send(Frame::Open { id: 1, uni: true }.encode())
        .await
        .unwrap();
    peer.send(
        Frame::Data {
            id: 1,
            payload: Bytes::from_static(&[0x13]),
        }
        .encode(),
    )
    .await
    .unwrap();
    let (kind, mut reader) = session.accept_uni().await.unwrap();
    assert_eq!(kind, 0x13);
    let payload = Bytes::from(vec![0xff; (STREAM_WINDOW / 4) as usize]);
    for _ in 0..2 {
        peer.send(
            Frame::Data {
                id: 1,
                payload: payload.clone(),
            }
            .encode(),
        )
        .await
        .unwrap();
    }
    let mut received = vec![0; (STREAM_WINDOW / 2) as usize];
    reader.read_exact(&mut received).await.unwrap();
    let Frame::Window { id: 1, increment } = next_frame(&mut sent).await else {
        panic!("expected stream WINDOW");
    };
    assert!(increment >= STREAM_WINDOW / 2);
    drop(reader);
    assert_eq!(next_frame(&mut sent).await, Frame::Stop { id: 1, code: 0 });
}

#[tokio::test]
async fn rejects_frames_for_a_stream_that_was_never_opened() {
    let (session, peer, mut sent) = pair();
    peer.send(Frame::Fin(2).encode()).await.unwrap();
    assert!(matches!(session.closed().await, Error::Protocol(_)));
    assert!(matches!(
        next_frame(&mut sent).await,
        Frame::Close { code: 1, .. }
    ));
}

#[tokio::test]
async fn preserves_peer_stop_and_reset_codes() {
    let (session, peer, mut sent) = pair();
    let mut writer = session.open_uni(5).await.unwrap();
    assert_eq!(
        next_frame(&mut sent).await,
        Frame::Open { id: 0, uni: true }
    );
    assert!(matches!(
        next_frame(&mut sent).await,
        Frame::Data { id: 0, .. }
    ));

    peer.send(Frame::Stop { id: 0, code: 0x14 }.encode())
        .await
        .unwrap();
    let stopped = timeout(Duration::from_secs(2), writer.stopped())
        .await
        .unwrap()
        .unwrap_err();
    let write_error = writer.write_u8(1).await.unwrap_err();
    for error in [stopped, write_error] {
        assert_eq!(
            error.get_ref().unwrap().downcast_ref::<StreamError>(),
            Some(&StreamError::Stopped(0x14))
        );
    }
    assert_eq!(
        next_frame(&mut sent).await,
        Frame::Reset { id: 0, code: 0x14 }
    );

    peer.send(Frame::Open { id: 1, uni: true }.encode())
        .await
        .unwrap();
    peer.send(
        Frame::Data {
            id: 1,
            payload: Bytes::from_static(&[0x15]),
        }
        .encode(),
    )
    .await
    .unwrap();
    let (kind, mut reader) = session.accept_uni().await.unwrap();
    assert_eq!(kind, 0x15);
    peer.send(Frame::Reset { id: 1, code: 0x11 }.encode())
        .await
        .unwrap();
    let error = reader.read_u8().await.unwrap_err();
    assert_eq!(
        error.get_ref().unwrap().downcast_ref::<StreamError>(),
        Some(&StreamError::Reset(0x11))
    );

    let mut writer = session.open_uni(5).await.unwrap();
    assert_eq!(
        next_frame(&mut sent).await,
        Frame::Open { id: 2, uni: true }
    );
    assert!(matches!(
        next_frame(&mut sent).await,
        Frame::Data { id: 2, .. }
    ));
    writer.reset(0x11);
    assert_eq!(
        next_frame(&mut sent).await,
        Frame::Reset { id: 2, code: 0x11 }
    );

    peer.send(Frame::Open { id: 3, uni: true }.encode())
        .await
        .unwrap();
    peer.send(
        Frame::Data {
            id: 3,
            payload: Bytes::from_static(&[0x15]),
        }
        .encode(),
    )
    .await
    .unwrap();
    let (kind, reader) = session.accept_uni().await.unwrap();
    assert_eq!(kind, 0x15);
    reader.stop(0x12);
    assert_eq!(
        next_frame(&mut sent).await,
        Frame::Stop { id: 3, code: 0x12 }
    );
}
