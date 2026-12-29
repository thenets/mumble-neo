//! The TCP message types and the [`Message`] enum of every control message.

use std::fmt;

use prost::Message as _;

use crate::classic::pb;

/// The u16 type of a TCP control frame (upstream
/// `Mumble::Protocol::TCPMessageType`). Upstream only ever appends to the
/// list.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct MessageType(pub u16);

macro_rules! messages {
    ($( $num:literal $konst:ident $variant:ident $name:literal; )*) => {
        impl MessageType {
            $( pub const $konst: MessageType = MessageType($num); )*
        }

        const NAMES: &[&str] = &[$( $name ),*];

        /// One decoded control message (Go: the `proto.Message` of each
        /// type). `UdpTunnel` holds the raw voice or ping packet, which is
        /// never protobuf-encoded on the wire.
        #[derive(Clone, Debug, PartialEq)]
        pub enum Message {
            $( $variant(pb::$variant), )*
        }

        $(
            impl From<pb::$variant> for Message {
                fn from(m: pb::$variant) -> Message {
                    Message::$variant(m)
                }
            }
        )*

        impl Message {
            /// The frame type that carries this message (Go: `TypeOf`).
            pub fn message_type(&self) -> MessageType {
                match self {
                    $( Message::$variant(_) => MessageType::$konst, )*
                }
            }

            /// A new, empty message of type `t`, or `None` for an unknown
            /// type (Go: `NewMessage`).
            pub fn new_default(t: MessageType) -> Option<Message> {
                match t {
                    $( MessageType::$konst => Some(Message::$variant(Default::default())), )*
                    _ => None,
                }
            }

            /// The frame payload: the protobuf encoding, or the raw packet
            /// of a `UdpTunnel`.
            #[allow(unreachable_patterns)]
            pub fn encode_payload(&self) -> Vec<u8> {
                match self {
                    Message::UdpTunnel(m) => m.packet.clone(),
                    $( Message::$variant(m) => m.encode_to_vec(), )*
                }
            }

            #[allow(unreachable_patterns)]
            fn decode_payload(t: MessageType, b: &[u8]) -> Result<Option<Message>, prost::DecodeError> {
                Ok(Some(match t {
                    MessageType::UDP_TUNNEL => Message::UdpTunnel(pb::UdpTunnel { packet: b.to_vec() }),
                    $( MessageType::$konst => Message::$variant(pb::$variant::decode(b)?), )*
                    _ => return Ok(None),
                }))
            }
        }
    };
}

// The numbering of upstream src/MumbleProtocol.h.
messages! {
    0 VERSION Version "Version";
    1 UDP_TUNNEL UdpTunnel "UDPTunnel";
    2 AUTHENTICATE Authenticate "Authenticate";
    3 PING Ping "Ping";
    4 REJECT Reject "Reject";
    5 SERVER_SYNC ServerSync "ServerSync";
    6 CHANNEL_REMOVE ChannelRemove "ChannelRemove";
    7 CHANNEL_STATE ChannelState "ChannelState";
    8 USER_REMOVE UserRemove "UserRemove";
    9 USER_STATE UserState "UserState";
    10 BAN_LIST BanList "BanList";
    11 TEXT_MESSAGE TextMessage "TextMessage";
    12 PERMISSION_DENIED PermissionDenied "PermissionDenied";
    13 ACL Acl "ACL";
    14 QUERY_USERS QueryUsers "QueryUsers";
    15 CRYPT_SETUP CryptSetup "CryptSetup";
    16 CONTEXT_ACTION_MODIFY ContextActionModify "ContextActionModify";
    17 CONTEXT_ACTION ContextAction "ContextAction";
    18 USER_LIST UserList "UserList";
    19 VOICE_TARGET VoiceTarget "VoiceTarget";
    20 PERMISSION_QUERY PermissionQuery "PermissionQuery";
    21 CODEC_VERSION CodecVersion "CodecVersion";
    22 USER_STATS UserStats "UserStats";
    23 REQUEST_BLOB RequestBlob "RequestBlob";
    24 SERVER_CONFIG ServerConfig "ServerConfig";
    25 SUGGEST_CONFIG SuggestConfig "SuggestConfig";
    26 PLUGIN_DATA_TRANSMISSION PluginDataTransmission "PluginDataTransmission";
}

impl MessageType {
    /// Whether this is a message type this module knows.
    pub fn known(self) -> bool {
        usize::from(self.0) < NAMES.len()
    }

    /// The upstream name ("UDPTunnel", "ACL", ...), `None` when unknown.
    pub fn name(self) -> Option<&'static str> {
        NAMES.get(usize::from(self.0)).copied()
    }
}

impl fmt::Display for MessageType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.name() {
            Some(n) => f.write_str(n),
            None => write!(f, "MessageType({})", self.0),
        }
    }
}

/// Why a payload did not decode as its type's message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DecodeError {
    /// Not valid protobuf for the message.
    Proto(String),
    /// A proto2 `required` field (or one of a nested message) is absent.
    MissingRequired(&'static str),
}

impl fmt::Display for DecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DecodeError::Proto(e) => f.write_str(e),
            DecodeError::MissingRequired(field) => write!(f, "required field {field} not set"),
        }
    }
}

pub(super) fn decode(t: MessageType, b: &[u8]) -> Result<Option<Message>, DecodeError> {
    let m = Message::decode_payload(t, b).map_err(|e| DecodeError::Proto(e.to_string()))?;
    if m.is_some() {
        if let Some(req) = required_of(t) {
            check_required(b, req)?;
        }
    }
    Ok(m)
}

// The proto2 `required` fields of Mumble.proto, nested ones included: prost
// does not enforce them, upstream's ParseFromArray (IsInitialized) does.

struct Required {
    fields: &'static [(u32, &'static str)],
    nested: &'static [(u32, &'static Required)],
}

const NONE: Required = Required {
    fields: &[],
    nested: &[],
};
const CHANNEL_REMOVE: Required = Required {
    fields: &[(1, "ChannelRemove.channel_id")],
    ..NONE
};
const USER_REMOVE: Required = Required {
    fields: &[(1, "UserRemove.session")],
    ..NONE
};
const BAN_ENTRY: Required = Required {
    fields: &[
        (1, "BanList.BanEntry.address"),
        (2, "BanList.BanEntry.mask"),
    ],
    ..NONE
};
const BAN_LIST: Required = Required {
    nested: &[(1, &BAN_ENTRY)],
    ..NONE
};
const TEXT_MESSAGE: Required = Required {
    fields: &[(5, "TextMessage.message")],
    ..NONE
};
const CHAN_GROUP: Required = Required {
    fields: &[(1, "ACL.ChanGroup.name")],
    ..NONE
};
const ACL: Required = Required {
    fields: &[(1, "ACL.channel_id")],
    nested: &[(3, &CHAN_GROUP)],
};
const CONTEXT_ACTION_MODIFY: Required = Required {
    fields: &[(1, "ContextActionModify.action")],
    ..NONE
};
const CONTEXT_ACTION: Required = Required {
    fields: &[(3, "ContextAction.action")],
    ..NONE
};
const USER_LIST_USER: Required = Required {
    fields: &[(1, "UserList.User.user_id")],
    ..NONE
};
const USER_LIST: Required = Required {
    nested: &[(1, &USER_LIST_USER)],
    ..NONE
};
const CODEC_VERSION: Required = Required {
    fields: &[
        (1, "CodecVersion.alpha"),
        (2, "CodecVersion.beta"),
        (3, "CodecVersion.prefer_alpha"),
    ],
    ..NONE
};

fn required_of(t: MessageType) -> Option<&'static Required> {
    Some(match t {
        MessageType::CHANNEL_REMOVE => &CHANNEL_REMOVE,
        MessageType::USER_REMOVE => &USER_REMOVE,
        MessageType::BAN_LIST => &BAN_LIST,
        MessageType::TEXT_MESSAGE => &TEXT_MESSAGE,
        MessageType::ACL => &ACL,
        MessageType::CONTEXT_ACTION_MODIFY => &CONTEXT_ACTION_MODIFY,
        MessageType::CONTEXT_ACTION => &CONTEXT_ACTION,
        MessageType::USER_LIST => &USER_LIST,
        MessageType::CODEC_VERSION => &CODEC_VERSION,
        _ => return None,
    })
}

/// Walks the protobuf fields of `b` (already decoded by prost, so valid)
/// and checks the required ones are there, recursing into the nested
/// messages that have required fields of their own.
fn check_required(mut b: &[u8], req: &Required) -> Result<(), DecodeError> {
    let malformed = || DecodeError::Proto("malformed protobuf".into());
    let mut seen = 0u64;
    while !b.is_empty() {
        let (key, n) = pb_varint(b).ok_or_else(malformed)?;
        b = &b[n..];
        let field = (key >> 3) as u32;
        let len = match key & 7 {
            0 => pb_varint(b).ok_or_else(malformed)?.1,
            1 => 8,
            5 => 4,
            2 => {
                let (l, n) = pb_varint(b).ok_or_else(malformed)?;
                b = &b[n..];
                let l = usize::try_from(l).map_err(|_| malformed())?;
                if let Some((_, nested)) = req.nested.iter().find(|(f, _)| *f == field) {
                    check_required(b.get(..l).ok_or_else(malformed)?, nested)?;
                }
                l
            }
            3 => skip_group(b, field).ok_or_else(malformed)?,
            _ => return Err(malformed()),
        };
        b = b.get(len..).ok_or_else(malformed)?;
        if field < 64 {
            seen |= 1 << field;
        }
    }
    for (f, name) in req.fields {
        if seen & (1 << f) == 0 {
            return Err(DecodeError::MissingRequired(name));
        }
    }
    Ok(())
}

/// The length of a group's body up to and including its end tag.
fn skip_group(b: &[u8], field: u32) -> Option<usize> {
    let mut i = 0;
    loop {
        let (key, n) = pb_varint(b.get(i..)?)?;
        i += n;
        let f = (key >> 3) as u32;
        match key & 7 {
            0 => i += pb_varint(b.get(i..)?)?.1,
            1 => i += 8,
            5 => i += 4,
            2 => {
                let (l, n) = pb_varint(b.get(i..)?)?;
                i += n + usize::try_from(l).ok()?;
            }
            3 => i += skip_group(b.get(i..)?, f)?,
            4 if f == field => return Some(i),
            _ => return None,
        }
    }
}

/// A protobuf (base 128) varint.
fn pb_varint(b: &[u8]) -> Option<(u64, usize)> {
    let mut v = 0u64;
    for (i, &x) in b.iter().enumerate().take(10) {
        v |= u64::from(x & 0x7f) << (7 * i);
        if x & 0x80 == 0 {
            return Some((v, i + 1));
        }
    }
    None
}
