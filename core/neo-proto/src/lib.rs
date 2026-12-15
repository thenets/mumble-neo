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
