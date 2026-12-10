package state

// Registered account expiry (-account-retention) and deletion.

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/store"
)

// pruneAccountsBatch bounds the deletions one actor turn makes, so a large
// backlog does not stall the actor.
const pruneAccountsBatch = 64

// deleteAccount deletes registered account uid with what the store keeps
// for it (keys, group memberships, user ACL entries; its avatar and comment
// blobs are then unreferenced and garbage collected), drops its link codes
// and turns its online sessions into unregistered ones. The caller runs
// aclChanged. Runs on the actor.
func (a *Actor) deleteAccount(uid model.UserID, actor model.SessionID) error {
	ctx, cancel := a.storeCtx()
	defer cancel()
	if err := a.store().DeleteUser(ctx, uid); err != nil {
		return err
	}
	a.dropLinkCodes(uid)
	if err := a.reloadACLs(uid); err != nil {
		a.log.Error("state: reload ACLs after user delete", "user", uid, "err", err)
	}
	for _, c := range a.clientsOfUser(uid) {
		a.unregister(c, actor)
	}
	return nil
}

// keptAccounts are the accounts -account-retention never deletes, whatever
// their age: those online now and those named in any channel's ACL (a
// member of a group, such as the admin group, or the subject of a user
// entry), so an admin cannot be locked out by expiry. Accounts holding an
// -admin-fingerprints key are kept too (accountExpiryCandidates). Runs on
// the actor.
func (a *Actor) keptAccounts() map[model.UserID]bool {
	kept := map[model.UserID]bool{}
	for _, c := range a.clients {
		if c.userID != model.NoUser {
			kept[c.userID] = true
		}
	}
	for _, ch := range a.chans {
		for _, e := range ch.acl.Entries {
			if e.HasUser {
				kept[e.UserID] = true
			}
		}
		for _, g := range ch.acl.Groups {
			for _, id := range g.Add {
				kept[id] = true
			}
			for _, id := range g.Remove {
				kept[id] = true
			}
		}
	}
	return kept
}

// lastUse is when account u was last used: the latest of its LastUsed,
// LastSeen and Created (zero when none is known).
func lastUse(u model.RegisteredUser) time.Time {
	t := u.LastUsed
	for _, o := range []time.Time{u.LastSeen, u.Created} {
		if o.After(t) {
			t = o
		}
	}
	return t
}

// PruneAccounts deletes the registered accounts not used for
// -account-retention (0: none), except the kept ones (keptAccounts and the
// -admin-fingerprints holders), and returns how many it deleted. The
// candidates are found off the actor (after flushing the last-seen
// writer); each is checked again and deleted on the actor, in batches.
func PruneAccounts(ctx context.Context, a *Actor, st store.Store, now time.Time) (int, error) {
	var retention time.Duration
	var superFPs []model.Fingerprint
	if err := onActor(ctx, a, func(a *Actor) {
		retention = a.cfg.AccountRetention
		for fp := range a.superFPs {
			superFPs = append(superFPs, fp)
		}
	}); err != nil {
		return 0, err
	}
	if retention <= 0 {
		return 0, nil
	}
	if err := a.seen.Flush(ctx); err != nil {
		return 0, fmt.Errorf("flush last seen: %w", err)
	}
	cutoff := now.Add(-retention)
	protected := map[model.UserID]bool{}
	for _, fp := range superFPs {
		k, err := st.KeyByFingerprint(ctx, fp)
		switch {
		case err == nil:
			protected[k.UserID] = true
		case !errors.Is(err, store.ErrNotFound):
			return 0, fmt.Errorf("admin key: %w", err)
		}
	}
	users, err := st.Users(ctx)
	if err != nil {
		return 0, fmt.Errorf("list users: %w", err)
	}
	var stale []model.UserID
	for _, u := range users {
		if last := lastUse(u); !last.IsZero() && last.Before(cutoff) && !protected[u.ID] {
			stale = append(stale, u.ID)
		}
	}
	deleted := 0
	for len(stale) > 0 {
		batch := stale[:min(len(stale), pruneAccountsBatch)]
		stale = stale[len(batch):]
		var n int
		var ferr error
		if err := onActor(ctx, a, func(a *Actor) {
			n, ferr = a.expireAccounts(batch, cutoff)
		}); err != nil {
			return deleted, err
		}
		deleted += n
		if ferr != nil {
			return deleted, ferr
		}
	}
	return deleted, nil
}

// onActor runs fn on the actor and waits for it to finish.
func onActor(ctx context.Context, a *Actor, fn func(*Actor)) error {
	done := make(chan struct{})
	if err := a.Submit(ctx, &Func{Fn: func(a *Actor) { fn(a); close(done) }}); err != nil {
		return err
	}
	select {
	case <-done:
		return nil
	case <-a.stopped:
		return ErrStopped
	case <-ctx.Done():
		return ctx.Err()
	}
}

// expireAccounts deletes those of ids that are still unused since before
// cutoff and not kept, re-reading each (a session may have come and gone
// since the candidates were listed). Runs on the actor.
func (a *Actor) expireAccounts(ids []model.UserID, cutoff time.Time) (int, error) {
	kept := a.keptAccounts()
	ctx, cancel := a.storeCtx()
	users, err := a.store().UsersByIDs(ctx, ids)
	cancel()
	if err != nil {
		return 0, fmt.Errorf("re-read users: %w", err)
	}
	n := 0
	for _, u := range users {
		if kept[u.ID] || !lastUse(u).Before(cutoff) {
			continue
		}
		if err := a.deleteAccount(u.ID, 0); err != nil && !errors.Is(err, store.ErrNotFound) {
			if n > 0 {
				a.aclChanged()
			}
			return n, fmt.Errorf("delete user: %w", err)
		}
		a.log.Info("registration expired", "user_id", u.ID, "name", u.Name, "last_used", lastUse(u))
		n++
	}
	if n > 0 {
		a.aclChanged()
	}
	return n, nil
}
