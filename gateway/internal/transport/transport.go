// Package transport defines how the gateway talks to a browser.
//
// The Mumble client below this package knows nothing about WebRTC, WebTransport
// or WebSockets. It is handed Opus bytes and hands back Opus bytes, and the
// transport is responsible for everything in between. That seam is what makes a
// second transport a new file rather than a rewrite.
package transport

import "time"

// Stats is a transport's self-report, used for diagnostics and the UI's
// connection panel.
type Stats struct {
	// Transport names the implementation, e.g. "webrtc".
	Transport string
	// Connected reports whether media can currently flow.
	Connected bool
	// PacketsSent and PacketsReceived count media packets.
	PacketsSent     uint64
	PacketsReceived uint64
	// RoundTrip is the measured RTT, when the transport can measure one.
	RoundTrip time.Duration
	// CandidatePair describes how the connection was established, which is what
	// you need when a user reports "it only works on my phone".
	CandidatePair string
}

// Transport carries audio and control messages to one browser session.
//
// Audio is expressed as individual Opus frames rather than PCM or RTP, because
// the gateway's whole design is that it never decodes or re-encodes audio. An
// implementation that receives Opus must forward it untouched, and one that
// sends Opus must have been handed Opus. Frame boundaries are preserved exactly.
//
// # Why slots rather than one multiplexed stream
//
// Mumble gives us one Opus stream per talking user, and a browser gives us one
// audio track per RTP stream. The obvious idea -- concatenate N speakers' frames
// into a single RTP payload -- does not work, and it is worth recording why.
//
// Opus supports at most two channels per stream (RFC 6716 Table 2). There is no
// channel-mapping table and no in-band concatenation: RFC 6716 section 11.2
// describes packing several streams into one packet as a *transport layer*
// framing concern, with explicit length fields, precisely because the codec
// cannot do it itself. Handing a browser one RTP payload containing N
// concatenated Opus packets just makes its decoder treat the whole thing as one
// stream, which sounds like noise.
//
// So instead the transport is given Slots() independent audio streams, each
// carrying exactly one speaker, assigned by the caller. That keeps Opus
// untouched, needs no codec in the gateway, and needs no renegotiation when
// speakers change.
type Transport interface {
	// Slots reports how many simultaneous independent audio streams this
	// transport can carry.
	Slots() int

	// SendOpus delivers one encoded Opus frame to the browser on the given slot.
	// tsMicros is the frame's presentation time, used for pacing and stats.
	SendOpus(slot int, payload []byte, tsMicros int64) error

	// SendControl delivers a control message reliably and in order. Control is
	// JSON and low rate: roster, chat, state changes.
	SendControl(payload []byte) error

	// OnOpusFrame registers the callback for inbound audio. It is called on an
	// implementation-defined goroutine, so it must not block. Returning an
	// error drops the frame.
	OnOpusFrame(func(payload []byte, tsMicros int64) error)

	// OnControl registers the callback for inbound control messages.
	OnControl(func(payload []byte) error)

	// OnClosed registers a callback invoked once when the transport is gone.
	OnClosed(func(reason error))

	// Stats reports the current counters.
	Stats() Stats

	// Close tears the transport down.
	Close() error
}
