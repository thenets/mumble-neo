//! End-to-end audio encryption for the Mumble Neo wire protocol.
//!
//! The primitives and connection state implement docs/protocol.md §11 and
//! docs/e2ee.md. The caller delivers control events in order and sends
//! queued control requests before the audio that follows them.

mod client;
mod crypto;
mod roster;

pub use client::*;
pub use crypto::*;
pub use roster::{ChannelState, Target, UserState};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    BadAgreementKey,
    BadIdentityKey,
    BadSignature,
    SigningFailed,
    Authentication,
    ShortBody,
    BadWrapped,
    CounterSpent,
    KeyIdSpent,
    Randomness,
    RequestId,
    NotSynced,
    Wait,
    Stream,
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::BadAgreementKey => "invalid uncompressed P-256 agreement key",
            Self::BadIdentityKey => "invalid P-256 identity key",
            Self::BadSignature => "invalid P-256 P1363 signature",
            Self::SigningFailed => "identity signer failed",
            Self::Authentication => "authentication failed",
            Self::ShortBody => "encrypted frame body too short",
            Self::BadWrapped => "wrapped sender key has the wrong size",
            Self::CounterSpent => "frame counter exhausted",
            Self::KeyIdSpent => "sender key IDs exhausted",
            Self::Randomness => "system randomness unavailable",
            Self::RequestId => "invalid or in-flight control request ID",
            Self::NotSynced => "connection is not synced",
            Self::Wait => "stream key unavailable",
            Self::Stream => "invalid audio stream",
        })
    }
}

impl std::error::Error for Error {}
