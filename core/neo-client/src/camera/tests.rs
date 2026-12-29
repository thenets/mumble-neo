use super::*;

const KEY: &[u8] = include_bytes!("../../../../server/internal/vp9/testdata/real/s320-00.bin");
const DELTA: &[u8] = include_bytes!("../../../../server/internal/vp9/testdata/real/s320-01.bin");

#[test]
fn validates_go_vp9_fixtures() {
    assert!(vp9::valid(KEY, 320, 180, true));
    assert!(vp9::valid(DELTA, 320, 180, false));
    assert!(!vp9::valid(KEY, 320, 182, true));
    assert!(!vp9::valid(&KEY[..17], 320, 180, true));
}

#[test]
fn accepts_only_supported_options() {
    let options = abi::CameraStartOptions {
        capture_width: 320,
        capture_height: 180,
        temporal_layers: 3,
        ..Default::default()
    };
    assert!(start_options(&options.encode_to_vec()).is_some());
    assert!(
        start_options(
            &abi::CameraStartOptions {
                temporal_layers: 4,
                ..options
            }
            .encode_to_vec()
        )
        .is_none()
    );
    assert!(
        start_options(
            &abi::CameraStartOptions {
                codec_level: 9,
                ..options
            }
            .encode_to_vec()
        )
        .is_none()
    );
}

#[cfg(feature = "native")]
mod interop {
    use super::*;
    use neo_e2ee::IdentityKey;
    use std::{sync::mpsc, time::Instant};

    enum Callback {
        Event(i32, Vec<u8>),
        Frame(CameraFrame),
    }

    struct Host {
        key: IdentityKey,
        tx: mpsc::Sender<Callback>,
    }

    impl Sink for Host {
        fn sign(&self, message: &[u8]) -> Result<[u8; 64], ()> {
            self.key.sign(message).map_err(|_| ())
        }
        fn voice(&self, _: crate::VoiceFrame) {}
        fn camera(&self, frame: CameraFrame) {
            let _ = self.tx.send(Callback::Frame(frame));
        }
        fn event(&self, kind: i32, bytes: Vec<u8>, _: bool) {
            let _ = self.tx.send(Callback::Event(kind, bytes));
        }
    }

    struct Peer {
        client: Client,
        rx: mpsc::Receiver<Callback>,
        id: u32,
    }

    impl Peer {
        fn new(name: &str, transport: abi::Transport) -> Self {
            Self::with_reconnect(name, transport, false)
        }

        fn with_reconnect(name: &str, transport: abi::Transport, auto_reconnect: bool) -> Self {
            let (tx, rx) = mpsc::channel();
            let host = Arc::new(Host {
                key: IdentityKey::generate().unwrap(),
                tx,
            });
            let config = abi::ClientConfig {
                camera: true,
                identity_spki: host.key.public_spki(),
                ..Default::default()
            };
            let client = Client::new(&config.encode_to_vec(), host).unwrap();
            assert_eq!(client.camera_set_enabled(true), OK);
            let mut peer = Self { client, rx, id: 0 };
            let mut opts = abi::ConnectOptions {
                address: std::env::var("NEO_TEST_SERVER").expect("local server address"),
                username: name.into(),
                transport: transport as i32,
                auto_reconnect,
                ..Default::default()
            };
            assert_eq!(peer.client.connect(&opts.encode_to_vec()), OK);
            let status = peer.wait_status(abi::Phase::Failed);
            opts.pinned_cert_sha256 = vec![status.untrusted_cert.expect(&status.error).sha256];
            assert_eq!(peer.client.connect(&opts.encode_to_vec()), OK);
            assert_eq!(peer.client.camera_set_enabled(false), ERR_STATE);
            peer.id = peer.wait_status(abi::Phase::Connected).session;
            peer
        }

        fn wait<T>(&self, select: impl Fn(Callback) -> Option<T>) -> T {
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let event = self
                    .rx
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .unwrap_or_else(|error| panic!("session {} camera callback: {error}", self.id));
                if let Some(found) = select(event) {
                    return found;
                }
            }
        }

        fn wait_status(&self, phase: abi::Phase) -> abi::Status {
            self.wait(|callback| {
                let Callback::Event(1, bytes) = callback else {
                    return None;
                };
                let status = abi::Status::decode(bytes.as_slice()).unwrap();
                assert!(
                    status.phase != abi::Phase::Failed as i32 || phase == abi::Phase::Failed,
                    "{}",
                    status.error
                );
                (status.phase == phase as i32).then_some(status)
            })
        }

        fn camera_event<T>(&self, select: impl Fn(Event) -> Option<T>) -> T {
            self.wait(|callback| {
                let Callback::Event(6, bytes) = callback else {
                    return None;
                };
                select(abi::CameraEvent::decode(bytes.as_slice()).unwrap().event?)
            })
        }

        fn frame(&self, reset: bool) -> CameraFrame {
            self.wait(|callback| {
                let Callback::Frame(frame) = callback else {
                    return None;
                };
                (frame.reset == reset).then_some(frame)
            })
        }

        fn watch_camera(&self, session: u32) {
            let set = abi::CameraWatchSet {
                wants: vec![abi::CameraWant {
                    session,
                    ..Default::default()
                }],
            };
            assert_eq!(self.client.camera_watch(&set.encode_to_vec()), OK);
        }

        fn wait_camera(&self, session: u32, share: u32, ended: bool) {
            self.camera_event(|event| match event {
                Event::Viewer(viewer)
                    if (viewer.session, viewer.share_id, viewer.ended)
                        == (session, share, ended) =>
                {
                    assert!(viewer.unsupported.is_empty());
                    Some(())
                }
                _ => None,
            });
        }

        fn expect_keyframe(&self, session: u32, share: u32) {
            assert_ne!(share, 0, "expected a published camera share");
            let frame = self.frame(false);
            assert_eq!(
                (frame.sender, frame.share_id, frame.layer),
                (session, share, 0)
            );
            assert_eq!((frame.width, frame.height), (320, 180));
            assert!(frame.keyframe);
            assert_eq!(frame.data, KEY);
        }
    }

    #[test]
    #[ignore = "requires a local server at NEO_TEST_SERVER"]
    fn camera_resumes_after_automatic_reconnect() {
        let peer = Peer::with_reconnect("RustCameraReconnect", abi::Transport::Relay, true);
        let viewer = Peer::new("RustCameraReconnectViewer", abi::Transport::Quic);
        viewer.watch_camera(peer.id);
        let options = abi::CameraStartOptions {
            capture_width: 320,
            capture_height: 180,
            quality: abi::CameraQuality::Low as i32,
            temporal_layers: 3,
            ..Default::default()
        };
        assert_eq!(peer.client.camera_start(&options.encode_to_vec()), OK);
        let first = peer.camera_event(|event| match event {
            Event::Started(event) => Some(event),
            Event::Stopped(event) => panic!("camera refused: {event:?}"),
            _ => None,
        });
        viewer.wait_camera(peer.id, first.share_id, false);
        // The local viewer event precedes applying the watch on the remote control stream.
        std::thread::sleep(Duration::from_millis(300));
        let (first_order, first_token) = peer.client.camera_frame(0);
        assert!(first_token > 0);
        assert!(first_order.layers[0].keyframe);
        assert_eq!(
            peer.client.camera_submit(first_token as u32, 0, 1, 0, KEY),
            OK
        );
        viewer.expect_keyframe(peer.id, first.share_id);
        peer.client
            .live()
            .unwrap()
            .session
            .close(0, "test reconnect");

        peer.wait_status(abi::Phase::Reconnecting);
        let second_session = peer.wait_status(abi::Phase::Connected).session;
        assert_ne!(second_session, peer.id);
        let resumed = peer.camera_event(|event| match event {
            Event::Started(event) => Some(event),
            Event::Stopped(event) => panic!("camera stopped while reconnecting: {event:?}"),
            _ => None,
        });
        assert!(!resumed.restart);
        assert_ne!(resumed.share_id, first.share_id);
        assert_eq!(
            (resumed.width, resumed.height, resumed.fps),
            (first.width, first.height, first.fps)
        );
        assert_eq!(resumed.temporal_layers, first.temporal_layers);
        viewer.wait_camera(peer.id, first.share_id, true);
        viewer.watch_camera(second_session);
        viewer.wait_camera(second_session, resumed.share_id, false);
        std::thread::sleep(Duration::from_millis(300));
        let (order, token) = peer.client.camera_frame(0);
        assert!(token > first_token);
        assert!(order.config_gen > first_order.config_gen);
        assert!(order.layers[0].keyframe);
        assert_eq!(peer.client.camera_submit(token as u32, 0, 1, 0, KEY), OK);
        viewer.expect_keyframe(second_session, resumed.share_id);

        assert_eq!(peer.client.disconnect(), OK);
        peer.camera_event(|event| match event {
            Event::Stopped(event) => {
                assert_eq!(event.reason, abi::CameraStopReason::Disconnected as i32);
                Some(())
            }
            _ => None,
        });
        assert_eq!(peer.client.camera_frame(0).1, i64::from(ERR_STATE));
    }

    #[test]
    #[ignore = "requires a local server at NEO_TEST_SERVER"]
    fn camera_go_server_cross_transport() {
        let quic = Peer::new("RustCameraQUIC", abi::Transport::Quic);
        let relay = Peer::new("RustCameraRelay", abi::Transport::Relay);
        for (sender, viewer) in [(&quic, &relay), (&relay, &quic)] {
            viewer.watch_camera(sender.id);
            let options = abi::CameraStartOptions {
                capture_width: 320,
                capture_height: 180,
                ..Default::default()
            };
            assert_eq!(sender.client.camera_start(&options.encode_to_vec()), OK);
            let started = sender.camera_event(|event| match event {
                Event::Started(event) => Some(event),
                Event::Stopped(event) => panic!("camera start refused: {event:?}"),
                _ => None,
            });
            let watching = viewer.camera_event(|event| match event {
                Event::Viewer(event) if !event.ended => Some(event),
                _ => None,
            });
            assert_eq!(watching.share_id, started.share_id);
            std::thread::sleep(Duration::from_millis(300));
            let (order, token) = sender.client.camera_frame(0);
            assert_eq!((order.fps, order.encode), (30, 1));
            assert!(order.layers[0].keyframe);
            assert_eq!(sender.client.camera_submit(token as u32, 0, 1, 0, KEY), OK);
            let key = viewer.frame(false);
            assert_eq!(
                (key.sender, key.share_id, key.layer),
                (sender.id, started.share_id, 0)
            );
            assert_eq!((key.width, key.height), (320, 180));
            assert!(key.keyframe && key.present_mono_ns > 0);
            assert_eq!(key.data, KEY);
            std::thread::sleep(Duration::from_millis(40));
            let (order, token) = sender.client.camera_frame(0);
            assert_eq!(order.encode, 1);
            assert_eq!(
                sender.client.camera_submit(token as u32, 0, 0, 0, DELTA),
                OK
            );
            let delta = viewer.frame(false);
            assert!(!delta.keyframe && delta.timestamp_us > key.timestamp_us);
            assert_eq!(delta.data, DELTA);
            assert_eq!(viewer.client.camera_decoder_reset(sender.id), OK);
            assert_eq!(viewer.frame(true).share_id, started.share_id);
            assert_eq!(sender.client.camera_stop(), OK);
            sender.camera_event(|event| matches!(event, Event::Stopped(_)).then_some(()));
            viewer.camera_event(|event| matches!(event, Event::Viewer(v) if v.ended).then_some(()));
        }
    }
}

struct FrameSink(tokio::sync::mpsc::UnboundedSender<CameraFrame>);

impl Sink for FrameSink {
    fn event(&self, _: i32, _: Vec<u8>, _: bool) {}
    fn voice(&self, _: crate::VoiceFrame) {}
    fn camera(&self, frame: CameraFrame) {
        let _ = self.0.send(frame);
    }
    fn sign(&self, _: &[u8]) -> Result<[u8; 64], ()> {
        Err(())
    }
}

struct RecordingReceive {
    stream: tokio::io::DuplexStream,
    stopped: tokio::sync::oneshot::Sender<u32>,
}

impl tokio::io::AsyncRead for RecordingReceive {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
        output: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.stream).poll_read(context, output)
    }
}

impl neo_transport::ReceiveStreamIo for RecordingReceive {
    fn stop(self: Box<Self>, code: u32) {
        let _ = self.stopped.send(code);
    }
}

#[tokio::test]
async fn receive_gop_validates_and_resets_on_bad_frame() {
    let camera = Camera::default();
    camera.enabled.store(true, Ordering::Release);
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let sink: Arc<dyn Sink> = Arc::new(FrameSink(tx));
    let info = pb::CameraInfo {
        share_id: 71,
        width: 320,
        height: 180,
        framerate: 30,
        codec: "vp09.00.10.08".into(),
        ..Default::default()
    };
    let viewer = view::Viewer::new(129, info, &Default::default(), sink.clone());
    camera
        .model
        .lock()
        .unwrap()
        .watch
        .viewers
        .insert(129, viewer.clone());

    let (mut write, read) = tokio::io::duplex(32 << 10);
    use tokio::io::AsyncWriteExt;
    write.write_all(&[0x81, 0x01]).await.unwrap();
    write
        .write_all(&wire::upload_header(71, 0, 8))
        .await
        .unwrap();
    write
        .write_all(&wire::encode(KEY, true, 0, 0))
        .await
        .unwrap();
    let (stopped, stop_code) = tokio::sync::oneshot::channel();
    let read = Box::new(RecordingReceive {
        stream: read,
        stopped,
    });
    let receive = camera.receive(wire::DOWN, read, &sink);
    let verify = async {
        let key = rx.recv().await.unwrap();
        assert_eq!(
            (key.sender, key.share_id, key.width, key.height),
            (129, 71, 320, 180)
        );
        assert!(key.keyframe && key.present_mono_ns > 0);
        assert_eq!(key.data, KEY);
        write
            .write_all(&wire::encode(DELTA, false, 0, 33_333))
            .await
            .unwrap();
        let delta = rx.recv().await.unwrap();
        assert!(!delta.keyframe);
        assert_eq!(delta.timestamp_us - key.timestamp_us, 33_333);
        write
            .write_all(&wire::encode(KEY, true, 0, 66_666))
            .await
            .unwrap();
        let reset = rx.recv().await.unwrap();
        assert!(reset.reset && reset.data.is_empty());
        assert_eq!(reset.share_id, 71);
    };
    timeout(Duration::from_secs(2), async {
        tokio::join!(receive, verify);
    })
    .await
    .unwrap();
    assert_eq!(stop_code.await.unwrap(), wire::INVALID);
    let stats = viewer.stats(now_ms());
    assert_eq!((stats.session, stats.share_id, stats.layer), (129, 71, 0));
    assert_eq!(
        (stats.width, stats.height, stats.frames, stats.keyframes),
        (320, 180, 2, 1)
    );
    assert_eq!((stats.rejected, stats.resets), (1, 1));
    viewer.close();
}

#[tokio::test]
async fn viewer_signals_why_camera_streams_are_stopped() {
    let (tx, _) = tokio::sync::mpsc::unbounded_channel();
    let info = pb::CameraInfo {
        share_id: 71,
        width: 320,
        height: 180,
        codec: "vp09.00.10.08".into(),
        ..Default::default()
    };
    let viewer = view::Viewer::new(129, info, &Default::default(), Arc::new(FrameSink(tx)));
    let header = |share, layer, gop| wire::Header {
        sender: 129,
        share,
        layer,
        gop,
    };
    let key = || wire::Frame {
        key: true,
        temporal: 0,
        elapsed: 0,
        data: KEY.to_vec(),
    };
    assert_eq!(viewer.accept(&header(72, 0, 1)).err(), Some(wire::ENDED));
    assert_eq!(viewer.accept(&header(71, 1, 1)).err(), Some(wire::INVALID));

    let (_, first_candidate) = viewer.accept(&header(71, 0, 1)).unwrap();
    let (mut first, first_active) = viewer.accept(&header(71, 0, 2)).unwrap();
    assert_eq!(first_candidate.await.unwrap(), wire::SUPERSEDED);
    assert_eq!(
        viewer.accept(&header(71, 0, 1)).err(),
        Some(wire::SUPERSEDED)
    );
    assert!(viewer.frame(&mut first, key()));

    let (mut next, next_active) = viewer.accept(&header(71, 0, 3)).unwrap();
    assert!(viewer.frame(&mut next, key()));
    assert_eq!(first_active.await.unwrap(), wire::SUPERSEDED);
    viewer.reset();
    assert_eq!(next_active.await.unwrap(), wire::CONGESTION);

    let (_, ending) = viewer.accept(&header(71, 0, 4)).unwrap();
    viewer.close();
    assert_eq!(ending.await.unwrap(), wire::ENDED);
}

#[test]
fn watch_plans_caps_for_live_users_in_our_channel() {
    let mut watch = view::Watch::default();
    watch.self_id = 1;
    let config = pb::CameraConfig::default();
    for (session, channel) in [(1, 6), (2, 6), (3, 7)] {
        watch.update(
            &pb::UserState {
                session,
                channel_id: Some(channel),
                camera: Some(pb::CameraInfo {
                    share_id: session,
                    ..Default::default()
                }),
                ..Default::default()
            },
            &config,
        );
    }
    watch.wants = (1..=3)
        .map(|session| abi::CameraWant {
            session,
            ..Default::default()
        })
        .collect();
    let batch = watch.batch();
    assert_eq!(batch.len(), 1);
    assert_eq!(batch[0].session, 2);
    assert_eq!(batch[0].cap.as_ref().unwrap().max_short_side, 360);
    let refused = pb::Result {
        code: pb::Code::NotFound as i32,
        session: 2,
        ..Default::default()
    };
    assert!(matches!(
        watch.result(batch, &refused),
        Some(Event::WatchRefused(_))
    ));
    assert!(watch.batch().is_empty());
    watch.update(
        &pb::UserState {
            session: 2,
            camera: Some(pb::CameraInfo {
                share_id: 11,
                ..Default::default()
            }),
            ..Default::default()
        },
        &config,
    );
    let batch = watch.batch();
    assert_eq!(batch.len(), 1);
    assert!(watch.result(batch, &Default::default()).is_none());
    assert!(watch.batch().is_empty());
    watch.wants.clear();
    assert_eq!(
        watch.batch(),
        vec![pb::CameraSubscription {
            session: 2,
            watch: false,
            cap: None
        }]
    );
}

struct RecordingRelay {
    outbound: tokio::sync::mpsc::UnboundedSender<bytes::Bytes>,
    inbound: tokio::sync::Mutex<tokio::sync::mpsc::UnboundedReceiver<bytes::Bytes>>,
}

impl neo_transport::RelaySocket for RecordingRelay {
    fn send<'a, 'f>(
        &'a self,
        message: bytes::Bytes,
    ) -> std::pin::Pin<Box<dyn Future<Output = Result<(), neo_transport::Error>> + Send + 'f>>
    where
        'a: 'f,
        Self: 'f,
    {
        Box::pin(async move {
            self.outbound
                .send(message)
                .map_err(|_| neo_transport::Error::Connection("recording ended".into()))
        })
    }
    fn receive<'a, 'f>(
        &'a self,
    ) -> std::pin::Pin<
        Box<dyn Future<Output = Result<bytes::Bytes, neo_transport::Error>> + Send + 'f>,
    >
    where
        'a: 'f,
        Self: 'f,
    {
        Box::pin(async move {
            self.inbound
                .lock()
                .await
                .recv()
                .await
                .ok_or_else(|| neo_transport::Error::Connection("peer disconnected".into()))
        })
    }
    fn close<'a, 'f>(&'a self) -> std::pin::Pin<Box<dyn Future<Output = ()> + Send + 'f>>
    where
        'a: 'f,
        Self: 'f,
    {
        Box::pin(async {})
    }
}

fn recording_relay() -> (
    neo_transport::Session,
    tokio::sync::mpsc::UnboundedSender<bytes::Bytes>,
    tokio::sync::mpsc::UnboundedReceiver<bytes::Bytes>,
) {
    let (outbound, sent) = tokio::sync::mpsc::unbounded_channel();
    let (peer, inbound) = tokio::sync::mpsc::unbounded_channel();
    let session = neo_transport::Session::over_relay(
        "example.test".into(),
        RecordingRelay {
            outbound,
            inbound: tokio::sync::Mutex::new(inbound),
        },
    );
    (session, peer, sent)
}

#[tokio::test]
async fn sender_frames_gop_and_fin_through_relay() {
    let (session, _peer, mut socket) = recording_relay();
    let config = pb::CameraConfig {
        max_bitrate: 2_000_000,
        ..Default::default()
    };
    let options = abi::CameraStartOptions {
        capture_width: 320,
        capture_height: 180,
        ..Default::default()
    };
    let ladder = plan::ladder(&options, &config);
    let rate = rate::Rate::new(ladder, 0, None);
    let mut sender = send::Sender::new(
        7,
        1,
        rate,
        send::SenderSetup {
            config,
            session: session.clone(),
            slots: Arc::new(Semaphore::new(8)),
            token: 10,
            generation: 20,
        },
        0.0,
    );
    let (order, token, _) = sender.frame(1.0, 1);
    assert_eq!(
        (order.config_gen, order.fps, order.encode, token),
        (21, 30, 1, 11)
    );
    assert!(order.layers[0].keyframe);
    assert_eq!(sender.submit(2.0, token as u32, 0, 1, 0, KEY), OK);
    assert_eq!(sender.submit(2.0, token as u32, 0, 1, 0, KEY), ERR_WAIT);
    assert_eq!(sender.frame(3.0, 3).1, 0);
    let (order, token, _) = sender.frame(40.0, 33_334);
    assert!(order.layers[0].encode && !order.layers[0].keyframe);
    assert_eq!(sender.submit(41.0, token as u32, 0, 0, 0, DELTA), OK);
    let stats = sender.stats(50.0);
    assert_eq!((stats.share_id, stats.target_fps), (7, 30));
    assert_eq!(
        (
            stats.layers[0].frames_encoded,
            stats.layers[0].gops,
            stats.layers[0].keyframes
        ),
        (2, 1, 1)
    );
    assert!(stats.bitrate > 0);
    assert_eq!(sender.stats(1050.0).layers[0].bitrate, 0);
    drop(sender);
    let mut upload = Vec::new();
    timeout(Duration::from_secs(2), async {
        assert_eq!(&socket.recv().await.unwrap()[..], &[1, 0, 1]);
        loop {
            let packet = socket.recv().await.unwrap();
            match &packet[..] {
                [2, 0, payload @ ..] => upload.extend_from_slice(payload),
                [3, 0] => break,
                other => panic!("unexpected relay packet: {other:?}"),
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(upload[0], wire::UP);
    assert_eq!(upload[1..10], wire::upload_header(7, 0, 1));
    let mut frames = &upload[10..];
    let key = wire::frame(&mut frames, 32 << 10).await.unwrap().unwrap();
    assert!(key.key && key.elapsed == 0);
    assert_eq!(key.data, KEY);
    let delta = wire::frame(&mut frames, 32 << 10).await.unwrap().unwrap();
    assert!(!delta.key && delta.elapsed == 33_333);
    assert_eq!(delta.data, DELTA);
    assert!(frames.is_empty());
    session.close(0, "");
}

#[tokio::test]
async fn sender_restarts_stopped_gops_and_only_cuts_for_bandwidth() {
    for code in [wire::BANDWIDTH, wire::SUPERSEDED] {
        let (session, peer, mut sent) = recording_relay();
        let config = pb::CameraConfig {
            max_bitrate: 2_000_000,
            ..Default::default()
        };
        let options = abi::CameraStartOptions {
            capture_width: 1280,
            capture_height: 720,
            ..Default::default()
        };
        let mut ladder = plan::ladder(&options, &config);
        ladder[0].layers[1].width = 320;
        ladder[0].layers[1].height = 180;
        let rate = rate::Rate::new(ladder, 0, None);
        let mut sender = send::Sender::new(
            7,
            1,
            rate,
            send::SenderSetup {
                config,
                session,
                slots: Arc::new(Semaphore::new(8)),
                token: 0,
                generation: 0,
            },
            0.0,
        );
        let (initial, token, _) = sender.frame(1.0, 1);
        assert!(initial.layers[1].keyframe);
        assert_eq!(sender.submit(2.0, token as u32, 0, 2, 0, &[]), OK);
        assert_eq!(sender.submit(2.0, token as u32, 1, 1, 0, KEY), OK);
        let before = sender.rate.state.target;
        timeout(Duration::from_secs(2), async {
            assert_eq!(&sent.recv().await.unwrap()[..], &[1, 0, 1]);
            let mut payload = 0;
            while payload < 10 + wire::encode(KEY, true, 0, 0).len() {
                let packet = sent.recv().await.unwrap();
                assert_eq!(&packet[..2], &[2, 0]);
                payload += packet.len() - 2;
            }
            peer.send(bytes::Bytes::from(vec![5, 0, code as u8]))
                .unwrap();
            assert_eq!(&sent.recv().await.unwrap()[..], &[4, 0, code as u8]);
        })
        .await
        .unwrap();

        let mut stopped = None;
        for now in (40..1000).step_by(40).map(f64::from) {
            let (order, token, _) = sender.frame(now, 0);
            if !order.layers[1].encode
                || sender.submit(now, token as u32, 1, 0, 0, DELTA) == ERR_WAIT
            {
                assert!(!order.layers[1].keyframe);
                stopped = Some(now);
                break;
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let stopped = stopped.expect("the sender stopped producing deltas for the rejected GOP");
        let (expected, resets) = if code == wire::BANDWIDTH {
            ([before[0] * 3 / 5, before[1] * 4 / 5], 1)
        } else {
            (before, 0)
        };
        for _ in 0..2 {
            let stats = sender.stats(stopped);
            assert_eq!(sender.rate.state.target, expected);
            assert_eq!(stats.layers[0].bandwidth_resets, 0);
            assert_eq!(stats.layers[1].bandwidth_resets, resets);
        }
        let (order, token, _) = sender.frame(1100.0, 0);
        assert!(order.layers[1].keyframe);
        assert_eq!(order.config_gen != initial.config_gen, resets == 1);
        assert_eq!(
            order.layers[0].bitrate,
            if resets == 1 {
                expected[0] * 4 / 5
            } else {
                before[0]
            }
        );
        assert_eq!(
            order.layers[1].bitrate,
            if resets == 1 {
                expected[1] * 4 / 5
            } else {
                before[1]
            }
        );
        assert_eq!(sender.submit(1101.0, token as u32, 1, 1, 0, KEY), OK);
        assert_eq!(sender.stats(1101.0).layers[1].gops, 2);
    }
}

#[tokio::test]
async fn invalid_delta_ends_only_its_gop() {
    let (session, _peer, _socket) = recording_relay();
    let config = pb::CameraConfig::default();
    let options = abi::CameraStartOptions {
        capture_width: 320,
        capture_height: 180,
        ..Default::default()
    };
    let rate = rate::Rate::new(plan::ladder(&options, &config), 0, None);
    let mut sender = send::Sender::new(
        7,
        2,
        rate,
        send::SenderSetup {
            config,
            session,
            slots: Arc::new(Semaphore::new(8)),
            token: 0,
            generation: 0,
        },
        0.0,
    );
    let (order, token, _) = sender.frame(1.0, 1);
    assert!(order.layers[0].keyframe);
    assert_eq!(sender.submit(2.0, token as u32, 0, 1, 2, KEY), OK);

    let (order, first_delta, _) = sender.frame(40.0, 33_334);
    assert!(order.layers[0].encode && !order.layers[0].keyframe);
    let (order, second_delta, _) = sender.frame(75.0, 66_667);
    assert!(order.layers[0].encode && !order.layers[0].keyframe);
    assert_eq!(
        sender.submit(76.0, first_delta as u32, 0, 0, 0, KEY),
        ERR_INVALID
    );
    assert_eq!(
        sender.submit(77.0, second_delta as u32, 0, 0, 0, &[0]),
        ERR_WAIT
    );
    assert_eq!(sender.stats(80.0).layers[0].invalid, 1);

    let (order, token, _) = sender.frame(1050.0, 1_050_000);
    assert!(order.layers[0].keyframe);
    assert_eq!(sender.submit(1051.0, token as u32, 0, 1, 0, KEY), OK);
    let (order, token, _) = sender.frame(1090.0, 1_083_333);
    assert!(order.layers[0].encode && !order.layers[0].keyframe);
    assert_eq!(sender.submit(1091.0, token as u32, 0, 0, 1, DELTA), OK);
    let stats = &sender.stats(1092.0).layers[0];
    assert_eq!((stats.gops, stats.frames_encoded, stats.invalid), (2, 3, 1));
}
