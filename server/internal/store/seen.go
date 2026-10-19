package store

import (
	"context"
	"sync"
	"time"

	"github.com/mumble-neo/server/internal/model"
)

// Wave 1 (agent 2: store) owns this file.

// SeenWriter batches last-seen / last-channel updates off the state actor's
// path: Record never blocks on the database; a background goroutine
// coalesces updates per user and writes them with TouchUsers every interval
// (and on Flush / Close).
type SeenWriter struct {
	s        Store
	interval time.Duration
	onError  func(error)

	mu      sync.Mutex
	pending map[model.UserID]model.UserSeen
	closed  bool

	kick chan chan error
	stop chan struct{}
	done chan struct{}
}

// NewSeenWriter starts a writer that flushes every interval (default 5 s
// when interval <= 0). onError, if non-nil, receives background write errors.
func NewSeenWriter(s Store, interval time.Duration, onError func(error)) *SeenWriter {
	if interval <= 0 {
		interval = 5 * time.Second
	}
	w := &SeenWriter{
		s: s, interval: interval, onError: onError,
		pending: map[model.UserID]model.UserSeen{},
		kick:    make(chan chan error),
		stop:    make(chan struct{}),
		done:    make(chan struct{}),
	}
	go w.loop()
	return w
}

// Record queues an update; a later Record for the same user replaces it.
// Records after Close are dropped.
func (w *SeenWriter) Record(u model.UserSeen) {
	if u.UserID == model.NoUser {
		return
	}
	w.mu.Lock()
	if !w.closed {
		w.pending[u.UserID] = u
	}
	w.mu.Unlock()
}

// Flush writes everything queued so far and waits for it.
func (w *SeenWriter) Flush(ctx context.Context) error {
	reply := make(chan error, 1)
	select {
	case w.kick <- reply:
	case <-w.done:
		return ErrClosed
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case err := <-reply:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Close flushes the queue and stops the writer. It does not close the Store.
func (w *SeenWriter) Close() error {
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		<-w.done
		return nil
	}
	w.closed = true
	w.mu.Unlock()
	close(w.stop)
	<-w.done
	return w.write()
}

func (w *SeenWriter) loop() {
	defer close(w.done)
	t := time.NewTicker(w.interval)
	defer t.Stop()
	for {
		select {
		case <-w.stop:
			return
		case reply := <-w.kick:
			reply <- w.write()
		case <-t.C:
			if err := w.write(); err != nil && w.onError != nil {
				w.onError(err)
			}
		}
	}
}

func (w *SeenWriter) write() error {
	w.mu.Lock()
	if len(w.pending) == 0 {
		w.mu.Unlock()
		return nil
	}
	batch := make([]model.UserSeen, 0, len(w.pending))
	for _, u := range w.pending {
		batch = append(batch, u)
	}
	w.pending = map[model.UserID]model.UserSeen{}
	w.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return w.s.TouchUsers(ctx, batch)
}
