fn main() -> std::io::Result<()> {
    let mut files = vec![
        "../../proto/neo/v1/neo.proto",
        "../../proto/libneo/v1/libneo.proto",
    ];
    // The classic Mumble messages (Mumble.proto, MumbleUDP.proto, upstream's
    // own files), for the server's classic gateway only: the clients do not
    // build them.
    if std::env::var_os("CARGO_FEATURE_MUMBLE").is_some() {
        files.push("../../proto/mumble/Mumble.proto");
        files.push("../../proto/mumble/MumbleUDP.proto");
    }
    for file in &files {
        println!("cargo:rerun-if-changed={file}");
    }
    let mut config = prost_build::Config::new();
    config
        .protoc_executable(protoc_bin_vendored::protoc_bin_path().expect("protoc for build host"));
    config.compile_protos(&files, &["../../proto"])
}
