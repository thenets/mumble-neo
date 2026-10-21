package relaymux

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/quic-go/quic-go"
	"github.com/quic-go/webtransport-go"

	"github.com/mumble-neo/server/internal/wire"
)

// Conn is the message transport under a Mux: *websocket.Conn implements it.
type Conn interface {
	Read(ctx context.Context) (websocket.MessageType, []byte, error)
	Write(ctx context.Context, typ websocket.MessageType, p []byte) error
	Close(code websocket.StatusCode, reason string) error
	CloseNow() error
}

var _ Conn = (*websocket.Conn)(nil)

// Role says which end of the relay a Mux is. Client-opened stream ids are
// even, server-opened odd; only the client opens bidirectional streams.
type Role uint8

const (
	Client Role = iota
	Server
)

// Defaults and limits.
const (
	DefaultIdleTimeout = 30 * time.Second
	DefaultKeepAlive   = 10 * time.Second
	// DefaultMaxIncomingStreams bounds the peer's live streams of each type
	// (bidi and uni), as QUIC's MAX_STREAMS does; one more is a protocol
	// error.
	DefaultMaxIncomingStreams = 100
	// MaxDatagramSize is the largest datagram SendDatagram takes: the
	// relay behaves like a QUIC path with a 1200-byte datagram limit.
	MaxDatagramSize = 1200

	// recvLimit caps a stream's unread bytes; the peer passing it is a
	// protocol error (the relay has no per-stream flow control).
	recvLimit = 1 << 20
	// sendBuffer is how many bytes a stream's Write queues before it blocks.
	sendBuffer = 256 << 10
	// chunk is the largest DATA the writer sends at once, so streams take
	// turns and voice and control are never stuck behind a long write.
	chunk = 16 << 10
	// datagramQueue bounds queued outbound and unread inbound datagrams;
	// beyond it they are dropped (voice is better lost than late).
	datagramQueue = 128
	// flushTimeout bounds how long a locally closed session spends writing
	// queued stream data before its CLOSE frame.
	flushTimeout = time.Second
	// closeGrace is when a closing WebSocket is torn down even if the close
	// handshake or the final writes have not finished.
	closeGrace = 3 * time.Second
)

var (
	// ErrConnectionLost is the end error of a session whose WebSocket ended
	// without a CLOSE frame (the network went away, the proxy dropped it).
	ErrConnectionLost = errors.New("relaymux: connection lost")
	// ErrDatagramDropped is returned by SendDatagram when the outbound queue
	// is full.
	ErrDatagramDropped = errors.New("relaymux: datagram queue full, dropped")
	// ErrDatagramTooLarge is returned by SendDatagram above MaxDatagramSize.
	ErrDatagramTooLarge = errors.New("relaymux: datagram too large")
	// ErrBidiNotAllowed is returned by OpenStream on the server side.
	ErrBidiNotAllowed = errors.New("relaymux: only the client opens bidirectional streams")

	errWriteClosed = errors.New("relaymux: write on closed stream")
)

// Config configures a Mux.
type Config struct {
	Role Role
	// IdleTimeout ends the session when no frame at all arrived for this
	// long, with a *quic.IdleTimeoutError like QUIC's (default 30 s).
	IdleTimeout time.Duration
	// KeepAlive is the PING period (default 10 s; negative = never ping).
	KeepAlive time.Duration
	// MaxIncomingStreams bounds the peer's live streams of each type
	// (default DefaultMaxIncomingStreams).
	MaxIncomingStreams int
}

// Mux is one relay session: WebTransport's streams, datagrams and close
// over a Conn. Methods are safe for concurrent use. Errors mirror
// webtransport-go's: a session closed with a code ends with a
// *webtransport.SessionError, a reset or stopped stream fails with a
// *webtransport.StreamError, an idle session with a *quic.IdleTimeoutError,
// so callers treat both transports alike.
type Mux struct {
	conn   Conn
	cfg    Config
	ctx    context.Context
	cancel context.CancelCauseFunc

	mu       sync.Mutex
	streams  map[uint64]*stream
	next     uint64 // the next id this side opens
	peerNext uint64 // the lowest id the peer may open next
	peerBidi int    // live peer-opened streams by type
	peerUni  int
	ctrlQ    [][]byte // OPEN/FIN-less control frames, written first
	dgramQ   [][]byte
	ready    []*stream // streams with DATA or a FIN to send, round robin
	ended    bool
	endErr   error
	closeMsg []byte // the CLOSE to write last (local close only)
	graceful bool   // end the WebSocket with a close handshake
	grace    *time.Timer
	readDone bool

	wake       chan struct{}
	acceptBidi chan *stream
	acceptUni  chan *stream
	dgramIn    chan []byte
	writerDone chan struct{}

	lastRecv atomic.Int64 // unix nanos of the last message from the peer
	pingTok  uint64       // outstanding PING (mu)
	pingAt   time.Time
	srtt     atomic.Int64
}

// New starts a Mux over conn (its reader, writer and keepalive goroutines).
// It owns conn from now on.
func New(conn Conn, cfg Config) *Mux {
	if cfg.IdleTimeout <= 0 {
		cfg.IdleTimeout = DefaultIdleTimeout
	}
	if cfg.KeepAlive == 0 {
		cfg.KeepAlive = DefaultKeepAlive
	}
	if cfg.MaxIncomingStreams <= 0 {
		cfg.MaxIncomingStreams = DefaultMaxIncomingStreams
	}
	ctx, cancel := context.WithCancelCause(context.Background())
	m := &Mux{
		conn:       conn,
		cfg:        cfg,
		ctx:        ctx,
		cancel:     cancel,
		streams:    map[uint64]*stream{},
		wake:       make(chan struct{}, 1),
		acceptBidi: make(chan *stream, 2*cfg.MaxIncomingStreams),
		acceptUni:  make(chan *stream, 2*cfg.MaxIncomingStreams),
		dgramIn:    make(chan []byte, datagramQueue),
		writerDone: make(chan struct{}),
	}
	if cfg.Role == Server {
		m.next = 1
	} else {
		m.peerNext = 1
	}
	m.lastRecv.Store(time.Now().UnixNano())
	go m.reader()
	go m.writer()
	go m.keepalive()
	return m
}

// Context is cancelled when the session ends; its cause is the end error.
func (m *Mux) Context() context.Context { return m.ctx }

// Err is why the session ended (nil while it is open).
func (m *Mux) Err() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.endErr
}

// RTT is the smoothed PING round-trip time, 0 before the first PONG.
func (m *Mux) RTT() time.Duration { return time.Duration(m.srtt.Load()) }

// CloseWithError ends the session: queued stream data is flushed (for up to
// a second), then a CLOSE with code and msg is sent and the WebSocket closed
// with status 1000. Only the first close of a session has any effect. It
// returns once the CLOSE is written (or could not be, at most a few
// seconds), so a server shutting down does not exit before its CLOSEs left.
func (m *Mux) CloseWithError(code uint32, msg string) error {
	msg = truncateUTF8(msg, MaxCloseReason)
	m.end(&webtransport.SessionError{ErrorCode: webtransport.SessionErrorCode(code), Message: msg},
		AppendFrame(nil, Frame{Type: FrameClose, Code: code, Reason: msg}), true)
	t := time.NewTimer(closeGrace)
	defer t.Stop()
	select {
	case <-m.writerDone:
	case <-t.C:
	}
	return nil
}

// protocolError closes the session because the peer broke the framing rules.
func (m *Mux) protocolError(format string, a ...any) {
	_ = m.CloseWithError(uint32(wire.CloseProtocolError), "relay: "+fmt.Sprintf(format, a...))
}

// end records why the session ended (the first call wins), wakes every
// waiter and lets the writer finish: write closeMsg if set, then close the
// WebSocket, gracefully or not.
func (m *Mux) end(err error, closeMsg []byte, graceful bool) {
	m.mu.Lock()
	if m.ended {
		m.mu.Unlock()
		return
	}
	m.ended, m.endErr, m.closeMsg, m.graceful = true, err, closeMsg, graceful
	m.dgramQ = nil
	for _, s := range m.streams {
		s.notifyLocked()
	}
	// A writer stuck on a peer that stopped reading, or a close handshake
	// the peer never answers, must not hold the connection open. The
	// reader stops the timer once the connection is gone.
	if !m.readDone {
		m.grace = time.AfterFunc(closeGrace, func() { _ = m.conn.CloseNow() })
	}
	m.mu.Unlock()
	m.cancel(err)
	m.signal()
}

func (m *Mux) signal() {
	select {
	case m.wake <- struct{}{}:
	default:
	}
}

// --- reading -----------------------------------------------------------------

func (m *Mux) reader() {
	for {
		// Never with m.ctx: cancelling a websocket read closes the
		// connection, and a local close still has frames to write.
		typ, msg, err := m.conn.Read(context.Background())
		if err != nil {
			m.end(fmt.Errorf("%w: %w", ErrConnectionLost, err), nil, false)
			m.mu.Lock()
			m.readDone = true
			if m.grace != nil {
				m.grace.Stop()
			}
			m.mu.Unlock()
			return
		}
		m.lastRecv.Store(time.Now().UnixNano())
		if typ != websocket.MessageBinary {
			m.protocolError("text message")
			continue
		}
		f, err := ParseFrame(msg)
		if err != nil {
			m.protocolError("%v", err)
			continue
		}
		m.handle(f)
	}
}

// handle applies one frame from the peer.
func (m *Mux) handle(f Frame) {
	switch f.Type {
	case FrameDatagram:
		if m.ctx.Err() != nil {
			return
		}
		select {
		case m.dgramIn <- append([]byte(nil), f.Payload...):
		default: // nobody is reading fast enough: drop
		}
		return
	case FramePing:
		m.queueCtrl(AppendFrame(nil, Frame{Type: FramePong, Token: f.Token}))
		return
	case FramePong:
		m.mu.Lock()
		if f.Token == m.pingTok && !m.pingAt.IsZero() {
			sample := time.Since(m.pingAt)
			m.pingAt = time.Time{}
			if old := time.Duration(m.srtt.Load()); old == 0 {
				m.srtt.Store(int64(sample))
			} else {
				m.srtt.Store(int64(old*7/8 + sample/8))
			}
		}
		m.mu.Unlock()
		return
	case FrameClose:
		m.end(&webtransport.SessionError{Remote: true, ErrorCode: webtransport.SessionErrorCode(f.Code), Message: f.Reason}, nil, true)
		return
	case FrameOpen:
		m.handleOpen(f)
		return
	}

	m.mu.Lock()
	if m.ended {
		m.mu.Unlock()
		return
	}
	s, bad := m.lookupLocked(f.ID)
	if bad != "" {
		m.mu.Unlock()
		m.protocolError("%s %d: %s", f.Type, f.ID, bad)
		return
	}
	if s == nil { // finished on both sides already: late frame
		m.mu.Unlock()
		return
	}
	switch f.Type {
	case FrameData, FrameFin, FrameReset:
		if !s.canRecv() {
			m.mu.Unlock()
			m.protocolError("%s %d on a stream the peer does not write", f.Type, f.ID)
			return
		}
	case FrameStop:
		if !s.canSend() {
			m.mu.Unlock()
			m.protocolError("STOP %d on a stream the peer writes", f.ID)
			return
		}
	}
	switch f.Type {
	case FrameData:
		if s.rfin {
			m.mu.Unlock()
			m.protocolError("DATA %d after FIN", f.ID)
			return
		}
		if s.rdone { // stopped or reset: discard
			break
		}
		s.rbuf = append(s.rbuf, f.Payload...)
		if len(s.rbuf) > recvLimit {
			m.mu.Unlock()
			m.protocolError("stream %d over %d unread bytes", f.ID, recvLimit)
			return
		}
		s.notifyLocked()
	case FrameFin:
		if s.rfin {
			m.mu.Unlock()
			m.protocolError("second FIN %d", f.ID)
			return
		}
		s.rfin = true
		s.notifyLocked()
	case FrameReset:
		if !s.rdone {
			s.rdone = true
			s.rbuf = nil
			s.rerr = &webtransport.StreamError{ErrorCode: webtransport.StreamErrorCode(f.Code), Remote: true}
			s.notifyLocked()
			m.reapLocked(s)
		}
	case FrameStop:
		// Like QUIC: the sender answers STOP_SENDING with a reset.
		if !s.sdone {
			s.failSendLocked(&webtransport.StreamError{ErrorCode: webtransport.StreamErrorCode(f.Code), Remote: true}, f.Code)
		}
	}
	m.mu.Unlock()
}

func (m *Mux) handleOpen(f Frame) {
	m.mu.Lock()
	if m.ended {
		m.mu.Unlock()
		return
	}
	var bad string
	switch {
	case f.ID%2 != m.peerNext%2:
		bad = "wrong parity"
	case f.ID < m.peerNext:
		bad = "stream id reused or not increasing"
	case !f.Uni && m.cfg.Role == Client:
		bad = "server opened a bidirectional stream"
	case f.Uni && m.peerUni >= m.cfg.MaxIncomingStreams, !f.Uni && m.peerBidi >= m.cfg.MaxIncomingStreams:
		bad = "too many open streams"
	}
	if bad != "" {
		m.mu.Unlock()
		m.protocolError("OPEN %d: %s", f.ID, bad)
		return
	}
	m.peerNext = f.ID + 2
	s := m.newStreamLocked(f.ID, f.Uni, false)
	if f.Uni {
		m.peerUni++
	} else {
		m.peerBidi++
	}
	q := m.acceptBidi
	if f.Uni {
		q = m.acceptUni
	}
	m.mu.Unlock()
	select {
	case q <- s:
	default:
		m.protocolError("OPEN %d: accept queue full", f.ID)
	}
}

// lookupLocked finds a stream for a frame. It returns nil, "" for a stream
// that existed and is finished (late frames are ignored), and a reason for
// an id that was never opened.
func (m *Mux) lookupLocked(id uint64) (*stream, string) {
	if s := m.streams[id]; s != nil {
		return s, ""
	}
	if id%2 == m.next%2 {
		if id < m.next {
			return nil, ""
		}
	} else if id < m.peerNext {
		return nil, ""
	}
	return nil, "stream was never opened"
}

// --- writing -----------------------------------------------------------------

func (m *Mux) queueCtrl(b []byte) {
	m.mu.Lock()
	if !m.ended {
		m.ctrlQ = append(m.ctrlQ, b)
	}
	m.mu.Unlock()
	m.signal()
}

func (m *Mux) queueCtrlLocked(b []byte) {
	m.ctrlQ = append(m.ctrlQ, b)
	m.signal()
}

func (m *Mux) writer() {
	defer close(m.writerDone)
	for {
		m.mu.Lock()
		for !m.ended && len(m.ctrlQ) == 0 && len(m.dgramQ) == 0 && len(m.ready) == 0 {
			m.mu.Unlock()
			<-m.wake
			m.mu.Lock()
		}
		if m.ended {
			m.mu.Unlock()
			m.finish()
			return
		}
		msg := m.nextLocked(true)
		m.mu.Unlock()
		if msg == nil {
			continue
		}
		if err := m.conn.Write(context.Background(), websocket.MessageBinary, msg); err != nil {
			m.end(fmt.Errorf("%w: %w", ErrConnectionLost, err), nil, false)
		}
	}
}

// nextLocked picks the next message: control frames, then datagrams, then
// one chunk of the next ready stream. It returns nil when a ready stream
// turned out to have nothing left (it was reset meanwhile).
func (m *Mux) nextLocked(datagrams bool) []byte {
	if len(m.ctrlQ) > 0 {
		b := m.ctrlQ[0]
		m.ctrlQ[0] = nil
		m.ctrlQ = m.ctrlQ[1:]
		return b
	}
	if datagrams && len(m.dgramQ) > 0 {
		b := m.dgramQ[0]
		m.dgramQ[0] = nil
		m.dgramQ = m.dgramQ[1:]
		return b
	}
	for len(m.ready) > 0 {
		s := m.ready[0]
		m.ready[0] = nil
		m.ready = m.ready[1:]
		s.queued = false
		if s.sdone {
			continue
		}
		if n := min(len(s.sbuf), chunk); n > 0 {
			b := AppendFrame(make([]byte, 0, n+10), Frame{Type: FrameData, ID: s.id, Payload: s.sbuf[:n]})
			s.sbuf = s.sbuf[n:]
			if len(s.sbuf) == 0 {
				s.sbuf = nil
			}
			s.notifyLocked()
			if len(s.sbuf) > 0 || s.sfin {
				s.scheduleLocked()
			}
			return b
		}
		if s.sfin {
			s.sdone = true
			m.reapLocked(s)
			return AppendFrame(nil, Frame{Type: FrameFin, ID: s.id})
		}
	}
	return nil
}

// finish runs once the session has ended: after a local close it flushes
// queued control frames and stream data, then the CLOSE; then it closes the
// WebSocket.
func (m *Mux) finish() {
	m.mu.Lock()
	closeMsg, graceful := m.closeMsg, m.graceful
	m.mu.Unlock()
	if closeMsg != nil {
		ctx, cancel := context.WithTimeout(context.Background(), flushTimeout)
		ok := true
		for ok {
			m.mu.Lock()
			msg := m.nextLocked(false)
			empty := msg == nil && len(m.ctrlQ) == 0 && len(m.ready) == 0
			m.mu.Unlock()
			if empty {
				break
			}
			if msg != nil {
				ok = m.conn.Write(ctx, websocket.MessageBinary, msg) == nil
			}
		}
		cancel()
		if ok {
			ctx, cancel := context.WithTimeout(context.Background(), flushTimeout)
			ok = m.conn.Write(ctx, websocket.MessageBinary, closeMsg) == nil
			cancel()
		}
		graceful = graceful && ok
	}
	m.mu.Lock()
	m.ctrlQ, m.ready = nil, nil
	m.mu.Unlock()
	if graceful {
		go func() { _ = m.conn.Close(websocket.StatusNormalClosure, "") }()
	} else {
		_ = m.conn.CloseNow()
	}
}

// keepalive sends a PING every KeepAlive and ends the session after
// IdleTimeout without a message from the peer.
func (m *Mux) keepalive() {
	tick := min(m.cfg.IdleTimeout/8, time.Second)
	if m.cfg.KeepAlive > 0 {
		tick = min(tick, m.cfg.KeepAlive)
	}
	t := time.NewTicker(max(tick, 10*time.Millisecond))
	defer t.Stop()
	lastPing := time.Now()
	for {
		select {
		case <-m.ctx.Done():
			return
		case now := <-t.C:
			if now.Sub(time.Unix(0, m.lastRecv.Load())) >= m.cfg.IdleTimeout {
				m.end(&quic.IdleTimeoutError{}, nil, false)
				return
			}
			if m.cfg.KeepAlive > 0 && now.Sub(lastPing) >= m.cfg.KeepAlive {
				lastPing = now
				m.ping(now)
			}
		}
	}
}

func (m *Mux) ping(now time.Time) {
	var b [8]byte
	_, _ = rand.Read(b[:])
	tok := binary.BigEndian.Uint64(b[:])
	m.mu.Lock()
	m.pingTok, m.pingAt = tok, now
	m.mu.Unlock()
	m.queueCtrl(AppendFrame(nil, Frame{Type: FramePing, Token: tok}))
}

// --- datagrams ---------------------------------------------------------------

// SendDatagram queues one datagram and returns at once; a full queue drops
// it (ErrDatagramDropped).
func (m *Mux) SendDatagram(b []byte) error {
	if len(b) > MaxDatagramSize {
		return ErrDatagramTooLarge
	}
	frame := AppendFrame(make([]byte, 0, len(b)+1), Frame{Type: FrameDatagram, Payload: b})
	m.mu.Lock()
	if m.ended {
		err := m.endErr
		m.mu.Unlock()
		return err
	}
	if len(m.dgramQ) >= datagramQueue {
		m.mu.Unlock()
		return ErrDatagramDropped
	}
	m.dgramQ = append(m.dgramQ, frame)
	m.mu.Unlock()
	m.signal()
	return nil
}

// ReceiveDatagram blocks for the next datagram.
func (m *Mux) ReceiveDatagram(ctx context.Context) ([]byte, error) {
	select {
	case b := <-m.dgramIn:
		return b, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-m.ctx.Done():
		return nil, m.Err()
	}
}

// --- streams -----------------------------------------------------------------

// OpenStream opens a bidirectional stream (client only).
func (m *Mux) OpenStream() (*Stream, error) {
	if m.cfg.Role != Client {
		return nil, ErrBidiNotAllowed
	}
	s, err := m.open(false)
	if err != nil {
		return nil, err
	}
	return &Stream{s}, nil
}

// OpenUniStream opens a unidirectional stream this side writes.
func (m *Mux) OpenUniStream() (*SendStream, error) {
	s, err := m.open(true)
	if err != nil {
		return nil, err
	}
	return &SendStream{s}, nil
}

func (m *Mux) open(uni bool) (*stream, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.ended {
		return nil, m.endErr
	}
	if m.next > MaxStreamID {
		return nil, errors.New("relaymux: stream ids exhausted")
	}
	s := m.newStreamLocked(m.next, uni, true)
	m.next += 2
	m.queueCtrlLocked(AppendFrame(nil, Frame{Type: FrameOpen, ID: s.id, Uni: uni}))
	return s, nil
}

// AcceptStream returns the next peer-opened bidirectional stream.
func (m *Mux) AcceptStream(ctx context.Context) (*Stream, error) {
	select {
	case s := <-m.acceptBidi:
		return &Stream{s}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-m.ctx.Done():
		return nil, m.Err()
	}
}

// AcceptUniStream returns the next peer-opened unidirectional stream.
func (m *Mux) AcceptUniStream(ctx context.Context) (*ReceiveStream, error) {
	select {
	case s := <-m.acceptUni:
		return &ReceiveStream{s}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-m.ctx.Done():
		return nil, m.Err()
	}
}

func (m *Mux) newStreamLocked(id uint64, uni, local bool) *stream {
	s := &stream{m: m, id: id, uni: uni, local: local, notify: make(chan struct{})}
	if uni && local {
		s.rdone = true // no receive side
	}
	if uni && !local {
		s.sdone = true // no send side
	}
	m.streams[id] = s
	return s
}

// reapLocked forgets a stream once both of its sides are finished.
func (m *Mux) reapLocked(s *stream) {
	if !s.rdone || !s.sdone || m.streams[s.id] != s {
		return
	}
	delete(m.streams, s.id)
	if !s.local {
		if s.uni {
			m.peerUni--
		} else {
			m.peerBidi--
		}
	}
}

// stream is the state of one stream; Stream, SendStream and ReceiveStream
// expose its sides. Everything is guarded by the Mux's mu.
type stream struct {
	m     *Mux
	id    uint64
	uni   bool
	local bool

	notify chan struct{} // closed and replaced on every change

	// Receive side.
	rbuf      []byte
	rfin      bool  // FIN arrived
	rdone     bool  // finished: EOF read, reset by the peer, or CancelRead
	rerr      error // what Read returns once rbuf is empty (reset or stopped)
	rdeadline time.Time

	// Send side.
	sbuf      []byte
	sfin      bool  // Close called: FIN after sbuf
	sdone     bool  // FIN or RESET queued: nothing more goes out
	serr      error // what Write returns (reset or stopped)
	sdeadline time.Time
	queued    bool // in m.ready
}

func (s *stream) canRecv() bool { return !s.uni || !s.local }
func (s *stream) canSend() bool { return !s.uni || s.local }

func (s *stream) notifyLocked() {
	close(s.notify)
	s.notify = make(chan struct{})
}

func (s *stream) scheduleLocked() {
	if !s.queued {
		s.queued = true
		s.m.ready = append(s.m.ready, s)
		s.m.signal()
	}
}

// failSendLocked resets the send side with code; err is what Write returns.
func (s *stream) failSendLocked(err error, code uint32) {
	s.sdone = true
	s.sbuf = nil
	s.serr = err
	s.notifyLocked()
	s.m.queueCtrlLocked(AppendFrame(nil, Frame{Type: FrameReset, ID: s.id, Code: code}))
	s.m.reapLocked(s)
}

// wait blocks until the stream changes, deadline passes or the session ends.
func (s *stream) wait(ch <-chan struct{}, deadline time.Time) error {
	var timer <-chan time.Time
	if !deadline.IsZero() {
		d := time.Until(deadline)
		if d <= 0 {
			return os.ErrDeadlineExceeded
		}
		t := time.NewTimer(d)
		defer t.Stop()
		timer = t.C
	}
	select {
	case <-ch:
	case <-timer:
	case <-s.m.ctx.Done():
	}
	return nil
}

func expired(t time.Time) bool { return !t.IsZero() && !time.Now().Before(t) }

func (s *stream) read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	m := s.m
	for {
		m.mu.Lock()
		// Buffered data is still readable after the session ended, so a
		// Reject written just before CLOSE is not lost.
		if len(s.rbuf) > 0 {
			n := copy(p, s.rbuf)
			s.rbuf = s.rbuf[n:]
			if len(s.rbuf) == 0 {
				s.rbuf = nil
			}
			m.mu.Unlock()
			return n, nil
		}
		if s.rerr != nil {
			err := s.rerr
			m.mu.Unlock()
			return 0, err
		}
		if s.rfin {
			s.rdone = true
			m.reapLocked(s)
			m.mu.Unlock()
			return 0, io.EOF
		}
		if m.ended {
			err := m.endErr
			m.mu.Unlock()
			return 0, err
		}
		if expired(s.rdeadline) {
			m.mu.Unlock()
			return 0, os.ErrDeadlineExceeded
		}
		ch, dl := s.notify, s.rdeadline
		m.mu.Unlock()
		if err := s.wait(ch, dl); err != nil {
			return 0, err
		}
	}
}

func (s *stream) write(p []byte) (int, error) {
	m := s.m
	n := 0
	for len(p) > 0 {
		m.mu.Lock()
		switch {
		case m.ended:
			err := m.endErr
			m.mu.Unlock()
			return n, err
		case s.serr != nil:
			err := s.serr
			m.mu.Unlock()
			return n, err
		case s.sfin || s.sdone:
			m.mu.Unlock()
			return n, errWriteClosed
		case expired(s.sdeadline):
			m.mu.Unlock()
			return n, os.ErrDeadlineExceeded
		}
		if room := sendBuffer - len(s.sbuf); room > 0 {
			k := min(room, len(p))
			s.sbuf = append(s.sbuf, p[:k]...)
			p, n = p[k:], n+k
			s.scheduleLocked()
			m.mu.Unlock()
			continue
		}
		ch, dl := s.notify, s.sdeadline
		m.mu.Unlock()
		if err := s.wait(ch, dl); err != nil {
			return n, err
		}
	}
	return n, nil
}

func (s *stream) closeWrite() error {
	m := s.m
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.ended || s.sfin || s.sdone {
		return nil
	}
	s.sfin = true
	s.scheduleLocked()
	return nil
}

func (s *stream) cancelWrite(code uint32) {
	m := s.m
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.ended || s.sdone {
		return
	}
	s.failSendLocked(&webtransport.StreamError{ErrorCode: webtransport.StreamErrorCode(code)}, code)
}

func (s *stream) cancelRead(code uint32) {
	m := s.m
	m.mu.Lock()
	defer m.mu.Unlock()
	if s.rdone {
		return
	}
	s.rdone = true
	s.rbuf = nil
	s.rerr = &webtransport.StreamError{ErrorCode: webtransport.StreamErrorCode(code)}
	s.notifyLocked()
	if !m.ended && !s.rfin {
		m.queueCtrlLocked(AppendFrame(nil, Frame{Type: FrameStop, ID: s.id, Code: code}))
	}
	m.reapLocked(s)
}

func (s *stream) setReadDeadline(t time.Time) {
	s.m.mu.Lock()
	s.rdeadline = t
	s.notifyLocked()
	s.m.mu.Unlock()
}

func (s *stream) setWriteDeadline(t time.Time) {
	s.m.mu.Lock()
	s.sdeadline = t
	s.notifyLocked()
	s.m.mu.Unlock()
}

// Stream is a bidirectional stream.
type Stream struct{ s *stream }

// ID is the stream id.
func (x *Stream) ID() uint64                        { return x.s.id }
func (x *Stream) Read(p []byte) (int, error)        { return x.s.read(p) }
func (x *Stream) Write(p []byte) (int, error)       { return x.s.write(p) }
func (x *Stream) Close() error                      { return x.s.closeWrite() }
func (x *Stream) CancelRead(code uint32)            { x.s.cancelRead(code) }
func (x *Stream) CancelWrite(code uint32)           { x.s.cancelWrite(code) }
func (x *Stream) SetReadDeadline(t time.Time) error { x.s.setReadDeadline(t); return nil }
func (x *Stream) SetWriteDeadline(t time.Time) error {
	x.s.setWriteDeadline(t)
	return nil
}
func (x *Stream) SetDeadline(t time.Time) error {
	x.s.setReadDeadline(t)
	x.s.setWriteDeadline(t)
	return nil
}

// SendStream is the writing end of a unidirectional stream.
type SendStream struct{ s *stream }

func (x *SendStream) ID() uint64                  { return x.s.id }
func (x *SendStream) Write(p []byte) (int, error) { return x.s.write(p) }
func (x *SendStream) Close() error                { return x.s.closeWrite() }
func (x *SendStream) CancelWrite(code uint32)     { x.s.cancelWrite(code) }
func (x *SendStream) SetWriteDeadline(t time.Time) error {
	x.s.setWriteDeadline(t)
	return nil
}

// ReceiveStream is the reading end of a unidirectional stream.
type ReceiveStream struct{ s *stream }

func (x *ReceiveStream) ID() uint64                 { return x.s.id }
func (x *ReceiveStream) Read(p []byte) (int, error) { return x.s.read(p) }
func (x *ReceiveStream) CancelRead(code uint32)     { x.s.cancelRead(code) }
func (x *ReceiveStream) SetReadDeadline(t time.Time) error {
	x.s.setReadDeadline(t)
	return nil
}
