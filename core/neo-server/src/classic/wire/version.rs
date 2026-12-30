//! Mumble carries versions in two encodings (upstream src/Version.h):
//!
//! ```text
//! v1 (legacy, u32): major<<16 | minor<<8 | patch      (Version.version_v1)
//! v2 (u64):         major<<48 | minor<<32 | patch<<16 (Version.version_v2, 1.5+)
//! ```
//!
//! v2 exists because patch levels passed 255. This module uses v2 values
//! everywhere and converts at the edges. 0 means unknown.

use std::fmt;

use crate::classic::pb;

/// A v2 version number. 0 is unknown.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Version(pub u64);

/// The first version that speaks the protobuf UDP format (upstream
/// `PROTOBUF_INTRODUCTION_VERSION`). Peers below it use the legacy format.
pub const PROTOBUF_UDP_VERSION: Version = Version::new(1, 5, 0);

impl Version {
    /// Builds a v2 version.
    pub const fn new(major: u16, minor: u16, patch: u16) -> Version {
        Version((major as u64) << 48 | (minor as u64) << 32 | (patch as u64) << 16)
    }

    pub const fn major(self) -> u16 {
        (self.0 >> 48) as u16
    }

    pub const fn minor(self) -> u16 {
        (self.0 >> 32) as u16
    }

    pub const fn patch(self) -> u16 {
        (self.0 >> 16) as u16
    }

    /// Converts a legacy u32 version.
    pub const fn from_v1(v1: u32) -> Version {
        Version::new(
            (v1 >> 16) as u16,
            (v1 >> 8 & 0xff) as u16,
            (v1 & 0xff) as u16,
        )
    }

    /// The legacy u32 encoding; minor and patch saturate at 255, as
    /// upstream's `toLegacyVersion` does.
    pub fn v1(self) -> u32 {
        u32::from(self.major()) << 16
            | u32::from(self.minor().min(255)) << 8
            | u32::from(self.patch().min(255))
    }
}

impl fmt::Display for Version {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.major(), self.minor(), self.patch())
    }
}

/// Reads a Version message the way murmur does (`MumbleProto::getVersion`):
/// version_v2 if present, else version_v1 converted, else 0.
pub fn version_of(m: Option<&pb::Version>) -> Version {
    match m {
        Some(pb::Version {
            version_v2: Some(v2),
            ..
        }) => Version(*v2),
        Some(pb::Version {
            version_v1: Some(v1),
            ..
        }) => Version::from_v1(*v1),
        _ => Version(0),
    }
}

/// Builds a Version message announcing `v`. A version from 1.5 on carries
/// both encodings, as 1.5 peers send; an older one carries only
/// version_v1, exactly what a 1.3 or 1.4 peer sends (and what makes a 1.5
/// server use the legacy UDP format with it). Empty strings are left unset.
pub fn version_message(v: Version, release: &str, os: &str, os_version: &str) -> pb::Version {
    let opt = |s: &str| (!s.is_empty()).then(|| s.to_string());
    pb::Version {
        version_v1: Some(v.v1()),
        version_v2: (v >= PROTOBUF_UDP_VERSION).then_some(v.0),
        release: opt(release),
        os: opt(os),
        os_version: opt(os_version),
    }
}
