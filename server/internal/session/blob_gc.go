package session

import (
	"context"
	"errors"
	"time"

	"github.com/thenets/mumble-neo/server/internal/state"
)

// RunBlobGC deletes registered accounts unused for -account-retention,
// then prunes unreferenced blobs unused for -blob-gc-age, every interval.
// Expired pending uploads are reclaimed every minute.
func RunBlobGC(ctx context.Context, m *Manager, interval time.Duration) {
	t := time.NewTicker(interval)
	defer t.Stop()
	pending := time.NewTicker(time.Minute)
	defer pending.Stop()
	now := func() time.Time {
		if m.opts.Now != nil {
			return m.opts.Now()
		}
		return time.Now()
	}
	for {
		select {
		case <-ctx.Done():
			return
		case <-m.Actor().Done():
			return
		case <-pending.C:
			n, err := m.Store().PrunePendingBlobs(ctx, now())
			switch {
			case ctx.Err() != nil:
				return
			case err != nil:
				m.Logger().Warn("blob: prune expired uploads", "err", err)
			case n > 0:
				m.Logger().Info("blob: pruned expired uploads", "count", n)
			}
			continue
		case <-t.C:
		}
		at := now()
		accounts, err := state.PruneAccounts(ctx, m.Actor(), m.Store(), at)
		switch {
		case errors.Is(err, state.ErrStopped) || ctx.Err() != nil:
			return
		case err != nil:
			m.Logger().Warn("account: expiry", "err", err)
		case accounts > 0:
			m.Logger().Info("account: deleted unused registrations", "count", accounts)
		}
		n, err := state.PruneBlobs(ctx, m.Actor(), m.Store(), at)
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
