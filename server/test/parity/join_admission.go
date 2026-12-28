package main

import (
	"context"
	"fmt"
	"time"

	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

const password = "parity-secret"

func ctx10() context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	_ = cancel // released with the process; the scenario is short
	return ctx
}

// joinAdmission is the first recorded scenario: the handshake and every way
// admission can answer (docs/protocol.md section 3), then a request and its
// reply, then a session that must not be admitted twice. It needs a server
// started with -server-password parity-secret -max-users 3.
//
//	wrong-version      Hello with another major version: Reject + close 101
//	bad-signature      a signature that does not verify:   Reject + close 102
//	wrong-password     Reject + close 103
//	invalid-username   Reject + its close code
//	a                  admitted; Ping/Pong and PermissionQuery/PermissionInfo
//	name-taken         the same name while a is online
//	b, c               admitted; the others are told about them
//	full               a fourth user while 3 are online: SERVER_FULL
//	a-again            a's key again: the old a is removed (replaced, 204)
//	second-control     a second control stream on b: close 1 (protocol error)
func joinAdmission(r *run) error {
	// 1-4: refusals, each on its own connection.
	for _, step := range []struct {
		label string
		o     authOpts
	}{
		{"wrong-version", authOpts{major: 1, name: "parity-x", password: password}},
		{"bad-signature", authOpts{name: "parity-x", password: password, badSig: true}},
		{"wrong-password", authOpts{name: "parity-x", password: "nope"}},
		{"invalid-username", authOpts{name: "no/slash", password: password}},
	} {
		c, err := r.join(step.label, nil, step.o)
		if err != nil {
			return err
		}
		if err := c.waitClosed(); err != nil {
			return err
		}
	}

	// 5: a is admitted; a request and its reply.
	keyA, err := identity.GenerateKey()
	if err != nil {
		return err
	}
	a, err := r.join("a", keyA, authOpts{name: "parity-a", password: password})
	if err != nil {
		return err
	}
	if err := a.request(&pb.ClientMessage{Msg: &pb.ClientMessage_Ping{Ping: &pb.Ping{ClientTimeUs: 1}}}); err != nil {
		return err
	}
	if err := a.request(&pb.ClientMessage{Msg: &pb.ClientMessage_PermissionQuery{PermissionQuery: &pb.PermissionQuery{ChannelId: 0}}}); err != nil {
		return err
	}

	// 6: the name is taken.
	c, err := r.join("name-taken", nil, authOpts{name: "parity-a", password: password})
	if err != nil {
		return err
	}
	if err := c.waitClosed(); err != nil {
		return err
	}

	// 7-8: b and c; the others are told before the next step starts.
	b, err := r.join("b", nil, authOpts{name: "parity-b", password: password})
	if err != nil {
		return err
	}
	if err := a.waitFor("b joining", a.has(userNamed("parity-b"))); err != nil {
		return err
	}
	cc, err := r.join("c", nil, authOpts{name: "parity-c", password: password})
	if err != nil {
		return err
	}
	for _, w := range []*conn{a, b} {
		if err := w.waitFor("c joining", w.has(userNamed("parity-c"))); err != nil {
			return err
		}
	}

	// 9: three users are online.
	full, err := r.join("full", nil, authOpts{name: "parity-d", password: password})
	if err != nil {
		return err
	}
	if err := full.waitClosed(); err != nil {
		return err
	}

	// 10: a's key again. The server removes the old session (REPLACED) and
	// admits the new one; b and c are told the old one left.
	a2, err := r.join("a-again", keyA, authOpts{name: "parity-a", password: password})
	if err != nil {
		return err
	}
	if err := a.waitClosed(); err != nil {
		return err
	}
	for _, w := range []*conn{b, cc} {
		if err := w.waitFor("a removed", w.has(func(m *pb.ServerMessage) bool { return m.GetUserRemoved() != nil })); err != nil {
			return err
		}
	}
	_ = a2

	// 11: a second control stream is a protocol error: close 1. Everyone but
	// b stops recording first: b leaving is told to the others, which is not
	// part of this step.
	for _, w := range r.conns {
		if w != b {
			w.freeze()
		}
	}
	st, err := b.sess.OpenStreamSync(ctx10())
	if err != nil {
		return fmt.Errorf("b: open second control stream: %w", err)
	}
	b.add("> second control stream (kind 0x00)")
	if _, err := st.Write([]byte{0x00}); err != nil {
		return fmt.Errorf("b: write second control kind: %w", err)
	}
	if err := b.waitClosed(); err != nil {
		return err
	}

	r.freeze()
	return nil
}

func userNamed(name string) func(*pb.ServerMessage) bool {
	return func(m *pb.ServerMessage) bool {
		return m.GetUserState() != nil && m.GetUserState().GetName() == name
	}
}
