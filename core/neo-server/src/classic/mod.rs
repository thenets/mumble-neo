//! The building blocks of the classic Mumble gateway (Go:
//! `server/internal/mumble/{mumblewire,mumblepb,cryptstate}`): what a stock
//! Mumble 1.3 to 1.5 client and murmur speak, at the byte level.
//!
//! - [`pb`]: the protobuf messages, generated from upstream's own
//!   `proto/mumble/Mumble.proto` (TCP control) and `MumbleUDP.proto` (1.5+
//!   UDP), by neo-proto's prost build (feature `mumble`);
//! - [`wire`]: TCP control framing (`u16 type | u32 length | payload`), the
//!   message types and the [`wire::Message`] enum, Mumble varints, versions
//!   in both encodings, and the voice and ping packets of the legacy and
//!   protobuf UDP formats;
//! - [`crypt`]: OCB2-AES128 and Mumble's `CryptState` (nonces, replay
//!   window, good/late/lost accounting, resync), as UDP voice is encrypted.
//!
//! Everything here is pure: no sockets, no state shared between
//! connections. The gateway (Go: `mumble/bridge`) builds on it, together
//! with [`crate::opusnorm`] (classic Opus to neo's one 20 ms packet per
//! frame) and [`crate::opus`] (packet durations). See
//! docs/rust-port/classic.md.

pub mod crypt;
pub mod pb;
pub mod wire;
