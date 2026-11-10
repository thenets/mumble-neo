package libneo

import (
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/mumble-neo/server/internal/libneo/lnpb"
)

// VoiceFrame is one received voice frame as on_voice gets it (neo_voice_frame
// in libneo.h). Opus and Pos are valid only during the Sink.Voice call.
type VoiceFrame struct {
	Sender  uint32 // the sender's session id
	Context uint8  // why we hear it: 0 normal, 1 shout, 2 whisper, 3 listen, 31 loopback
	Flags   uint8  // VoiceTerminator, VoicePositional
	Seq     uint16 // in 10 ms units, +2 per frame
	// Pos is x, y, z in metres when Flags has VoicePositional, else nil.
	Pos        *[3]float32
	Opus       []byte // the decrypted Opus packet (empty for a terminator)
	RecvMonoNs uint64 // monotonic receive time
	ViaStream  bool   // arrived on the reliable fallback stream, not as a datagram
}

// Sink is the C side of a client: cmd/libneo implements it with the
// neo_callbacks the app passed to neo_client_new. Its methods must not block
// and must not call back into the client.
type Sink interface {
	// Event delivers one event; payload is the protobuf message for kind
	// (lnpb.EventKind) and is valid only during the call.
	Event(kind int32, payload []byte)
	// Voice delivers one received voice frame, possibly from several
	// goroutines at once.
	Voice(f *VoiceFrame)
	// Sign signs msg with the identity key (P-256, ECDSA over SHA-256) and
	// returns the 64-byte r||s signature.
	Sign(msg []byte) ([]byte, error)
}

// ErrClientClosed is returned by calls on a client that is being freed.
var ErrClientClosed = errors.New("libneo: client closed")

type event struct {
	kind    int32
	payload []byte
}

// Client is one neo_client_new handle's state.
type Client struct {
	sink Sink
	cfg  *lnpb.ClientConfig

	logLevel atomic.Int32 // lnpb.LogLevel; events below it are not sent
	dropped  atomic.Uint64

	// closeMu orders sends on queue and in-flight Sink calls against Close:
	// both happen under the read lock, Close takes the write lock to mark
	// the client closed. It is never held across a Sink call.
	closeMu  sync.RWMutex
	closed   bool
	queue    chan event
	inflight sync.WaitGroup
	done     chan struct{} // closed when the dispatcher goroutine returns
}

// NewClient parses cfg (an lnpb.ClientConfig) and starts the client's
// dispatcher. Its first event is a Status in PHASE_IDLE, which proves the
// whole path (C callback, dispatcher, protobuf) to the app.
func NewClient(cfg []byte, sink Sink) (*Client, error) {
	if sink == nil {
		return nil, errors.New("libneo: no callbacks")
	}
	var c lnpb.ClientConfig
	if err := proto.Unmarshal(cfg, &c); err != nil {
		return nil, fmt.Errorf("libneo: ClientConfig: %w", err)
	}
	cl := &Client{
		sink:  sink,
		cfg:   &c,
		queue: make(chan event, EventQueueSize),
		done:  make(chan struct{}),
	}
	lvl := c.GetLogLevel()
	if lvl == lnpb.LogLevel_LOG_LEVEL_UNSPECIFIED {
		lvl = lnpb.LogLevel_LOG_LEVEL_INFO
	}
	cl.logLevel.Store(int32(lvl))
	go cl.dispatch()
	cl.PostMessage(EventStatus, &lnpb.Status{Phase: lnpb.Phase_PHASE_IDLE})
	return cl, nil
}

// Config is the ClientConfig the client was created with. Callers must not
// modify it.
func (c *Client) Config() *lnpb.ClientConfig { return c.cfg }

// Post queues one event for the dispatcher. It never blocks: when the queue
// is full the event is dropped and counted. It reports whether the event was
// queued.
func (c *Client) Post(kind int32, payload []byte) bool {
	c.closeMu.RLock()
	defer c.closeMu.RUnlock()
	if c.closed {
		return false
	}
	select {
	case c.queue <- event{kind, payload}:
		return true
	default:
		c.dropped.Add(1)
		return false
	}
}

// PostMessage marshals m and queues it as an event of the given kind.
func (c *Client) PostMessage(kind int32, m proto.Message) bool {
	b, err := proto.Marshal(m)
	if err != nil {
		return false
	}
	return c.Post(kind, b)
}

// EventsDropped is how many events the full queue has refused so far.
func (c *Client) EventsDropped() uint64 { return c.dropped.Load() }

// SetLogLevel changes the lowest level of Log events delivered.
func (c *Client) SetLogLevel(level int32) error {
	if _, ok := lnpb.LogLevel_name[level]; !ok || level == int32(lnpb.LogLevel_LOG_LEVEL_UNSPECIFIED) {
		return fmt.Errorf("libneo: log level %d", level)
	}
	c.logLevel.Store(level)
	return nil
}

// Logf queues a Log event when level is at or above the client's log level.
func (c *Client) Logf(level lnpb.LogLevel, subsystem, format string, args ...any) {
	if int32(level) < c.logLevel.Load() {
		return
	}
	c.PostMessage(EventLog, logEvent(level, subsystem, fmt.Sprintf(format, args...)))
}

// DebugEcho queues a Log event "echo: text" whatever the log level: the
// hello app and the tests use it to see a round trip through the dispatcher.
func (c *Client) DebugEcho(text string) bool {
	return c.PostMessage(EventLog, logEvent(lnpb.LogLevel_LOG_LEVEL_INFO, "abi", "echo: "+text))
}

func logEvent(level lnpb.LogLevel, subsystem, msg string) *lnpb.Log {
	return &lnpb.Log{Level: level, Subsystem: subsystem, Message: msg, TimeUnixUs: time.Now().UnixMicro()}
}

// enter marks one Sink call in flight, unless the client is closed.
func (c *Client) enter() bool {
	c.closeMu.RLock()
	defer c.closeMu.RUnlock()
	if c.closed {
		return false
	}
	c.inflight.Add(1)
	return true
}

// CallVoice delivers a received frame to the Sink from the calling goroutine,
// unless the client is closing. It reports whether the frame was delivered.
func (c *Client) CallVoice(f *VoiceFrame) bool {
	if !c.enter() {
		return false
	}
	defer c.inflight.Done()
	c.sink.Voice(f)
	return true
}

// Sign asks the Sink to sign msg with the identity key.
func (c *Client) Sign(msg []byte) ([]byte, error) {
	if !c.enter() {
		return nil, ErrClientClosed
	}
	defer c.inflight.Done()
	sig, err := c.sink.Sign(msg)
	if err != nil {
		return nil, err
	}
	if len(sig) != 64 {
		return nil, fmt.Errorf("libneo: signature is %d bytes, want 64", len(sig))
	}
	return sig, nil
}

// dispatch delivers queued events in order until Close.
func (c *Client) dispatch() {
	defer close(c.done)
	var reported uint64
	for ev := range c.queue {
		c.deliver(ev)
		if d := c.dropped.Load(); d != reported && len(c.queue) == 0 {
			// The queue has drained: say how many events were lost, straight
			// from here (a queued Log could be dropped too).
			reported = d
			if b, err := proto.Marshal(logEvent(lnpb.LogLevel_LOG_LEVEL_WARN, "abi",
				fmt.Sprintf("event queue was full: %d event(s) dropped so far", d))); err == nil {
				c.deliver(event{EventLog, b})
			}
		}
	}
}

func (c *Client) deliver(ev event) {
	if !c.enter() {
		return
	}
	defer c.inflight.Done()
	defer func() {
		// A panic on the Go side of a callback must not kill the dispatcher
		// (a panic in C code is not recoverable anyway).
		_ = recover()
	}()
	c.sink.Event(ev.kind, ev.payload)
}

// Close stops the client: no event, voice or sign call reaches the Sink
// after it returns, and it waits for the ones in flight. Undelivered events
// are discarded. It must not be called from inside a Sink call. Closing
// twice is harmless.
func (c *Client) Close() {
	c.closeMu.Lock()
	if c.closed {
		c.closeMu.Unlock()
		<-c.done
		return
	}
	c.closed = true
	close(c.queue)
	c.closeMu.Unlock()
	c.inflight.Wait()
	<-c.done
}
