//! Live checks. Run with make rust-interop, which starts an isolated Go server.
#![cfg(feature = "native")]
use neo_client::{CameraFrame, Client, Sink, VoiceFrame};
use neo_e2ee::IdentityKey;
use neo_proto::{libneo::v1 as abi, neo::v1 as pb};
use prost::Message;
use std::{
    sync::{Arc, mpsc},
    time::{Duration, Instant},
};

enum Event {
    Message(i32, Vec<u8>),
    Voice(VoiceFrame),
}
struct Host {
    key: IdentityKey,
    tx: mpsc::Sender<Event>,
}
impl Sink for Host {
    fn sign(&self, msg: &[u8]) -> Result<[u8; 64], ()> {
        self.key.sign(msg).map_err(|_| ())
    }
    fn event(&self, kind: i32, payload: Vec<u8>, _: bool) {
        let _ = self.tx.send(Event::Message(kind, payload));
    }
    fn voice(&self, frame: VoiceFrame) {
        let _ = self.tx.send(Event::Voice(frame));
    }
    fn camera(&self, _: CameraFrame) {}
}
struct Peer {
    connections: mpsc::Receiver<neo_transport::Session>,
    client: Client,
    rx: mpsc::Receiver<Event>,
    options: abi::ConnectOptions,
}
impl Peer {
    fn new(name: &str, transport: i32) -> Self {
        Self::with_key(name, transport, IdentityKey::generate().unwrap())
    }
    fn with_key(name: &str, transport: i32, key: IdentityKey) -> Self {
        let (tx, rx) = mpsc::channel();
        let host = Arc::new(Host { key, tx });
        let config = abi::ClientConfig {
            identity_spki: host.key.public_spki(),
            ..Default::default()
        };
        let (capture, connections) = mpsc::channel();
        let client = Client::with_connector(
            &config.encode_to_vec(),
            host,
            Arc::new(move |address, options| {
                let capture = capture.clone();
                Box::pin(async move {
                    let result = neo_transport::dial(&address, &options).await?;
                    let _ = capture.send(result.session.clone());
                    Ok(result)
                })
            }),
        )
        .unwrap();
        let options = abi::ConnectOptions {
            address: std::env::var("NEO_TEST_SERVER").unwrap(),
            username: name.to_owned(),
            transport,
            e2ee: true,
            auto_reconnect: true,
            ..Default::default()
        };
        Self {
            client,
            rx,
            options,
            connections,
        }
    }
    fn wait<T>(&self, mut select: impl FnMut(Event) -> Option<T>) -> T {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let event = self
                .rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .expect("server event");
            if let Some(value) = select(event) {
                return value;
            }
        }
    }
    fn phase(&self, phase: i32) -> abi::Status {
        self.wait(|event| {
            let Event::Message(1, bytes) = event else {
                return None;
            };
            let status = abi::Status::decode(&*bytes).unwrap();
            if status.phase == phase {
                return Some(status);
            }
            assert_ne!(status.phase, 6, "{} {}", status.error_code, status.error);
            None
        })
    }
    fn join(&mut self) -> u32 {
        assert_eq!(self.client.connect(&self.options.encode_to_vec()), 0);
        let failure = self.phase(6);
        assert_eq!(failure.error_code, "untrusted-cert");
        let certificate = failure.untrusted_cert.unwrap();
        assert!(certificate.not_after_unix > 0);
        assert!(!certificate.ip_addresses.is_empty() || !certificate.dns_names.is_empty());
        let pin = certificate.sha256;
        assert_eq!(pin.len(), 32);
        self.options.pinned_cert_sha256 = vec![pin];
        assert_eq!(self.client.connect(&self.options.encode_to_vec()), 0);
        self.phase(1);
        self.phase(2);
        self.phase(3);
        let joined = self.phase(4);
        assert_eq!(joined.transport, self.options.transport);
        assert_eq!(joined.server.unwrap().session_protocol, 2);
        assert_ne!(joined.session, 0);
        joined.session
    }
    fn blob(&self, id: i64) -> (Vec<u8>, Vec<u8>) {
        assert!(id > 0);
        self.wait(|event| {
            let Event::Message(4, data) = event else {
                return None;
            };
            let blob = abi::BlobEvent::decode(&*data).unwrap();
            if blob.id != id {
                return None;
            }
            match blob.event? {
                abi::blob_event::Event::Error(e) => panic!("blob {id}: {e:?}"),
                abi::blob_event::Event::Done(done) => Some((blob.hash, done.data)),
                _ => None,
            }
        })
    }
    fn check_request(&self) {
        let msg = pb::ClientMessage {
            req: 999,
            msg: Some(pb::client_message::Msg::UserStatsGet(Default::default())),
        };
        let req = self.client.send(&msg.encode_to_vec());
        assert!(req > 0 && req != 999);
        let reply = self.wait(|event| {
            let Event::Message(2, bytes) = event else {
                return None;
            };
            let msg = pb::ServerMessage::decode(&*bytes).unwrap();
            (i64::from(msg.req) == req).then_some(msg)
        });
        assert!(matches!(
            reply.msg,
            Some(pb::server_message::Msg::UserStats(_))
        ));
    }
}

#[test]
#[ignore = "requires local server"]
fn encrypted_cross_transport_and_blobs() {
    let mut a = Peer::new("rustQUIC", 1);
    let mut b = Peer::new("rustRelay", 2);
    let a_id = a.join();
    let b_id = b.join();
    a.check_request();
    b.check_request();
    for (sender, id, receiver) in [(&a, a_id, &b), (&b, b_id, &a)] {
        for (seq, len) in [(42, 16), (43, 1100)] {
            let mut payload = vec![0x71; len];
            payload[0] = 0xf8;
            let deadline = Instant::now() + Duration::from_secs(6);
            loop {
                assert!(
                    Instant::now() < deadline,
                    "voice timeout, transport {}",
                    sender.options.transport
                );
                let code = sender.client.send_voice(0, seq, 0, None, &payload);
                assert!(code == 0 || code == -4, "voice send {code}");
                if let Ok(Event::Voice(v)) = receiver.rx.recv_timeout(Duration::from_millis(90))
                    && v.seq == seq
                {
                    assert_eq!(v.sender, id);
                    assert_eq!(v.opus, payload);
                    assert_eq!(v.via_stream, len > 1000);
                    break;
                }
            }
        }
        let mut data = b"\x89PNG\r\n\x1a\n".to_vec();
        data.resize(442_000, 0x70);
        let put = abi::BlobPut {
            purpose: 4,
            mime: "image/png".into(),
            target_id: 0,
        };
        let (hash, _) = sender.blob(sender.client.blob_put(&put.encode_to_vec(), &data));
        assert_eq!(sender.blob(sender.client.blob_get(&hash)).1, data);
    }
    assert_eq!(a.client.disconnect(), 0);
    a.phase(0);
    assert_eq!(b.client.disconnect(), 0);
    b.phase(0);
}

#[test]
#[ignore = "requires local server"]
fn reconnect_and_replace() {
    for transport in [1, 2] {
        let name = format!("handoff{transport}");
        let key = [transport as u8; 32];
        let mut original = Peer::with_key(&name, transport, IdentityKey::from_bytes(&key).unwrap());
        original.join();
        original
            .connections
            .recv()
            .unwrap()
            .close(0, "local transport loss");
        let retry = original.phase(5);
        assert_eq!(retry.attempt, 2);
        assert!((400..=600).contains(&retry.retry_in_ms));
        assert_eq!(original.client.retry_now(), 0);
        assert_eq!(original.phase(4).attempt, 2);
        original.check_request();

        let replacement = Peer::with_key(&name, transport, IdentityKey::from_bytes(&key).unwrap());
        assert_eq!(
            replacement
                .client
                .connect(&original.options.encode_to_vec()),
            0
        );
        replacement.phase(4);
        let status = original.wait(|event| {
            let Event::Message(1, bytes) = event else {
                return None;
            };
            let status = abi::Status::decode(&*bytes).unwrap();
            assert_ne!(
                status.phase, 5,
                "replaced session tried reconnecting: {status:?}"
            );
            (status.phase == 6).then_some(status)
        });
        assert!(status.fatal);
        assert_eq!(status.close_code, 204);
        assert_eq!(status.error_code, "session-replaced");
        assert_eq!(original.client.retry_now(), -6);
    }
}
