//! The byte-level contract of the classic Mumble protocol (Go:
//! `mumblewire`), as Mumble 1.3 to 1.5 clients and murmur speak it:
//!
//! - TCP control framing: `u16 type | u32 length | payload`, big endian,
//!   the payload being a [`pb`](crate::classic::pb) message or, for
//!   `UDPTunnel`, a raw voice packet ([`Frame`], [`Reader`], [`Writer`],
//!   [`decode_message`], [`encode_message`], [`MessageType`], [`Message`]);
//! - version numbers in both encodings, and the version that switches the
//!   UDP packet format ([`Version`], [`version_of`], [`version_message`]);
//! - the voice and ping packets of the two UDP formats, used both inside
//!   the OCB2 encryption on UDP ([`crate::classic::crypt`]) and in the clear
//!   inside `UDPTunnel`: the legacy format of clients before 1.5 (header
//!   byte, Mumble varints) and the protobuf format of 1.5+
//!   ([`append_audio`], [`append_ping`], [`decode_packet`],
//!   [`decode_unconnected_ping`], [`append_varint`], [`read_varint`]).
//!
//! Everything is pure except [`Reader`] and [`Writer`], which wrap a tokio
//! stream; [`parse_frame`] is the same framing over a byte buffer. The
//! reference is upstream Mumble: src/Message.h and src/Connection.cpp for
//! the framing, src/MumbleProtocol.cpp for the UDP packets,
//! src/PacketDataStream.h for the varints and src/Version.h for versions.

mod frame;
mod types;
mod udp;
mod varint;
mod version;

pub use frame::*;
pub use types::*;
pub use udp::*;
pub use varint::*;
pub use version::*;

#[cfg(test)]
mod tests;
