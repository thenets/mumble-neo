// Wave 0 (integrator) owns this file.

// Package wire is the byte-level contract of the mumble-neo protocol: control
// stream framing, stream kinds, voice/ping datagram layouts, the voice
// fallback stream framing, session close codes and RFC 1982 sequence
// arithmetic. docs/protocol.md describes the same bytes for humans; when they
// disagree, fix whichever is wrong in the same commit.
//
// Everything here is pure (no I/O beyond the io.Reader/io.Writer it is given)
// and safe for concurrent use. Wave 0 owns this package; changes go through
// the integrator.
package wire
