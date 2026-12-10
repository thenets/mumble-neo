// Package state is the single-goroutine actor that owns every piece of
// server state: connected sessions, channels (temporary ones included),
// links, ACLs, groups, voice targets, listeners, bans and registrations.
//
// Sessions talk to it only through Commands on a bounded inbox; it talks
// back only through Conn (non-blocking frame enqueue). After each inbox
// drain it publishes a voice.Snapshot for the datagram hot path and, when
// screen shares changed, a video.Input for the screen sharing relay.
//
// Layout:
//   - state.go (this file: Options, Conn, Command/Event types, Status) and
//     dispatch.go (ClientMessage -> handler) are the package's contract.
//   - actor.go, snapshot.go, helpers.go, model.go: the actor core.
//   - handle_<feature>.go (+ <feature>_support.go): one file per feature
//     (auth, users, channels, text, voice targets, ACL, bans,
//     registration, blobs, stats, plugin, screenshare, settings).
package state

import (
	"fmt"
	"log/slog"
	"net/netip"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/monitor"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/store"
	"github.com/thenets/mumble-neo/server/internal/video"
	"github.com/thenets/mumble-neo/server/internal/voice"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Options configures an Actor.
type Options struct {
	Config *config.Config
	Store  store.Store
	Router *voice.Router
	// Video is the screen sharing relay (nil: shares are tracked but not
	// published, as in state tests).
	Video *video.Relay
	// Transcode: shares get a transcoded layer (ScreenShareInfo.layers,
	// ServerConfig.screen_share.transcode). The session layer sets it when
	// the relay has a transcoder factory (video.Relay.Transcoding).
	Transcode bool
	// Monitor, if set, feeds ServerStatusGet (load, traffic, problems);
	// without it the status has only what the actor knows.
	Monitor *monitor.Monitor
	// ServerID is the 16-byte installation id (store.MetaServerID).
	ServerID []byte
	Logger   *slog.Logger
	// Now defaults to time.Now (tests inject a clock).
	Now func() time.Time
	// InboxSize bounds the command inbox (default 1024).
	InboxSize int
	// Observer, if set, is called on the actor goroutine for every Event.
	// It must not block or call back into the actor.
	Observer func(Event)
}

// Conn is the actor's handle on one connected session. The session package
// implements it.
type Conn interface {
	// Send enqueues one encoded ServerMessage frame (wire.AppendFrame output;
	// the actor may pass the same slice to many Conns, so it must not be
	// modified). It never blocks: false means the outbound queue is full,
	// and the actor removes the session with REMOVE_REASON_SLOW_CONSUMER.
	Send(frame []byte) bool
	// Voice is the session's voice sink, placed into voice.Snapshot routes.
	Voice() voice.Sink
	// Video is the session's screen sharing sink, placed into the relay's
	// snapshot for shares it watches.
	Video() video.Sink
	// Stats are the session's transport counters (for Pong / UserStats).
	Stats() ConnStats
	// Close flushes queued frames (best effort, bounded) and closes the
	// session with code. Safe to call more than once.
	Close(code wire.CloseCode, msg string)
}

// ConnStats are per-session transport counters kept by the session layer.
type ConnStats struct {
	DatagramsRecv uint32
	DatagramsLost uint32
	RTT           time.Duration
	BytesPerSec   uint32 // current voice bandwidth from this client
}

// Command is anything the actor's inbox accepts.
type Command interface{ command() }

// Join asks to admit an authenticated connection. The session layer has
// already completed Hello/ServerHello, read Authenticate and verified the
// signature over the transcript; the actor does every other check in the
// documented order (bans, link code / bootstrap token, registered, password,
// registered-only, username, max users), then either answers Done with a
// Reject or registers the session, sends the snapshot (ServerConfig,
// ChannelStates parents-first, UserStates, ServerSync) through Conn and
// answers Done with the new SessionID.
type Join struct {
	Conn        Conn
	Hello       *pb.Hello
	Auth        *pb.Authenticate
	Fingerprint model.Fingerprint
	PublicKey   []byte // DER SPKI
	// E2eeKey is the verified end-to-end encryption agreement key
	// (identity_spki filled in), published in the session's UserState.
	E2eeKey *pb.E2EeKey
	Addr    netip.Addr
	// Bridged marks a classic Mumble client connected through the server's
	// bridge (transport.IsBridged), published as UserState.bridged. The
	// session layer sets it from the transport session, never from a
	// client message.
	Bridged bool
	// Transport is how the session reaches the server (QUIC, the WebSocket
	// relay or the classic bridge), reported in UserStats.transport. Set by
	// the session layer from the transport session.
	Transport pb.SessionTransport
	// Done receives exactly one JoinResult (buffered by the sender).
	Done chan<- JoinResult
}

// JoinResult answers a Join. Exactly one of Session != 0, Reject != nil,
// Err != nil holds.
type JoinResult struct {
	Session model.SessionID
	Reject  *pb.Reject
	Err     error
}

// Request is one ClientMessage from an admitted session.
type Request struct {
	Session model.SessionID
	Msg     *pb.ClientMessage
}

// Leave removes a session (connection closed, timed out, or protocol error
// detected by the session layer).
type Leave struct {
	Session model.SessionID
	Reason  pb.RemoveReason
	Message string
}

// BlobUploaded tells the actor a blob upload stream finished and the blob is
// already in the store; the actor applies it (avatar, comment, channel
// description; attachments only need recording) and answers Done.
type BlobUploaded struct {
	Session model.SessionID
	Put     *pb.BlobPut
	Hash    model.Hash
	// Fresh: the upload created the blob (it was not stored before), so
	// the actor deletes it again when it refuses the upload and nothing
	// else uses it.
	Fresh bool
	Done  chan<- *pb.Result
}

// BlobCheck asks the actor, before an upload's body is read, whether the
// session may upload a blob for put's purpose and target (the permission
// rules BlobUploaded applies). Done gets a Result, CODE_OK when allowed.
type BlobCheck struct {
	Session model.SessionID
	Put     *pb.BlobPut
	Done    chan<- *pb.Result
}

// Inspect asks for a summary (for /healthz and tests).
type Inspect struct {
	Done chan<- Summary
}

// Summary is the answer to Inspect.
type Summary struct {
	Sessions     int
	Channels     int
	StateVersion uint64
}

// ShareKeyframe is the video relay asking for a KeyframeRequest for client
// layer Layer to the sharer of Share (a viewer fell behind, lost a stream,
// was switched to the layer, or the transcoder started on it); the actor
// coalesces them to one per second per share and layer.
type ShareKeyframe struct {
	Share uint32
	Layer int
}

// ShareStruckOut is the video relay reporting that Share sent
// video.StrikeLimit invalid GOPs within video.StrikeWindow; the actor ends
// the share.
type ShareStruckOut struct{ Share uint32 }

func (*Join) command()           {}
func (*ShareKeyframe) command()  {}
func (*ShareStruckOut) command() {}
func (*Request) command()        {}
func (*Leave) command()          {}
func (*BlobUploaded) command()   {}
func (*BlobCheck) command()      {}
func (*Inspect) command()        {}

// Event is published to Options.Observer.
type Event interface{ event() }

// SessionJoined: a session finished sync.
type SessionJoined struct {
	Session model.SessionID
	Name    string
}

// SessionLeft: a session was removed.
type SessionLeft struct {
	Session model.SessionID
	Reason  pb.RemoveReason
}

// StateChanged: state_version advanced (once per drain at most).
type StateChanged struct{ Version uint64 }

func (SessionJoined) event() {}
func (SessionLeft) event()   {}
func (StateChanged) event()  {}

// Status is a handler's failure. A nil *Status means success.
type Status struct {
	Code       pb.Code
	Permission model.Perm
	Channel    model.ChannelID
	Session    model.SessionID
	Message    string
}

func (s *Status) Error() string { return fmt.Sprintf("%s: %s", s.Code, s.Message) }

// result converts the status to a Result message.
func (s *Status) result() *pb.Result {
	return &pb.Result{
		Code:       s.Code,
		Permission: uint64(s.Permission),
		ChannelId:  uint32(s.Channel),
		Session:    uint32(s.Session),
		Message:    s.Message,
	}
}

// statusf builds a Status with a formatted message.
func statusf(code pb.Code, format string, a ...any) *Status {
	return &Status{Code: code, Message: fmt.Sprintf(format, a...)}
}

// denied is PERMISSION_DENIED for perm in ch.
func denied(perm model.Perm, ch model.ChannelID) *Status {
	return &Status{Code: pb.Code_CODE_PERMISSION_DENIED, Permission: perm, Channel: ch,
		Message: fmt.Sprintf("permission denied: %s", perm)}
}

// unimplemented is the answer to a ClientMessage case dispatch does not know
// (a client newer than this server), so the request fails cleanly instead
// of hanging.
func unimplemented(what string) *Status {
	return &Status{Code: pb.Code_CODE_UNIMPLEMENTED, Message: what + " is not implemented yet"}
}
