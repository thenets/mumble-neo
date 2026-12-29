//! The classic Mumble gateway (Go: `server/internal/mumble/{mumblewire,
//! mumblepb,cryptstate,bridge}`): it lets a stock Mumble 1.3 to 1.5 client
//! join, as a session the neo server marks as bridged.
//!
//! The pure building blocks, at the byte level:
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
//! The gateway itself (Go: `mumble/bridge`):
//!
//! - [`gateway`]: the TLS + UDP listener, admission limits, the classic
//!   certificate, and shutdown;
//! - [`conn`]: one classic connection, translated both ways to an
//!   in-process neo session ([`pipe`], dialled by [`neo`]), with the client
//!   certificate as its identity ([`identity`]);
//! - [`translate`]: neo state and requests to Mumble messages and back;
//! - [`text`] and [`html`]: Mumble's HTML to neo's Markdown and back;
//! - [`udp`]: the shared UDP socket (address learning, server-browser
//!   pings), and [`voice`]: classic Opus to neo's end-to-end voice frames and
//!   back, with [`crate::opusnorm`] and [`crate::opus`].
//!
//! See docs/rust-port/classic.md.

pub mod conn;
pub mod crypt;
pub mod gateway;
pub mod html;
pub mod identity;
pub mod neo;
pub mod pb;
pub mod pipe;
pub mod text;
pub mod translate;
pub mod udp;
pub mod voice;
pub mod wire;

#[cfg(test)]
mod tests;
