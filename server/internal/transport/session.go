package transport

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/webtransport-go"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Stream reset codes the transport uses.
const (
	// StreamCodeBadKind resets a stream whose kind byte is unknown or not
	// valid for its direction.
	StreamCodeBadKind StreamErrorCode = 1
	// StreamCodeKindTimeout resets a stream whose kind byte did not arrive
	// in time.
	StreamCodeKindTimeout StreamErrorCode = 2
	// StreamCodeRefused resets a stream the session layer was not accepting
	// (the session was ending).
	StreamCodeRefused StreamErrorCode = 3
	// StreamCodeReplaced stops or resets a voice fallback stream superseded
	// by a newer one of the same direction.
	StreamCodeReplaced StreamErrorCode = 4
)

// datagramQueue is the per-session outbound datagram buffer. A full queue
// drops: voice is better lost than late.
const datagramQueue = 128

var (
	// ErrDatagramDropped is returned by SendDatagram when the outbound queue
	// is full (congestion); the datagram was discarded.
	ErrDatagramDropped = errors.New("transport: datagram queue full, dropped")
	// ErrDatagramTooLarge is returned by SendDatagram for a datagram larger
	// than the path has been seen to carry; use the fallback stream.
	ErrDatagramTooLarge = errors.New("transport: datagram too large")
	// ErrSessionClosed is returned once the session has ended.
	ErrSessionClosed = errors.New("transport: session closed")
)

type acceptedBidi struct {
	kind wire.StreamKind
	str  Stream
}

type acceptedUni struct {
	kind wire.StreamKind
	str  ReceiveStream
}

type session struct {
	srv       *Server
	wt        *webtransport.Session
	qconn     *quic.Conn
	remote    netip.AddrPort
	authority string
	origin    string
	log       *slog.Logger

	bidi  chan acceptedBidi
	uni   chan acceptedUni
	dgram chan []byte
	// maxDgram is the largest datagram payload known to fit (0 = unknown).
	maxDgram atomic.Int64

	released  atomic.Bool
	closeOnce sync.Once
	closeErr  error
}

var _ Session = (*session)(nil)

func newSession(srv *Server, wt *webtransport.Session, qconn *quic.Conn, remote netip.AddrPort, authority, origin string, log *slog.Logger) *session {
	return &session{
		srv:       srv,
		wt:        wt,
		qconn:     qconn,
		remote:    remote,
		authority: authority,
		origin:    origin,
		log:       log,
		bidi:      make(chan acceptedBidi),
		uni:       make(chan acceptedUni),
		dgram:     make(chan []byte, datagramQueue),
	}
}

func (s *session) releaseUnauth() {
	if s.released.CompareAndSwap(false, true) {
		s.srv.unauth.Add(-1)
	}
}

// demuxBidi accepts client bidi streams, reads each kind byte and hands the
// stream to AcceptStream. The first stream must be the control stream; a
// second control stream is a protocol error that closes the session.
func (s *session) demuxBidi() {
	ctx := s.wt.Context()
	first := true
	for {
		str, err := s.wt.AcceptStream(ctx)
		if err != nil {
			return
		}
		if first {
			first = false
			kind, ok := s.readKind(str)
			if !ok {
				_ = s.CloseWithError(wire.CloseProtocolError, "control stream did not start")
				return
			}
			if kind != wire.StreamControl {
				_ = s.CloseWithError(wire.CloseProtocolError, "first stream must be the control stream")
				return
			}
			s.deliverBidi(kind, str)
			continue
		}
		go func() {
			kind, ok := s.readKind(str)
			switch {
			case !ok:
				return
			case kind == wire.StreamControl:
				_ = s.CloseWithError(wire.CloseProtocolError, "second control stream")
			case !kind.ClientBidi():
				resetBidi(str, StreamCodeBadKind)
			default:
				s.deliverBidi(kind, str)
			}
		}()
	}
}

func (s *session) deliverBidi(kind wire.StreamKind, str *webtransport.Stream) {
	select {
	case s.bidi <- acceptedBidi{kind, bidiStream{str}}:
	case <-s.wt.Context().Done():
		resetBidi(str, StreamCodeRefused)
	}
}

// demuxUni accepts client uni streams: voice fallback (0x03) and video
// (0x04) streams are delivered (the session layer bounds how many it
// serves); anything else is stopped.
func (s *session) demuxUni() {
	ctx := s.wt.Context()
	for {
		str, err := s.wt.AcceptUniStream(ctx)
		if err != nil {
			return
		}
		go func() {
			_ = str.SetReadDeadline(time.Now().Add(s.srv.opts.StreamKindTimeout))
			var b [1]byte
			if _, err := io.ReadFull(str, b[:]); err != nil {
				str.CancelRead(webtransport.StreamErrorCode(StreamCodeKindTimeout))
				return
			}
			_ = str.SetReadDeadline(time.Time{})
			kind := wire.StreamKind(b[0])
			if !kind.ClientUni() {
				str.CancelRead(webtransport.StreamErrorCode(StreamCodeBadKind))
				return
			}
			select {
			case s.uni <- acceptedUni{kind, recvStream{str}}:
			case <-ctx.Done():
				str.CancelRead(webtransport.StreamErrorCode(StreamCodeRefused))
			}
		}()
	}
}

// readKind reads the kind byte (exactly one byte, so the stream needs no
// buffering) within StreamKindTimeout; on failure the stream is reset.
func (s *session) readKind(str *webtransport.Stream) (wire.StreamKind, bool) {
	_ = str.SetReadDeadline(time.Now().Add(s.srv.opts.StreamKindTimeout))
	var b [1]byte
	if _, err := io.ReadFull(str, b[:]); err != nil {
		resetBidi(str, StreamCodeKindTimeout)
		return 0, false
	}
	_ = str.SetReadDeadline(time.Time{})
	return wire.StreamKind(b[0]), true
}

func resetBidi(str *webtransport.Stream, code StreamErrorCode) {
	str.CancelRead(webtransport.StreamErrorCode(code))
	str.CancelWrite(webtransport.StreamErrorCode(code))
}

func (s *session) sendDatagrams() {
	done := s.wt.Context().Done()
	for {
		select {
		case <-done:
			return
		case b := <-s.dgram:
			err := s.wt.SendDatagram(b)
			var tooLarge *quic.DatagramTooLargeError
			if errors.As(err, &tooLarge) {
				// The HTTP/3 datagram adds a quarter-stream-id varint
				// (at most 8 bytes) in front of the payload.
				limit := tooLarge.MaxDatagramPayloadSize - 8
				if cur := s.maxDgram.Load(); cur == 0 || limit < cur {
					s.maxDgram.Store(limit)
				}
			}
		}
	}
}

// AcceptStream implements Session.
func (s *session) AcceptStream(ctx context.Context) (wire.StreamKind, Stream, error) {
	select {
	case a := <-s.bidi:
		return a.kind, a.str, nil
	case <-ctx.Done():
		return 0, nil, ctx.Err()
	case <-s.wt.Context().Done():
		return 0, nil, s.endErr()
	}
}

// AcceptUniStream implements Session.
func (s *session) AcceptUniStream(ctx context.Context) (wire.StreamKind, ReceiveStream, error) {
	select {
	case a := <-s.uni:
		return a.kind, a.str, nil
	case <-ctx.Done():
		return 0, nil, ctx.Err()
	case <-s.wt.Context().Done():
		return 0, nil, s.endErr()
	}
}

// OpenUniStream implements Session.
func (s *session) OpenUniStream(kind wire.StreamKind) (SendStream, error) {
	ctx, cancel := context.WithTimeout(s.wt.Context(), 5*time.Second)
	defer cancel()
	str, err := s.wt.OpenUniStreamSync(ctx)
	if err != nil {
		return nil, err
	}
	if err := wire.WriteStreamKind(str, kind); err != nil {
		str.CancelWrite(webtransport.StreamErrorCode(StreamCodeRefused))
		return nil, err
	}
	return sendStream{str}, nil
}

// SendDatagram implements Session: it copies b onto a bounded queue and
// returns at once. A full queue drops the datagram (ErrDatagramDropped). A
// datagram over the size the path is known to carry fails with
// ErrDatagramTooLarge; the first oversize datagram on a session is dropped
// silently while the limit is learnt.
func (s *session) SendDatagram(b []byte) error {
	if s.wt.Context().Err() != nil {
		return ErrSessionClosed
	}
	if m := s.maxDgram.Load(); m > 0 && int64(len(b)) > m {
		return ErrDatagramTooLarge
	}
	select {
	case s.dgram <- append([]byte(nil), b...):
		return nil
	default:
		return ErrDatagramDropped
	}
}

// ReceiveDatagram implements Session.
func (s *session) ReceiveDatagram(ctx context.Context) ([]byte, error) {
	b, err := s.wt.ReceiveDatagram(ctx)
	if err != nil && ctx.Err() == nil && s.wt.Context().Err() != nil {
		return nil, s.endErr()
	}
	return b, err
}

// RemoteAddr implements Session.
func (s *session) RemoteAddr() netip.AddrPort { return s.remote }

// Authority implements Session.
func (s *session) Authority() string { return s.authority }

// Origin implements Session.
func (s *session) Origin() string { return s.origin }

// RTT implements Session.
func (s *session) RTT() time.Duration {
	if s.qconn == nil {
		return 0
	}
	return s.qconn.ConnectionStats().SmoothedRTT
}

// MinRTT is QUIC's least round trip seen on the path, or 0 if unknown: the
// path's own delay, without what queues add.
func (s *session) MinRTT() time.Duration {
	if s.qconn == nil {
		return 0
	}
	return s.qconn.ConnectionStats().MinRTT
}

// Context implements Session.
func (s *session) Context() context.Context { return s.wt.Context() }

// CloseWithError implements Session. Only the first call sends a code.
func (s *session) CloseWithError(code wire.CloseCode, msg string) error {
	s.closeOnce.Do(func() {
		if code != wire.CloseNormal {
			s.log.Debug("closing webtransport session", "code", code.String(), "msg", msg)
		}
		s.closeErr = s.wt.CloseWithError(webtransport.SessionErrorCode(code), msg)
	})
	return s.closeErr
}

// endErr is the error accessors return once the session is over: the
// underlying *webtransport.SessionError when the peer closed with a code,
// ErrSessionClosed otherwise.
func (s *session) endErr() error {
	// AcceptStream on a closed session returns its close error at once; the
	// cancelled context guarantees it never blocks.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := s.wt.AcceptStream(ctx); err != nil && !errors.Is(err, context.Canceled) {
		return err
	}
	return ErrSessionClosed
}

// Stream adapters: the transport's interfaces use their own error-code type
// so the session layer does not import webtransport.

type bidiStream struct{ *webtransport.Stream }

func (b bidiStream) CancelRead(c StreamErrorCode) {
	b.Stream.CancelRead(webtransport.StreamErrorCode(c))
}

func (b bidiStream) CancelWrite(c StreamErrorCode) {
	b.Stream.CancelWrite(webtransport.StreamErrorCode(c))
}

type recvStream struct{ *webtransport.ReceiveStream }

func (r recvStream) CancelRead(c StreamErrorCode) {
	r.ReceiveStream.CancelRead(webtransport.StreamErrorCode(c))
}

type sendStream struct{ *webtransport.SendStream }

func (w sendStream) CancelWrite(c StreamErrorCode) {
	w.SendStream.CancelWrite(webtransport.StreamErrorCode(c))
}
