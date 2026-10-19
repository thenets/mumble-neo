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
	gen uint64
	// entries is per session so InvalidateSession / Forget are O(1). A
	// session's map is dropped wholesale when its generation is stale.
	entries map[model.SessionID]*sessionCache
}

type sessionCache struct {
	gen   uint64
	perms map[model.ChannelID]model.Perm
}

// NewCache returns an empty cache.
func NewCache() *Cache {
	return &Cache{entries: map[model.SessionID]*sessionCache{}}
}

// Get returns s's permissions in ch, evaluating and storing them on a miss.
// The result never carries model.PermCached; the caller adds it to a
// PermissionInfo if it wants to.
func (c *Cache) Get(t Tree, s Subject, ch model.ChannelID) model.Perm {
	sc := c.entries[s.Session()]
	if sc == nil || sc.gen != c.gen {
		sc = &sessionCache{gen: c.gen, perms: map[model.ChannelID]model.Perm{}}
		c.entries[s.Session()] = sc
	} else if p, ok := sc.perms[ch]; ok {
		return p
	}
	p := Evaluate(t, s, ch)
	sc.perms[ch] = p
	return p
}

// Has is acl.Has through the cache: every bit of perm, root-only bits
// checked in the root channel.
func (c *Cache) Has(t Tree, s Subject, ch model.ChannelID, perm model.Perm) bool {
	return hasWith(perm, ch, func(x model.ChannelID) model.Perm { return c.Get(t, s, x) })
}

// Peek returns a cached value without evaluating (ok is false on a miss).
func (c *Cache) Peek(s model.SessionID, ch model.ChannelID) (model.Perm, bool) {
	sc := c.entries[s]
	if sc == nil || sc.gen != c.gen {
		return 0, false
	}
	p, ok := sc.perms[ch]
	return p, ok
}

// Invalidate drops every entry (O(1) generation bump).
func (c *Cache) Invalidate() { c.gen++ }

// InvalidateSession drops one session's entries.
func (c *Cache) InvalidateSession(s model.SessionID) { delete(c.entries, s) }

// Forget removes a session that left.
func (c *Cache) Forget(s model.SessionID) { c.InvalidateSession(s) }

// Generation is the current generation (for tests and PermissionInfo flush).
func (c *Cache) Generation() uint64 { return c.gen }
