fn main() -> std::io::Result<()> {
    let files = [
        "../../proto/neo/v1/neo.proto",
        "../../proto/libneo/v1/libneo.proto",
    ];
    for file in files {
        println!("cargo:rerun-if-changed={file}");
    }
    let mut config = prost_build::Config::new();
    config
        .protoc_executable(protoc_bin_vendored::protoc_bin_path().expect("protoc for build host"));
    config.compile_protos(&files, &["../../proto"])
}
