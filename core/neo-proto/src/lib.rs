//! The same protobuf sources supply the wire messages and native ABI.
#[allow(clippy::large_enum_variant)]
pub mod neo {
    pub mod v1 {
        include!(concat!(env!("OUT_DIR"), "/neo.v1.rs"));
    }
}
pub mod libneo {
    pub mod v1 {
        include!(concat!(env!("OUT_DIR"), "/libneo.v1.rs"));
    }
}
/// The classic Mumble protocol's messages, generated from upstream's
/// proto/mumble/Mumble.proto (package `MumbleProto`, the TCP control
/// messages) and MumbleUDP.proto (package `MumbleUDP`, the 1.5+ UDP voice
/// and ping packets). Feature `mumble`.
#[cfg(feature = "mumble")]
pub mod mumble {
    /// `MumbleProto`: the TCP control messages (proto2).
    #[allow(clippy::large_enum_variant, clippy::doc_lazy_continuation)]
    pub mod proto {
        include!(concat!(env!("OUT_DIR"), "/mumble_proto.rs"));
    }
    /// `MumbleUDP`: the protobuf UDP packets of Mumble 1.5+ (proto3).
    #[allow(clippy::doc_lazy_continuation)]
    pub mod udp {
        include!(concat!(env!("OUT_DIR"), "/mumble_udp.rs"));
    }
}
