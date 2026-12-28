//! Voice datagram and fallback stream wire primitives for mumble-neo.
use core::fmt;

pub const TYPE_VOICE: u8 = 0;
pub const TYPE_PING: u8 = 1;
pub const TYPE_SHARE_AUDIO: u8 = 2;
pub const FLAG_TERMINATOR: u8 = 1;
pub const FLAG_POSITION: u8 = 2;
pub const TARGET_NORMAL: u8 = 0;
pub const TARGET_FIRST_VOICE: u8 = 1;
pub const TARGET_LAST_VOICE: u8 = 30;
pub const TARGET_LOOPBACK: u8 = 31;
pub const CONTEXT_NORMAL: u8 = 0;
pub const CONTEXT_SHOUT: u8 = 1;
pub const CONTEXT_WHISPER: u8 = 2;
pub const CONTEXT_LISTEN: u8 = 3;
pub const CONTEXT_LOOPBACK: u8 = 31;
pub const MAX_VOICE_DATAGRAM: usize = 1000;
pub const MAX_VOICE_BODY: usize = 4096;
pub const PING_SIZE: usize = 9;
pub const POSITION_SIZE: usize = 28;
pub const MAX_FRAME_SIZE: usize = 256 << 10;
pub const MAX_BLOB_STREAMS: usize = 4;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    ShortDatagram,
    DatagramTooLarge,
    DatagramType,
    ReservedFlags,
    BadTarget,
    BadSender,
    BadStreamLength,
}
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "wire: {:?}", self)
    }
}
impl std::error::Error for Error {}
pub type Result<T> = core::result::Result<T, Error>;

pub type Position = [u8; POSITION_SIZE];
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ClientVoice<'a> {
    pub target: u8,
    pub seq: u16,
    pub terminator: bool,
    pub position: Option<Position>,
    pub body: &'a [u8],
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ServerVoice<'a> {
    pub context: u8,
    pub sender: u32,
    pub seq: u16,
    pub terminator: bool,
    pub position: Option<Position>,
    pub body: &'a [u8],
}

fn flags(b: &[u8]) -> Result<u8> {
    if b.is_empty() {
        return Err(Error::ShortDatagram);
    }
    if b.len() > MAX_VOICE_BODY {
        return Err(Error::DatagramTooLarge);
    }
    if b[0] >> 4 != TYPE_VOICE {
        return Err(Error::DatagramType);
    }
    let f = b[0] & 15;
    if f & !3 != 0 {
        return Err(Error::ReservedFlags);
    }
    Ok(f)
}
fn pos_and_body(rest: &[u8], has: bool) -> Result<(Option<Position>, &[u8])> {
    if has {
        if rest.len() < POSITION_SIZE {
            return Err(Error::ShortDatagram);
        }
        let mut p = [0; POSITION_SIZE];
        p.copy_from_slice(&rest[..POSITION_SIZE]);
        Ok((Some(p), &rest[POSITION_SIZE..]))
    } else {
        Ok((None, rest))
    }
}
pub fn datagram_type(b: &[u8]) -> Result<u8> {
    b.first().map(|v| v >> 4).ok_or(Error::ShortDatagram)
}
pub fn parse_client_voice(b: &[u8]) -> Result<ClientVoice<'_>> {
    let f = flags(b)?;
    if b.len() < 4 {
        return Err(Error::ShortDatagram);
    }
    if b[1] > TARGET_LOOPBACK {
        return Err(Error::BadTarget);
    }
    let (position, body) = pos_and_body(&b[4..], f & FLAG_POSITION != 0)?;
    Ok(ClientVoice {
        target: b[1],
        seq: u16::from_be_bytes([b[2], b[3]]),
        terminator: f & FLAG_TERMINATOR != 0,
        position,
        body,
    })
}
pub fn parse_server_voice(b: &[u8]) -> Result<ServerVoice<'_>> {
    let f = flags(b)?;
    if b.len() < 2 {
        return Err(Error::ShortDatagram);
    }
    let (sender, n) = read_varint(&b[2..])?;
    if sender > u32::MAX as u64 {
        return Err(Error::BadSender);
    }
    let mut rest = &b[2 + n..];
    if rest.len() < 2 {
        return Err(Error::ShortDatagram);
    }
    let seq = u16::from_be_bytes([rest[0], rest[1]]);
    rest = &rest[2..];
    let (position, body) = pos_and_body(rest, f & FLAG_POSITION != 0)?;
    Ok(ServerVoice {
        context: b[1],
        sender: sender as u32,
        seq,
        terminator: f & FLAG_TERMINATOR != 0,
        position,
        body,
    })
}
fn read_varint(b: &[u8]) -> Result<(u64, usize)> {
    let mut out = 0u64;
    for i in 0..10 {
        let Some(&v) = b.get(i) else {
            return Err(Error::ShortDatagram);
        };
        if i == 9 && v > 1 {
            return Err(Error::BadSender);
        }
        out |= ((v & 0x7f) as u64) << (7 * i);
        if v < 128 {
            return Ok((out, i + 1));
        }
    }
    Err(Error::BadSender)
}
fn put_varint(mut n: u64, out: &mut Vec<u8>) {
    while n >= 128 {
        out.push((n as u8) | 128);
        n >>= 7;
    }
    out.push(n as u8);
}
fn header(terminator: bool, position: bool) -> u8 {
    (TYPE_VOICE << 4)
        | if terminator { FLAG_TERMINATOR } else { 0 }
        | if position { FLAG_POSITION } else { 0 }
}
pub fn encode_client_voice(v: &ClientVoice<'_>) -> Vec<u8> {
    let mut o = vec![header(v.terminator, v.position.is_some()), v.target];
    o.extend(v.seq.to_be_bytes());
    if let Some(p) = v.position {
        o.extend(p);
    }
    o.extend(v.body);
    o
}
/// Share audio, c->s: `[0x20|flags][seq u16][body]` (docs/protocol.md section 9).
pub fn encode_client_share_audio(terminator: bool, seq: u16, body: &[u8]) -> Vec<u8> {
    let mut o = vec![(TYPE_SHARE_AUDIO << 4) | if terminator { FLAG_TERMINATOR } else { 0 }];
    o.extend(seq.to_be_bytes());
    o.extend(body);
    o
}
/// Share audio, s->c: `[0x20|flags][uvarint sender][seq u16][body]`. The
/// result has `context` 0 and no position.
pub fn parse_server_share_audio(b: &[u8]) -> Result<ServerVoice<'_>> {
    if b.is_empty() {
        return Err(Error::ShortDatagram);
    }
    if b.len() > MAX_VOICE_BODY {
        return Err(Error::DatagramTooLarge);
    }
    if b[0] >> 4 != TYPE_SHARE_AUDIO {
        return Err(Error::DatagramType);
    }
    if b[0] & 15 & !FLAG_TERMINATOR != 0 {
        return Err(Error::ReservedFlags);
    }
    let (sender, n) = read_varint(&b[1..])?;
    if sender > u32::MAX as u64 {
        return Err(Error::BadSender);
    }
    let rest = &b[1 + n..];
    if rest.len() < 2 {
        return Err(Error::ShortDatagram);
    }
    Ok(ServerVoice {
        context: 0,
        sender: sender as u32,
        seq: u16::from_be_bytes([rest[0], rest[1]]),
        terminator: b[0] & FLAG_TERMINATOR != 0,
        position: None,
        body: &rest[2..],
    })
}
pub fn encode_server_voice(v: &ServerVoice<'_>) -> Vec<u8> {
    let mut o = vec![header(v.terminator, v.position.is_some()), v.context];
    put_varint(v.sender as u64, &mut o);
    o.extend(v.seq.to_be_bytes());
    if let Some(p) = v.position {
        o.extend(p);
    }
    o.extend(v.body);
    o
}
pub fn append_relay(
    input: &ClientVoice<'_>,
    context: u8,
    sender: u32,
    keep_position: bool,
) -> Vec<u8> {
    encode_server_voice(&ServerVoice {
        context,
        sender,
        seq: input.seq,
        terminator: input.terminator,
        position: if keep_position { input.position } else { None },
        body: input.body,
    })
}
pub fn parse_ping(b: &[u8]) -> Result<u64> {
    if b.len() < PING_SIZE {
        return Err(Error::ShortDatagram);
    }
    if b.len() > PING_SIZE {
        return Err(Error::DatagramTooLarge);
    }
    if b[0] != TYPE_PING << 4 {
        return Err(if b[0] >> 4 == TYPE_PING {
            Error::ReservedFlags
        } else {
            Error::DatagramType
        });
    }
    Ok(u64::from_be_bytes(b[1..9].try_into().unwrap()))
}
pub fn encode_ping(t: u64) -> Vec<u8> {
    let mut b = vec![TYPE_PING << 4];
    b.extend(t.to_be_bytes());
    b
}
pub fn append_voice_stream_body(dst: &mut Vec<u8>, body: &[u8]) {
    put_varint(body.len() as u64, dst);
    dst.extend(body);
}
/// Reads one length-delimited fallback body and returns its borrowed bytes and consumed length.
pub fn read_voice_stream_body(input: &[u8]) -> Result<(&[u8], usize)> {
    let (n, k) = read_varint(input).map_err(|_| Error::BadStreamLength)?;
    if n == 0 {
        return Err(Error::ShortDatagram);
    }
    if n > MAX_VOICE_BODY as u64 {
        return Err(Error::DatagramTooLarge);
    }
    let end = k + n as usize;
    if input.len() < end {
        return Err(Error::ShortDatagram);
    }
    Ok((&input[k..end], end))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum StreamKind {
    Control = 0x00,
    BlobGet = 0x01,
    BlobPut = 0x02,
    VoiceUp = 0x03,
    VideoUp = 0x04,
    CameraUp = 0x05,
    VoiceDown = 0x13,
    VideoDown = 0x14,
    CameraDown = 0x15,
}
impl StreamKind {
    pub fn from_byte(v: u8) -> Option<Self> {
        Some(match v {
            0 => Self::Control,
            1 => Self::BlobGet,
            2 => Self::BlobPut,
            3 => Self::VoiceUp,
            4 => Self::VideoUp,
            5 => Self::CameraUp,
            0x13 => Self::VoiceDown,
            0x14 => Self::VideoDown,
            0x15 => Self::CameraDown,
            _ => return None,
        })
    }
    pub fn name(self) -> &'static str {
        match self {
            Self::Control => "control",
            Self::BlobGet => "blob-get",
            Self::BlobPut => "blob-put",
            Self::VoiceUp => "voice-up",
            Self::VideoUp => "video-up",
            Self::CameraUp => "camera-up",
            Self::VoiceDown => "voice-down",
            Self::VideoDown => "video-down",
            Self::CameraDown => "camera-down",
        }
    }
    pub fn client_bidi(self) -> bool {
        matches!(self, Self::Control | Self::BlobGet | Self::BlobPut)
    }
    pub fn client_uni(self) -> bool {
        matches!(self, Self::VoiceUp | Self::VideoUp | Self::CameraUp)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum RejectReason {
    None = 0,
    WrongVersion = 1,
    InvalidUsername = 2,
    WrongServerPassword = 3,
    UsernameInUse = 4,
    ServerFull = 5,
    Banned = 6,
    BadSignature = 7,
    AuthTimeout = 8,
    RateLimited = 9,
    RegisteredOnly = 10,
    InvalidLinkCode = 11,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum RemoveReason {
    Left = 0,
    Kicked = 1,
    Banned = 2,
    Timeout = 3,
    Replaced = 4,
    Shutdown = 5,
    SlowConsumer = 6,
    ProtocolError = 7,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CloseCode(pub u32);
pub const CLOSE_NORMAL: CloseCode = CloseCode(0);
pub const CLOSE_PROTOCOL_ERROR: CloseCode = CloseCode(1);
pub const CLOSE_INTERNAL: CloseCode = CloseCode(2);
pub const CLOSE_FRAME_TOO_LARGE: CloseCode = CloseCode(3);
pub const CLOSE_UNIMPLEMENTED: CloseCode = CloseCode(4);
pub const CLOSE_REJECT_BASE: u32 = 100;
pub const CLOSE_REMOVE_BASE: u32 = 200;
impl CloseCode {
    pub fn reject(r: RejectReason) -> Self {
        Self(CLOSE_REJECT_BASE + r as u32)
    }
    pub fn remove(r: RemoveReason) -> Self {
        Self(CLOSE_REMOVE_BASE + r as u32)
    }
    pub fn reject_reason(self) -> Option<RejectReason> {
        if self.0 <= 100 || self.0 >= 200 {
            return None;
        }
        Some(match self.0 - 100 {
            1 => RejectReason::WrongVersion,
            2 => RejectReason::InvalidUsername,
            3 => RejectReason::WrongServerPassword,
            4 => RejectReason::UsernameInUse,
            5 => RejectReason::ServerFull,
            6 => RejectReason::Banned,
            7 => RejectReason::BadSignature,
            8 => RejectReason::AuthTimeout,
            9 => RejectReason::RateLimited,
            10 => RejectReason::RegisteredOnly,
            11 => RejectReason::InvalidLinkCode,
            _ => return None,
        })
    }
    pub fn remove_reason(self) -> Option<RemoveReason> {
        if self.0 < 200 || self.0 >= 300 {
            return None;
        }
        Some(match self.0 - 200 {
            0 => RemoveReason::Left,
            1 => RemoveReason::Kicked,
            2 => RemoveReason::Banned,
            3 => RemoveReason::Timeout,
            4 => RemoveReason::Replaced,
            5 => RemoveReason::Shutdown,
            6 => RemoveReason::SlowConsumer,
            7 => RemoveReason::ProtocolError,
            _ => return None,
        })
    }
    pub fn name(self) -> String {
        match self.0 {
            0 => "normal".into(),
            1 => "protocol-error".into(),
            2 => "internal".into(),
            3 => "frame-too-large".into(),
            4 => "unimplemented".into(),
            _ => {
                if let Some(r) = self.reject_reason() {
                    format!("reject:{r:?}").to_lowercase()
                } else if let Some(r) = self.remove_reason() {
                    format!("remove:{r:?}").to_lowercase()
                } else {
                    format!("close({})", self.0)
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn client_roundtrip_and_relay() {
        let v = ClientVoice {
            target: 5,
            seq: 0x1234,
            terminator: true,
            position: Some([9; 28]),
            body: &[1, 2],
        };
        let b = encode_client_voice(&v);
        assert_eq!(parse_client_voice(&b).unwrap(), v);
        let parsed = parse_client_voice(&b).unwrap();
        let relayed = append_relay(&parsed, CONTEXT_LISTEN, 300, true);
        let s = parse_server_voice(&relayed).unwrap();
        assert_eq!((s.sender, s.seq, s.position), (300, 0x1234, Some([9; 28])));
    }
    #[test]
    fn server_ping_fallback() {
        let v = ServerVoice {
            context: CONTEXT_WHISPER,
            sender: 300,
            seq: 2,
            terminator: false,
            position: None,
            body: &[1, 2, 3],
        };
        let b = encode_server_voice(&v);
        assert_eq!(&b[..6], &[0, 2, 0xac, 2, 0, 2]);
        assert_eq!(parse_server_voice(&b).unwrap(), v);
        assert_eq!(
            parse_ping(&encode_ping(0x0102030405060708)).unwrap(),
            0x0102030405060708
        );
        let mut stream = Vec::new();
        append_voice_stream_body(&mut stream, &b);
        assert_eq!(
            read_voice_stream_body(&stream).unwrap(),
            (b.as_slice(), stream.len())
        );
    }
    #[test]
    fn share_audio_wire() {
        let up = encode_client_share_audio(true, 0x0102, &[7, 8]);
        assert_eq!(up, [0x21, 1, 2, 7, 8]);
        // The server rewrites it to [type|flags][sender][seq][body].
        let down = [0x21, 0xac, 0x02, 1, 2, 7, 8];
        let v = parse_server_share_audio(&down).unwrap();
        assert_eq!(
            (v.sender, v.seq, v.terminator, v.context, v.body),
            (300, 0x0102, true, 0, &[7u8, 8][..])
        );
        assert_eq!(parse_server_share_audio(&[0x02]), Err(Error::DatagramType));
        assert_eq!(
            parse_server_share_audio(&[0x22, 1, 0, 0]),
            Err(Error::ReservedFlags)
        );
        assert_eq!(
            parse_server_share_audio(&[0x20, 1, 0]),
            Err(Error::ShortDatagram)
        );
        assert_eq!(parse_server_share_audio(&[]), Err(Error::ShortDatagram));
    }
    #[test]
    fn limits_and_codes() {
        assert_eq!(parse_client_voice(&[0, 32, 0, 0]), Err(Error::BadTarget));
        assert_eq!(
            parse_ping(&[0x11, 0, 0, 0, 0, 0, 0, 0, 0]),
            Err(Error::ReservedFlags)
        );
        assert_eq!(CloseCode::reject(RejectReason::Banned).0, 106);
        assert_eq!(CloseCode::remove(RemoveReason::Replaced).0, 204);
        assert_eq!(CloseCode(1).reject_reason(), None);
        assert!(StreamKind::VoiceUp.client_uni());
    }
}
