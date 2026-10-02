package mumble

import (
	"fmt"

	"github.com/mumble-neo/gateway/internal/mumble/MumbleProto"
)

// RejectType mirrors MumbleProto.Reject_RejectType. The server refuses the
// connection with one of these instead of ServerSync.
type RejectType int32

// The values are the wire values from Mumble.proto, which is what the server
// sends; they are spelled out rather than aliased to the generated enum so the
// meaning is readable at a call site. An earlier version of this list numbered
// them in a different order, so "wrong certificate or password" reported itself
// as "banned"; the String test pins them now.
const (
	RejectNone              RejectType = 0
	RejectWrongVersion      RejectType = 1
	RejectInvalidUsername   RejectType = 2
	RejectWrongUserPW       RejectType = 3
	RejectWrongServerPW     RejectType = 4
	RejectUsernameInUse     RejectType = 5
	RejectServerFull        RejectType = 6
	RejectNoCertificate     RejectType = 7
	RejectAuthenticatorFail RejectType = 8
)

func (r RejectType) String() string {
	switch r {
	case RejectNone:
		return "no reason given"
	case RejectWrongVersion:
		return "unsupported protocol version"
	case RejectInvalidUsername:
		return "invalid username"
	case RejectWrongUserPW:
		// For a registered user this also means "not the certificate this name
		// was registered with": murmur folds both into one reject type.
		return "wrong certificate or password for a registered user"
	case RejectWrongServerPW:
		return "wrong server password"
	case RejectUsernameInUse:
		return "username already in use"
	case RejectServerFull:
		return "server is full"
	case RejectNoCertificate:
		return "a client certificate is required"
	case RejectAuthenticatorFail:
		return "the server's authenticator failed"
	default:
		return fmt.Sprintf("unknown reject type %d", int32(r))
	}
}

// DenyType mirrors MumbleProto.PermissionDenied_DenyType.
type DenyType int32

// String names the denial as Mumble.proto does ("Permission",
// "MissingCertificate", ...). An earlier hand-written list here guessed at the
// names and called a refused channel move "move" by coincidence and a missing
// certificate "deny type 7"; the generated enum cannot drift from the protocol.
func (d DenyType) String() string {
	if name, ok := MumbleProto.PermissionDenied_DenyType_name[int32(d)]; ok {
		return name
	}
	return fmt.Sprintf("deny type %d", int32(d))
}

// RejectedError is returned by Dial when the server refuses the connection.
type RejectedError struct {
	Type   RejectType
	Reason string
}

func (e *RejectedError) Error() string {
	if e.Reason != "" {
		return fmt.Sprintf("server rejected connection: %s (%s)", e.Reason, e.Type)
	}
	return fmt.Sprintf("server rejected connection: %s", e.Type)
}

// ReasonMessage is the text to show a user. Mumble puts the useful detail in
// Reason when present ("Invalid password"), so it is preferred over the enum name.
func (e *RejectedError) ReasonMessage() string {
	if e.Reason != "" {
		return e.Reason
	}
	return e.Type.String()
}

// RemovedError is the Disconnected error when the server removed this session
// itself (UserRemove naming our own session) before closing the connection:
// a kick, a ban, or murmur replacing the session because the same user
// connected again. Murmur 1.5 gives the last one the reason
// DuplicateSessionReason.
type RemovedError struct {
	// Reason is the server's text, possibly empty.
	Reason string
	// Actor is the session that did it; 0 means the server itself.
	Actor uint32
	Ban   bool
	// Err is the transport error that followed (usually EOF).
	Err error
}

// DuplicateSessionReason is the reason murmur 1.5 sends when it drops a
// session because the same user (same certificate, or same name from the same
// address) connected again.
const DuplicateSessionReason = "You connected to the server from another device"

func (e *RemovedError) Error() string {
	what := "removed from the server"
	if e.Ban {
		what = "banned from the server"
	} else if e.Actor != 0 {
		what = "kicked from the server"
	}
	if e.Reason != "" {
		return what + ": " + e.Reason
	}
	return what
}

func (e *RemovedError) Unwrap() error { return e.Err }

// Duplicate reports whether the server replaced this session with a newer one
// for the same user.
func (e *RemovedError) Duplicate() bool {
	return e.Actor == 0 && !e.Ban && e.Reason == DuplicateSessionReason
}

// Is lets errors.Is(err, &RejectedError{Type: RejectWrongUserPW}) style checks work against
// a specific reject reason.
func (e *RejectedError) Is(target error) bool {
	other, ok := target.(*RejectedError)
	return ok && other.Type == e.Type && other.Reason == ""
}
