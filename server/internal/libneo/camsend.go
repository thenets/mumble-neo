package libneo

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/quic-go/webtransport-go"

	"github.com/thenets/mumble-neo/server/internal/libneo/camera"
)

// The camera's 0x05 uplink streams (camera.UpStream). The Sender runs on
// the host's threads under c.cam.mu, so nothing it calls may block: a
// stream is opened and written by its own goroutine, through a queue
// bounded by the byte budget the Sender passes (it stops framing deltas
// once a stream's DesiredSize is used up). Buffered counts the bytes the
// transport has not taken yet (as the web's VideoSendStream: bytes Write
// has not accepted), so the rate controller sees congestion before the
// server resets a stream with 0x14. A write that makes no progress for
// camWriteTimeout fails the stream (the Sender opens the next GOP on a new
// one), so a stalled relay never pins memory. Works the same over QUIC and
// the relay: both report a peer's STOP_SENDING / RESET as a
// *webtransport.StreamError.

const (
	// maxVideoStreams is the server's limit of open video streams per
	// session (0x04 and 0x05 together).
	maxVideoStreams = 8
	// camWriteTimeout: a write that makes no progress this long fails the
	// stream.
	camWriteTimeout = 3 * time.Second
	// camOpenTimeout bounds opening a stream (QUIC stream credit).
	camOpenTimeout = 2 * time.Second
)

type upStream struct {
	s      *session
	header []byte
	budget int

	mu       sync.Mutex
	queue    [][]byte
	queued   int // bytes in queue plus the chunk being written
	str      sendStream
	failed   bool
	finish   bool
	reset    bool
	code     uint32
	peer     uint32
	hasPeer  bool
	wake     chan struct{}
	finished chan struct{} // closed when the writer is done
}

// openCameraUp is the Sender's Open: a 0x05 stream whose first bytes are
// header, written by its own goroutine. nil when the session cannot take
// another video stream or is gone.
func (s *session) openCameraUp(header []byte, budget int) camera.UpStream {
	if s.ctx.Err() != nil {
		return nil
	}
	if s.camStreams.Add(1) > maxVideoStreams {
		s.camStreams.Add(-1)
		return nil
	}
	u := &upStream{s: s, header: header, budget: budget, wake: make(chan struct{}, 1), finished: make(chan struct{})}
	go u.run()
	return u
}

func (u *upStream) poke() {
	select {
	case u.wake <- struct{}{}:
	default:
	}
}

// Write queues one framed frame; false when the stream has failed or is
// finishing.
func (u *upStream) Write(b []byte) bool {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.failed || u.finish || u.reset {
		return false
	}
	u.queue = append(u.queue, b)
	u.queued += len(b)
	u.poke()
	return true
}

func (u *upStream) DesiredSize() (int, bool) {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.budget - u.queued, !u.failed && !u.reset
}

func (u *upStream) Buffered() int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.queued
}

// Finish ends the stream with FIN after what is queued.
func (u *upStream) Finish() {
	u.mu.Lock()
	u.finish = true
	u.mu.Unlock()
	u.poke()
}

// Reset resets the stream with code at once (what is queued is dropped).
func (u *upStream) Reset(code uint32) {
	u.mu.Lock()
	if u.reset {
		u.mu.Unlock()
		return
	}
	u.reset, u.code = true, code
	u.queue, u.queued = nil, 0
	str := u.str
	u.mu.Unlock()
	if str != nil {
		str.CancelWrite(webtransport.StreamErrorCode(code)) // unblocks a write in progress
	}
	u.poke()
}

func (u *upStream) PeerCode() (uint32, bool) {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.peer, u.hasPeer
}

func (u *upStream) fail(err error) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.failed = true
	u.queue, u.queued = nil, 0
	var se *webtransport.StreamError
	if errors.As(err, &se) && se.Remote {
		u.peer, u.hasPeer = uint32(se.ErrorCode), true
	}
}

func (u *upStream) run() {
	s := u.s
	defer close(u.finished)
	defer s.camStreams.Add(-1)
	ctx, cancel := context.WithTimeout(s.ctx, camOpenTimeout)
	str, err := s.conn.OpenUniStreamSync(ctx)
	cancel()
	if err != nil {
		u.fail(err)
		return
	}
	u.mu.Lock()
	u.str = str
	reset, code := u.reset, u.code
	u.mu.Unlock()
	if reset {
		str.CancelWrite(webtransport.StreamErrorCode(code))
		return
	}
	stop := context.AfterFunc(s.ctx, func() { str.CancelWrite(0) })
	defer stop()
	if !u.write(str, u.header) {
		return
	}
	for {
		u.mu.Lock()
		switch {
		case u.reset || u.failed:
			u.mu.Unlock()
			return
		case len(u.queue) > 0:
			b := u.queue[0]
			u.queue = u.queue[1:]
			u.mu.Unlock()
			ok := u.write(str, b)
			u.mu.Lock()
			if !u.reset && !u.failed {
				u.queued -= len(b)
			}
			u.mu.Unlock()
			if !ok {
				return
			}
			continue
		case u.finish:
			u.mu.Unlock()
			_ = str.Close()
			return
		}
		u.mu.Unlock()
		select {
		case <-u.wake:
		case <-s.ctx.Done():
			return
		}
	}
}

// write writes b, failing the stream on an error (a reset of ours is not a
// failure to report).
func (u *upStream) write(str sendStream, b []byte) bool {
	_ = str.SetWriteDeadline(time.Now().Add(camWriteTimeout))
	if _, err := str.Write(b); err != nil {
		u.mu.Lock()
		ours := u.reset
		u.mu.Unlock()
		if !ours {
			u.fail(err)
			str.CancelWrite(0)
		}
		return false
	}
	u.s.st.bytesSent.Add(uint64(len(b)))
	return true
}
