package state

// The helper API every handler builds on. README.md documents it. Keep the
// signatures stable; add new helpers rather than changing these.

import (
	"crypto/sha256"
	"crypto/subtle"
	"net/netip"
	"slices"
	"sort"
	"time"

	"github.com/thenets/mumble-neo/server/internal/acl"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/store"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Func runs Fn on the actor goroutine (tests, and session-layer code such as
// blob handlers that must read actor state). Fn must not block.
type Func struct{ Fn func(a *Actor) }

func (*Func) command() {}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

// sendTo encodes msg with req and enqueues it for one client (no
// state_version: use deltaTo for state changes). A full queue marks the
// client slow; it is removed at the end of the drain.
func (a *Actor) sendTo(c *client, req uint32, msg *pb.ServerMessage) {
	msg.Req = req
	frame, err := wire.EncodeFrame(msg)
	if err != nil {
		a.log.Error("state: encode", "err", err)
		return
	}
	a.sendFrame(c, frame)
}

// encodeMsg encodes a non-state message once (state_version 0) so it can be
// sent to many clients with sendFrame.
func (a *Actor) encodeMsg(msg *pb.ServerMessage) []byte {
	frame, err := wire.EncodeFrame(msg)
	if err != nil {
		a.log.Error("state: encode", "err", err)
		return nil
	}
	return frame
}

// send is sendTo with req 0 (an unsolicited, non-state message such as a
// TextMessage or PermissionInfo).
func (a *Actor) send(c *client, msg *pb.ServerMessage) { a.sendTo(c, 0, msg) }

func (a *Actor) sendFrame(c *client, frame []byte) {
	if c.slow {
		return
	}
	if !c.conn.Send(frame) {
		c.slow = true
		a.slow = append(a.slow, c)
	}
}

// bump advances state_version for a delta about to be sent. Every bump
// marks the voice snapshot dirty (cheap: it is rebuilt once per drain).
func (a *Actor) bump() uint64 {
	a.version++
	a.dirty = true
	a.voiceDirty = true
	return a.version
}

// encodeDelta stamps msg with a new state_version and encodes it (nil on an
// encoding failure, which is logged).
func (a *Actor) encodeDelta(msg *pb.ServerMessage) []byte {
	msg.StateVersion = a.bump()
	frame, err := wire.EncodeFrame(msg)
	if err != nil {
		a.log.Error("state: encode", "err", err)
		return nil
	}
	return frame
}

// broadcast sends one state delta to every client (encoded once).
func (a *Actor) broadcast(msg *pb.ServerMessage) {
	frame := a.encodeDelta(msg)
	if frame == nil {
		return
	}
	for _, c := range a.clients {
		a.sendFrame(c, frame)
	}
}

// broadcastExcept is broadcast skipping one client.
func (a *Actor) broadcastExcept(skip *client, msg *pb.ServerMessage) {
	frame := a.encodeDelta(msg)
	if frame == nil {
		return
	}
	for _, c := range a.clients {
		if c != skip {
			a.sendFrame(c, frame)
		}
	}
}

// deltaEach sends one state delta whose content depends on the recipient
// (can_enter, listening_volume): every recipient gets build(itself) stamped
// with the same new state_version. build may return nil to skip a client.
func (a *Actor) deltaEach(build func(viewer *client) *pb.ServerMessage) {
	v := a.bump()
	for _, c := range a.clients {
		msg := build(c)
		if msg == nil {
			continue
		}
		msg.StateVersion = v
		frame, err := wire.EncodeFrame(msg)
		if err != nil {
			a.log.Error("state: encode", "err", err)
			continue
		}
		a.sendFrame(c, frame)
	}
}

// deltaTo sends a state delta to one client only (its own new
// state_version; other sessions simply never see that version).
func (a *Actor) deltaTo(c *client, msg *pb.ServerMessage) {
	if frame := a.encodeDelta(msg); frame != nil {
		a.sendFrame(c, frame)
	}
}

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------

// clientList returns the clients sorted by session id (deterministic order
// for iteration that mutates a.clients).
func (a *Actor) clientList() []*client {
	out := make([]*client, 0, len(a.clients))
	for _, c := range a.clients {
		out = append(out, c)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].session < out[j].session })
	return out
}

// target resolves a request's session field: 0 means the caller.
func (a *Actor) target(k *call, session uint32) (*client, *Status) {
	if session == 0 || model.SessionID(session) == k.c.session {
		return k.c, nil
	}
	t, ok := a.clients[model.SessionID(session)]
	if !ok {
		return nil, &Status{Code: pb.Code_CODE_NOT_FOUND, Session: model.SessionID(session), Message: "no such session"}
	}
	return t, nil
}

// clientByFingerprint finds an online session by identity.
func (a *Actor) clientByFingerprint(fp model.Fingerprint) *client {
	for _, c := range a.clients {
		if c.fingerprint == fp {
			return c
		}
	}
	return nil
}

// clientsOfUser returns the online sessions of a registered user.
func (a *Actor) clientsOfUser(id model.UserID) []*client {
	var out []*client
	for _, c := range a.clientList() {
		if id != model.NoUser && c.userID == id {
			out = append(out, c)
		}
	}
	return out
}

// usersIn returns the clients in channel ch.
func (a *Actor) usersIn(ch model.ChannelID) []*client {
	var out []*client
	for _, c := range a.clientList() {
		if c.channel == ch {
			out = append(out, c)
		}
	}
	return out
}

// channel returns a channel or NOT_FOUND.
func (a *Actor) channel(id uint32) (*channel, *Status) {
	ch, ok := a.chans[model.ChannelID(id)]
	if !ok {
		return nil, &Status{Code: pb.Code_CODE_NOT_FOUND, Channel: model.ChannelID(id), Message: "no such channel"}
	}
	return ch, nil
}

// subtree returns id and all its descendants, parents first.
func (a *Actor) subtree(id model.ChannelID) []model.ChannelID {
	out := []model.ChannelID{id}
	for i := 0; i < len(out); i++ {
		if ch := a.chans[out[i]]; ch != nil {
			out = append(out, ch.children...)
		}
	}
	return out
}

// depth is the number of edges from the root to id.
func (a *Actor) depth(id model.ChannelID) int {
	d := 0
	for id != model.RootChannel && d < 4096 {
		ch := a.chans[id]
		if ch == nil {
			break
		}
		id = ch.Parent
		d++
	}
	return d
}

// isDescendant reports whether ch is anc or below it.
func (a *Actor) isDescendant(ch, anc model.ChannelID) bool {
	for i := 0; i < 4096; i++ {
		if ch == anc {
			return true
		}
		if ch == model.RootChannel {
			return false
		}
		c := a.chans[ch]
		if c == nil {
			return false
		}
		ch = c.Parent
	}
	return false
}

func (a *Actor) sortChildren(ch *channel) {
	slices.SortFunc(ch.children, func(x, y model.ChannelID) int {
		cx, cy := a.chans[x], a.chans[y]
		if cx == nil || cy == nil {
			return int(x) - int(y)
		}
		if cx.Position != cy.Position {
			if cx.Position < cy.Position {
				return -1
			}
			return 1
		}
		if cx.Name != cy.Name {
			if cx.Name < cy.Name {
				return -1
			}
			return 1
		}
		return int(x) - int(y)
	})
}

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

// permIn is c's effective permission mask in ch (through the ACL cache).
func (a *Actor) permIn(c *client, ch model.ChannelID) model.Perm {
	return a.perms.Get(a.chans, c, ch)
}

// has reports whether c holds every bit of perm in ch (root-only bits are
// checked in the root channel).
func (a *Actor) has(c *client, ch model.ChannelID, perm model.Perm) bool {
	return a.perms.Has(a.chans, c, ch, perm)
}

// need is has as a handler result: nil when allowed, PERMISSION_DENIED
// (naming the bit and the channel it was checked in) otherwise.
func (a *Actor) need(c *client, ch model.ChannelID, perm model.Perm) *Status {
	if a.has(c, ch, perm) {
		return nil
	}
	where := ch
	if perm&model.PermRootOnly == perm {
		where = model.RootChannel
	}
	return denied(perm, where)
}

// protected is ADMIN_PROTECTED when target is an immutable superuser and
// the actor is not one.
func protected(actor, target *client) *Status {
	if target.superUser && !actor.superUser && actor != target {
		return &Status{Code: pb.Code_CODE_ADMIN_PROTECTED, Session: target.session, Message: "the user is a protected administrator"}
	}
	return nil
}

// isMember evaluates a group expression for c in channel ch (as ACL entries
// and voice target group filters do).
func (a *Actor) isMember(c *client, ch model.ChannelID, group string) bool {
	return acl.IsMember(a.chans, ch, ch, group, c)
}

// aclChanged must be called after any ACL, group, token, registration or
// tree (parent) change: it bumps the ACL cache generation, sends every
// client PermissionInfo{flush}, re-evaluates suppress (Speak) and can_enter
// / enter_restricted, and rebuilds voice routes.
func (a *Actor) aclChanged() {
	a.perms.Invalidate()
	a.permEpoch++
	a.voiceDirty = true
	for _, c := range a.clientList() {
		a.sendFlush(c)
	}
	// enter_restricted is per channel.
	var changed []model.ChannelID
	for id := range a.chans {
		r := a.computeEnterRestricted(id)
		if r != a.enterRestricted[id] {
			a.enterRestricted[id] = r
			changed = append(changed, id)
		}
	}
	slices.Sort(changed)
	for _, id := range changed {
		r := a.enterRestricted[id]
		a.broadcast(&pb.ServerMessage{Msg: &pb.ServerMessage_ChannelState{ChannelState: &pb.ChannelState{
			ChannelId: uint32(id), EnterRestricted: &r,
		}}})
	}
	for _, c := range a.clientList() {
		a.refreshSuppress(c, 0)
		a.refreshCanEnter(c)
	}
	a.checkSharePerms(nil)
}

// sendFlush tells c to drop its cached permissions. It carries c's fresh
// root mask (Cached set): "drop everything, then this", so the client is
// never left without the root-only bits (Kick, Ban, Register, ...).
func (a *Actor) sendFlush(c *client) {
	a.send(c, &pb.ServerMessage{Msg: &pb.ServerMessage_Permission{Permission: &pb.PermissionInfo{
		ChannelId:   uint32(model.RootChannel),
		Permissions: uint64(a.permIn(c, model.RootChannel) | model.PermCached),
		Flush:       true,
	}}})
}

// sessionPermsChanged is aclChanged for one session (its tokens or
// registration changed): drops its cache, sends it PermissionInfo{flush},
// re-evaluates its suppress and can_enter.
func (a *Actor) sessionPermsChanged(c *client) {
	a.perms.InvalidateSession(c.session)
	a.permEpoch++
	a.voiceDirty = true
	a.sendFlush(c)
	a.refreshSuppress(c, 0)
	a.refreshCanEnter(c)
	a.checkSharePerms(c)
}

// refreshSuppress sets suppress to !Speak in the user's channel when that
// changed, broadcasting the delta (actor 0 = server).
func (a *Actor) refreshSuppress(c *client, actor model.SessionID) {
	sup := !a.has(c, c.channel, model.PermSpeak)
	if sup == c.suppress {
		return
	}
	c.suppress = sup
	a.broadcast(userMsg(&pb.UserState{Session: uint32(c.session), Suppress: &sup, Actor: uint32(actor)}))
}

// refreshCanEnter sends c ChannelState{can_enter} for every channel whose
// value changed since c was last told.
func (a *Actor) refreshCanEnter(c *client) {
	ids := make([]model.ChannelID, 0, len(a.chans))
	for id := range a.chans {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	for _, id := range ids {
		ce := a.has(c, id, model.PermEnter)
		if old, ok := c.canEnter[id]; ok && old == ce {
			continue
		}
		c.canEnter[id] = ce
		a.deltaTo(c, &pb.ServerMessage{Msg: &pb.ServerMessage_ChannelState{ChannelState: &pb.ChannelState{
			ChannelId: uint32(id), CanEnter: &ce,
		}}})
	}
}

// computeEnterRestricted: whether some ACL entry that applies to channel id
// denies Enter (shown as a lock in clients).
func (a *Actor) computeEnterRestricted(id model.ChannelID) bool {
	chain := []model.ChannelID{}
	for cur, i := id, 0; i < 4096; i++ {
		chain = append(chain, cur)
		p, ok := a.chans.Parent(cur)
		if !ok {
			break
		}
		cur = p
	}
	for i := len(chain) - 1; i >= 0; i-- {
		ch := a.chans[chain[i]]
		if ch == nil {
			continue
		}
		for _, e := range ch.acl.Entries {
			applies := (chain[i] == id && e.ApplyHere) || (chain[i] != id && e.ApplySubs)
			if applies && e.Deny&model.PermEnter != 0 {
				return true
			}
		}
	}
	return false
}

// ---------------------------------------------------------------------------
// State mutation helpers
// ---------------------------------------------------------------------------

// userMsg wraps a UserState in a ServerMessage.
func userMsg(us *pb.UserState) *pb.ServerMessage {
	return &pb.ServerMessage{Msg: &pb.ServerMessage_UserState{UserState: us}}
}

// channelMsg wraps a ChannelState in a ServerMessage.
func channelMsg(cs *pb.ChannelState) *pb.ServerMessage {
	return &pb.ServerMessage{Msg: &pb.ServerMessage_ChannelState{ChannelState: cs}}
}

// broadcastUser broadcasts a UserState delta about c. listening_volume is
// only for c itself, so when it is set the others get the delta without it.
func (a *Actor) broadcastUser(c *client, us *pb.UserState) {
	if len(us.ListeningVolume) == 0 {
		a.broadcast(userMsg(us))
		return
	}
	vol := us.ListeningVolume
	a.deltaEach(func(v *client) *pb.ServerMessage {
		cp := cloneUserState(us)
		if v == c {
			cp.ListeningVolume = vol
		} else {
			cp.ListeningVolume = nil
			if isEmptyUserDelta(cp) {
				return nil
			}
		}
		return userMsg(cp)
	})
}

// moveUser moves c into ch without permission checks and broadcasts the
// delta (channel, and suppress when Speak differs there). actor is the
// session responsible (0 = server). The left channel is cleaned up if it
// is an empty temporary one.
func (a *Actor) moveUser(c *client, ch model.ChannelID, actor model.SessionID) {
	if c.channel == ch {
		return
	}
	us := &pb.UserState{Session: uint32(c.session), Actor: uint32(actor)}
	old := a.setChannel(c, ch, us)
	a.broadcastUser(c, us)
	a.afterMove(c, old)
}

// setChannel changes c's channel, filling the delta's channel_id and
// suppress; afterMove must follow once the delta is sent.
func (a *Actor) setChannel(c *client, ch model.ChannelID, us *pb.UserState) model.ChannelID {
	old := c.channel
	c.channel = ch
	id := uint32(ch)
	us.ChannelId = &id
	a.perms.InvalidateSession(c.session)
	if sup := !a.has(c, ch, model.PermSpeak); sup != c.suppress {
		c.suppress = sup
		us.Suppress = &sup
	}
	a.voiceDirty = true
	a.leaveShares(c, us)
	return old
}

// afterMove refreshes c's can_enter view (in/out/sub groups depend on the
// current channel) and removes the left channel if it is an empty
// temporary one.
func (a *Actor) afterMove(c *client, old model.ChannelID) {
	a.refreshCanEnter(c)
	a.cleanupTemp(old)
}

// cleanupTemp deletes ch if it is an empty temporary channel (no users, no
// subchannels), then walks upward doing the same.
func (a *Actor) cleanupTemp(id model.ChannelID) {
	for i := 0; i < 4096; i++ {
		ch := a.chans[id]
		if ch == nil || !ch.Temporary || id == model.RootChannel || len(ch.children) > 0 || len(a.usersIn(id)) > 0 {
			return
		}
		parent := ch.Parent
		a.dropChannels([]model.ChannelID{id}, 0)
		id = parent
	}
}

// dropChannels removes channels from memory (ids parents first; the caller
// has moved users out), unlinks them, stops listeners, deletes the
// permanent ones from the store and broadcasts ChannelRemoved children
// first.
func (a *Actor) dropChannels(ids []model.ChannelID, actor model.SessionID) {
	gone := map[model.ChannelID]bool{}
	for _, id := range ids {
		gone[id] = true
	}
	// Listeners.
	for _, c := range a.clientList() {
		var rm []uint32
		for l := range c.listening {
			if gone[l] {
				rm = append(rm, uint32(l))
				delete(c.listening, l)
			}
		}
		if len(rm) > 0 {
			slices.Sort(rm)
			a.broadcast(userMsg(&pb.UserState{Session: uint32(c.session), ListeningRemove: rm, Actor: uint32(actor)}))
		}
		for _, id := range ids {
			delete(c.canEnter, id)
		}
	}
	var persisted []model.ChannelID
	for _, id := range ids {
		ch := a.chans[id]
		if ch == nil {
			continue
		}
		for l := range ch.links {
			if o := a.chans[l]; o != nil {
				delete(o.links, id)
			}
		}
		if !ch.Temporary {
			persisted = append(persisted, id)
		}
	}
	if len(persisted) > 0 {
		ctx, cancel := a.storeCtx()
		if err := a.opts.Store.DeleteChannels(ctx, persisted); err != nil {
			a.log.Error("state: delete channels", "ids", persisted, "err", err)
		}
		cancel()
	}
	for i := len(ids) - 1; i >= 0; i-- {
		id := ids[i]
		ch := a.chans[id]
		if ch == nil {
			continue
		}
		if p := a.chans[ch.Parent]; p != nil {
			p.children = slices.DeleteFunc(p.children, func(x model.ChannelID) bool { return x == id })
		}
		delete(a.chans, id)
		delete(a.enterRestricted, id)
		a.broadcast(&pb.ServerMessage{Msg: &pb.ServerMessage_ChannelRemoved{ChannelRemoved: &pb.ChannelRemoved{
			ChannelId: uint32(id), Actor: uint32(actor),
		}}})
	}
	a.voiceDirty = true
}

// putBlob stores data as a content-addressed blob and returns its hash.
func (a *Actor) putBlob(data []byte, mime string) (model.Hash, error) {
	h := model.Hash(sha256.Sum256(data))
	ctx, cancel := a.storeCtx()
	defer cancel()
	err := a.opts.Store.PutBlob(ctx, model.Blob{Hash: h, Mime: mime, Data: data, Created: a.opts.Now()})
	return h, err
}

// textAsBlob decides how a comment / description travels: text up to
// inline_text_threshold is sent inline (zero hash); longer text is stored as
// a text/markdown blob and sent by hash.
func (a *Actor) textAsBlob(text string) (model.Hash, error) {
	if uint32(len(text)) <= a.cfg.InlineTextThreshold || text == "" {
		return model.Hash{}, nil
	}
	return a.putBlob([]byte(text), "text/markdown")
}

// storeUser persists a registered client's comment / avatar; a guest's
// avatar is remembered by key fingerprint (handle_auth gives it back).
func (a *Actor) storeUser(c *client) {
	ctx, cancel := a.storeCtx()
	defer cancel()
	if c.userID == model.NoUser {
		if err := a.opts.Store.SetGuestAvatar(ctx, c.fingerprint, c.avatarHash, a.opts.Now()); err != nil {
			a.log.Warn("state: store guest avatar", "err", err)
			return
		}
		// Past -guest-avatar-max the least recently used are forgotten
		// (this one was just used, so it stays); GC reclaims their blobs.
		if !c.avatarHash.IsZero() && a.cfg.GuestAvatarMax > 0 {
			if _, err := a.opts.Store.PruneGuestAvatars(ctx, time.Time{}, int(a.cfg.GuestAvatarMax)); err != nil {
				a.log.Warn("state: prune guest avatars", "err", err)
			}
		}
		return
	}
	u, err := a.opts.Store.User(ctx, c.userID)
	if err != nil {
		a.log.Warn("state: load user", "user", c.userID, "err", err)
		return
	}
	u.Comment, u.CommentHash, u.AvatarHash = c.comment, c.commentHash, c.avatarHash
	if err := a.opts.Store.UpdateUser(ctx, u); err != nil {
		a.log.Warn("state: update user", "user", c.userID, "err", err)
	}
}

// touchGuestAvatar marks a guest's remembered avatar used now (on join and
// leave), so -guest-avatar-retention counts from the guest's last visit.
func (a *Actor) touchGuestAvatar(c *client) {
	if c.userID != model.NoUser || c.avatarHash.IsZero() {
		return
	}
	ctx, cancel := a.storeCtx()
	defer cancel()
	if err := a.opts.Store.TouchGuestAvatar(ctx, c.fingerprint, a.opts.Now()); err != nil {
		a.log.Warn("state: touch guest avatar", "err", err)
	}
}

// Store returns the store (for feature handlers; call it on the actor only).
func (a *Actor) store() store.Store { return a.opts.Store }

// setBans replaces the in-memory ban list (the caller persisted it).
func (a *Actor) setBans(bans []model.Ban) { a.bans = slices.Clone(bans) }

// banFor returns the first unexpired ban matching fp or addr.
func (a *Actor) banFor(fp model.Fingerprint, ip netip.Addr) (model.Ban, bool) {
	now := a.opts.Now()
	for _, b := range a.bans {
		if b.Expired(now) {
			continue
		}
		if b.Fingerprint != "" && store.NormFingerprint(b.Fingerprint) == fp {
			return b, true
		}
		if b.Address.IsValid() && ip.IsValid() && b.Address.Contains(ip.Unmap().WithZone("")) {
			return b, true
		}
	}
	return model.Ban{}, false
}

// bootstrapTokenOK reports whether tok is the pending admin bootstrap token.
func (a *Actor) bootstrapTokenOK(tok string) bool {
	if tok == "" {
		return false
	}
	ctx, cancel := a.storeCtx()
	defer cancel()
	h, err := a.opts.Store.GetMeta(ctx, store.MetaAdminTokenHash)
	return err == nil && constantTimeEqual(h, tokenHash(tok))
}

// spendBootstrapToken deletes the pending bootstrap token.
func (a *Actor) spendBootstrapToken() error {
	ctx, cancel := a.storeCtx()
	defer cancel()
	a.bootstrapToken.Store(nil)
	return a.opts.Store.DeleteMeta(ctx, store.MetaAdminTokenHash)
}

// rearmBootstrapToken makes tok redeemable again after a redemption that
// spent it but failed to grant admin (best effort).
func (a *Actor) rearmBootstrapToken(tok string) {
	ctx, cancel := a.storeCtx()
	defer cancel()
	if err := a.opts.Store.SetMeta(ctx, store.MetaAdminTokenHash, tokenHash(tok)); err != nil {
		a.log.Error("state: re-arm bootstrap token", "err", err)
		return
	}
	a.bootstrapToken.Store(&tok)
}

func constantTimeEqual(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}
