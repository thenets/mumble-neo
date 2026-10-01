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
type Transport interface {
	// SendOpus delivers one encoded Opus frame to the browser. tsMicros is the
	// frame's presentation time in microseconds, used for pacing and stats.
	SendOpus(payload []byte, tsMicros int64) error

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
