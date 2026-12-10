package session

import (
	"context"
	"errors"
	"time"

	"github.com/thenets/mumble-neo/server/internal/state"
)

// RunBlobGC deletes registered accounts unused for -account-retention,
// then prunes unreferenced blobs unused for -blob-gc-age (an expired
// account's avatar and comment among them, once old enough), every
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
		accounts, err := state.PruneAccounts(ctx, m.Actor(), m.Store(), now)
		switch {
		case errors.Is(err, state.ErrStopped) || ctx.Err() != nil:
			return
		case err != nil:
			m.Logger().Warn("account: expiry", "err", err)
		case accounts > 0:
			m.Logger().Info("account: deleted unused registrations", "count", accounts)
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
