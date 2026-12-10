package libneo

import (
	"crypto/x509"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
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
	RecvMonoNs uint64 // monotonic receive time (MonoNow)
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

// DefaultClientName is Hello.client_name when ClientConfig has none.
const DefaultClientName = "Mumble Neo for Mac"

// Client is one neo_client_new handle's state.
type Client struct {
	sink Sink
	cfg  *lnpb.ClientConfig

	logLevel atomic.Int32 // lnpb.LogLevel; events below it are not sent
	dropped  atomic.Uint64

	// closeMu orders sends on queue and in-flight Sink calls against Close:
	// both happen under the read lock, Close takes the write lock to mark
	// the client closed. It is never held across a Sink call. closing is
	// closed first, so that postWait's waiters let go of the read lock.
	closeMu     sync.RWMutex
	closed      bool
	closing     chan struct{}
	closingOnce sync.Once
	queue       chan event
	inflight    sync.WaitGroup
	done        chan struct{} // closed when the dispatcher goroutine returns

	// The connection (reconnect.go). runMu serialises Connect, Disconnect
	// and RetryNow; mu guards run and sess.
	runMu sync.Mutex
	mu    sync.Mutex
	run   *runner
	sess  atomic.Pointer[session] // the synced session, nil otherwise

	reqSeq atomic.Uint32 // request ids, shared by the app's and the core's requests
	blobs  blobs
	cam    camState // camera video (camera.go)

	knobs knobs
}

// knobs are timings and trust roots tests shorten or replace; the zero value
// is production's.
type knobs struct {
	// rootCAs replaces the system roots for the HTTPS and relay certificate
	// check (tests use an empty pool, so the dev certificate is untrusted
	// without reaching the platform verifier).
	rootCAs *x509.CertPool
	// relayDelay: how long QUIC dials alone before the relay joins (2.5 s).
	relayDelay time.Duration
	// pingEvery: the ping interval (5 s); statsEvery: the Stats interval (1 s).
	pingEvery, statsEvery time.Duration
	// backoff: the wait before reconnect n (backoffDelay).
	backoff func(n int) time.Duration
	// stepTimeout bounds each handshake step and the info fetch (15 s).
	stepTimeout time.Duration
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
		sink:    sink,
		cfg:     &c,
		closing: make(chan struct{}),
		queue:   make(chan event, EventQueueSize),
		done:    make(chan struct{}),
	}
	cl.blobs.init()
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

// nextReq allocates a request id (never 0).
func (c *Client) nextReq() uint32 {
	for {
		if r := c.reqSeq.Add(1); r != 0 {
			return r
		}
	}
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

// Close stops the client: no event, voice or sign call reaches the Sink
// after it returns, and it waits for the ones in flight. Undelivered events
// are discarded. It must not be called from inside a Sink call. Closing
// twice is harmless. A connection still running is stopped first (without
// the IDLE Status Disconnect posts; neo_client_free calls Disconnect anyway).
func (c *Client) Close() {
	c.runMu.Lock()
	c.stopRun()
	c.runMu.Unlock()
	c.closeMu.Lock()
	if c.closed {
		c.closeMu.Unlock()
		<-c.done
		return
	}
	c.closeMu.Unlock()
	// Release postWait's waiters (they hold the read lock) before taking
	// the write lock for good.
	c.closingOnce.Do(func() { close(c.closing) })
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
