//! Go: mumblewire_test.go, one to one (fuzz targets as seeded tests).

use std::sync::Arc;

use super::*;
use crate::classic::pb;

fn hex(s: &str) -> Vec<u8> {
    let s: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

fn neg(x: i64) -> u64 {
    x as u64
}

// Varint encodings worked out from upstream PacketDataStream::operator<<.
fn varint_vectors() -> Vec<(u64, &'static str)> {
    vec![
        (0, "00"),
        (0x7f, "7f"),
        (0x80, "8080"),
        (300, "812c"),
        (0x3fff, "bfff"),
        (0x4000, "c04000"),
        (0x1fffff, "dfffff"),
        (0x200000, "e0200000"),
        (0xfffffff, "efffffff"),
        (0x10000000, "f010000000"),
        (0xffffffff, "f0ffffffff"),
        (0x100000000, "f40000000100000000"),
        (0x8000000000000000, "f48000000000000000"),
        (neg(-1), "fc"),
        (neg(-4), "ff"),
        (neg(-5), "f804"),
        (neg(-300), "f8812b"),
        (neg(-0x100000000), "f8f0ffffffff"),
        // Its complement no longer fits in 32 bits: written as positive 64-bit.
        (neg(-0x100000001), "f4fffffffeffffffff"),
    ]
}

#[test]
fn varint_vectors_round_trip() {
    for (v, h) in varint_vectors() {
        let want = hex(h);
        let mut got = Vec::new();
        append_varint(&mut got, v);
        assert_eq!(got, want, "append_varint({v:#x})");
        let mut input = want.clone();
        input.push(0xAA);
        assert_eq!(read_varint(&input), Ok((v, want.len())), "read_varint({h})");
    }
}

#[test]
fn varint_decode_only() {
    // Nested negative prefixes, as upstream decodes them.
    assert_eq!(read_varint(&hex("f8f801")), Ok((1, 3)));
    // Too deep.
    let mut deep = vec![0xf8; 9];
    deep.push(1);
    assert_eq!(read_varint(&deep), Err(VarintError));
    // Truncated forms.
    for h in [
        "",
        "80",
        "c000",
        "e00000",
        "f0000000",
        "f400000000000000",
        "f8",
    ] {
        assert_eq!(read_varint(&hex(h)), Err(VarintError), "truncated {h:?}");
    }
}

/// Go: FuzzVarint, over its seeds and a deterministic spread of values.
#[test]
fn varint_round_trips_any_value() {
    let mut values: Vec<u64> = varint_vectors().into_iter().map(|(v, _)| v).collect();
    let mut x = 0x9E37_79B9_7F4A_7C15u64;
    for shift in 0..64 {
        values.extend([1u64 << shift, (1u64 << shift) - 1, !(1u64 << shift)]);
        x = x
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        values.push(x >> (shift % 60));
    }
    for v in values {
        let mut b = Vec::new();
        append_varint(&mut b, v);
        let (got, n) = read_varint(&b).unwrap();
        assert!(
            got == v && n == b.len() && n <= MAX_VARINT_LEN + 1,
            "{v:#x} -> {b:x?}"
        );
    }
}

#[test]
fn message_types() {
    // The numbering of upstream src/MumbleProtocol.h.
    let names = [
        "Version",
        "UDPTunnel",
        "Authenticate",
        "Ping",
        "Reject",
        "ServerSync",
        "ChannelRemove",
        "ChannelState",
        "UserRemove",
        "UserState",
        "BanList",
        "TextMessage",
        "PermissionDenied",
        "ACL",
        "QueryUsers",
        "CryptSetup",
        "ContextActionModify",
        "ContextAction",
        "UserList",
        "VoiceTarget",
        "PermissionQuery",
        "CodecVersion",
        "UserStats",
        "RequestBlob",
        "ServerConfig",
        "SuggestConfig",
        "PluginDataTransmission",
    ];
    for (i, name) in names.iter().enumerate() {
        let mt = MessageType(i as u16);
        assert_eq!(mt.to_string(), *name);
        let m = Message::new_default(mt).unwrap();
        assert_eq!(m.message_type(), mt);
        // The variant is the message of that name (prost's spelling).
        let variant = format!("{m:?}");
        let variant = variant.split('(').next().unwrap();
        assert!(variant.eq_ignore_ascii_case(name), "{variant} for {name}");
    }
    assert!(!MessageType(27).known());
    assert!(Message::new_default(MessageType(27)).is_none());
    assert_eq!(MessageType(27).to_string(), "MessageType(27)");
    // Go also checks that TypeOf refuses a nested message
    // (UserState_VolumeAdjustment); Message has no variant for one, so that
    // cannot be written here.
}

fn frame_messages() -> Vec<Message> {
    vec![
        version_message(Version::new(1, 5, 735), "test", "linux", "").into(),
        pb::Authenticate {
            username: Some("alice".into()),
            opus: Some(true),
            ..Default::default()
        }
        .into(),
        pb::UdpTunnel {
            packet: vec![0x20, 0x05],
        }
        .into(),
        pb::Ping {
            timestamp: Some(42),
            ..Default::default()
        }
        .into(),
    ]
}

#[tokio::test]
async fn frame_round_trip() {
    let msgs = frame_messages();
    let w = Writer::new(Vec::new());
    for m in &msgs {
        w.write_message(m).await.unwrap();
    }
    // An unknown type in the middle is skipped by read_message.
    w.write_frame(MessageType(99), b"??").await.unwrap();
    w.write_message(
        &pb::ServerSync {
            session: Some(7),
            ..Default::default()
        }
        .into(),
    )
    .await
    .unwrap();
    let raw = w.into_inner();

    // The tunnel frame's payload is the raw packet, not a protobuf.
    let tunnel = hex("0001 00000002 2005");
    assert!(
        raw.windows(tunnel.len()).any(|x| x == tunnel),
        "tunnel frame not in {raw:x?}"
    );

    let mut r = Reader::new(&raw[..]);
    for want in &msgs {
        let (_, got) = r.read_message().await.unwrap();
        assert_eq!(got.as_ref(), Some(want));
    }
    let (mt, m) = r.read_message().await.unwrap();
    assert_eq!((mt, m), (MessageType(99), None));
    match r.read_message().await.unwrap() {
        (_, Some(Message::ServerSync(s))) => assert_eq!(s.session(), 7),
        other => panic!("after unknown: {other:?}"),
    }
    assert!(matches!(r.read_message().await, Err(FrameError::Eof)));

    // The same stream through the buffer parser.
    let mut buf = &raw[..];
    let mut n = 0;
    while let Some((f, used)) = parse_frame(buf, DEFAULT_MAX_FRAME_SIZE).unwrap() {
        if n < msgs.len() {
            assert_eq!(decode_message(&f).unwrap().as_ref(), Some(&msgs[n]));
        }
        buf = &buf[used..];
        n += 1;
    }
    assert_eq!((n, buf.len()), (6, 0));
    for cut in [5, 7] {
        let partial = parse_frame(&raw[..cut], DEFAULT_MAX_FRAME_SIZE);
        assert!(matches!(partial, Ok(None)), "{cut} bytes");
    }
}

#[tokio::test]
async fn frame_errors() {
    let data = hex("0003 00000010 01");
    let mut r = Reader::new(&data[..]);
    let res = r.read_frame().await;
    assert!(
        matches!(res, Err(FrameError::UnexpectedEof)),
        "truncated payload"
    );
    let data = hex("0003 0000");
    let mut r = Reader::new(&data[..]);
    let res = r.read_frame().await;
    assert!(
        matches!(res, Err(FrameError::UnexpectedEof)),
        "truncated header"
    );
    let data = hex("0003 00000100");
    let mut r = Reader::new(&data[..]);
    r.set_max_frame_size(255);
    let res = r.read_frame().await;
    assert!(matches!(res, Err(FrameError::TooLarge { .. })), "oversize");
    let data = hex("0003 00800000");
    let mut r = Reader::new(&data[..]);
    let res = r.read_frame().await;
    assert!(
        matches!(res, Err(FrameError::TooLarge { .. })),
        "over murmur's limit"
    );
    assert!(matches!(
        parse_frame(&data, DEFAULT_MAX_FRAME_SIZE),
        Err(FrameError::TooLarge { .. })
    ));
    // A required proto2 field missing (UserRemove.session).
    let f = Frame {
        message_type: MessageType::USER_REMOVE,
        payload: Vec::new(),
    };
    assert!(decode_message(&f).is_err(), "UserRemove without session");
    // Go also checks that EncodeMessage refuses a nested message; Message
    // cannot hold one.
}

/// Required fields of nested messages are enforced too, and a present one
/// passes.
#[test]
fn required_fields() {
    let enc = |m: Message| encode_message(&m);
    let ok = enc(pb::UserRemove {
        session: 3,
        ..Default::default()
    }
    .into());
    assert!(decode_message(&ok).unwrap().is_some());
    // A BanList entry without its address.
    let mut ban = pb::BanList {
        bans: vec![pb::ban_list::BanEntry {
            address: vec![1, 2, 3, 4],
            mask: 32,
            ..Default::default()
        }],
        ..Default::default()
    };
    assert!(decode_message(&enc(ban.clone().into())).is_ok());
    // prost always encodes required fields, so drop it by hand: field 1 of
    // the entry is its first 6 bytes (tag, length, 4 bytes).
    let f = enc(ban.clone().into());
    let mut payload = f.payload.clone();
    assert_eq!(payload[2..4], [0x0a, 0x04]);
    payload.drain(2..8);
    payload[1] -= 6;
    let bad = Frame {
        message_type: MessageType::BAN_LIST,
        payload,
    };
    assert!(matches!(
        decode_message(&bad),
        Err(FrameError::Decode {
            error: DecodeError::MissingRequired("BanList.BanEntry.address"),
            ..
        })
    ));
    ban.bans.clear();
    assert!(decode_message(&enc(ban.into())).is_ok());
    let cv = Frame {
        message_type: MessageType::CODEC_VERSION,
        payload: hex("0800 1000"),
    };
    assert!(
        decode_message(&cv).is_err(),
        "CodecVersion without prefer_alpha"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn writer_concurrent() {
    let w = Arc::new(Writer::new(Vec::new()));
    let mut tasks = Vec::new();
    for i in 0..8u8 {
        let w = w.clone();
        tasks.push(tokio::spawn(async move {
            for _ in 0..50 {
                let p = vec![i; 100 + usize::from(i)];
                w.write_frame(MessageType::UDP_TUNNEL, &p).await.unwrap();
            }
        }));
    }
    for t in tasks {
        t.await.unwrap();
    }
    let buf = Arc::into_inner(w).unwrap().into_inner();
    let mut r = Reader::new(&buf[..]);
    for _ in 0..400 {
        let f = r.read_frame().await.unwrap();
        let i = f.payload[0];
        assert_eq!(
            f.payload,
            vec![i; 100 + usize::from(i)],
            "interleaved frames"
        );
    }
}

#[test]
fn version() {
    let v = Version::new(1, 5, 735);
    assert_eq!(v.0, 1 << 48 | 5 << 32 | 735 << 16);
    assert_eq!(v.to_string(), "1.5.735");
    assert_eq!(v.v1(), 0x0105ff); // patch saturates at 255
    assert_eq!(Version::from_v1(0x010402), Version::new(1, 4, 2));
    let m = version_message(Version::new(1, 4, 0), "Mumble 1.4", "", "");
    assert!(m.version_v2.is_none() && m.version_v1() == 0x010400 && m.os.is_none());
    assert_eq!(version_of(Some(&m)), Version::new(1, 4, 0));
    let m = version_message(v, "", "", "");
    assert!(m.version_v2() == v.0 && m.version_v1() == 0x0105ff && version_of(Some(&m)) == v);
    assert_eq!(version_of(None), Version(0));
    assert_eq!(version_of(Some(&pb::Version::default())), Version(0));
    assert_eq!(format_for(Version(0)), Format::Legacy);
    assert_eq!(format_for(Version::new(1, 4, 99)), Format::Legacy);
    assert_eq!(format_for(Version::new(1, 5, 0)), Format::Protobuf);
}

fn f32le(f: f32) -> String {
    f.to_le_bytes().iter().map(|b| format!("{b:02x}")).collect()
}

fn encode_audio(f: Format, d: Direction, a: &Audio) -> Result<Vec<u8>, UdpError> {
    let mut b = Vec::new();
    append_audio(&mut b, f, d, a).map(|()| b)
}

fn encode_ping(f: Format, d: Direction, p: &Ping) -> Vec<u8> {
    let mut b = Vec::new();
    append_ping(&mut b, f, d, p);
    b
}

fn audio_of(p: Packet) -> Audio {
    match p.payload {
        Payload::Audio(a) => a,
        other => panic!("not audio: {other:?}"),
    }
}

fn ping_of(p: Packet) -> Ping {
    match p.payload {
        Payload::Ping(p) => p,
        other => panic!("not a ping: {other:?}"),
    }
}

/// The bytes worked out by hand from upstream prepareAudioPacket_legacy /
/// addPositionalData_legacy.
#[test]
fn legacy_audio_golden() {
    let cases = [
        (
            "to client, terminator",
            Direction::ToClient,
            Audio {
                target_or_context: CONTEXT_NORMAL,
                sender: 5,
                frame_number: 300,
                opus: b"abc".to_vec(),
                terminator: true,
                ..Default::default()
            },
            "80 05 812c a003 616263".to_string(),
        ),
        (
            "to server, whisper target, position",
            Direction::ToServer,
            Audio {
                target_or_context: 3,
                frame_number: 2,
                opus: vec![0xfc],
                positions: Some([1.0, -2.5, 0.0]),
                ..Default::default()
            },
            format!("83 02 01 fc{}{}{}", f32le(1.0), f32le(-2.5), f32le(0.0)),
        ),
        (
            "loopback, big sequence",
            Direction::ToServer,
            Audio {
                target_or_context: TARGET_LOOPBACK,
                frame_number: 0x12345678,
                opus: vec![7; 200],
                ..Default::default()
            },
            format!("9f f012345678 80c8{}", "07".repeat(200)),
        ),
    ];
    for (name, d, a, h) in cases {
        let want = hex(&h);
        assert_eq!(
            encode_audio(Format::Legacy, d, &a),
            Ok(want.clone()),
            "{name}: encode"
        );
        let p = decode_packet(&want, Format::Legacy, d).unwrap();
        assert_eq!(p.format, Format::Legacy, "{name}");
        assert_eq!(audio_of(p), a, "{name}: decode");
    }
}

#[test]
fn legacy_ping_golden() {
    let got = encode_ping(
        Format::Legacy,
        Direction::ToServer,
        &Ping {
            timestamp: 0x4000,
            ..Default::default()
        },
    );
    assert_eq!(got, hex("20 c04000"));
    let p = decode_packet(&got, Format::Legacy, Direction::ToClient).unwrap();
    assert_eq!(ping_of(p).timestamp, 0x4000);

    // Server-info query and reply (unencrypted, no header byte).
    let q = encode_ping(
        Format::Legacy,
        Direction::ToServer,
        &Ping {
            timestamp: 0x0102030405060708,
            request_extended: true,
            ..Default::default()
        },
    );
    assert_eq!(q, hex("00000000 0807060504030201"));
    let (qp, qf) = decode_unconnected_ping(&q, Direction::ToServer).unwrap();
    assert!(qf == Format::Legacy && qp.request_extended && qp.timestamp == 0x0102030405060708);
    assert!(
        decode_unconnected_ping(&q, Direction::ToClient).is_err(),
        "query accepted as a reply"
    );
    let mut info = Ping {
        timestamp: 0x0102030405060708,
        extended: true,
        server_version: Version::new(1, 5, 735),
        user_count: 3,
        max_user_count: 100,
        max_bandwidth_per_user: 558000,
        request_extended: false,
    };
    let r = encode_ping(Format::Legacy, Direction::ToClient, &info);
    assert_eq!(
        r,
        hex("000105ff 0807060504030201 00000003 00000064 000883b0")
    );
    let (rp, _) = decode_unconnected_ping(&r, Direction::ToClient).unwrap();
    info.server_version = Version::new(1, 5, 255); // v1 saturates
    assert_eq!(rp, info);

    // A protobuf query (what a 1.5 server browser sends).
    let pq = encode_ping(
        Format::Protobuf,
        Direction::ToServer,
        &Ping {
            timestamp: 5,
            request_extended: true,
            ..Default::default()
        },
    );
    let (qp, qf) = decode_unconnected_ping(&pq, Direction::ToServer).unwrap();
    assert!(qf == Format::Protobuf && qp.request_extended);

    // Inside a connection a 24-byte legacy voice packet is voice, not a
    // server-info reply (upstream's decoder gets this wrong).
    let a = Audio {
        sender: 0x275897d0,
        frame_number: 101,
        opus: vec![9; 16],
        ..Default::default()
    };
    let b = encode_audio(Format::Legacy, Direction::ToClient, &a).unwrap();
    assert_eq!(b.len(), 24, "setup");
    let p = decode_packet(&b, Format::Legacy, Direction::ToClient).unwrap();
    assert_eq!(audio_of(p), a);
}

#[test]
fn protobuf_audio() {
    // Upstream writes the "static" fields first and the target/context
    // after; field order must not matter.
    let up = hex("00 2001 2a026162 0800");
    let a = audio_of(decode_packet(&up, Format::Protobuf, Direction::ToServer).unwrap());
    assert!(a.target_or_context == 0 && a.frame_number == 1 && a.opus == b"ab");

    for d in [Direction::ToServer, Direction::ToClient] {
        let mut a = Audio {
            target_or_context: 2,
            frame_number: 1 << 40,
            opus: b"opus!".to_vec(),
            terminator: true,
            positions: Some([1.0, 2.0, 3.0]),
            ..Default::default()
        };
        if d == Direction::ToClient {
            a.sender = 77;
            a.volume_adjustment = 0.5;
        }
        let mut b = vec![0xEE];
        append_audio(&mut b, Format::Protobuf, d, &a).unwrap();
        assert!(b[0] == 0xEE && b[1] == 0, "encode: {b:x?}");
        let p = decode_packet(&b[1..], Format::Protobuf, d).unwrap();
        assert_eq!(audio_of(p), a, "{d:?}");
    }
    let contains = |b: &[u8], x: &[u8]| b.windows(x.len()).any(|w| w == x);
    // A client's target is field 1, a server's context field 2.
    let b = encode_audio(
        Format::Protobuf,
        Direction::ToServer,
        &Audio {
            opus: vec![1],
            ..Default::default()
        },
    )
    .unwrap();
    assert!(
        contains(&b, &[0x08, 0x00]),
        "target 0 not encoded explicitly: {b:x?}"
    );
    let b = encode_audio(
        Format::Protobuf,
        Direction::ToClient,
        &Audio {
            target_or_context: 1,
            opus: vec![1],
            ..Default::default()
        },
    )
    .unwrap();
    assert!(contains(&b, &[0x10, 0x01]), "context not field 2: {b:x?}");
}

#[test]
fn protobuf_ping() {
    for p in [
        Ping {
            timestamp: 99,
            ..Default::default()
        },
        Ping {
            timestamp: 99,
            request_extended: true,
            ..Default::default()
        },
        Ping {
            timestamp: 99,
            extended: true,
            server_version: Version::new(1, 5, 735),
            user_count: 1,
            max_user_count: 2,
            max_bandwidth_per_user: 3,
            request_extended: false,
        },
    ] {
        let b = encode_ping(Format::Protobuf, Direction::ToClient, &p);
        assert_eq!(b[0], 1);
        let got = decode_packet(&b, Format::Protobuf, Direction::ToClient).unwrap();
        assert_eq!(ping_of(got), p);
        // A legacy connection takes a protobuf ping too.
        let got = decode_packet(&b, Format::Legacy, Direction::ToServer).unwrap();
        assert_eq!(got.format, Format::Protobuf);
        assert_eq!(ping_of(got), p);
    }
}

#[test]
fn decode_errors() {
    use Direction::*;
    use Format::*;
    use UdpError::{Malformed as M, UnsupportedCodec as U};
    let cases = [
        ("empty", Legacy, ToServer, "", M),
        ("header only", Legacy, ToServer, "80", M),
        ("CELT alpha", Legacy, ToServer, "00 01 02 03", U),
        ("Speex", Legacy, ToServer, "40 01 02 03", U),
        ("CELT beta", Legacy, ToServer, "60 01 02 03", U),
        ("type 5", Legacy, ToServer, "a0 01 02 03", M),
        ("opus overruns", Legacy, ToServer, "80 01 05 6161", M),
        ("trailing junk", Legacy, ToServer, "80 01 01 61 0000", M),
        ("truncated varint", Legacy, ToClient, "80 05 81", M),
        (
            "long legacy ping",
            Legacy,
            ToServer,
            "20 f4 0000000000000000 00",
            M,
        ),
        ("pb type 2", Protobuf, ToServer, "02 00", M),
        ("pb garbage", Protobuf, ToServer, "00 ffffffff", M),
        ("pb no opus", Protobuf, ToServer, "00 2001", M),
        (
            "pb two positions",
            Protobuf,
            ToServer,
            "00 2a0161 3208 0000803f 0000803f",
            M,
        ),
        ("pb lone ping byte", Protobuf, ToServer, "01", M),
    ];
    for (name, f, d, h, want) in cases {
        assert_eq!(decode_packet(&hex(h), f, d), Err(want), "{name}");
    }
    assert_eq!(
        decode_packet(&vec![0; MAX_UDP_PACKET_SIZE + 1], Legacy, ToServer),
        Err(UdpError::PacketTooLarge)
    );
}

#[test]
fn encode_errors() {
    for (f, a) in [
        (
            Format::Legacy,
            Audio {
                target_or_context: 32,
                opus: vec![1],
                ..Default::default()
            },
        ),
        (
            Format::Legacy,
            Audio {
                opus: vec![0; MAX_LEGACY_OPUS_SIZE + 1],
                ..Default::default()
            },
        ),
        (Format::Protobuf, Audio::default()),
        // Go's fourth case, a position of one value, cannot be built: the
        // positions are an Option<[f32; 3]>.
    ] {
        let res = encode_audio(f, Direction::ToServer, &a);
        assert_eq!(res, Err(UdpError::InvalidAudio), "{f} {a:?}");
    }
    let mut dst = b"keep".to_vec();
    let res = append_audio(
        &mut dst,
        Format::Protobuf,
        Direction::ToServer,
        &Audio {
            opus: vec![0; MAX_UDP_PACKET_SIZE],
            ..Default::default()
        },
    );
    assert_eq!(res, Err(UdpError::PacketTooLarge));
    assert_eq!(dst, b"keep");
}

fn norm(mut a: Audio) -> Audio {
    if a.volume_adjustment == 1.0 || a.volume_adjustment.is_nan() {
        a.volume_adjustment = 0.0;
    }
    if let Some(p) = &mut a.positions {
        for x in p.iter_mut() {
            if x.is_nan() {
                *x = 0.0;
            }
        }
    }
    a
}

/// Go: FuzzDecodePacket's property (no input panics, and whatever decodes
/// as Opus audio re-encodes to something that decodes the same) over its
/// seeds, its saved corpus (testdata/fuzz/FuzzDecodePacket) and a
/// deterministic set of mutations of them.
#[test]
fn decode_packet_round_trips() {
    let mut seeds: Vec<(Vec<u8>, bool, bool)> = vec![
        (hex("80 05 812c a003 616263"), false, true),
        (hex("00 2001 2a026162 0800"), true, false),
        (hex("20 c04000"), false, false),
        (hex("00000000 0807060504030201"), false, false),
        (
            b"\x00 \x01*\x02\x98?=N\x88\xff\x7f\x08\x00".to_vec(),
            true,
            true,
        ),
        (
            b"\x80\xf50\xef\x0f''X\x97\xd0e\x105\xdd\xf7\x15\x96\xe8\xe2L\\\x92\x14\xee<\x87\x10x"
                .to_vec(),
            false,
            true,
        ),
    ];
    let mut x = 0x2545_F491_4F6C_DD1Du64;
    let mut rnd = move || {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        x
    };
    let base = seeds.clone();
    for (b, p, c) in &base {
        for _ in 0..500 {
            let mut m = b.clone();
            for _ in 0..1 + rnd() % 3 {
                match rnd() % 3 {
                    0 if !m.is_empty() => {
                        let i = (rnd() as usize) % m.len();
                        m[i] ^= 1 << (rnd() % 8);
                    }
                    1 => m.push(rnd() as u8),
                    _ => {
                        m.pop();
                    }
                }
            }
            seeds.push((m, *p, *c));
        }
    }
    for (b, protobuf, to_client) in seeds {
        let f = [Format::Legacy, Format::Protobuf][usize::from(protobuf)];
        let d = [Direction::ToServer, Direction::ToClient][usize::from(to_client)];
        let Ok(Packet {
            format,
            payload: Payload::Audio(a),
        }) = decode_packet(&b, f, d)
        else {
            continue;
        };
        let Ok(enc) = encode_audio(format, d, &a) else {
            continue; // e.g. a legacy terminator-only packet with no Opus, in protobuf
        };
        let q = decode_packet(&enc, format, d)
            .unwrap_or_else(|e| panic!("re-encoded {enc:x?} does not decode: {e}"));
        assert_eq!(norm(audio_of(q)), norm(a), "round trip of {b:x?}");
    }
}
