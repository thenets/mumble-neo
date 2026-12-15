package state

// Attachment bookkeeping and blob
// garbage collection.

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/store"
)

// checkAttachments verifies all the blobs together and publishes them when
// the message has recipients. Pending uploads can expire even while the
// uploader remains connected.
func (a *Actor) checkAttachments(hashes [][]byte, publish bool) *Status {
	checked := make([]model.Hash, 0, len(hashes))
	for _, raw := range hashes {
		if len(raw) != len(model.Hash{}) {
			return statusf(pb.Code_CODE_INVALID_ARGUMENT, "attachment hashes are 32-byte SHA-256 digests")
		}
		checked = append(checked, model.Hash(raw))
	}
	return a.useBlobs(checked, publish)
}

func (a *Actor) useBlobs(hashes []model.Hash, publish bool) *Status {
	if len(hashes) == 0 {
		return nil
	}
	ctx, cancel := a.storeCtx()
	defer cancel()
	switch err := a.store().UseBlobs(ctx, hashes, a.opts.Now(), publish); {
	case errors.Is(err, store.ErrNotFound):
		return statusf(pb.Code_CODE_NOT_FOUND, "a blob is missing or expired")
	case err != nil:
		a.log.Warn("state: check blobs", "err", err)
		return statusf(pb.Code_CODE_INTERNAL, "could not check a blob")
	}
	return nil
}

// referencedBlobs returns the blob hashes the live state points at (online
// users' avatars and long comments, channel descriptions). Runs on the actor.
func (a *Actor) referencedBlobs() map[model.Hash]struct{} {
	refs := map[model.Hash]struct{}{}
	add := func(h model.Hash) {
		if !h.IsZero() {
			refs[h] = struct{}{}
		}
	}
	for _, c := range a.clients {
		add(c.avatarHash)
		add(c.commentHash)
	}
	for _, ch := range a.chans {
		add(ch.DescriptionHash)
	}
	return refs
}

// PruneBlobs deletes blobs that nothing references (online users, channels,
// registered users, guests' remembered avatars) and that were not stored or fetched for -blob-gc-age. The
// live references are read on the actor; the store work runs on the caller's
// goroutine. A blob uploaded concurrently is fresh and therefore kept.
func PruneBlobs(ctx context.Context, a *Actor, st store.Store, now time.Time) (int, error) {
	got := make(chan map[model.Hash]struct{}, 1)
	var age, guestRetention time.Duration
	var guestMax int
	if err := a.Submit(ctx, &Func{Fn: func(a *Actor) {
		age = a.cfg.BlobGCAge
		guestRetention, guestMax = a.cfg.GuestAvatarRetention, int(a.cfg.GuestAvatarMax)
		got <- a.referencedBlobs()
	}}); err != nil {
		return 0, err
	}
	var refs map[model.Hash]struct{}
	select {
	case refs = <-got:
	case <-ctx.Done():
		return 0, ctx.Err()
	}
	users, err := st.Users(ctx)
	if err != nil {
		return 0, fmt.Errorf("list users: %w", err)
	}
	for _, u := range users {
		for _, h := range []model.Hash{u.AvatarHash, u.CommentHash} {
			if !h.IsZero() {
				refs[h] = struct{}{}
			}
		}
	}
	// Guests not seen for -guest-avatar-retention lose their remembered
	// avatar (and -guest-avatar-max is enforced again, e.g. after it was
	// lowered); an online guest's avatar is still a live reference above.
	var before time.Time
	if guestRetention > 0 {
		before = now.Add(-guestRetention)
	}
	if n, err := st.PruneGuestAvatars(ctx, before, guestMax); err != nil {
		return 0, fmt.Errorf("prune guest avatars: %w", err)
	} else if n > 0 {
		a.log.Info("blob: forgot unused guest avatars", "count", n)
	}
	guests, err := st.GuestAvatars(ctx)
	if err != nil {
		return 0, fmt.Errorf("list guest avatars: %w", err)
	}
	for _, h := range guests {
		refs[h] = struct{}{}
	}
	chans, err := st.Channels(ctx)
	if err != nil {
		return 0, fmt.Errorf("list channels: %w", err)
	}
	for _, ch := range chans {
		if !ch.DescriptionHash.IsZero() {
			refs[ch.DescriptionHash] = struct{}{}
		}
	}
	metas, err := st.BlobInfo(ctx)
	if err != nil {
		return 0, fmt.Errorf("list blobs: %w", err)
	}
	n := 0
	cutoff := now.Add(-age)
	for _, m := range metas {
		if _, used := refs[m.Hash]; used || !m.PendingUntil.IsZero() {
			continue
		}
		last := m.LastUsed
		if last.Before(m.Created) {
			last = m.Created
		}
		if last.After(cutoff) {
			continue
		}
		deleted, err := st.DeleteUnusedBlob(ctx, m.Hash, cutoff)
		if err != nil {
			return n, fmt.Errorf("delete blob: %w", err)
		}
		if deleted {
			n++
		}
	}
	return n, nil
}
