package state

// Wave 2 (agent 8: state/ session/ ratelimit/) owns this file. Wave 0 left a
// working skeleton: the inbox loop, client registry, frame sending and
// removal. Extend it; keep Options/Conn/Command semantics from state.go.

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/mumble-neo/server/internal/acl"
	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/pb"
	"github.com/mumble-neo/server/internal/wire"
)

// ErrStopped is returned by Submit after Run has returned.
var ErrStopped = errors.New("state: actor stopped")

// Actor owns all server state. Create with New, start with Run.
type Actor struct {
	opts    Options
	inbox   chan Command
	stopped chan struct{}

	// Everything below is touched only by the Run goroutine.
	clients     map[model.SessionID]*client
	nextSession model.SessionID
	version     uint64
	dirty       bool // state_version advanced during this drain
	perms       *acl.Cache
	// slow are clients whose queue overflowed during this drain; they are
	// removed in afterDrain so a broadcast never recurses into another.
	slow []*client
}

// client is the actor's record of one admitted session.
type client struct {
	session     model.SessionID
	conn        Conn
	name        string
	fingerprint model.Fingerprint
	userID      model.UserID
	channel     model.ChannelID
	tokens      []string
	superUser   bool
	joined      time.Time
	slow        bool
}

// New validates opts and builds an actor (it does not start it).
func New(opts Options) (*Actor, error) {
	if opts.Config == nil || opts.Store == nil || opts.Router == nil {
		return nil, errors.New("state: Config, Store and Router are required")
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.InboxSize <= 0 {
		opts.InboxSize = 1024
	}
	return &Actor{
		opts:        opts,
		inbox:       make(chan Command, opts.InboxSize),
		stopped:     make(chan struct{}),
		clients:     map[model.SessionID]*client{},
		nextSession: 1,
		perms:       acl.NewCache(),
	}, nil
}

// Submit enqueues cmd, blocking while the inbox is full.
func (a *Actor) Submit(ctx context.Context, cmd Command) error {
	select {
	case a.inbox <- cmd:
		return nil
	case <-a.stopped:
		return ErrStopped
	case <-ctx.Done():
		return ctx.Err()
	}
}

// TrySubmit enqueues cmd without blocking; false if the inbox is full or the
// actor stopped.
func (a *Actor) TrySubmit(cmd Command) bool {
	select {
	case <-a.stopped:
		return false
	default:
	}
	select {
	case a.inbox <- cmd:
		return true
	default:
		return false
	}
}

// Run processes commands until ctx is cancelled, then removes every session
// with REMOVE_REASON_SHUTDOWN.
func (a *Actor) Run(ctx context.Context) error {
	defer close(a.stopped)
	// TODO(Wave 2): load channels, links, ACLs, bans from the store; start
	// timers (temporary channel cleanup, last-seen batching).
	for {
		select {
		case <-ctx.Done():
			for _, c := range a.clients {
				a.remove(c, pb.RemoveReason_REMOVE_REASON_SHUTDOWN, "server shutting down",
					wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_SHUTDOWN))
			}
			return nil
		case cmd := <-a.inbox:
			a.handle(cmd)
			// Drain whatever else is queued before publishing once.
			for n := len(a.inbox); n > 0; n-- {
				a.handle(<-a.inbox)
			}
			a.afterDrain()
		}
	}
}

func (a *Actor) handle(cmd Command) {
	switch c := cmd.(type) {
	case *Join:
		a.handleJoin(c)
	case *Request:
		if cl, ok := a.clients[c.Session]; ok {
			a.dispatch(cl, c.Msg)
		}
	case *Leave:
		if cl, ok := a.clients[c.Session]; ok {
			a.remove(cl, c.Reason, c.Message, wire.RemoveCode(c.Reason))
		}
	case *BlobUploaded:
		c.Done <- a.handleBlobUploaded(c)
	case *Inspect:
		c.Done <- Summary{Sessions: len(a.clients), StateVersion: a.version}
	default:
		a.opts.Logger.Error("state: unknown command", "type", slog.AnyValue(cmd))
	}
}

// afterDrain publishes the voice snapshot and observer events once per drain.
func (a *Actor) afterDrain() {
	for len(a.slow) > 0 {
		c := a.slow[0]
		a.slow = a.slow[1:]
		a.remove(c, pb.RemoveReason_REMOVE_REASON_SLOW_CONSUMER, "outbound queue full",
			wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_SLOW_CONSUMER))
	}
	if !a.dirty {
		return
	}
	a.dirty = false
	a.publishVoice()
	a.emit(StateChanged{Version: a.version})
}

// bump advances state_version for a delta about to be broadcast.
func (a *Actor) bump() uint64 {
	a.version++
	a.dirty = true
	return a.version
}

func (a *Actor) emit(e Event) {
	if a.opts.Observer != nil {
		a.opts.Observer(e)
	}
}

// sendTo encodes msg with req and enqueues it for one client. A full queue
// marks the client slow; it is removed at the end of the drain.
func (a *Actor) sendTo(c *client, req uint32, msg *pb.ServerMessage) {
	msg.Req = req
	frame, err := wire.EncodeFrame(msg)
	if err != nil {
		a.opts.Logger.Error("state: encode", "err", err)
		return
	}
	a.sendFrame(c, frame)
}

func (a *Actor) sendFrame(c *client, frame []byte) {
	if c.slow {
		return
	}
	if !c.conn.Send(frame) {
		c.slow = true
		a.slow = append(a.slow, c)
	}
}

// broadcast sends one state delta to every client (encoded once).
func (a *Actor) broadcast(msg *pb.ServerMessage) {
	msg.StateVersion = a.bump()
	frame, err := wire.EncodeFrame(msg)
	if err != nil {
		a.opts.Logger.Error("state: encode", "err", err)
		return
	}
	for _, c := range a.clients {
		a.sendFrame(c, frame)
	}
}

// remove drops a client, tells everyone else and closes its connection.
func (a *Actor) remove(c *client, reason pb.RemoveReason, msg string, code wire.CloseCode) {
	if _, ok := a.clients[c.session]; !ok {
		return
	}
	delete(a.clients, c.session)
	a.perms.Forget(c.session)
	c.conn.Close(code, msg)
	a.broadcast(&pb.ServerMessage{Msg: &pb.ServerMessage_UserRemoved{UserRemoved: &pb.UserRemoved{
		Session: uint32(c.session), Reason: reason, Message: msg,
	}}})
	a.emit(SessionLeft{Session: c.session, Reason: reason})
}
