package wire

import (
	"fmt"

	"github.com/thenets/mumble-neo/server/internal/pb"
)

// CloseCode is the WebTransport session error code the server closes a
// session with (CloseWebTransportSession capsule / WebTransport.closed
// closeCode in the browser).
type CloseCode uint32

const (
	// CloseNormal: orderly close with nothing to report.
	CloseNormal CloseCode = 0
	// CloseProtocolError: malformed frame, unknown stream kind, message out
	// of order (e.g. Hello twice) or a missing control stream.
	CloseProtocolError CloseCode = 1
	// CloseInternal: server-side failure.
	CloseInternal CloseCode = 2
	// CloseFrameTooLarge: a control frame exceeded MaxFrameSize.
	CloseFrameTooLarge CloseCode = 3
	// CloseUnimplemented: the server cannot serve sessions at all. Reserved:
	// the current server never sends it, but clients still treat it as a
	// final, non-retriable close.
	CloseUnimplemented CloseCode = 4

	// CloseRejectBase + RejectReason closes a session after Reject.
	CloseRejectBase CloseCode = 100
	// CloseRemoveBase + RemoveReason closes a session the server removed
	// (kick, ban, replaced, timeout, shutdown, slow consumer, protocol error).
	CloseRemoveBase CloseCode = 200
)

// RejectCode is the close code for a handshake rejected with r.
func RejectCode(r pb.RejectReason) CloseCode { return CloseRejectBase + CloseCode(r) }

// RemoveCode is the close code for a session removed with r.
func RemoveCode(r pb.RemoveReason) CloseCode { return CloseRemoveBase + CloseCode(r) }

// Reject reports the RejectReason a close code carries, if any.
func (c CloseCode) Reject() (pb.RejectReason, bool) {
	if c > CloseRejectBase && c < CloseRemoveBase {
		return pb.RejectReason(c - CloseRejectBase), true
	}
	return 0, false
}

// Remove reports the RemoveReason a close code carries, if any.
func (c CloseCode) Remove() (pb.RemoveReason, bool) {
	if c >= CloseRemoveBase && c < CloseRemoveBase+100 {
		return pb.RemoveReason(c - CloseRemoveBase), true
	}
	return 0, false
}

// String names the code for logs.
func (c CloseCode) String() string {
	switch c {
	case CloseNormal:
		return "normal"
	case CloseProtocolError:
		return "protocol-error"
	case CloseInternal:
		return "internal"
	case CloseFrameTooLarge:
		return "frame-too-large"
	case CloseUnimplemented:
		return "unimplemented"
	}
	if r, ok := c.Reject(); ok {
		return "reject:" + r.String()
	}
	if r, ok := c.Remove(); ok {
		return "remove:" + r.String()
	}
	return fmt.Sprintf("close(%d)", uint32(c))
}
