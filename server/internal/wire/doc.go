// Package wire is the byte-level contract of the mumble-neo protocol: control
// stream framing, stream kinds, voice/ping datagram layouts, the voice
// fallback stream framing, session close codes and RFC 1982 sequence
// arithmetic. docs/protocol.md describes the same bytes for humans; when they
// disagree, fix whichever is wrong in the same commit.
//
// Everything here is pure (no I/O beyond the io.Reader/io.Writer it is given)
// and safe for concurrent use.
package wire

// ProtoMajor is the session protocol's major version (Hello.proto_major,
// ServerHello.proto_major). 2 is version 1 plus end-to-end encrypted audio
// (docs/e2ee.md); /api/v1/info still says 1 (see docs/e2ee.md section 7).
const ProtoMajor = 2

// CapE2eeAudio is the Hello.capabilities string clients send for
// diagnostics: audio is end-to-end encrypted (always, at ProtoMajor 2).
const CapE2eeAudio = "e2ee-audio-v1"
