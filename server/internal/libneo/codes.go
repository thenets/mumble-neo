package libneo

import (
	"fmt"
	"runtime"

	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
)

// Result codes of the C ABI: 0 is success, the errors are negative. The
// values are the NEO_* constants of server/cmd/libneo/libneo.h, which a
// compile-time check in that package keeps equal to these.
const (
	OK = 0
	// ErrInvalid: a null pointer, a bad length or a buffer that does not
	// parse as the expected protobuf message.
	ErrInvalid = -1
	// ErrBadHandle: no live client has this handle.
	ErrBadHandle = -2
	// ErrNotImplemented: reserved (Phase 0 stubs); no function returns it
	// any more.
	ErrNotImplemented = -3
	// ErrWait: the transport cannot take it right now and it was dropped:
	// a voice frame (send the next one as usual; also E2EE waiting for a
	// rekey), or a message when the control queue is full.
	ErrWait = -4
	// ErrNotSynced: no session yet (before ServerSync), or E2EE has no
	// sender key to seal with.
	ErrNotSynced = -5
	// ErrState: the call does not fit the client's state (a send or blob
	// while not connected, neo_retry_now while not waiting to reconnect).
	ErrState = -6
	// ErrPanic: the core panicked; the client got a Log event with the stack.
	ErrPanic = -7
	// ErrClosed: the client is being freed.
	ErrClosed = -8
)

// Event kinds: the kind argument of on_event (lnpb.EventKind's values).
const (
	EventStatus        = int32(lnpb.EventKind_EVENT_KIND_STATUS)
	EventServerMessage = int32(lnpb.EventKind_EVENT_KIND_SERVER_MESSAGE)
	EventStats         = int32(lnpb.EventKind_EVENT_KIND_STATS)
	EventBlob          = int32(lnpb.EventKind_EVENT_KIND_BLOB)
	EventLog           = int32(lnpb.EventKind_EVENT_KIND_LOG)
	EventCamera        = int32(lnpb.EventKind_EVENT_KIND_CAMERA)
)

// Voice frame flags (the T and P bits of a voice datagram's header,
// docs/protocol.md section 5).
const (
	VoiceTerminator = 0x1
	VoicePositional = 0x2
)

// SessionProtocolMajor is the session protocol version the core speaks
// (Hello.proto_major).
const SessionProtocolMajor = 2

// EventQueueSize bounds each client's queue of undelivered events.
const EventQueueSize = 4096

// VersionString is what neo_version returns: the library's version (set at
// link time in cmd/libneo), the session protocol and the Go toolchain.
func VersionString(version string) string {
	if version == "" {
		version = "dev"
	}
	return fmt.Sprintf("libneo %s (protocol %d, %s %s/%s)", version, SessionProtocolMajor, runtime.Version(), runtime.GOOS, runtime.GOARCH)
}
