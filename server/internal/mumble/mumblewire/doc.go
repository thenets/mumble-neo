// Package mumblewire is the byte-level contract of the classic Mumble
// protocol (Mumble 1.3 to 1.5 clients and murmur), as mumble-neo's classic
// compatibility layer speaks it:
//
//   - TCP control framing: u16 type | u32 length | payload, big endian, the
//     payload being a MumbleProto message (package mumblepb) or, for
//     UDPTunnel, a raw voice packet (frame.go, types.go);
//   - version numbers in both encodings, and the version that switches the
//     UDP packet format (version.go);
//   - the voice and ping packets of the two UDP formats, used both inside
//     the OCB2 encryption on UDP and in the clear inside UDPTunnel: the
//     legacy format of clients before 1.5 (header byte, Mumble varints) and
//     the protobuf format of 1.5+ (udp.go, varint.go).
//
// Encryption of UDP packets is package cryptstate. Everything here is pure
// (no I/O beyond the io.Reader/io.Writer it is given); Writer is safe for
// concurrent use, the rest has no shared state.
//
// The reference is upstream Mumble: src/Message.h and src/Connection.cpp for
// the framing, src/MumbleProtocol.cpp for the UDP packets,
// src/PacketDataStream.h for the varints and src/Version.h for versions.
package mumblewire
