//! Voice and ping packets, as carried on UDP (inside OCB2,
//! [`crate::classic::crypt`]) and in the clear inside a UDPTunnel frame. Two
//! formats exist; which one a connection uses depends only on the
//! *client's* announced version ([`format_for`]): murmur encodes to and
//! decodes from each client with that client's version, whatever its own.
//!
//! Legacy format (clients before 1.5), upstream MumbleProtocol.cpp
//! `*_legacy`:
//!
//! ```text
//! voice:  [type<<5 | target][session varint, server->client only]
//!         [frame number varint][opus header varint: size | 0x2000 if last]
//!         [opus bytes][x y z f32 little endian, optional]
//! ping:   [0x20][timestamp varint]
//! server-info query, client->server, no header byte (12 bytes):
//!         [0 0 0 0][timestamp 8 bytes, opaque]
//! server-info reply, server->client, no header byte (24 bytes):
//!         [version v1 u32 BE][timestamp 8 bytes][users u32 BE]
//!         [max users u32 BE][max bandwidth per user u32 BE]
//! ```
//!
//! The legacy types are 0 CELT 0.7, 1 ping, 2 Speex, 3 CELT 0.11, 4 Opus;
//! only Opus and ping are supported here ([`decode_packet`] fails with
//! [`UdpError::UnsupportedCodec`] for the others, which a receiver should
//! drop quietly).
//!
//! Protobuf format (1.5+): one type byte, 0 Audio or 1 Ping, followed by
//! the `MumbleUDP.Audio` or `MumbleUDP.Ping` message ([`pb::udp`]). A 1.5
//! decoder still accepts a 0x01 protobuf ping on a legacy connection, so a
//! client can probe a server of unknown version; [`decode_packet`] does the
//! same.
//!
//! The server-info query and reply are sent unencrypted to the UDP port by a
//! client's server browser, outside any connection;
//! [`decode_unconnected_ping`] reads them. [`decode_packet`], for packets of
//! a connection, does not: upstream's decoder tries them first by length
//! alone, so a 24-byte legacy voice packet to a client is misread as a
//! server-info reply there, which is a bug this module does not copy.

use std::fmt;

use prost::Message as _;

use super::varint::{MAX_VARINT_LEN, append_varint, read_varint};
use super::version::{PROTOBUF_UDP_VERSION, Version};
use crate::classic::pb;

/// A UDP packet format.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Format {
    /// The header-byte and varint format of Mumble before 1.5.
    #[default]
    Legacy,
    /// The MumbleUDP protobuf format of Mumble 1.5+.
    Protobuf,
}

impl fmt::Display for Format {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Format::Legacy => "legacy",
            Format::Protobuf => "protobuf",
        })
    }
}

/// The format to use with a client that announced version `v` (unknown, 0,
/// means legacy, as upstream).
pub fn format_for(v: Version) -> Format {
    if v >= PROTOBUF_UDP_VERSION {
        Format::Protobuf
    } else {
        Format::Legacy
    }
}

/// Who sends a packet; the layouts differ (only server to client packets
/// carry the sender session, and the target/context field means the target
/// one way and the context the other).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Direction {
    /// A packet sent by a client.
    ToServer,
    /// A packet sent by the server.
    ToClient,
}

/// The largest unencrypted UDP or tunnel packet Mumble sends or accepts
/// (upstream `MAX_UDP_PACKET_SIZE`).
pub const MAX_UDP_PACKET_SIZE: usize = 1024;
/// The largest Opus payload the legacy format can describe (13-bit length).
pub const MAX_LEGACY_OPUS_SIZE: usize = 0x1FFF;
/// The "last frame" bit of the legacy Opus length.
const LEGACY_TERMINATOR: u64 = 0x2000;

/// Targets (client to server) and contexts (server to client) of a voice
/// packet. Targets 1-30 are the ids registered with VoiceTarget.
pub const TARGET_NORMAL: u32 = 0;
pub const TARGET_LOOPBACK: u32 = 31;
pub const CONTEXT_NORMAL: u32 = 0;
pub const CONTEXT_SHOUT: u32 = 1;
pub const CONTEXT_WHISPER: u32 = 2;
pub const CONTEXT_LISTEN: u32 = 3;

// Legacy packet types (the top three bits of the header byte).
const LEGACY_CELT_ALPHA: u8 = 0;
const LEGACY_PING: u8 = 1;
const LEGACY_SPEEX: u8 = 2;
const LEGACY_CELT_BETA: u8 = 3;
const LEGACY_OPUS: u8 = 4;

// Protobuf type bytes.
const PB_AUDIO: u8 = 0;
const PB_PING: u8 = 1;

/// Why a packet did not decode or encode.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UdpError {
    /// A packet that does not parse.
    Malformed,
    /// A legacy CELT or Speex voice packet.
    UnsupportedCodec,
    /// A packet over [`MAX_UDP_PACKET_SIZE`].
    PacketTooLarge,
    /// Audio that cannot be encoded: a legacy target over 31, an Opus
    /// payload too big for the legacy length or empty in protobuf.
    InvalidAudio,
}

impl fmt::Display for UdpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            UdpError::Malformed => "mumblewire: malformed UDP packet",
            UdpError::UnsupportedCodec => "mumblewire: unsupported voice codec (CELT/Speex)",
            UdpError::PacketTooLarge => "mumblewire: UDP packet too large",
            UdpError::InvalidAudio => "mumblewire: audio cannot be encoded",
        })
    }
}

impl std::error::Error for UdpError {}

/// One voice packet, in either format and direction.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Audio {
    /// The target when a client sends ([`TARGET_NORMAL`], a VoiceTarget id
    /// 1-30, [`TARGET_LOOPBACK`]) and the context when the server sends
    /// ([`CONTEXT_NORMAL`], [`CONTEXT_SHOUT`], ...). The legacy format has
    /// five bits for it.
    pub target_or_context: u32,
    /// The session of the speaker, set on server to client packets only
    /// (the server knows who sent a client's packet).
    pub sender: u32,
    /// The sequence number of the first audio frame in the packet, counted
    /// in 10 ms frames by Mumble clients.
    pub frame_number: u64,
    /// The Opus packet.
    pub opus: Vec<u8>,
    /// Marks the last packet of a talk spurt.
    pub terminator: bool,
    /// The speaker's x, y, z position, if any. (Go keeps a slice and refuses
    /// to encode one that is not three values long; here that cannot
    /// happen.)
    pub positions: Option<[f32; 3]>,
    /// A factor the server asks the client to apply (protobuf, server to
    /// client only). 0 means none, the same as 1.
    pub volume_adjustment: f32,
}

/// A UDP ping: a connectivity ping that the other side echoes (only
/// `timestamp` set), or a server-info query and its reply.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Ping {
    /// Opaque to the server, which echoes it unchanged. Use a non-zero
    /// value: a protobuf ping with nothing set is a lone type byte, which
    /// upstream (and [`decode_packet`]) reject.
    pub timestamp: u64,
    /// Asks the server for the fields below (client to server).
    pub request_extended: bool,
    /// Says the fields below are set (server to client).
    pub extended: bool,
    pub server_version: Version,
    pub user_count: u32,
    pub max_user_count: u32,
    pub max_bandwidth_per_user: u32,
}

/// What a decoded packet holds.
#[derive(Clone, Debug, PartialEq)]
pub enum Payload {
    Audio(Audio),
    Ping(Ping),
}

/// A decoded packet. `format` is the format the packet was actually in (a
/// legacy connection can carry a protobuf ping).
#[derive(Clone, Debug, PartialEq)]
pub struct Packet {
    pub format: Format,
    pub payload: Payload,
}

/// Appends the encoding of `a` to `dst`. It fails with
/// [`UdpError::InvalidAudio`] for audio the format cannot carry and
/// [`UdpError::PacketTooLarge`] when the packet would exceed
/// [`MAX_UDP_PACKET_SIZE`]; `dst` is then left as it was.
pub fn append_audio(dst: &mut Vec<u8>, f: Format, d: Direction, a: &Audio) -> Result<(), UdpError> {
    let start = dst.len();
    let res = match f {
        Format::Legacy => append_legacy_audio(dst, d, a),
        Format::Protobuf => append_protobuf_audio(dst, d, a),
    };
    if res.is_ok() && dst.len() - start > MAX_UDP_PACKET_SIZE {
        dst.truncate(start);
        return Err(UdpError::PacketTooLarge);
    }
    if res.is_err() {
        dst.truncate(start);
    }
    res
}

fn append_legacy_audio(dst: &mut Vec<u8>, d: Direction, a: &Audio) -> Result<(), UdpError> {
    if a.target_or_context >= 32 || a.opus.len() > MAX_LEGACY_OPUS_SIZE {
        return Err(UdpError::InvalidAudio);
    }
    dst.push(LEGACY_OPUS << 5 | a.target_or_context as u8);
    if d == Direction::ToClient {
        append_varint(dst, u64::from(a.sender));
    }
    append_varint(dst, a.frame_number);
    let mut size = a.opus.len() as u64;
    if a.terminator {
        size |= LEGACY_TERMINATOR;
    }
    append_varint(dst, size);
    dst.extend_from_slice(&a.opus);
    for p in a.positions.iter().flatten() {
        dst.extend_from_slice(&p.to_le_bytes());
    }
    Ok(())
}

fn append_protobuf_audio(dst: &mut Vec<u8>, d: Direction, a: &Audio) -> Result<(), UdpError> {
    use pb::udp::audio::Header;
    if a.opus.is_empty() {
        return Err(UdpError::InvalidAudio);
    }
    let mut m = pb::udp::Audio {
        frame_number: a.frame_number,
        opus_data: a.opus.clone(),
        positional_data: a.positions.map(|p| p.to_vec()).unwrap_or_default(),
        is_terminator: a.terminator,
        ..Default::default()
    };
    match d {
        Direction::ToServer => m.header = Some(Header::Target(a.target_or_context)),
        Direction::ToClient => {
            m.header = Some(Header::Context(a.target_or_context));
            m.sender_session = a.sender;
            if a.volume_adjustment != 0.0 && a.volume_adjustment != 1.0 {
                m.volume_adjustment = a.volume_adjustment;
            }
        }
    }
    dst.push(PB_AUDIO);
    m.encode(dst).map_err(|_| UdpError::PacketTooLarge)
}

/// Appends the encoding of `p` to `dst`. In the legacy format a
/// `request_extended` ping to the server and an `extended` ping to the
/// client take the 12- and 24-byte server-info forms, which only travel
/// unencrypted outside a connection ([`decode_unconnected_ping`]); any other
/// ping is a connectivity ping, the kind sent inside a connection.
pub fn append_ping(dst: &mut Vec<u8>, f: Format, d: Direction, p: &Ping) {
    match f {
        Format::Legacy => {
            if p.request_extended && d == Direction::ToServer {
                dst.extend_from_slice(&[0, 0, 0, 0]);
                dst.extend_from_slice(&p.timestamp.to_le_bytes());
            } else if p.extended && d == Direction::ToClient {
                dst.extend_from_slice(&p.server_version.v1().to_be_bytes());
                dst.extend_from_slice(&p.timestamp.to_le_bytes());
                dst.extend_from_slice(&p.user_count.to_be_bytes());
                dst.extend_from_slice(&p.max_user_count.to_be_bytes());
                dst.extend_from_slice(&p.max_bandwidth_per_user.to_be_bytes());
            } else {
                dst.push(LEGACY_PING << 5);
                append_varint(dst, p.timestamp);
            }
        }
        Format::Protobuf => {
            let mut m = pb::udp::Ping {
                timestamp: p.timestamp,
                ..Default::default()
            };
            if p.request_extended {
                m.request_extended_information = true;
            } else if p.extended {
                m.server_version_v2 = p.server_version.0;
                m.user_count = p.user_count;
                m.max_user_count = p.max_user_count;
                m.max_bandwidth_per_user = p.max_bandwidth_per_user;
            }
            dst.push(PB_PING);
            // A Vec grows as needed: encoding cannot fail.
            let _ = m.encode(dst);
        }
    }
}

/// Parses one decrypted UDP packet, or a tunnelled one, sent in direction
/// `d` on a connection using format `f`. It follows upstream's UDPDecoder,
/// except for the server-info pings (see [`decode_unconnected_ping`]): on a
/// legacy connection a leading 0x01 byte is a protobuf ping.
pub fn decode_packet(b: &[u8], f: Format, d: Direction) -> Result<Packet, UdpError> {
    if b.len() <= 1 {
        return Err(UdpError::Malformed);
    }
    if b.len() > MAX_UDP_PACKET_SIZE {
        return Err(UdpError::PacketTooLarge);
    }
    match f {
        Format::Legacy => decode_legacy(b, d),
        Format::Protobuf => match b[0] {
            PB_AUDIO => Ok(Packet {
                format: Format::Protobuf,
                payload: Payload::Audio(decode_protobuf_audio(&b[1..], d)?),
            }),
            PB_PING => Ok(Packet {
                format: Format::Protobuf,
                payload: Payload::Ping(decode_protobuf_ping(&b[1..])?),
            }),
            _ => Err(UdpError::Malformed),
        },
    }
}

fn decode_legacy(b: &[u8], d: Direction) -> Result<Packet, UdpError> {
    if b[0] == PB_PING {
        return Ok(Packet {
            format: Format::Protobuf,
            payload: Payload::Ping(decode_protobuf_ping(&b[1..])?),
        });
    }
    match b[0] >> 5 {
        LEGACY_PING => {
            let rest = &b[1..];
            if rest.len() > MAX_VARINT_LEN {
                return Err(UdpError::Malformed);
            }
            let (ts, _) = read_varint(rest).map_err(|_| UdpError::Malformed)?;
            Ok(Packet {
                format: Format::Legacy,
                payload: Payload::Ping(Ping {
                    timestamp: ts,
                    ..Default::default()
                }),
            })
        }
        LEGACY_OPUS => Ok(Packet {
            format: Format::Legacy,
            payload: Payload::Audio(decode_legacy_audio(b, d)?),
        }),
        LEGACY_CELT_ALPHA | LEGACY_SPEEX | LEGACY_CELT_BETA => Err(UdpError::UnsupportedCodec),
        _ => Err(UdpError::Malformed),
    }
}

/// Parses an unencrypted ping sent outside a connection, as a server
/// browser does: a legacy 12-byte server-info query (`d` ToServer) or
/// 24-byte reply (ToClient), or a protobuf ping (a 1.5 client sends its
/// query in this form, `request_extended_information` set). A server
/// answers a query with [`append_ping`] in the format it came in,
/// `extended` set; murmur does so only when allowping is on.
pub fn decode_unconnected_ping(b: &[u8], d: Direction) -> Result<(Ping, Format), UdpError> {
    if b.len() > 1 && b[0] == PB_PING {
        return Ok((decode_protobuf_ping(&b[1..])?, Format::Protobuf));
    }
    let be32 = |i: usize| u32::from_be_bytes(b[i..i + 4].try_into().unwrap());
    let le64 = |i: usize| u64::from_le_bytes(b[i..i + 8].try_into().unwrap());
    match d {
        Direction::ToServer if b.len() == 12 && b[..4] == [0, 0, 0, 0] => Ok((
            Ping {
                timestamp: le64(4),
                request_extended: true,
                ..Default::default()
            },
            Format::Legacy,
        )),
        Direction::ToClient if b.len() == 24 => Ok((
            Ping {
                server_version: Version::from_v1(be32(0)),
                timestamp: le64(4),
                user_count: be32(12),
                max_user_count: be32(16),
                max_bandwidth_per_user: be32(20),
                extended: true,
                request_extended: false,
            },
            Format::Legacy,
        )),
        _ => Err(UdpError::Malformed),
    }
}

fn decode_legacy_audio(b: &[u8], d: Direction) -> Result<Audio, UdpError> {
    // Header, at least one byte of frame number and one of Opus header.
    if b.len() < 3 {
        return Err(UdpError::Malformed);
    }
    let mut a = Audio {
        target_or_context: u32::from(b[0] & 0x1f),
        ..Default::default()
    };
    let mut rest = &b[1..];
    let mut next = || -> Result<u64, UdpError> {
        let (v, n) = read_varint(rest).map_err(|_| UdpError::Malformed)?;
        rest = &rest[n..];
        Ok(v)
    };
    if d == Direction::ToClient {
        a.sender = next()? as u32;
    }
    a.frame_number = next()?;
    let hdr = next()?;
    let size = (hdr & MAX_LEGACY_OPUS_SIZE as u64) as usize;
    a.terminator = hdr & LEGACY_TERMINATOR != 0;
    if size > rest.len() {
        return Err(UdpError::Malformed);
    }
    a.opus = rest[..size].to_vec();
    let rest = &rest[size..];
    match rest.len() {
        0 => {}
        12 => {
            let f = |i: usize| f32::from_le_bytes(rest[4 * i..4 * i + 4].try_into().unwrap());
            a.positions = Some([f(0), f(1), f(2)]);
        }
        _ => return Err(UdpError::Malformed),
    }
    Ok(a)
}

fn decode_protobuf_audio(b: &[u8], d: Direction) -> Result<Audio, UdpError> {
    use pb::udp::audio::Header;
    let m = pb::udp::Audio::decode(b).map_err(|_| UdpError::Malformed)?;
    if m.opus_data.is_empty() {
        return Err(UdpError::Malformed);
    }
    let positions = match m.positional_data[..] {
        [] => None,
        [x, y, z] => Some([x, y, z]),
        _ => return Err(UdpError::Malformed),
    };
    let mut a = Audio {
        frame_number: m.frame_number,
        opus: m.opus_data,
        terminator: m.is_terminator,
        positions,
        ..Default::default()
    };
    // The fields that only mean something one way are read only that way
    // (a client cannot claim a sender session or a volume adjustment).
    match d {
        Direction::ToServer => {
            if let Some(Header::Target(t)) = m.header {
                a.target_or_context = t;
            }
        }
        Direction::ToClient => {
            if let Some(Header::Context(c)) = m.header {
                a.target_or_context = c;
            }
            a.sender = m.sender_session;
            a.volume_adjustment = m.volume_adjustment;
        }
    }
    Ok(a)
}

fn decode_protobuf_ping(b: &[u8]) -> Result<Ping, UdpError> {
    // An empty body is a timestamp-0 ping, but upstream rejects it.
    if b.is_empty() {
        return Err(UdpError::Malformed);
    }
    let m = pb::udp::Ping::decode(b).map_err(|_| UdpError::Malformed)?;
    let mut p = Ping {
        timestamp: m.timestamp,
        request_extended: m.request_extended_information,
        server_version: Version(m.server_version_v2),
        ..Default::default()
    };
    // Upstream: a zero version means the extended fields are absent.
    if p.server_version.0 != 0 {
        p.extended = true;
        p.user_count = m.user_count;
        p.max_user_count = m.max_user_count;
        p.max_bandwidth_per_user = m.max_bandwidth_per_user;
    }
    Ok(p)
}
