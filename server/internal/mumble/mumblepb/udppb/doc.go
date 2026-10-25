// Package udppb is the Go code generated from Mumble's protobuf UDP
// protocol (Mumble 1.5+), proto/mumble/MumbleUDP.proto (protobuf package
// MumbleUDP), vendored unchanged from upstream Mumble under its BSD 3-clause
// licence (proto/mumble/LICENSE). Regenerate with `make proto`.
//
// It is a separate Go package from mumblepb because both protocols define a
// Ping message. On the wire these messages follow a one-byte type prefix;
// package mumblewire encodes and decodes the whole packet.
package udppb
