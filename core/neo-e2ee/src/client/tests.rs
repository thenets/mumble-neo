use std::{
    sync::{Arc, atomic::AtomicU32},
    time::Duration,
};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use neo_proto::neo::v1 as pb;
use serde::Deserialize;

use crate::*;

use super::{Client, Instant};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Vectors {
    server_id: String,
    identity_spki: String,
    fingerprint: String,
    key_transcript: String,
    signature: String,
    sender: Party,
    recipient: Party,
    stream: u8,
    key_id: u32,
    sender_key: String,
    wrap_nonce: String,
    sender_key_aad: String,
    wrapped: String,
    frames: Vec<VectorFrame>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Party {
    session: u32,
    dh_public: String,
    dh_jwk: Jwk,
}

#[derive(Deserialize)]
struct Jwk {
    d: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VectorFrame {
    #[serde(rename = "type")]
    frame_type: u8,
    terminator: bool,
    seq: u16,
    key_id: u32,
    counter: u32,
    opus: String,
    pos: Option<[f32; 3]>,
    aad: String,
    body: String,
    sealed_pos: Option<String>,
}

fn vectors() -> Vectors {
    serde_json::from_str(include_str!(
        "../../../../server/internal/e2ee/testdata/vectors.json"
    ))
    .unwrap()
}

fn hex(bytes: &str) -> Vec<u8> {
    hex::decode(bytes).unwrap()
}

fn agreement(party: &Party) -> AgreementKey {
    AgreementKey::from_bytes(&URL_SAFE_NO_PAD.decode(&party.dh_jwk.d).unwrap()).unwrap()
}

fn frame_header(frame: &VectorFrame, sender: u32) -> FrameHeader {
    FrameHeader {
        frame_type: frame.frame_type,
        terminator: frame.terminator,
        sender,
        seq: frame.seq,
    }
}

#[test]
fn go_vectors_are_byte_exact() {
    let v = vectors();
    let sender = agreement(&v.sender);
    let recipient = agreement(&v.recipient);
    let a = sender.public_bytes();
    let b = recipient.public_bytes();
    assert_eq!(hex(&v.sender.dh_public), a);
    assert_eq!(hex(&v.recipient.dh_public), b);
    let spki = hex(&v.identity_spki);
    let server = hex(&v.server_id);
    let sig = hex(&v.signature);
    assert_eq!(
        IdentityKey::from_bytes(&[0x11; 32]).unwrap().public_spki(),
        spki
    );
    assert_eq!(fingerprint(&spki), v.fingerprint);
    assert_eq!(key_transcript(&server, &spki, &a), hex(&v.key_transcript));
    verify_agreement_key(&spki, &server, &a, &sig).unwrap();
    assert_eq!(
        verify_agreement_key(&spki, &[0; 16], &a, &sig),
        Err(Error::BadSignature)
    );

    let sender_wrap = wrap_key(&sender, &parse_dh_public(&b).unwrap(), &a, &b);
    let recipient_wrap = wrap_key(&recipient, &parse_dh_public(&a).unwrap(), &a, &b);
    let reverse = wrap_key(&sender, &parse_dh_public(&b).unwrap(), &b, &a);
    assert_eq!(*sender_wrap, *recipient_wrap);
    assert_ne!(*sender_wrap, *reverse);
    let context = KeyContext {
        sender: v.sender.session,
        recipient: v.recipient.session,
        stream: v.stream,
        key_id: v.key_id,
    };
    assert_eq!(
        sender_key_aad(
            context.sender,
            context.recipient,
            context.stream,
            context.key_id
        ),
        hex(&v.sender_key_aad)
    );
    let raw: [u8; 32] = hex(&v.sender_key).try_into().unwrap();
    let nonce: [u8; NONCE_SIZE] = hex(&v.wrap_nonce).try_into().unwrap();
    let wrapped = wrap(&sender_wrap, &nonce, &raw, context).unwrap();
    assert_eq!(wrapped.as_slice(), hex(&v.wrapped));
    assert_eq!(*unwrap(&recipient_wrap, &wrapped, context).unwrap(), raw);
    assert_eq!(
        unwrap(&reverse, &wrapped, context).unwrap_err(),
        Error::Authentication
    );

    let key = frame_key(&raw, v.sender.session, v.stream, v.key_id);
    for frame in v.frames {
        let header = frame_header(&frame, v.sender.session);
        let opus = hex(&frame.opus);
        assert_eq!(
            frame_aad(header, frame.key_id, frame.counter).as_slice(),
            hex(&frame.aad)
        );
        let sealed =
            seal_frame(&key, header, frame.key_id, frame.counter, &opus, frame.pos).unwrap();
        assert_eq!(sealed.body, hex(&frame.body));
        assert_eq!(
            sealed.pos.map(|pos| pos.to_vec()),
            frame.sealed_pos.as_deref().map(hex)
        );
        assert_eq!(body_key(&sealed.body), Ok((frame.key_id, frame.counter)));
        let opened = open_frame(
            &key,
            header,
            &sealed.body,
            sealed.pos.as_ref().map(|pos| pos.as_slice()),
        )
        .unwrap();
        assert_eq!(opened.opus, opus);
        assert_eq!(opened.pos, frame.pos);
        assert_eq!(
            open_frame(
                &key,
                FrameHeader {
                    seq: header.seq.wrapping_add(1),
                    ..header
                },
                &sealed.body,
                None
            ),
            Err(Error::Authentication),
        );
    }
}

#[derive(Deserialize)]
struct IdentityVectors {
    vectors: Vec<IdentityVector>,
}

#[derive(Deserialize)]
struct IdentityVector {
    authority: String,
    challenge: String,
    server_id: String,
    transcript: String,
    spki: String,
    fingerprint: String,
    signature: String,
}

#[test]
fn webcrypto_identity_vectors_verify() {
    let fixture =
        include_str!("../../../../server/internal/identity/testdata/webcrypto_vectors.json");
    for vector in serde_json::from_str::<IdentityVectors>(fixture)
        .unwrap()
        .vectors
    {
        let spki = hex(&vector.spki);
        let transcript = auth_transcript(
            &vector.authority,
            &hex(&vector.challenge),
            &hex(&vector.server_id),
        );
        assert_eq!(transcript, hex(&vector.transcript));
        assert_eq!(fingerprint(&spki), vector.fingerprint);
        verify_signature(&spki, &transcript, &hex(&vector.signature)).unwrap();
    }
    assert_eq!(normalize_authority("Example.org"), "example.org:443");
    assert_eq!(normalize_authority("[ABCD::123]:00443"), "[abcd::123]:443");
    assert_eq!(normalize_authority("::1"), "[::1]:443");
}

fn snapshot(client: &mut Client, session: u32, users: Vec<UserState>, now: Instant) {
    client.apply(ServerEvent::Channel(ChannelState::default()), now);
    for user in users {
        client.apply(ServerEvent::User(user), now);
    }
    client.apply(ServerEvent::Sync { session }, now);
}

fn user(session: u32, channel_id: u32, announcement: Announcement) -> UserState {
    UserState {
        session,
        channel_id: Some(channel_id),
        fingerprint: Some(fingerprint(&announcement.identity_spki)),
        announcement: Some(announcement),
        ..UserState::default()
    }
}

fn vector_received(frame: &VectorFrame, sender: u32) -> Received {
    Received {
        frame_type: frame.frame_type,
        context: CONTEXT_WHISPER,
        sender,
        seq: frame.seq,
        terminator: frame.terminator,
        body: hex(&frame.body),
        pos: frame.sealed_pos.as_deref().map(hex),
    }
}

#[test]
fn received_vectors_obey_hold_order_context_and_replay() {
    let v = vectors();
    let now = Instant::now();
    let identity = IdentityKey::from_bytes(&[0x11; 32]).unwrap();
    let spki = identity.public_spki();
    let mut client = Client::default();
    let recipient = client
        .announce_with_key(
            agreement(&v.recipient),
            &spki,
            &hex(&v.server_id).try_into().unwrap(),
            |bytes| identity.sign(bytes).map(|signature| signature.to_vec()),
        )
        .unwrap();
    snapshot(
        &mut client,
        v.recipient.session,
        vec![
            user(v.recipient.session, 0, recipient),
            user(
                v.sender.session,
                0,
                Announcement {
                    dh_public: hex(&v.sender.dh_public),
                    identity_spki: spki,
                    signature: hex(&v.signature),
                },
            ),
        ],
        now,
    );

    let first = vector_received(&v.frames[0], v.sender.session);
    assert_eq!(client.open(first.clone(), now), OpenStatus::Held);
    assert_eq!(client.stats().held, 1);
    let key = ServerEvent::SenderKey {
        sender: v.sender.session,
        stream: v.stream.into(),
        key_id: v.key_id,
        wrapped: hex(&v.wrapped),
    };
    let released = client.apply(key.clone(), now);
    assert_eq!(released.len(), 1);
    assert_eq!(released[0].opus, hex(&v.frames[0].opus));
    assert_eq!(client.stats().held, 0);
    assert_eq!(client.apply(key, now), vec![]);
    assert_eq!(client.stats().keys_rejected, 1);
    assert_eq!(client.open(first, now), OpenStatus::Dropped);
    assert_eq!(client.stats().replayed, 1);
    assert_eq!(
        client.open(vector_received(&v.frames[3], v.sender.session), now),
        OpenStatus::Dropped
    );
    assert_eq!(client.stats().wrong_context, 1);

    for index in [2, 1] {
        let frame = &v.frames[index];
        let received = vector_received(frame, v.sender.session);
        let mut forged = received.clone();
        forged.body[8] ^= 1;
        assert_eq!(client.open(forged, now), OpenStatus::Dropped);
        let OpenStatus::Opened(opened) = client.open(received, now) else {
            panic!("authentic frame should open after forgery");
        };
        assert_eq!(opened.opus, hex(&frame.opus));
        assert_eq!(opened.pos, frame.pos);
    }
}

fn announce(client: &mut Client, identity: &IdentityKey) -> Announcement {
    client.announce(identity, &[0xbb; 16]).unwrap()
}

fn opus() -> Outgoing<'static> {
    Outgoing {
        frame_type: TYPE_VOICE,
        seq: 1,
        terminator: false,
        opus: &[0xf8, 0xff],
        pos: None,
    }
}

fn distribution(requests: Vec<Request>) -> (u32, u8, u32, Vec<SenderKeyEntry>) {
    let [request] = requests.as_slice() else {
        panic!("expected one request: {requests:?}")
    };
    let RequestMessage::SenderKeys {
        stream,
        key_id,
        entries,
    } = &request.message
    else {
        panic!("expected distribution");
    };
    (request.id, *stream, *key_id, entries.clone())
}

#[test]
fn sender_rekeys_after_removal_and_makes_before_break_on_addition() {
    let now = Instant::now();
    let later = now + Duration::from_millis(100);
    let latest = later + Duration::from_millis(100);
    let identity = IdentityKey::generate().unwrap();
    let mut sender = Client::default();
    let mut recipient = Client::default();
    let sender_announcement = announce(&mut sender, &identity);
    let recipient_announcement = announce(&mut recipient, &identity);
    let third_announcement = announce(&mut Client::default(), &identity);
    snapshot(
        &mut sender,
        10,
        vec![
            user(10, 0, sender_announcement.clone()),
            user(20, 0, recipient_announcement.clone()),
        ],
        now,
    );
    snapshot(
        &mut recipient,
        20,
        vec![
            user(10, 0, sender_announcement),
            user(20, 0, recipient_announcement),
        ],
        now,
    );

    let sealed = sender.seal(STREAM_NORMAL, opus(), now).unwrap();
    let (req, stream, first, entries) = distribution(sender.drain_requests());
    assert_eq!(body_key(&sealed.body), Ok((first, 0)));
    recipient.apply(
        ServerEvent::SenderKey {
            sender: 10,
            stream: stream.into(),
            key_id: first,
            wrapped: entries[0].wrapped.to_vec(),
        },
        now,
    );
    assert!(matches!(
        recipient.open(
            Received {
                frame_type: TYPE_VOICE,
                context: CONTEXT_NORMAL,
                sender: 10,
                seq: 1,
                terminator: false,
                body: sealed.body,
                pos: None,
            },
            now
        ),
        OpenStatus::Opened(_)
    ));
    sender.apply(
        ServerEvent::Result {
            request_id: req,
            ok: true,
        },
        now,
    );

    sender.apply(ServerEvent::User(user(30, 0, third_announcement)), later);
    let sealed = sender.seal(STREAM_NORMAL, opus(), later).unwrap();
    let (req, _, second, entries) = distribution(sender.drain_requests());
    assert_eq!(body_key(&sealed.body), Ok((first, 1)));
    assert_eq!(
        entries
            .iter()
            .map(|entry| entry.session)
            .collect::<Vec<_>>(),
        [20, 30]
    );
    sender.apply(
        ServerEvent::Result {
            request_id: req,
            ok: true,
        },
        later,
    );
    let sealed = sender.seal(STREAM_NORMAL, opus(), later).unwrap();
    assert_eq!(body_key(&sealed.body), Ok((second, 0)));

    sender.apply(ServerEvent::UserRemoved { session: 20 }, later);
    assert_eq!(sender.seal(STREAM_NORMAL, opus(), later), Err(Error::Wait));
    let sealed = sender.seal(STREAM_NORMAL, opus(), latest).unwrap();
    let (_, _, third, entries) = distribution(sender.drain_requests());
    assert_eq!(body_key(&sealed.body), Ok((third, 0)));
    assert_eq!(
        entries
            .iter()
            .map(|entry| entry.session)
            .collect::<Vec<_>>(),
        [30]
    );
}

#[test]
fn outbound_protobuf_target_refusal_and_connection_request_ids() {
    let now = Instant::now();
    let shared = Arc::new(AtomicU32::new(0));
    let options = Options {
        request_ids: Some(shared),
        ..Options::default()
    };
    let identity = IdentityKey::generate().unwrap();
    let mut sender = Client::new(options.clone());
    let own = announce(&mut sender, &identity);
    let other = announce(&mut Client::default(), &identity);
    snapshot(
        &mut sender,
        10,
        vec![user(10, 0, own), user(20, 1, other)],
        now,
    );

    let target = pb::VoiceTargetSet {
        id: 5,
        targets: vec![pb::voice_target_set::Target {
            sessions: vec![20],
            ..Default::default()
        }],
    };
    let request = sender.reserve_request_id();
    assert_eq!(request, 1);
    sender.propose_voice_target(&target, request, now).unwrap();
    sender.seal(5, opus(), now).unwrap();
    let [distribution] = sender.drain_messages().try_into().unwrap();
    let distribution: pb::ClientMessage = distribution;
    assert_eq!(distribution.req, 2);
    assert!(
        matches!(distribution.msg, Some(pb::client_message::Msg::SenderKeys(keys)) if keys.entries[0].session == 20)
    );
    sender.apply_message(
        &pb::ServerMessage {
            req: request,
            state_version: 0,
            msg: Some(pb::server_message::Msg::Result(pb::Result {
                code: pb::Code::PermissionDenied as i32,
                ..Default::default()
            })),
        },
        now,
    );
    assert_eq!(sender.seal(5, opus(), now), Err(Error::Wait));
    assert_eq!(Client::new(options).reserve_request_id(), 3);
}

#[test]
fn replay_window_keeps_cross_word_distances_and_rejects_stale() {
    let mut window = Replay::default();
    assert!(window.check(0));
    window.accept(0);
    window.accept(63);
    assert!(!window.check(0));
    window.accept(127);
    assert!(!window.check(63));
    assert!(window.check(64));
    window.accept(64);
    window.accept(254);
    assert!(!window.check(0));
    assert!(!window.check(64));
    assert!(window.check(1));
    window.accept(256);
    assert!(!window.check(0));
    assert!(window.check(1));
    window.accept(u32::MAX);
    assert!(!window.check(u32::MAX));
    assert!(window.check(u32::MAX - 255));
    assert!(!window.check(u32::MAX - 256));
}

#[test]
fn unsent_and_refused_distributions_retry_and_key_answers_follow_current_audience() {
    let now = Instant::now();
    let identity = IdentityKey::generate().unwrap();
    let mut client = Client::default();
    let own = announce(&mut client, &identity);
    let recipient = announce(&mut Client::default(), &identity);
    snapshot(
        &mut client,
        10,
        vec![user(10, 0, own), user(20, 0, recipient)],
        now,
    );

    client.seal(STREAM_NORMAL, opus(), now).unwrap();
    let (request_id, _, key_id, first) = distribution(client.drain_requests());
    client.request_unsent(request_id, now);
    client.tick(now + Duration::from_millis(999));
    assert!(client.drain_requests().is_empty());
    let later = now + Duration::from_secs(1);
    client.tick(later);
    let (request_id, _, retry_id, retry) = distribution(client.drain_requests());
    assert_eq!(retry_id, key_id);
    assert_ne!(retry[0].wrapped, first[0].wrapped);
    client.apply(
        ServerEvent::Result {
            request_id,
            ok: false,
        },
        later,
    );
    let later = later + Duration::from_secs(1);
    client.tick(later);
    let (request_id, _, retry_id, _) = distribution(client.drain_requests());
    assert_eq!(retry_id, key_id);
    client.apply(
        ServerEvent::Result {
            request_id,
            ok: true,
        },
        later,
    );

    let request = ServerEvent::KeyRequest { session: 20 };
    client.apply(request.clone(), later);
    let (_, _, answer_id, answer) = distribution(client.drain_requests());
    assert_eq!(answer_id, key_id);
    assert_eq!(answer[0].session, 20);
    client.apply(request.clone(), later);
    assert!(client.drain_requests().is_empty());
    client.apply(
        ServerEvent::User(UserState {
            session: 20,
            channel_id: Some(1),
            ..UserState::default()
        }),
        later,
    );
    client.apply(request, later + Duration::from_secs(1));
    assert!(client.drain_requests().is_empty());
    assert_eq!(client.stats().keys_refused, 2);
}

#[test]
fn malformed_identity_change_drops_buffered_audio_and_cannot_replace_the_key() {
    let v = vectors();
    let now = Instant::now();
    let identity = IdentityKey::from_bytes(&[0x11; 32]).unwrap();
    let mut client = Client::default();
    let own = client
        .announce_with_key(
            agreement(&v.recipient),
            &identity.public_spki(),
            &hex(&v.server_id).try_into().unwrap(),
            |bytes| identity.sign(bytes).map(|signature| signature.to_vec()),
        )
        .unwrap();
    snapshot(
        &mut client,
        v.recipient.session,
        vec![
            user(v.recipient.session, 0, own),
            user(
                v.sender.session,
                0,
                Announcement {
                    dh_public: hex(&v.sender.dh_public),
                    signature: hex(&v.signature),
                    identity_spki: identity.public_spki(),
                },
            ),
        ],
        now,
    );

    let first = vector_received(&v.frames[0], v.sender.session);
    assert_eq!(client.open(first.clone(), now), OpenStatus::Held);
    assert_eq!(
        client.open(first.clone(), now + Duration::from_millis(500)),
        OpenStatus::Held
    );
    let [request] = client.drain_requests().try_into().unwrap();
    let request: Request = request;
    assert!(
        matches!(request.message, RequestMessage::KeyRequest { session } if session == v.sender.session)
    );
    client.tick(now + Duration::from_secs(3));
    assert_eq!(client.stats().held, 0);

    assert_eq!(
        client.open(first.clone(), now + Duration::from_secs(3)),
        OpenStatus::Held
    );
    client.apply(
        ServerEvent::User(UserState {
            session: v.sender.session,
            fingerprint: Some(String::new()),
            ..UserState::default()
        }),
        now + Duration::from_secs(3),
    );
    assert_eq!(client.stats().held, 0);
    assert_eq!(
        client.open(first, now + Duration::from_secs(3)),
        OpenStatus::Dropped
    );
    assert!(
        client
            .apply(
                ServerEvent::SenderKey {
                    sender: v.sender.session,
                    stream: v.stream.into(),
                    key_id: v.key_id,
                    wrapped: hex(&v.wrapped),
                },
                now + Duration::from_secs(3)
            )
            .is_empty()
    );
    assert_eq!(client.stats().keys_rejected, 1);
}

fn channel(client: &mut Client, channel_id: u32, links: Vec<u32>, now: Instant) {
    client.apply(
        ServerEvent::Channel(ChannelState {
            channel_id,
            links,
            ..Default::default()
        }),
        now,
    );
}

#[test]
fn bridged_listener_is_wrapped_and_first_unlink_retires_the_key() {
    let now = Instant::now();
    let identity = IdentityKey::generate().unwrap();
    let mut sender = Client::default();
    let own = announce(&mut sender, &identity);
    let bridge = announce(&mut Client::default(), &identity);
    channel(&mut sender, 0, vec![1], now);
    channel(&mut sender, 1, vec![0], now);
    sender.apply(ServerEvent::User(user(10, 0, own)), now);

    sender.apply_message(
        &pb::ServerMessage {
            msg: Some(pb::server_message::Msg::UserState(pb::UserState {
                session: 20,
                channel_id: Some(2),
                listening: vec![1],
                fingerprint: Some(fingerprint(&bridge.identity_spki)),
                e2ee_key: Some(pb::E2eeKey {
                    dh_public: bridge.dh_public,
                    signature: bridge.signature,
                    identity_spki: bridge.identity_spki,
                }),
                bridged: Some(true),
                ..Default::default()
            })),
            ..Default::default()
        },
        now,
    );
    assert!(sender.bridged_audience(STREAM_NORMAL).is_empty());
    sender.apply(ServerEvent::Sync { session: 10 }, now);

    assert_eq!(sender.bridged_audience(STREAM_NORMAL), [20]);
    assert!(sender.bridged_audience(STREAM_SHARE_AUDIO).is_empty());
    assert!(sender.bridged_audience(STREAM_LOOPBACK).is_empty());
    sender.seal(STREAM_NORMAL, opus(), now).unwrap();
    let (_, _, initial_key, entries) = distribution(sender.drain_requests());
    assert_eq!(
        entries
            .iter()
            .map(|entry| entry.session)
            .collect::<Vec<_>>(),
        [20]
    );

    // Receiving the first endpoint's unlink is sufficient, even though the
    // reciprocal endpoint has not announced it yet.
    sender.apply(
        ServerEvent::Channel(ChannelState {
            channel_id: 0,
            links_remove: vec![1],
            ..Default::default()
        }),
        now,
    );
    assert!(sender.bridged_audience(STREAM_NORMAL).is_empty());
    assert_eq!(sender.seal(STREAM_NORMAL, opus(), now), Err(Error::Wait));

    // Re-link before the next frame. The previous epoch cannot come back.
    sender.apply(
        ServerEvent::Channel(ChannelState {
            channel_id: 1,
            links_add: vec![0],
            ..Default::default()
        }),
        now,
    );
    assert_eq!(sender.bridged_audience(STREAM_NORMAL), [20]);
    assert_eq!(sender.seal(STREAM_NORMAL, opus(), now), Err(Error::Wait));
    let later = now + Duration::from_millis(100);
    let active = sender.seal(STREAM_NORMAL, opus(), later).unwrap();
    let (_, _, replacement, _) = distribution(sender.drain_requests());
    assert!(replacement > initial_key);
    assert_eq!(body_key(&active.body), Ok((replacement, 0)));
}

#[test]
fn removing_a_linked_channel_discards_unsent_keys_and_the_transitive_path() {
    let now = Instant::now();
    let identity = IdentityKey::generate().unwrap();
    let mut sender = Client::default();
    let own = announce(&mut sender, &identity);
    let other = announce(&mut Client::default(), &identity);
    channel(&mut sender, 0, vec![1], now);
    channel(&mut sender, 1, vec![0, 2], now);
    channel(&mut sender, 2, vec![1], now);
    sender.apply(ServerEvent::User(user(10, 0, own)), now);
    sender.apply(
        ServerEvent::User(UserState {
            bridged: Some(true),
            ..user(20, 2, other)
        }),
        now,
    );
    sender.apply(ServerEvent::Sync { session: 10 }, now);
    let past = sender.seal(STREAM_NORMAL, opus(), now).unwrap();
    assert_eq!(sender.bridged_audience(STREAM_NORMAL), [20]);

    sender.apply(ServerEvent::ChannelRemoved { channel_id: 1 }, now);
    assert!(sender.bridged_audience(STREAM_NORMAL).is_empty());
    assert!(sender.drain_requests().is_empty());
    assert!(sender.stats().streams.is_empty());

    let future = sender
        .seal(STREAM_NORMAL, opus(), now + Duration::from_millis(100))
        .unwrap();
    assert_ne!(body_key(&past.body), body_key(&future.body));
    assert_eq!(sender.stats().streams[&STREAM_NORMAL].audience, 0);
    assert!(sender.drain_requests().is_empty());
}

#[test]
fn target_narrowing_retires_the_key_even_if_refused_before_the_next_frame() {
    let now = Instant::now();
    let identity = IdentityKey::generate().unwrap();
    let mut sender = Client::default();
    let own = announce(&mut sender, &identity);
    let bob = announce(&mut Client::default(), &identity);
    snapshot(
        &mut sender,
        10,
        vec![user(10, 0, own), user(20, 0, bob)],
        now,
    );

    let target = vec![Target {
        sessions: vec![20],
        ..Default::default()
    }];
    let request_id = sender.set_voice_target(5, target, now).unwrap();
    sender.drain_requests();
    sender.apply(
        ServerEvent::Result {
            request_id,
            ok: true,
        },
        now,
    );
    let before = sender.seal(5, opus(), now).unwrap();
    let (_, _, prev_key, _) = distribution(sender.drain_requests());
    assert_eq!(body_key(&before.body), Ok((prev_key, 0)));

    let request_id = sender.set_voice_target(5, Vec::new(), now).unwrap();
    sender.drain_requests();
    sender.apply(
        ServerEvent::Result {
            request_id,
            ok: false,
        },
        now,
    );
    assert_eq!(sender.seal(5, opus(), now), Err(Error::Wait));

    let after = sender
        .seal(5, opus(), now + Duration::from_millis(100))
        .unwrap();
    let (_, _, current, entries) = distribution(sender.drain_requests());
    assert!(current > prev_key);
    assert_eq!(body_key(&after.body), Ok((current, 0)));
    assert_eq!(entries[0].session, 20);
}

#[test]
fn unverified_peer_cannot_trigger_key_requests_and_self_removal_stops_audio() {
    let now = Instant::now();
    let v = vectors();
    let identity = IdentityKey::generate().unwrap();
    let mut client = Client::default();
    let own = announce(&mut client, &identity);
    let other = announce(&mut Client::default(), &identity);
    snapshot(
        &mut client,
        v.recipient.session,
        vec![
            user(v.recipient.session, 0, own.clone()),
            // The valid signature still cannot make our own agreement key a peer.
            user(v.sender.session, 0, own),
        ],
        now,
    );

    let first = vector_received(&v.frames[0], v.sender.session);
    assert_eq!(client.open(first.clone(), now), OpenStatus::Dropped);
    assert_eq!(
        client.open(first, now + Duration::from_secs(1)),
        OpenStatus::Dropped
    );
    assert_eq!(client.stats().held, 0);
    assert!(client.drain_requests().is_empty());

    client.apply(ServerEvent::User(user(20, 0, other)), now);
    client.seal(STREAM_NORMAL, opus(), now).unwrap();
    client.apply(
        ServerEvent::UserRemoved {
            session: v.recipient.session,
        },
        now,
    );
    assert_eq!(
        client.seal(STREAM_LOOPBACK, opus(), now),
        Err(Error::NotSynced)
    );
    assert!(client.drain_requests().is_empty());
}

#[test]
fn incomplete_roster_does_not_assume_root_channel_membership() {
    let now = Instant::now();
    let identity = IdentityKey::generate().unwrap();
    let mut sender = Client::default();
    let own = announce(&mut sender, &identity);
    let other = announce(&mut Client::default(), &identity);
    snapshot(
        &mut sender,
        10,
        vec![
            user(10, 0, own),
            UserState {
                channel_id: None,
                ..user(20, 0, other)
            },
        ],
        now,
    );

    sender.seal(STREAM_NORMAL, opus(), now).unwrap();
    assert!(sender.drain_requests().is_empty());
    sender.apply(
        ServerEvent::User(UserState {
            session: 20,
            channel_id: Some(0),
            ..Default::default()
        }),
        now,
    );
    sender
        .seal(STREAM_NORMAL, opus(), now + Duration::from_millis(100))
        .unwrap();
    let (_, _, _, entries) = distribution(sender.drain_requests());
    assert_eq!(entries[0].session, 20);
}
