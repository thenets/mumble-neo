// Wave 1 (agent 1: acl/) owns this file.

package acl

import "github.com/mumble-neo/server/internal/model"

// Cache memoises Evaluate per (session, channel). It is owned by the state
// actor and not safe for concurrent use.
//
// Invalidation rules: any ACL, group, tree (move/link/remove), registration
// or token change calls Invalidate (a global generation bump); a user moving
// channel calls InvalidateSession for that user only (in/out/sub groups
// depend on the current channel); a session leaving calls Forget.
type Cache struct {
	gen     uint64
	entries map[cacheKey]cacheEntry
}

type cacheKey struct {
	session model.SessionID
	channel model.ChannelID
}

type cacheEntry struct {
	gen  uint64
	perm model.Perm
}

// NewCache returns an empty cache.
func NewCache() *Cache {
	return &Cache{entries: map[cacheKey]cacheEntry{}}
}

// Get returns s's permissions in ch, evaluating and storing them on a miss.
func (c *Cache) Get(t Tree, s Subject, ch model.ChannelID) model.Perm {
	panic("acl.Cache.Get: unimplemented (Wave 1)")
}

// Invalidate drops every entry (O(1) generation bump).
func (c *Cache) Invalidate() { c.gen++ }

// InvalidateSession drops one session's entries.
func (c *Cache) InvalidateSession(s model.SessionID) {
	for k := range c.entries {
		if k.session == s {
			delete(c.entries, k)
		}
	}
}

// Forget removes a session that left.
func (c *Cache) Forget(s model.SessionID) { c.InvalidateSession(s) }

// Generation is the current generation (for tests and PermissionInfo flush).
func (c *Cache) Generation() uint64 { return c.gen }
