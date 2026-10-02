package mumble

import (
	"crypto/tls"
	"fmt"
	"log/slog"
	"time"
)

// Config describes how to reach and identify to a Mumble server.
type Config struct {
	// Address is host:port of the murmur control listener, e.g.
	// "127.0.0.1:64738". The same port number serves voice over UDP.
	Address string

	Username string
	Password string
	// Tokens are additional access tokens for ACL groups.
	Tokens []string

	// ClientType is sent in Authenticate. 0 is REGULAR, 1 is BOT. The PoC uses
	// REGULAR so that stock Mumble clients treat us like any other participant.
	ClientType int32

	// InsecureSkipVerify accepts murmur's self-signed certificate. This is
	// correct for a locally started development server and wrong everywhere
	// else, so it is opt-in and named to be conspicuous in call sites.
	InsecureSkipVerify bool

	// TLSConfig overrides the TLS settings built from InsecureSkipVerify.
	TLSConfig *tls.Config

	// DisableUDP skips establishing the voice channel entirely, leaving the
	// client able to chat but not speak. Useful for isolating control-plane
	// bugs from voice bugs.
	DisableUDP bool

	// OnVoiceLost reports that the voice path stopped answering.
	//
	// It exists because the UDP channel can die without anything else noticing.
	// The control channel is a separate TCP connection, so a voice path that has
	// been blackholed -- a dead route, a middlebox that has started dropping, a
	// laptop that slept -- leaves the session apparently healthy: the roster is
	// right, the mute button works, and every frame is dropped on the way out.
	// From the user's side that is indistinguishable from being ignored.
	//
	// It is called at most once per voice path, and never on an ordinary
	// disconnect, which is reported through the event stream instead.
	OnVoiceLost func(error)

	// OnAudio receives inbound Opus frames. It is called on the UDP read loop,
	// so it must not block: queueing or fanning out to consumers is the
	// caller's job. Audio for Mumble's own session is filtered out before it
	// gets here, since a client should not hear itself echo.
	OnAudio func(AudioFrame)

	// DialTimeout bounds TCP connect plus handshake. Zero means 10s.
	DialTimeout time.Duration

	// EventBuffer is how many events may queue before Client.Events drops the
	// connection. Zero means 256. A gateway that stops consuming events cannot
	// keep a server connection healthy, so the buffer is deliberately small:
	// running out means the consumer is wedged, and we would rather reconnect
	// than grow without limit.
	EventBuffer int

	// Log receives protocol-level diagnostics. Nil means slog.Default().
	Log *slog.Logger
}

func (c Config) withDefaults() Config {
	if c.DialTimeout == 0 {
		c.DialTimeout = 10 * time.Second
	}
	if c.EventBuffer == 0 {
		c.EventBuffer = 256
	}
	if c.Log == nil {
		c.Log = slog.Default()
	}
	if c.TLSConfig == nil {
		cfg := &tls.Config{
			//nolint:gosec // Opt-in, and named as such. Development servers self-sign.
			InsecureSkipVerify: c.InsecureSkipVerify,
			MinVersion:         tls.VersionTLS12,
			ServerName:         hostOf(c.Address),
		}
		c.TLSConfig = cfg
	}
	return c
}

func hostOf(address string) string {
	for i := len(address) - 1; i >= 0; i-- {
		if address[i] == ':' {
			return address[:i]
		}
	}
	return address
}

// Version is the protocol version we announce.
//
// Mumble 1.5 packs a version into a 64-bit integer as major<<48 | minor<<32 |
// patch<<16. Announcing at least 1.5.0 is not cosmetic: murmur inspects the
// client's version to decide how to frame UDP voice packets. Below
// PROTOBUF_INTRODUCTION_VERSION (1.5.0) it uses the legacy header-byte format;
// at or above it, it uses the protobuf MumbleUDP.Audio framing we implement.
//
// We announce exactly 1.5.0, the floor, because that is the first version that
// speaks the protobuf framing and we have no interest in 1.6 behaviour.
const (
	versionMajor = 1
	versionMinor = 5
	versionPatch = 0

	// Release identifies us in the server's client list. Mumble shows this in
	// its own diagnostics, so keeping it honest matters more than branding.
	Release = "mumble-neo"
)

func protocolVersion() uint64 {
	return uint64(versionMajor)<<48 | uint64(versionMinor)<<32 | uint64(versionPatch)<<16
}

// legacyProtocolVersion is the pre-1.5 encoding, a plain integer of
// (major << 16) | (minor << 8) | patch.
//
// Both fields are sent in the handshake because they are not redundant. A 1.5
// server reads version_v2 and uses it to decide whether to frame UDP with
// protobuf; a 1.4 or older server reads only version_v1 and ignores v2 entirely.
// Sending v1 as zero, which an earlier version of this client did, tells any
// pre-1.5 server that the client is older than it can reason about. Sending both
// means one handshake works everywhere.
func legacyProtocolVersion() uint32 {
	return uint32(versionMajor)<<16 | uint32(versionMinor)<<8 | uint32(versionPatch)
}

func userAgent() string {
	return fmt.Sprintf("%s/%d.%d.%d", Release, versionMajor, versionMinor, versionPatch)
}

// legacyToPacked converts a pre-1.5 version integer into the packed form, so a
// server version can be compared with ours regardless of how it was reported.
func legacyToPacked(v uint32) uint64 {
	major := (v >> 16) & 0xFF
	minor := (v >> 8) & 0xFF
	patch := v & 0xFF
	return uint64(major)<<48 | uint64(minor)<<32 | uint64(patch)<<16
}
