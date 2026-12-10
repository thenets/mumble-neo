package state

import (
	"github.com/thenets/mumble-neo/server/internal/e2ee"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

// End-to-end encrypted audio (docs/e2ee.md). The server only carries keys
// it cannot read: each wrapped copy is encrypted to one recipient's
// agreement key. Handling them here, on the actor, orders them with the
// roster deltas around them (a key is never delivered after its sender's
// UserRemoved), and the Result for E2eeSenderKeys goes out after the
// fan-out is queued, which is what lets a sender switch to a new key once
// it is answered (make before break, docs/e2ee.md section 5.2).

// maxSenderKeyEntries is the most entries one E2eeSenderKeys may carry; a
// larger audience takes several messages with the same key id.
const maxSenderKeyEntries = 1024

// handleSenderKeys gives each listed, connected recipient its own wrapped
// copy as E2eeSenderKey. Recipients that are not online are skipped (they
// may have just left). The session layer has applied the message and entry
// rate limits.
func (a *Actor) handleSenderKeys(k *call, m *pb.E2EeSenderKeys) *Status {
	switch {
	case !e2ee.ValidStream(m.Stream):
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "stream %d cannot be distributed", m.Stream)
	case m.KeyId == 0:
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "key_id 0")
	case len(m.Entries) == 0 || len(m.Entries) > maxSenderKeyEntries:
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "1 to %d entries", maxSenderKeyEntries)
	}
	seen := make(map[model.SessionID]bool, len(m.Entries))
	for _, e := range m.Entries {
		s := model.SessionID(e.Session)
		switch {
		case len(e.Wrapped) != e2ee.WrappedSize:
			return statusf(pb.Code_CODE_INVALID_ARGUMENT, "wrapped key of %d bytes, want %d", len(e.Wrapped), e2ee.WrappedSize)
		case s == k.c.session:
			return statusf(pb.Code_CODE_INVALID_ARGUMENT, "a key for yourself")
		case seen[s]:
			return statusf(pb.Code_CODE_INVALID_ARGUMENT, "session %d listed twice", s)
		}
		seen[s] = true
	}
	for _, e := range m.Entries {
		rc, ok := a.clients[model.SessionID(e.Session)]
		if !ok {
			continue
		}
		frame := a.encodeMsg(&pb.ServerMessage{Msg: &pb.ServerMessage_SenderKey{SenderKey: &pb.E2EeSenderKey{
			Sender: uint32(k.c.session), Stream: m.Stream, KeyId: m.KeyId, Wrapped: e.Wrapped,
		}}})
		if frame == nil {
			return statusf(pb.Code_CODE_INTERNAL, "encode sender key")
		}
		a.sendFrame(rc, frame)
	}
	return nil
}

// handleKeyRequest relays a request for a sender's current keys to that
// sender, naming the requester. The sender decides what the requester is
// entitled to (docs/e2ee.md section 5.4).
func (a *Actor) handleKeyRequest(k *call, m *pb.E2EeKeyRequest) *Status {
	s := model.SessionID(m.Session)
	if s == k.c.session {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "a key request to yourself")
	}
	rc, ok := a.clients[s]
	if !ok {
		return statusf(pb.Code_CODE_NOT_FOUND, "no session %d", s)
	}
	frame := a.encodeMsg(&pb.ServerMessage{Msg: &pb.ServerMessage_KeyRequest{KeyRequest: &pb.E2EeKeyRequest{
		Session: uint32(k.c.session),
	}}})
	if frame == nil {
		return statusf(pb.Code_CODE_INTERNAL, "encode key request")
	}
	a.sendFrame(rc, frame)
	return nil
}
