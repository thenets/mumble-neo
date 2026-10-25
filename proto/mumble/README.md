# Vendored Mumble protocol definitions

`Mumble.proto` (TCP control messages) and `MumbleUDP.proto` (the protobuf UDP
voice and ping packets of Mumble 1.5+) are copied unchanged from
https://github.com/mumble-voip/mumble (`master`, `src/Mumble.proto` and
`src/MumbleUDP.proto`, fetched 2026-10-25). They are under Mumble's BSD
3-clause licence, reproduced in `LICENSE` next to them.

They are used only by the classic Mumble compatibility layer
(`server/internal/mumble`). `make proto` generates Go code from them into
`server/internal/mumble/mumblepb` (package `MumbleProto`) and
`server/internal/mumble/mumblepb/udppb` (package `MumbleUDP`); the Go
package paths are given on the protoc command line so the files stay
byte-for-byte upstream. Both define a `Ping` message, hence two Go packages.

To update: copy the two files again from upstream, run `make proto`, and
commit the files and the regenerated code together.
