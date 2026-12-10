package state

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"net/netip"
	"sync"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/store/memstore"
	"github.com/thenets/mumble-neo/server/internal/video"
	"github.com/thenets/mumble-neo/server/internal/voice"
	"github.com/thenets/mumble-neo/server/internal/wire"
	"google.golang.org/protobuf/proto"
)

func discardLogger() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

// tconn is a fake Conn that decodes everything it is sent.
type tconn struct {
	t      testing.TB
	mu     sync.Mutex
	msgs   []*pb.ServerMessage
	sends  int
	full   bool
	closed wire.CloseCode
	isShut bool
	reason string
	sink   voice.Sink
	// onSend, when set, sees each message as the actor hands it over.
	onSend func(*pb.ServerMessage)
}

func (c *tconn) Send(b []byte) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.full {
		return false
	}
	c.sends++
	r := wire.NewReader(bytes.NewReader(b))
	for {
		var m pb.ServerMessage
		if err := r.Read(&m); err != nil {
			if !errors.Is(err, io.EOF) {
				c.t.Errorf("tconn: bad frame: %v", err)
			}
			return true
		}
		c.msgs = append(c.msgs, &m)
		if c.onSend != nil {
			c.onSend(&m)
		}
	}
}
func (c *tconn) Voice() voice.Sink { return c.sink }
func (c *tconn) Video() video.Sink { return nil }
func (c *tconn) Stats() ConnStats  { return ConnStats{} }
func (c *tconn) Close(code wire.CloseCode, msg string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.isShut {
		c.isShut, c.closed, c.reason = true, code, msg
	}
}

func (c *tconn) all() []*pb.ServerMessage {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]*pb.ServerMessage(nil), c.msgs...)
}

func (c *tconn) mark() int { c.mu.Lock(); defer c.mu.Unlock(); return len(c.msgs) }

func (c *tconn) since(n int) []*pb.ServerMessage { return c.all()[n:] }

// nopSink accepts every voice frame.
type nopSink struct{}

func (nopSink) SendDatagram([]byte) error { return nil }
func (nopSink) SendFallback([]byte) error { return nil }
func (nopSink) MaxDatagramSize() int      { return wire.MaxVoiceDatagram }

type harness struct {
	t   *testing.T
	a   *Actor
	st  *memstore.Store
	cfg *config.Config
	now time.Time
	req uint32
}

func newHarness(t *testing.T, tweak func(*config.Config)) *harness {
	t.Helper()
	return newHarnessStore(t, memstore.New(), tweak)
}

func newHarnessStore(t *testing.T, st *memstore.Store, tweak func(*config.Config)) *harness {
	t.Helper()
	cfg := config.Default()
	cfg.AdminToken = "test-admin-token"
	if tweak != nil {
		tweak(&cfg)
	}
	h := &harness{t: t, st: st, cfg: &cfg, now: time.Unix(1_800_000_000, 0)}
	a, err := New(Options{
		Config: &cfg, Store: h.st, Router: voice.NewRouter(), Logger: discardLogger(),
		Now: func() time.Time { return h.now },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = a.seen.Close() })
	h.a = a
	return h
}

func fpOf(name string) model.Fingerprint {
	s := sha256.Sum256([]byte("key:" + name))
	return model.Fingerprint(hex.EncodeToString(s[:]))
}

type joinOpt func(*Join)

func withFP(fp model.Fingerprint) joinOpt       { return func(j *Join) { j.Fingerprint = fp } }
func withPassword(p string) joinOpt             { return func(j *Join) { j.Auth.ServerPassword = p } }
func withAddr(a string) joinOpt                 { return func(j *Join) { j.Addr = netip.MustParseAddr(a) } }
func withAuth(f func(*pb.Authenticate)) joinOpt { return func(j *Join) { f(j.Auth) } }

// tryJoin runs one Join through the actor and returns the result and conn.
func (h *harness) tryJoin(name string, opts ...joinOpt) (JoinResult, *tconn) {
	h.t.Helper()
	conn := &tconn{t: h.t, sink: nopSink{}}
	done := make(chan JoinResult, 1)
	j := &Join{
		Conn:        conn,
		Hello:       &pb.Hello{ProtoMajor: 1, MaxDatagramSize: 1000},
		Auth:        &pb.Authenticate{Username: name},
		Fingerprint: fpOf(name),
		Addr:        netip.MustParseAddr("192.0.2.10"),
		Done:        done,
	}
	for _, o := range opts {
		o(j)
	}
	h.a.handle(j)
	h.a.afterDrain()
	return <-done, conn
}

// join must succeed.
func (h *harness) join(name string, opts ...joinOpt) (*tconn, *client) {
	h.t.Helper()
	res, conn := h.tryJoin(name, opts...)
	if res.Session == 0 {
		h.t.Fatalf("join %q: %+v", name, res)
	}
	return conn, h.a.clients[res.Session]
}

func wrap(req uint32, body proto.Message) *pb.ClientMessage {
	m := &pb.ClientMessage{Req: req}
	switch b := body.(type) {
	case *pb.UserStateChange:
		m.Msg = &pb.ClientMessage_UserState{UserState: b}
	case *pb.ChannelCreate:
		m.Msg = &pb.ClientMessage_ChannelCreate{ChannelCreate: b}
	case *pb.ChannelUpdate:
		m.Msg = &pb.ClientMessage_ChannelUpdate{ChannelUpdate: b}
	case *pb.ChannelRemove:
		m.Msg = &pb.ClientMessage_ChannelRemove{ChannelRemove: b}
	case *pb.TextMessageSend:
		m.Msg = &pb.ClientMessage_Text{Text: b}
	case *pb.VoiceTargetSet:
		m.Msg = &pb.ClientMessage_VoiceTarget{VoiceTarget: b}
	case *pb.PermissionQuery:
		m.Msg = &pb.ClientMessage_PermissionQuery{PermissionQuery: b}
	case *pb.E2EeSenderKeys:
		m.Msg = &pb.ClientMessage_SenderKeys{SenderKeys: b}
	case *pb.E2EeKeyRequest:
		m.Msg = &pb.ClientMessage_KeyRequest{KeyRequest: b}
	default:
		panic("wrap: unsupported body")
	}
	return m
}

// do sends a request from c and returns its reply (Result or typed).
func (h *harness) do(c *client, body proto.Message) *pb.ServerMessage {
	h.t.Helper()
	h.req++
	req := h.req
	conn := c.conn.(*tconn)
	mark := conn.mark()
	h.a.handle(&Request{Session: c.session, Msg: wrap(req, body)})
	h.a.afterDrain()
	for _, m := range conn.since(mark) {
		if m.Req == req {
			return m
		}
	}
	h.t.Fatalf("no reply to req %d", req)
	return nil
}

// code sends a request and returns the Result code (OK for a typed reply).
func (h *harness) code(c *client, body proto.Message) pb.Code {
	h.t.Helper()
	return h.do(c, body).GetResult().GetCode()
}

// mustOK fails unless the request succeeded.
func (h *harness) mustOK(c *client, body proto.Message) *pb.ServerMessage {
	h.t.Helper()
	m := h.do(c, body)
	if r := m.GetResult(); r != nil && r.Code != pb.Code_CODE_OK {
		h.t.Fatalf("request %T failed: %v", body, r)
	}
	return m
}

// newChannel creates a permanent channel as the root-ACL superuser helper.
func (h *harness) newChannel(by *client, parent model.ChannelID, name string) model.ChannelID {
	h.t.Helper()
	m := h.mustOK(by, &pb.ChannelCreate{Parent: uint32(parent), Name: name})
	return model.ChannelID(m.GetResult().ChannelId)
}

// admin makes c a superuser (bypassing ACLs).
func (h *harness) admin(c *client) { c.superUser = true; h.a.perms.InvalidateSession(c.session) }

// userStates returns the UserState deltas about session s.
func userStates(msgs []*pb.ServerMessage, s model.SessionID) []*pb.UserState {
	var out []*pb.UserState
	for _, m := range msgs {
		if us := m.GetUserState(); us != nil && us.Session == uint32(s) {
			out = append(out, us)
		}
	}
	return out
}

func ctxT(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	return ctx
}

func contextWithCancel() (context.Context, context.CancelFunc) {
	return context.WithCancel(context.Background())
}
