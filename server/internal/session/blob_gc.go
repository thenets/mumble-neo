package session

// Wave 3 (blobs agent) owns this file.

import (
	"context"
	"errors"
	"time"

	"github.com/mumble-neo/server/internal/state"
)

// RunBlobGC prunes unreferenced blobs unused for state.BlobGCAge every
// interval until ctx ends or the manager's actor stops.
func RunBlobGC(ctx context.Context, m *Manager, interval time.Duration) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		now := time.Now()
		if m.opts.Now != nil {
			now = m.opts.Now()
		}
		n, err := state.PruneBlobs(ctx, m.Actor(), m.Store(), now)
		switch {
		case errors.Is(err, state.ErrStopped) || ctx.Err() != nil:
			return
		case err != nil:
			m.Logger().Warn("blob: garbage collection", "err", err)
		case n > 0:
			m.Logger().Info("blob: pruned unused blobs", "count", n)
		}
	}
}
