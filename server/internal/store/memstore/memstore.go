// Package memstore is an in-memory store.Store for tests. It implements the
// full contract (see store.Store) with deep copies so callers cannot alias
// its state.
//
// It must keep passing storetest.
package memstore

import (
	"bytes"
	"context"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/store"
)

// Store is the in-memory implementation.
type Store struct {
	mu       sync.Mutex
	closed   bool
	meta     map[string]string
	config   map[string]string
	channels map[model.ChannelID]model.Channel
	links    map[model.ChannelLink]struct{}
	acls     map[model.ChannelID]model.ChannelACL
	users    map[model.UserID]model.RegisteredUser
	nextUser model.UserID
	keys     map[model.Fingerprint]model.UserKey
	bans     []model.Ban
	blobs    map[model.Hash]memBlob
	classic  map[string][]byte
	guests   map[model.Fingerprint]guestAvatar
}

type guestAvatar struct {
	hash     model.Hash
	lastUsed time.Time
}

type memBlob struct {
	model.Blob
	lastUsed     time.Time
	pendingUntil time.Time
}

var (
	_ store.Store     = (*Store)(nil)
	_ store.BanPruner = (*Store)(nil)
)

// New returns a fresh store seeded like a new sqlite database: the root
// channel with murmur's default root ACL (store.DefaultRootACL), a server id
// and the schema version meta key.
func New() *Store {
	return &Store{
		meta: map[string]string{
			store.MetaServerID:      store.NewServerID(),
			store.MetaSchemaVersion: "1",
		},
		config:   map[string]string{},
		channels: map[model.ChannelID]model.Channel{model.RootChannel: store.DefaultRoot()},
		links:    map[model.ChannelLink]struct{}{},
		acls:     map[model.ChannelID]model.ChannelACL{model.RootChannel: store.DefaultRootACL()},
		users:    map[model.UserID]model.RegisteredUser{},
		nextUser: 1,
		keys:     map[model.Fingerprint]model.UserKey{},
		blobs:    map[model.Hash]memBlob{},
	}
}

func (s *Store) lock() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return store.ErrClosed
	}
	return nil
}

// Close implements store.Store.
func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed = true
	return nil
}

// ClassicIdentity implements store.Store.
func (s *Store) ClassicIdentity(_ context.Context, certHash string, fresh []byte) ([]byte, error) {
	if err := s.lock(); err != nil {
		return nil, err
	}
	defer s.mu.Unlock()
	if s.classic == nil {
		s.classic = map[string][]byte{}
	}
	if k, ok := s.classic[certHash]; ok {
		return slices.Clone(k), nil
	}
	s.classic[certHash] = slices.Clone(fresh)
	return slices.Clone(fresh), nil
}

// GuestAvatar implements store.Store.
func (s *Store) GuestAvatar(_ context.Context, fp model.Fingerprint) (model.Hash, error) {
	if err := s.lock(); err != nil {
		return model.Hash{}, err
	}
	defer s.mu.Unlock()
	return s.guests[store.NormFingerprint(fp)].hash, nil
}

// SetGuestAvatar implements store.Store.
func (s *Store) SetGuestAvatar(_ context.Context, fp model.Fingerprint, h model.Hash, now time.Time) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	fp = store.NormFingerprint(fp)
	if h.IsZero() {
		delete(s.guests, fp)
		return nil
	}
	if s.guests == nil {
		s.guests = map[model.Fingerprint]guestAvatar{}
	}
	s.guests[fp] = guestAvatar{hash: h, lastUsed: now}
	return nil
}

// TouchGuestAvatar implements store.Store.
func (s *Store) TouchGuestAvatar(_ context.Context, fp model.Fingerprint, now time.Time) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	fp = store.NormFingerprint(fp)
	if g, ok := s.guests[fp]; ok {
		g.lastUsed = now
		s.guests[fp] = g
	}
	return nil
}

// PruneGuestAvatars implements store.Store.
func (s *Store) PruneGuestAvatars(_ context.Context, before time.Time, keep int) (int, error) {
	if err := s.lock(); err != nil {
		return 0, err
	}
	defer s.mu.Unlock()
	n := 0
	type entry struct {
		fp model.Fingerprint
		g  guestAvatar
	}
	var live []entry
	for fp, g := range s.guests {
		if !before.IsZero() && g.lastUsed.Before(before) {
			delete(s.guests, fp)
			n++
			continue
		}
		live = append(live, entry{fp, g})
	}
	if keep > 0 && len(live) > keep {
		// Most recently used first, ties by fingerprint (like sqlite).
		slices.SortFunc(live, func(a, b entry) int {
			if c := b.g.lastUsed.Compare(a.g.lastUsed); c != 0 {
				return c
			}
			return strings.Compare(string(a.fp), string(b.fp))
		})
		for _, e := range live[keep:] {
			delete(s.guests, e.fp)
			n++
		}
	}
	return n, nil
}

// GuestAvatars implements store.Store.
func (s *Store) GuestAvatars(_ context.Context) ([]model.Hash, error) {
	if err := s.lock(); err != nil {
		return nil, err
	}
	defer s.mu.Unlock()
	seen := map[model.Hash]bool{}
	var out []model.Hash
	for _, g := range s.guests {
		if h := g.hash; !seen[h] {
			seen[h] = true
			out = append(out, h)
		}
	}
	slices.SortFunc(out, func(a, b model.Hash) int { return bytes.Compare(a[:], b[:]) })
	return out, nil
}

// GetMeta implements store.Store.
func (s *Store) GetMeta(_ context.Context, key string) (string, error) {
	if err := s.lock(); err != nil {
		return "", err
	}
	defer s.mu.Unlock()
	v, ok := s.meta[key]
	if !ok {
		return "", store.ErrNotFound
	}
	return v, nil
}

// SetMeta implements store.Store.
func (s *Store) SetMeta(_ context.Context, key, value string) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	s.meta[key] = value
	return nil
}

// DeleteMeta implements store.Store.
func (s *Store) DeleteMeta(_ context.Context, key string) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	delete(s.meta, key)
	return nil
}

// ConfigValues implements store.Store.
func (s *Store) ConfigValues(context.Context) (map[string]string, error) {
	if err := s.lock(); err != nil {
		return nil, err
	}
	defer s.mu.Unlock()
	out := make(map[string]string, len(s.config))
	for k, v := range s.config {
		out[k] = v
	}
	return out, nil
}

// SetConfigValue implements store.Store.
func (s *Store) SetConfigValue(_ context.Context, key, value string) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	s.config[key] = value
	return nil
}

// DeleteConfigValue implements store.Store.
func (s *Store) DeleteConfigValue(_ context.Context, key string) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	delete(s.config, key)
	return nil
}

// UpdateConfigValues implements store.Store.
func (s *Store) UpdateConfigValues(_ context.Context, set map[string]string, remove []string) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	for _, k := range remove {
		delete(s.config, k)
	}
	for k, v := range set {
		s.config[k] = v
	}
	return nil
}

// Channels implements store.Store.
func (s *Store) Channels(context.Context) ([]model.Channel, error) {
	if err := s.lock(); err != nil {
		return nil, err
	}
	defer s.mu.Unlock()
	out := make([]model.Channel, 0, len(s.channels))
	for _, c := range s.channels {
		out = append(out, c)
	}
	slices.SortFunc(out, func(a, b model.Channel) int { return int(a.ID) - int(b.ID) })
	return out, nil
}

// PutChannel implements store.Store.
func (s *Store) PutChannel(_ context.Context, ch model.Channel) error {
	if ch.Temporary {
		return store.ErrConflict
	}
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	if ch.ID == model.RootChannel {
		ch.Parent = model.RootChannel
	}
	s.channels[ch.ID] = ch
	return nil
}

// DeleteChannels implements store.Store.
func (s *Store) DeleteChannels(_ context.Context, ids []model.ChannelID) error {
	if slices.Contains(ids, model.RootChannel) {
		return store.ErrConflict
	}
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	for _, id := range ids {
		delete(s.channels, id)
		delete(s.acls, id)
		for l := range s.links {
			if l.A == id || l.B == id {
				delete(s.links, l)
			}
		}
	}
	return nil
}

// Links implements store.Store.
func (s *Store) Links(context.Context) ([]model.ChannelLink, error) {
	if err := s.lock(); err != nil {
		return nil, err
	}
	defer s.mu.Unlock()
	out := make([]model.ChannelLink, 0, len(s.links))
	for l := range s.links {
		out = append(out, l)
	}
	slices.SortFunc(out, func(a, b model.ChannelLink) int {
		if a.A != b.A {
			return int(a.A) - int(b.A)
		}
		return int(a.B) - int(b.B)
	})
	return out, nil
}

// AddLink implements store.Store.
func (s *Store) AddLink(_ context.Context, l model.ChannelLink) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	if l.A == l.B {
		return store.ErrConflict
	}
	if _, ok := s.channels[l.A]; !ok {
		return store.ErrNotFound
	}
	if _, ok := s.channels[l.B]; !ok {
		return store.ErrNotFound
	}
	s.links[l.Normalize()] = struct{}{}
	return nil
}

// RemoveLink implements store.Store.
func (s *Store) RemoveLink(_ context.Context, l model.ChannelLink) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	delete(s.links, l.Normalize())
	return nil
}

func copyACL(a model.ChannelACL) model.ChannelACL {
	out := model.ChannelACL{InheritACL: a.InheritACL, Entries: slices.Clone(a.Entries)}
	for _, g := range a.Groups {
		g.Add = dedupe(g.Add)
		g.Remove = dedupe(g.Remove)
		out.Groups = append(out.Groups, g)
	}
	return out
}

// dedupe copies ids keeping the first occurrence of each.
func dedupe(ids []model.UserID) []model.UserID {
	if ids == nil {
		return nil
	}
	out := make([]model.UserID, 0, len(ids))
	for _, id := range ids {
		if !slices.Contains(out, id) {
			out = append(out, id)
		}
	}
	return out
}

// ACLs implements store.Store.
func (s *Store) ACLs(context.Context) (map[model.ChannelID]model.ChannelACL, error) {
	if err := s.lock(); err != nil {
		return nil, err
	}
	defer s.mu.Unlock()
	out := make(map[model.ChannelID]model.ChannelACL, len(s.acls))
	for id, a := range s.acls {
		if len(a.Entries) == 0 && len(a.Groups) == 0 {
			continue
		}
		a.InheritACL = s.channels[id].InheritACL
		out[id] = copyACL(a)
	}
	return out, nil
}

// SetACL implements store.Store.
func (s *Store) SetACL(_ context.Context, ch model.ChannelID, acl model.ChannelACL) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	c, ok := s.channels[ch]
	if !ok {
		return store.ErrNotFound
	}
	names := map[string]bool{}
	for _, g := range acl.Groups {
		if names[g.Name] {
			return store.ErrConflict
		}
		names[g.Name] = true
	}
	c.InheritACL = acl.InheritACL
	s.channels[ch] = c
	s.acls[ch] = copyACL(acl)
	return nil
}

func (s *Store) nameTaken(name string, except model.UserID) bool {
	for _, u := range s.users {
		if u.ID != except && store.FoldName(u.Name) == store.FoldName(name) {
			return true
		}
	}
	return false
}

// CreateUser implements store.Store.
func (s *Store) CreateUser(_ context.Context, u model.RegisteredUser, key model.UserKey) (model.UserID, error) {
	if err := s.lock(); err != nil {
		return 0, err
	}
	defer s.mu.Unlock()
	if s.nameTaken(u.Name, 0) {
		return 0, store.ErrConflict
	}
	key.Fingerprint = store.NormFingerprint(key.Fingerprint)
	if _, ok := s.keys[key.Fingerprint]; ok {
		return 0, store.ErrConflict
	}
	u.ID = s.nextUser
	s.nextUser++
	if u.LastUsed.IsZero() {
		u.LastUsed = u.Created
	}
	s.users[u.ID] = u
	key.UserID = u.ID
	key.SPKI = slices.Clone(key.SPKI)
	s.keys[key.Fingerprint] = key
	return u.ID, nil
}

// User implements store.Store.
func (s *Store) User(_ context.Context, id model.UserID) (model.RegisteredUser, error) {
	if err := s.lock(); err != nil {
		return model.RegisteredUser{}, err
	}
	defer s.mu.Unlock()
	u, ok := s.users[id]
	if !ok {
		return model.RegisteredUser{}, store.ErrNotFound
	}
	return u, nil
}

// UserByName implements store.Store.
func (s *Store) UserByName(_ context.Context, name string) (model.RegisteredUser, error) {
	if err := s.lock(); err != nil {
		return model.RegisteredUser{}, err
	}
	defer s.mu.Unlock()
	for _, u := range s.users {
		if store.FoldName(u.Name) == store.FoldName(name) {
			return u, nil
		}
	}
	return model.RegisteredUser{}, store.ErrNotFound
}

// Users implements store.Store.
func (s *Store) Users(context.Context) ([]model.RegisteredUser, error) {
	if err := s.lock(); err != nil {
		return nil, err
	}
	defer s.mu.Unlock()
	out := make([]model.RegisteredUser, 0, len(s.users))
	for _, u := range s.users {
		out = append(out, u)
	}
	slices.SortFunc(out, func(a, b model.RegisteredUser) int { return int(a.ID) - int(b.ID) })
	return out, nil
}

// UserCount implements store.Store.
func (s *Store) UserCount(context.Context) (int, error) {
	if err := s.lock(); err != nil {
		return 0, err
	}
	defer s.mu.Unlock()
	return len(s.users), nil
}

// UpdateUser implements store.Store.
func (s *Store) UpdateUser(_ context.Context, u model.RegisteredUser) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	old, ok := s.users[u.ID]
	if !ok {
		return store.ErrNotFound
	}
	if s.nameTaken(u.Name, u.ID) {
		return store.ErrConflict
	}
	u.Created, u.LastUsed = old.Created, old.LastUsed
	s.users[u.ID] = u
	return nil
}

// DeleteUser implements store.Store.
func (s *Store) DeleteUser(_ context.Context, id model.UserID) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	if _, ok := s.users[id]; !ok {
		return store.ErrNotFound
	}
	delete(s.users, id)
	for fp, k := range s.keys {
		if k.UserID == id {
			delete(s.keys, fp)
		}
	}
	for ch, a := range s.acls {
		a.Entries = slices.DeleteFunc(a.Entries, func(e model.ACLEntry) bool { return e.HasUser && e.UserID == id })
		for i := range a.Groups {
			a.Groups[i].Add = slices.DeleteFunc(a.Groups[i].Add, func(u model.UserID) bool { return u == id })
			a.Groups[i].Remove = slices.DeleteFunc(a.Groups[i].Remove, func(u model.UserID) bool { return u == id })
		}
		s.acls[ch] = a
	}
	return nil
}

// TouchUsers implements store.Store.
func (s *Store) TouchUsers(_ context.Context, seen []model.UserSeen) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	for _, t := range seen {
		if u, ok := s.users[t.UserID]; ok {
			u.LastSeen, u.LastChannel = t.LastSeen, t.LastChannel
			if t.LastSeen.After(u.LastUsed) {
				u.LastUsed = t.LastSeen
			}
			s.users[t.UserID] = u
		}
	}
	return nil
}

// AddKey implements store.Store.
func (s *Store) AddKey(_ context.Context, k model.UserKey) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	if _, ok := s.users[k.UserID]; !ok {
		return store.ErrNotFound
	}
	k.Fingerprint = store.NormFingerprint(k.Fingerprint)
	if _, ok := s.keys[k.Fingerprint]; ok {
		return store.ErrConflict
	}
	k.SPKI = slices.Clone(k.SPKI)
	s.keys[k.Fingerprint] = k
	return nil
}

// KeyByFingerprint implements store.Store.
func (s *Store) KeyByFingerprint(_ context.Context, fp model.Fingerprint) (model.UserKey, error) {
	if err := s.lock(); err != nil {
		return model.UserKey{}, err
	}
	defer s.mu.Unlock()
	k, ok := s.keys[store.NormFingerprint(fp)]
	if !ok {
		return model.UserKey{}, store.ErrNotFound
	}
	k.SPKI = slices.Clone(k.SPKI)
	return k, nil
}

// UserKeys implements store.Store.
func (s *Store) UserKeys(_ context.Context, id model.UserID) ([]model.UserKey, error) {
	if err := s.lock(); err != nil {
		return nil, err
	}
	defer s.mu.Unlock()
	var out []model.UserKey
	for _, k := range s.keys {
		if k.UserID == id {
			k.SPKI = slices.Clone(k.SPKI)
			out = append(out, k)
		}
	}
	slices.SortFunc(out, func(a, b model.UserKey) int { return strings.Compare(string(a.Fingerprint), string(b.Fingerprint)) })
	return out, nil
}

// RemoveKey implements store.Store.
func (s *Store) RemoveKey(_ context.Context, fp model.Fingerprint) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	fp = store.NormFingerprint(fp)
	k, ok := s.keys[fp]
	if !ok {
		return store.ErrNotFound
	}
	n := 0
	for _, o := range s.keys {
		if o.UserID == k.UserID {
			n++
		}
	}
	if n <= 1 {
		return store.ErrConflict
	}
	delete(s.keys, fp)
	return nil
}

// Bans implements store.Store.
func (s *Store) Bans(context.Context) ([]model.Ban, error) {
	if err := s.lock(); err != nil {
		return nil, err
	}
	defer s.mu.Unlock()
	return slices.Clone(s.bans), nil
}

// SetBans implements store.Store.
func (s *Store) SetBans(_ context.Context, bans []model.Ban) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	s.bans = slices.Clone(bans)
	return nil
}

// PruneExpiredBans implements store.BanPruner.
func (s *Store) PruneExpiredBans(_ context.Context, now time.Time) (int, error) {
	if err := s.lock(); err != nil {
		return 0, err
	}
	defer s.mu.Unlock()
	n := len(s.bans)
	s.bans = slices.DeleteFunc(s.bans, func(b model.Ban) bool { return b.Expired(now) })
	return n - len(s.bans), nil
}

// PutBlob implements store.Store.
func (s *Store) PutBlob(_ context.Context, b model.Blob) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	now := time.Now()
	if old, ok := s.blobs[b.Hash]; ok {
		if now.After(old.lastUsed) {
			old.lastUsed = now
		}
		old.pendingUntil = time.Time{}
		s.blobs[b.Hash] = old
		return nil
	}
	s.storeBlob(b, now, time.Time{})
	return nil
}

func (s *Store) storeBlob(b model.Blob, now, pendingUntil time.Time) {
	if b.Created.IsZero() {
		b.Created = now
	}
	b.Data = slices.Clone(b.Data)
	if b.Data == nil {
		b.Data = []byte{}
	}
	s.blobs[b.Hash] = memBlob{Blob: b, lastUsed: b.Created, pendingUntil: pendingUntil}
}

func (s *Store) prunePendingBlobs(now time.Time) int {
	n := 0
	for hash, b := range s.blobs {
		if !b.pendingUntil.IsZero() && !b.pendingUntil.After(now) {
			delete(s.blobs, hash)
			n++
		}
	}
	return n
}

func (s *Store) PrunePendingBlobs(_ context.Context, now time.Time) (int, error) {
	if err := s.lock(); err != nil {
		return 0, err
	}
	defer s.mu.Unlock()
	return s.prunePendingBlobs(now), nil
}

func (s *Store) PutBlobUpload(_ context.Context, b model.Blob, limits store.BlobUploadLimits) (bool, error) {
	if err := s.lock(); err != nil {
		return false, err
	}
	defer s.mu.Unlock()
	s.prunePendingBlobs(limits.Now)
	if old, ok := s.blobs[b.Hash]; ok {
		if limits.Now.After(old.lastUsed) {
			old.lastUsed = limits.Now
		}
		if !old.pendingUntil.IsZero() && limits.Expires.After(old.pendingUntil) {
			old.pendingUntil = limits.Expires
		}
		s.blobs[b.Hash] = old
		return false, nil
	}
	var total, pending uint64
	var count int
	for _, b := range s.blobs {
		size := uint64(len(b.Data))
		total += size
		if !b.pendingUntil.IsZero() {
			pending += size
			count++
		}
	}
	if limits.MaxBytes > 0 && total+uint64(len(b.Data)) > limits.MaxBytes {
		return false, store.ErrBlobStoreFull
	}
	if limits.ReserveBytes > 0 && limits.MaxBytes > 0 &&
		total+uint64(len(b.Data)) > limits.MaxBytes-min(limits.MaxBytes, limits.ReserveBytes) ||
		limits.PendingBytes > 0 && pending+uint64(len(b.Data)) > limits.PendingBytes ||
		limits.PendingCount > 0 && count >= limits.PendingCount {
		return false, store.ErrPendingBlobsFull
	}
	s.storeBlob(b, limits.Now, limits.Expires)
	return true, nil
}

func (s *Store) UseBlobs(_ context.Context, hashes []model.Hash, now time.Time, publish bool) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	for _, h := range hashes {
		b, ok := s.blobs[h]
		if !ok || !b.pendingUntil.IsZero() && !b.pendingUntil.After(now) {
			return store.ErrNotFound
		}
	}
	if publish {
		for _, h := range hashes {
			b := s.blobs[h]
			if now.After(b.lastUsed) {
				b.lastUsed = now
			}
			b.pendingUntil = time.Time{}
			s.blobs[h] = b
		}
	}
	return nil
}

// GetBlob implements store.Store. It refreshes LastUsed when older than
// store.BlobTouchInterval.
func (s *Store) GetBlob(_ context.Context, h model.Hash) (model.Blob, error) {
	if err := s.lock(); err != nil {
		return model.Blob{}, err
	}
	defer s.mu.Unlock()
	b, ok := s.blobs[h]
	now := time.Now()
	if !ok || !b.pendingUntil.IsZero() && !b.pendingUntil.After(now) {
		return model.Blob{}, store.ErrNotFound
	}
	if b.pendingUntil.IsZero() && now.Sub(b.lastUsed) > store.BlobTouchInterval {
		b.lastUsed = now
		s.blobs[h] = b
	}
	out := b.Blob
	out.Data = slices.Clone(out.Data)
	return out, nil
}

// BlobInfo implements store.Store, ordered by hash.
func (s *Store) BlobInfo(context.Context) ([]store.BlobMeta, error) {
	if err := s.lock(); err != nil {
		return nil, err
	}
	defer s.mu.Unlock()
	out := make([]store.BlobMeta, 0, len(s.blobs))
	for _, b := range s.blobs {
		out = append(out, store.BlobMeta{Hash: b.Hash, Mime: b.Mime, Size: int64(len(b.Data)), Created: b.Created, LastUsed: b.lastUsed, PendingUntil: b.pendingUntil})
	}
	slices.SortFunc(out, func(a, b store.BlobMeta) int { return bytes.Compare(a.Hash[:], b.Hash[:]) })
	return out, nil
}

// DeleteBlob implements store.Store.
func (s *Store) DeleteBlob(_ context.Context, h model.Hash) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	delete(s.blobs, h)
	return nil
}

func (s *Store) DeletePendingBlob(_ context.Context, h model.Hash) error {
	if err := s.lock(); err != nil {
		return err
	}
	defer s.mu.Unlock()
	if b, ok := s.blobs[h]; ok && !b.pendingUntil.IsZero() {
		delete(s.blobs, h)
	}
	return nil
}

func (s *Store) DeleteUnusedBlob(_ context.Context, h model.Hash, cutoff time.Time) (bool, error) {
	if err := s.lock(); err != nil {
		return false, err
	}
	defer s.mu.Unlock()
	b, ok := s.blobs[h]
	if !ok || !b.pendingUntil.IsZero() || b.lastUsed.After(cutoff) || b.Created.After(cutoff) {
		return false, nil
	}
	delete(s.blobs, h)
	return true, nil
}

// UsersByIDs implements store.Store.
func (s *Store) UsersByIDs(_ context.Context, ids []model.UserID) ([]model.RegisteredUser, error) {
	if err := s.lock(); err != nil {
		return nil, err
	}
	defer s.mu.Unlock()
	var out []model.RegisteredUser
	for _, id := range dedupe(slices.Clone(ids)) {
		if u, ok := s.users[id]; ok {
			out = append(out, u)
		}
	}
	slices.SortFunc(out, func(a, b model.RegisteredUser) int { return int(a.ID) - int(b.ID) })
	return out, nil
}

// UsersByNames implements store.Store.
func (s *Store) UsersByNames(_ context.Context, names []string) ([]model.RegisteredUser, error) {
	if err := s.lock(); err != nil {
		return nil, err
	}
	defer s.mu.Unlock()
	want := map[string]bool{}
	for _, n := range names {
		want[store.FoldName(n)] = true
	}
	var out []model.RegisteredUser
	for _, u := range s.users {
		if want[store.FoldName(u.Name)] {
			out = append(out, u)
		}
	}
	slices.SortFunc(out, func(a, b model.RegisteredUser) int { return int(a.ID) - int(b.ID) })
	return out, nil
}

// KeyCounts implements store.Store.
func (s *Store) KeyCounts(context.Context) (map[model.UserID]int, error) {
	if err := s.lock(); err != nil {
		return nil, err
	}
	defer s.mu.Unlock()
	out := map[model.UserID]int{}
	for _, k := range s.keys {
		out[k.UserID]++
	}
	return out, nil
}

// HasBlobs implements store.Store.
func (s *Store) HasBlobs(_ context.Context, hashes []model.Hash) (map[model.Hash]bool, error) {
	if err := s.lock(); err != nil {
		return nil, err
	}
	defer s.mu.Unlock()
	out := map[model.Hash]bool{}
	for _, h := range hashes {
		if _, ok := s.blobs[h]; ok {
			out[h] = true
		}
	}
	return out, nil
}

// BlobBytes implements store.Store.
func (s *Store) BlobBytes(context.Context) (int64, error) {
	if err := s.lock(); err != nil {
		return 0, err
	}
	defer s.mu.Unlock()
	var n int64
	for _, b := range s.blobs {
		n += int64(len(b.Data))
	}
	return n, nil
}
