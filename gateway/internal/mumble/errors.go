package mumble

import "fmt"

// RejectType mirrors MumbleProto.Reject_RejectType. The server refuses the
// connection with one of these instead of ServerSync.
type RejectType int32

const (
	RejectNoReason           RejectType = 0
	RejectUnsupportedVersion RejectType = 1
	RejectIncorrectUserPass  RejectType = 2
	RejectBanned             RejectType = 3
	RejectServerFull         RejectType = 4
	RejectCertificateExpired RejectType = 5
)

func (r RejectType) String() string {
	switch r {
	case RejectNoReason:
		return "no reason given"
	case RejectUnsupportedVersion:
		return "unsupported protocol version"
	case RejectIncorrectUserPass:
		return "incorrect username or password"
	case RejectBanned:
		return "banned from server"
	case RejectServerFull:
		return "server is full"
	case RejectCertificateExpired:
		return "certificate expired"
	default:
		return fmt.Sprintf("unknown reject type %d", int32(r))
	}
}

// DenyType mirrors MumbleProto.PermissionDenied_DenyType.
type DenyType int32

// DenyText reports whether a denial of this kind concerns text messages, which
// is the only kind we act on in the PoC.
func (d DenyType) String() string {
	switch d {
	case 0:
		return "text"
	case 1:
		return "move"
	case 2:
		return "listen"
	case 3:
		return "whisper"
	case 4:
		return "message"
	default:
		return fmt.Sprintf("deny type %d", int32(d))
	}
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

// Is lets errors.Is(err, RejectedIncorrectUserPass) style checks work against
// a specific reject reason.
func (e *RejectedError) Is(target error) bool {
	other, ok := target.(*RejectedError)
	return ok && other.Type == e.Type && other.Reason == ""
}
