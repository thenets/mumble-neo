package client

import (
	"bytes"
	"crypto/ecdsa"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"google.golang.org/protobuf/proto"
)

// A stand-in for the server's half of end-to-end encrypted audio, as
// web/src/e2ee/fakeServer.ts is for the TypeScript tests: peers are real
// Clients, each with its own identity and agreement key; it relays their
// sender keys and key requests the way internal/state/handle_e2ee.go does
// (fan-out first, then the sender's Result), keeps the roster they all
// see, and lets a test play a malicious server. Messages queue until pump,
// so a test controls when the server "answers".

var serverID = bytes.Repeat([]byte{0xbb}, 16)

type fakeClock struct{ t time.Time }

func (c *fakeClock) Now() time.Time          { return c.t }
func (c *fakeClock) advance(d time.Duration) { c.t = c.t.Add(d) }

type fakePeer struct {
	session uint32
	name    string
	key     *ecdsa.PrivateKey
	spki    []byte
	fp      string
	c       *Client
	// released collects the held frames Apply released.
	released []Opened
}

type sent struct {
	from uint32
	m    *pb.ClientMessage
}

type delivered struct {
	to uint32
	m  *pb.ServerMessage
}

type fakeServer struct {
	t        *testing.T
	clock    *fakeClock
	opts     Options
	peers    map[uint32]*fakePeer
	order    []uint32
	users    map[uint32]*pb.UserState
	channels []*pb.ChannelState
	queue    []sent
	// log is everything delivered, in order (for replay tests); sentLog
	// every client message.
	log     []delivered
	sentLog []sent
	// relay may drop (nil) or substitute what is delivered.
	relay func(to uint32, m *pb.ServerMessage) *pb.ServerMessage
	// refuse answers a request with CODE_RATE_LIMITED while it returns true.
	refuse func(from uint32, m *pb.ClientMessage) bool
	// noResults withholds every Result (a server that never answers).
	noResults bool
}

func newFakeServer(t *testing.T, opts Options) *fakeServer {
	t.Helper()
	ch := func(id uint32) *pb.ChannelState {
		c := &pb.ChannelState{ChannelId: id, Name: proto.String("c")}
		if id != 0 {
			c.Parent = proto.Uint32(0)
		}
		return c
	}
	return &fakeServer{
		t: t, clock: &fakeClock{t: time.Unix(1_700_000_000, 0)}, opts: opts,
		peers: map[uint32]*fakePeer{}, users: map[uint32]*pb.UserState{},
		channels: []*pb.ChannelState{ch(0), ch(1), ch(2), ch(3)},
	}
}

// add makes a peer, announces its agreement key and puts it in the roster.
func (s *fakeServer) add(session uint32, name string, channel uint32) *fakePeer {
	s.t.Helper()
	key, err := identity.GenerateKey()
	if err != nil {
		s.t.Fatal(err)
	}
	spki, err := identity.MarshalPublicKey(&key.PublicKey)
	if err != nil {
		s.t.Fatal(err)
	}
	p := &fakePeer{session: session, name: name, key: key, spki: spki, fp: string(identity.Fingerprint(spki))}
	o := s.opts
	o.Clock = s.clock
	o.Send = func(m *pb.ClientMessage) error {
		s.queue = append(s.queue, sent{from: session, m: m})
		s.sentLog = append(s.sentLog, sent{from: session, m: m})
		return nil
	}
	p.c = New(o)
	ek, err := p.c.Announce(key, spki, serverID)
	if err != nil {
		s.t.Fatal(err)
	}
	ek.IdentitySpki = spki
	s.peers[session] = p
	s.order = append(s.order, session)
	s.users[session] = &pb.UserState{Session: session, Name: proto.String(name), ChannelId: proto.Uint32(channel), Fingerprint: proto.String(p.fp), E2EeKey: ek}
	return p
}

// sync sends one peer the snapshot and ServerSync.
func (s *fakeServer) sync(p *fakePeer) {
	for _, c := range s.channels {
		p.c.Apply(&pb.ServerMessage{Msg: &pb.ServerMessage_ChannelState{ChannelState: c}})
	}
	for _, id := range s.order {
		if u := s.users[id]; u != nil {
			p.c.Apply(&pb.ServerMessage{Msg: &pb.ServerMessage_UserState{UserState: proto.Clone(u).(*pb.UserState)}})
		}
	}
	p.c.Apply(&pb.ServerMessage{Msg: &pb.ServerMessage_ServerSync{ServerSync: &pb.ServerSync{Session: p.session}}})
}

func (s *fakeServer) syncAll() {
	for _, id := range s.order {
		if p := s.peers[id]; p != nil {
			s.sync(p)
		}
	}
}

// world is n peers (alice, bob, carol, ...) in channel 1, synced.
func world(t *testing.T, n int, opts Options) (*fakeServer, []*fakePeer) {
	t.Helper()
	s := newFakeServer(t, opts)
	names := []string{"alice", "bob", "carol", "dave", "erin"}
	var out []*fakePeer
	for i := range n {
		out = append(out, s.add(uint32(i+1), names[i], 1))
	}
	s.syncAll()
	return s, out
}

// join connects one more peer: it syncs, everyone else gets its join.
func (s *fakeServer) join(session uint32, name string, channel uint32) *fakePeer {
	p := s.add(session, name, channel)
	s.sync(p)
	u := s.users[session]
	for _, id := range s.order {
		if id != session && s.peers[id] != nil {
			s.deliver(id, &pb.ServerMessage{Msg: &pb.ServerMessage_UserState{UserState: proto.Clone(u).(*pb.UserState)}})
		}
	}
	return p
}

// delta sends a UserState delta to everyone and applies it to the roster.
func (s *fakeServer) delta(u *pb.UserState) {
	if cur := s.users[u.Session]; cur != nil {
		if u.ChannelId != nil {
			cur.ChannelId = u.ChannelId
		}
		ls := map[uint32]bool{}
		for _, l := range cur.Listening {
			ls[l] = true
		}
		for _, l := range u.ListeningAdd {
			ls[l] = true
		}
		for _, l := range u.ListeningRemove {
			delete(ls, l)
		}
		cur.Listening = nil
		for l := range ls {
			cur.Listening = append(cur.Listening, l)
		}
	}
	for _, id := range s.order {
		if s.peers[id] != nil {
			s.deliver(id, &pb.ServerMessage{Msg: &pb.ServerMessage_UserState{UserState: proto.Clone(u).(*pb.UserState)}})
		}
	}
}

// remove disconnects a session.
func (s *fakeServer) remove(session uint32) {
	delete(s.users, session)
	if p := s.peers[session]; p != nil {
		p.c.Reset()
	}
	delete(s.peers, session)
	for _, id := range s.order {
		if s.peers[id] != nil {
			s.deliver(id, &pb.ServerMessage{Msg: &pb.ServerMessage_UserRemoved{UserRemoved: &pb.UserRemoved{Session: session}}})
		}
	}
}

// deliver hands a server message to a peer (through relay).
func (s *fakeServer) deliver(to uint32, m *pb.ServerMessage) {
	if s.relay != nil {
		if m = s.relay(to, m); m == nil {
			return
		}
	}
	s.log = append(s.log, delivered{to: to, m: m})
	if p := s.peers[to]; p != nil {
		p.released = append(p.released, p.c.Apply(m)...)
	}
}

// pump answers everything queued, and what that causes, until quiet.
func (s *fakeServer) pump() {
	for len(s.queue) > 0 {
		q := s.queue[0]
		s.queue = s.queue[1:]
		s.handle(q.from, q.m)
	}
}

func (s *fakeServer) handle(from uint32, m *pb.ClientMessage) {
	code := pb.Code_CODE_OK
	if s.refuse != nil && s.refuse(from, m) {
		code = pb.Code_CODE_RATE_LIMITED
	} else {
		switch v := m.Msg.(type) {
		case *pb.ClientMessage_SenderKeys:
			for _, e := range v.SenderKeys.Entries {
				if s.peers[e.Session] == nil {
					continue
				}
				s.deliver(e.Session, &pb.ServerMessage{Msg: &pb.ServerMessage_SenderKey{SenderKey: &pb.E2EeSenderKey{
					Sender: from, Stream: v.SenderKeys.Stream, KeyId: v.SenderKeys.KeyId, Wrapped: e.Wrapped,
				}}})
			}
		case *pb.ClientMessage_KeyRequest:
			if s.peers[v.KeyRequest.Session] != nil {
				s.deliver(v.KeyRequest.Session, &pb.ServerMessage{Msg: &pb.ServerMessage_KeyRequest{KeyRequest: &pb.E2EeKeyRequest{Session: from}}})
			}
		}
	}
	if s.noResults {
		return
	}
	if p := s.peers[from]; p != nil {
		p.c.Apply(&pb.ServerMessage{Req: m.Req, Msg: &pb.ServerMessage_Result{Result: &pb.Result{Code: code}}})
	}
}

// sentKeys are the E2eeSenderKey messages delivered to a session.
func (s *fakeServer) sentKeys(to uint32) []*pb.E2EeSenderKey {
	var out []*pb.E2EeSenderKey
	for _, d := range s.log {
		if k := d.m.GetSenderKey(); k != nil && d.to == to {
			out = append(out, k)
		}
	}
	return out
}

// opusOf is a 20 ms CELT packet carrying a marker.
func opusOf(n int) []byte { return []byte{31 << 3, byte(n), 0xaa, 0xbb} }

// talk seals a frame of stream and lets the server deliver what it caused.
func (s *fakeServer) talk(from *fakePeer, stream uint8, seq uint16, o ...func(*Outgoing)) Sealed {
	s.t.Helper()
	f := Outgoing{Seq: seq, Opus: opusOf(int(seq))}
	for _, fn := range o {
		fn(&f)
	}
	out, err := from.c.Seal(stream, f)
	if err != nil {
		s.t.Fatalf("%s: seal stream %d: %v", from.name, stream, err)
	}
	s.pump()
	return out
}

// recv opens a frame at to as if from sent it; o adjusts what arrives.
func recv(to, from *fakePeer, sl Sealed, seq uint16, o ...func(*Received)) (Opened, Status) {
	r := Received{Sender: from.session, Seq: seq, Body: sl.Body, Pos: sl.Pos}
	for _, fn := range o {
		fn(&r)
	}
	return to.c.Open(r)
}

func ctxOf(c uint8) func(*Received)      { return func(r *Received) { r.Context = c } }
func typeOf(t uint8) func(*Received)     { return func(r *Received) { r.Type = t } }
func termRx() func(*Received)            { return func(r *Received) { r.Terminator = true } }
func senderOf(s uint32) func(*Received)  { return func(r *Received) { r.Sender = s } }
func noPos() func(*Received)             { return func(r *Received) { r.Pos = nil } }
func bodyOf(b []byte) func(*Received)    { return func(r *Received) { r.Body = b } }
func termTx(op []byte) func(*Outgoing)   { return func(o *Outgoing) { o.Terminator, o.Opus = true, op } }
func opusTx(op []byte) func(*Outgoing)   { return func(o *Outgoing) { o.Opus = op } }
func posTx(p [3]float32) func(*Outgoing) { return func(o *Outgoing) { o.Pos = &p } }
func shareTx() func(*Outgoing)           { return func(o *Outgoing) { o.Type = 2 } }
func keyIDOf(sl Sealed) uint32 {
	return uint32(sl.Body[0])<<24 | uint32(sl.Body[1])<<16 | uint32(sl.Body[2])<<8 | uint32(sl.Body[3])
}
func withKeyID(b []byte, id uint32) []byte {
	b = bytes.Clone(b)
	b[0], b[1], b[2], b[3] = byte(id>>24), byte(id>>16), byte(id>>8), byte(id)
	return b
}
