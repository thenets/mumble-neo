// Package relay bridges a browser screen-share session to a Mumble server.
//
// It holds two Mumble clients -- one acting as the sharer, one as the viewer --
// and moves opaque payload between them:
//
//	browser --WebSocket--> relay --plugin message--> murmur --> relay --WebSocket--> browser
//
// The relay never decodes a frame. It splits it to fit Mumble's 1000 byte limit,
// paces the messages to the server's rate limit, addresses them to explicit
// recipients, and reassembles on the far side. That opacity is the same discipline
// the audio path already uses.
//
// Keeping it dumb is what makes the PoC able to answer a real question: does the
// mechanism work at all, and what does it cost, independently of any product
// design we might layer on top.
package relay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"

	"github.com/mumble-neo/gateway/internal/mumble"
	"github.com/mumble-neo/gateway/poc/screenshare/pacer"
	"github.com/mumble-neo/gateway/poc/screenshare/payload"
	"github.com/mumble-neo/gateway/poc/screenshare/recipients"
)

// Config configures the relay.
type Config struct {
	// MumbleAddr is the server both clients connect to.
	MumbleAddr string
	// SharerName and ViewerName are the Mumble usernames for the two clients.
	SharerName string
	ViewerName string
	// MessageLimit and MessageBurst must match the server's pluginmessagelimit
	// and pluginmessageburst, or the sender will outrun it.
	MessageLimit int
	MessageBurst int
	// DataID is the plugin discriminator. Mumble drops messages without one.
	DataID string
	Log    *slog.Logger
}

// Stats are the counters the PoC reports, and most of what its assertions are
// made of.
type Stats struct {
	// MessagesSent is how many plugin messages the sharer actually sent. The
	// fan-out test asserts this does not grow with the number of viewers.
	MessagesSent uint64 `json:"messagesSent"`
	// MessagesSuppressed is how many the pacer refused, i.e. frames the server
	// would have dropped.
	MessagesSuppressed uint64 `json:"messagesSuppressed"`
	// MessagesReceived counts chunks arriving at the viewer.
	MessagesReceived uint64 `json:"messagesReceived"`
	// FramesCompleted counts fully reassembled frames.
	FramesCompleted uint64 `json:"framesCompleted"`
	// FramesAbandoned counts partial frames discarded because a newer one
	// arrived. This is the "replace, never queue" policy showing up.
	FramesAbandoned uint64 `json:"framesAbandoned"`
	// FramesSkipped counts frames the pacer refused whole, rather than sending
	// some of their chunks and stranding the receiver.
	FramesSkipped uint64 `json:"framesSkipped"`
	// BytesRelayed is total payload moved server-side.
	BytesRelayed uint64 `json:"bytesRelayed"`
	// ViewerCount is how many browser viewers are attached.
	ViewerCount int `json:"viewerCount"`
	// SharerSession and ViewerSession are the Mumble session ids, so a test can
	// confirm the sharer is addressing the right recipient.
	SharerSession uint32 `json:"sharerSession"`
	ViewerSession uint32 `json:"viewerSession"`
	SharerChannel uint32 `json:"sharerChannel"`
}

// Relay is the bridge.
type Relay struct {
	cfg Config
	log *slog.Logger

	sharer *mumble.Client
	viewer *mumble.Client

	packer  *pacer.Pacer
	dataID  string
	peers   []recipients.Peer
	peersMu sync.RWMutex

	statsMu sync.Mutex
	stats   Stats

	// rea rebuilds frames from the chunks that arrive at the viewer.
	rea reassembler

	// viewerConns receive reassembled frames.
	viewerConns map[*websocket.Conn]struct{}
	connsMu     sync.RWMutex

	// sharerConn is the browser sending frames, if any.
	sharerConnMu sync.Mutex
	sharerConn   *websocket.Conn

	stopped atomic.Bool
}

// New connects both Mumble clients and starts the plumbing.
func New(ctx context.Context, cfg Config) (*Relay, error) {
	if cfg.MessageLimit <= 0 {
		cfg.MessageLimit = pacer.DefaultLimit
	}
	if cfg.MessageBurst <= 0 {
		cfg.MessageBurst = pacer.DefaultBurst
	}
	if cfg.DataID == "" {
		cfg.DataID = "mumble-neo/screenshare"
	}
	if cfg.Log == nil {
		cfg.Log = slog.Default()
	}

	sharer, err := dial(ctx, cfg, cfg.SharerName)
	if err != nil {
		return nil, fmt.Errorf("sharer: %w", err)
	}
	viewer, err := dial(ctx, cfg, cfg.ViewerName)
	if err != nil {
		_ = sharer.Close()
		return nil, fmt.Errorf("viewer: %w", err)
	}

	r := &Relay{
		cfg:         cfg,
		log:         cfg.Log,
		sharer:      sharer,
		viewer:      viewer,
		packer:      pacer.New(cfg.MessageLimit, cfg.MessageBurst, time.Now),
		dataID:      cfg.DataID,
		viewerConns: map[*websocket.Conn]struct{}{},
	}

	go r.drain(sharer.Events())
	go r.drain(viewer.Events())
	go r.refreshRoster(ctx)

	return r, nil
}

func dial(ctx context.Context, cfg Config, name string) (*mumble.Client, error) {
	c, err := mumble.Dial(ctx, mumble.Config{
		Address:            cfg.MumbleAddr,
		Username:           name,
		InsecureSkipVerify: true,
		Log:                cfg.Log.With("client", name),
	})
	if err != nil {
		return nil, err
	}
	return c, nil
}

// refreshRoster keeps the peer list current so recipient selection sees live
// sessions rather than a snapshot taken at startup.
func (r *Relay) refreshRoster(ctx context.Context) {
	t := time.NewTicker(500 * time.Millisecond)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		peers := make([]recipients.Peer, 0, 8)
		for _, u := range r.sharer.Users() {
			peers = append(peers, recipients.Peer{
				Session:   u.Session,
				Channel:   u.ChannelID,
				Connected: true,
			})
		}
		r.peersMu.Lock()
		r.peers = peers
		r.peersMu.Unlock()

		r.statsMu.Lock()
		r.stats.SharerSession = r.sharer.Self().Session
		r.stats.ViewerSession = r.viewer.Self().Session
		r.stats.SharerChannel = r.sharer.Self().ChannelID
		r.statsMu.Unlock()
	}
}

// drain forwards Mumble events into the relay. It never returns before the client
// closes.
func (r *Relay) drain(events <-chan mumble.Event) {
	for ev := range events {
		if pm, ok := ev.(mumble.PluginMessage); ok {
			r.onIncoming(pm)
		}
	}
}

// onIncoming handles a plugin message addressed to one of our clients.
func (r *Relay) onIncoming(pm mumble.PluginMessage) {
	// Only the viewer client should be receiving; a message arriving at the
	// sharer means something is mis-addressed.
	r.statsMu.Lock()
	r.stats.MessagesReceived++
	r.stats.BytesRelayed += uint64(len(pm.Data))
	r.statsMu.Unlock()

	frame, err := r.assemble(pm.Data)
	if err != nil {
		r.log.Debug("discarding chunk", "error", err)
		return
	}

	r.broadcastViewer(frame)
}

// assemble rebuilds a frame from its chunks. The partial-frame policy lives in
// reassembler, which has its own tests.
func (r *Relay) assemble(raw []byte) (payload.Frame, error) {
	c, err := payload.Unmarshal(raw)
	if err != nil {
		return payload.Frame{}, err
	}
	return r.rea.Add(c)
}

// SendFrame splits a frame and relays it, one plugin message per chunk.
//
// The pacer gates every message, so a frame that cannot be sent in full is
// abandoned rather than partially delivered: a viewer reassembling half a frame
// would show corruption, and the next frame is only a moment away.
func (r *Relay) SendFrame(f payload.Frame) error {
	r.peersMu.RLock()
	peers := r.peers
	r.peersMu.RUnlock()

	targets := recipients.Select(peers, r.sharer.Self().Session, r.sharer.Self().ChannelID)
	if !recipients.HasRecipients(targets) {
		// The viewer must always be addressable or the PoC proves nothing.
		if r.viewer.Self().Session != 0 {
			targets = []uint32{r.viewer.Self().Session}
		} else {
			return errors.New("relay: no recipients; the Mumble server has no broadcast form")
		}
	}

	parts, err := payload.Split(f, payload.MaxData)
	if err != nil {
		return err
	}

	// Reserve the whole frame up front. Sending some chunks and then being
	// refused the rest leaves the receiver holding a partial frame forever, so
	// the whole frame's rate budget is spent for nothing; skipping the frame
	// cleanly is strictly better.
	if !r.packer.AllowN(len(parts)) {
		r.statsMu.Lock()
		r.stats.MessagesSuppressed += uint64(len(parts))
		r.stats.FramesSkipped++
		r.statsMu.Unlock()
		r.log.Debug("pacer skipped a whole frame", "chunks", len(parts))
		return nil
	}

	for i, part := range parts {
		if err := r.sharer.SendPluginMessage(targets, r.dataID, part); err != nil {
			// The reservation is spent either way, so nothing is returned here.
			return fmt.Errorf("relay: send chunk %d/%d: %w", i+1, len(parts), err)
		}
		r.statsMu.Lock()
		r.stats.MessagesSent++
		r.stats.BytesRelayed += uint64(len(part))
		r.statsMu.Unlock()
	}
	return nil
}

// AttachSharer registers the browser that sends frames.
func (r *Relay) AttachSharer(conn *websocket.Conn) {
	r.sharerConnMu.Lock()
	r.sharerConn = conn
	r.sharerConnMu.Unlock()
}

// DetachSharer unregisters the sending browser.
func (r *Relay) DetachSharer(conn *websocket.Conn) {
	r.sharerConnMu.Lock()
	if r.sharerConn == conn {
		r.sharerConn = nil
	}
	r.sharerConnMu.Unlock()
}

// AttachViewer registers a browser that displays frames.
func (r *Relay) AttachViewer(conn *websocket.Conn) {
	r.connsMu.Lock()
	r.viewerConns[conn] = struct{}{}
	n := len(r.viewerConns)
	r.connsMu.Unlock()

	r.statsMu.Lock()
	r.stats.ViewerCount = n
	r.statsMu.Unlock()
}

func (r *Relay) DetachViewer(conn *websocket.Conn) {
	r.connsMu.Lock()
	delete(r.viewerConns, conn)
	n := len(r.viewerConns)
	r.connsMu.Unlock()

	r.statsMu.Lock()
	r.stats.ViewerCount = n
	r.statsMu.Unlock()
}

// broadcastViewer sends a completed frame to every attached viewer as one binary
// websocket message. There is no codec involvement: the bytes go out exactly as
// they arrived from Mumble.
func (r *Relay) broadcastViewer(f payload.Frame) {
	msg := struct {
		Type   string `json:"type"`
		Seq    uint16 `json:"seq"`
		Width  uint16 `json:"width"`
		Height uint16 `json:"height"`
		Codec  string `json:"codec"`
		Size   int    `json:"size"`
	}{Type: "frame", Seq: f.Sequence, Width: f.Width, Height: f.Height,
		Codec: f.Codec.String(), Size: len(f.Data)}

	// The wire format is a JSON header line, a newline, then the image bytes
	// exactly as they arrived from Mumble. The newline is what separates the two
	// without a length prefix, and it must be present on both send paths -- an
	// earlier version omitted it here and every viewer failed to parse.
	header, err := json.Marshal(msg)
	if err != nil {
		r.log.Warn("encoding frame header failed", "error", err)
		return
	}

	r.connsMu.RLock()
	conns := make([]*websocket.Conn, 0, len(r.viewerConns))
	for c := range r.viewerConns {
		conns = append(conns, c)
	}
	r.connsMu.RUnlock()

	out := make([]byte, 0, len(header)+1+len(f.Data))
	out = append(out, header...)
	out = append(out, '\n')
	out = append(out, f.Data...)

	for _, c := range conns {
		if err := c.WriteMessage(websocket.BinaryMessage, out); err != nil {
			r.log.Debug("viewer write failed", "error", err)
		}
	}
}

// Stats returns a snapshot of the counters.
func (r *Relay) Stats() Stats {
	completed, abandoned := r.rea.Counts()

	r.statsMu.Lock()
	defer r.statsMu.Unlock()
	s := r.stats
	s.FramesCompleted = completed
	s.FramesAbandoned = abandoned
	return s
}

// ViewerCount reports how many browser viewers are attached.
func (r *Relay) ViewerCount() int {
	r.connsMu.RLock()
	defer r.connsMu.RUnlock()
	return len(r.viewerConns)
}

// ResetCounters clears the statistics, so a test can measure a specific phase --
// notably the fan-out test, which needs the sender's message count for one viewer
// and then for several.
func (r *Relay) ResetCounters() {
	r.statsMu.Lock()
	defer r.statsMu.Unlock()
	r.stats.MessagesSent = 0
	r.stats.MessagesSuppressed = 0
	r.stats.MessagesReceived = 0
	r.stats.BytesRelayed = 0
	r.stats.FramesSkipped = 0
	r.rea.Reset()
	r.packer.Reset()
}

// Close shuts both Mumble clients down.
func (r *Relay) Close() error {
	if r.stopped.Swap(true) {
		return nil
	}
	err := r.sharer.Close()
	if e := r.viewer.Close(); err == nil {
		err = e
	}
	return err
}

// Sessions reports the two Mumble session ids, for assertions.
func (r *Relay) Sessions() (sharer, viewer uint32) {
	return r.sharer.Self().Session, r.viewer.Self().Session
}
