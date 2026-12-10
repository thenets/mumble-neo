package libneo

import (
	"errors"
	"fmt"

	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Why an attempt failed or a session ended, mapped the way
// web/src/contracts/errors.ts maps it: a code, a message, and whether
// retrying can help (fatal = not retriable).

// rejectError is a handshake the server refused with Reject (or whose close
// code said so).
type rejectError struct {
	reason     pb.RejectReason
	message    string
	banExpires int64
}

func (e *rejectError) Error() string {
	if e.message != "" {
		return fmt.Sprintf("rejected: %s: %s", e.reason, e.message)
	}
	return fmt.Sprintf("rejected: %s", e.reason)
}

// closeError is how a session ended: the server's close code when Remote.
type closeError struct {
	code    wire.CloseCode
	message string
	remote  bool
	err     error
}

func (e *closeError) Error() string {
	if !e.remote {
		if e.err != nil {
			return "the connection was lost: " + e.err.Error()
		}
		return "the connection was lost"
	}
	if e.message != "" {
		return fmt.Sprintf("the server closed the session (%s: %s)", e.code, e.message)
	}
	return fmt.Sprintf("the server closed the session (%s)", e.code)
}

func (e *closeError) Unwrap() error { return e.err }

// protocolError is a server message this client cannot accept.
type protocolError struct{ msg string }

func (e *protocolError) Error() string { return e.msg }

// mismatchError is a server speaking another session protocol version.
type mismatchError struct{ server uint32 }

func (e *mismatchError) Error() string {
	return fmt.Sprintf("the server speaks session protocol %d; this client speaks %d", e.server, wire.ProtoMajor)
}

// signError is the app's sign callback failing.
type signError struct{ err error }

func (e *signError) Error() string { return "signing with the identity key failed: " + e.err.Error() }
func (e *signError) Unwrap() error { return e.err }

// errNoResponse: three pings went unanswered.
var errNoResponse = errors.New("the server stopped responding")

type errInfo struct {
	code, message string
	retriable     bool
}

var rejectInfo = map[pb.RejectReason]errInfo{
	1:  {"protocol-mismatch", "The server speaks a different protocol version.", false},
	2:  {"name-invalid", "That name is not allowed on this server.", false},
	3:  {"wrong-password", "Wrong server password.", false},
	4:  {"name-taken", "That name is already in use.", false},
	5:  {"server-full", "The server is full.", true},
	6:  {"banned", "You are banned from this server.", false},
	7:  {"identity-rejected", "The server rejected this identity.", false},
	8:  {"protocol-error", "The handshake timed out.", true},
	9:  {"rate-limited", "Too many connection attempts; try again shortly.", true},
	10: {"registered-only", "Only registered users may join this server.", false},
	11: {"invalid-link-code", "That code is unknown or expired.", false},
}

var removeInfo = map[pb.RemoveReason]errInfo{
	0: {"closed", "Disconnected.", true},
	1: {"kicked", "You were kicked.", false},
	2: {"banned", "You were banned.", false},
	3: {"closed", "The connection timed out.", true},
	4: {"session-replaced", "You connected from another device.", false},
	5: {"closed", "The server is restarting.", true},
	6: {"closed", "The connection could not keep up.", true},
	7: {"protocol-error", "Protocol error.", true},
}

var baseInfo = map[wire.CloseCode]errInfo{
	0: {"closed", "Disconnected.", true},
	1: {"protocol-error", "Protocol error.", true},
	2: {"closed", "Server error.", true},
	3: {"protocol-error", "A message was too large.", true},
	4: {"unimplemented", "This server cannot accept sessions yet.", false},
}

// failure is a classified error, ready for a Status.
type failure struct {
	msg       string
	code      string
	closeCode uint32
	fatal     bool
	banUntil  int64
	untrusted *lnpb.UntrustedCert
}

func (f failure) withText(info errInfo, detail string) failure {
	f.code, f.fatal = info.code, !info.retriable
	f.msg = info.message
	if detail != "" {
		f.msg += " (" + detail + ")"
	}
	return f
}

// fromClose maps a close code as errorFromClose does.
func fromClose(code wire.CloseCode, message string) failure {
	f := failure{closeCode: uint32(code)}
	if r, ok := code.Reject(); ok {
		info, known := rejectInfo[r]
		if !known {
			info = errInfo{"protocol-error", "Rejected.", false}
		}
		return f.withText(info, message)
	}
	if r, ok := code.Remove(); ok {
		info, known := removeInfo[r]
		if !known {
			info = baseInfo[0]
		}
		return f.withText(info, message)
	}
	info, known := baseInfo[code]
	if !known {
		info = baseInfo[0]
	}
	return f.withText(info, message)
}

// classify maps any error of an attempt or a session to a failure.
func classify(err error) failure {
	var (
		uc  *UntrustedCertError
		rj  *rejectError
		ce  *closeError
		ie  *infoError
		de  *dialError
		pe  *protocolError
		me  *mismatchError
		se  *signError
		hse *httpStatusError
	)
	switch {
	case err == nil:
		return failure{code: "closed", msg: "Disconnected."}
	case errors.As(err, &uc):
		return failure{code: "untrusted-cert", msg: uc.Error(), fatal: true, untrusted: uc.Proto()}
	case errors.As(err, &rj):
		f := failure{closeCode: uint32(wire.RejectCode(rj.reason))}
		info, known := rejectInfo[rj.reason]
		if !known {
			info = errInfo{"protocol-error", "Rejected.", false}
		}
		f = f.withText(info, rj.message)
		if info.code == "banned" {
			f.banUntil = rj.banExpires
		}
		return f
	case errors.As(err, &se):
		return failure{code: "sign-failed", msg: se.Error(), fatal: true}
	case errors.As(err, &me):
		return failure{code: "protocol-mismatch", msg: me.Error(), fatal: true}
	case errors.As(err, &ie):
		return failure{code: ie.code, msg: ie.msg, fatal: ie.fatal}
	case errors.As(err, &de):
		f := failure{code: "unreachable", msg: de.Error()}
		if errors.As(err, &hse) {
			f.msg = fmt.Sprintf("%s (HTTP %d)", f.msg, hse.status)
		}
		return f
	case errors.As(err, &ce):
		if ce.remote {
			return fromClose(ce.code, ce.message)
		}
		return failure{code: "closed", msg: ce.Error()}
	case errors.As(err, &pe):
		return failure{code: "protocol-error", msg: pe.msg}
	case errors.Is(err, errNoResponse):
		return failure{code: "closed", msg: "The server stopped responding."}
	}
	return failure{code: "closed", msg: "The connection was lost (" + err.Error() + ")."}
}
