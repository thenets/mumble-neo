package state

// The actor's lifecycle (load, inbox loop, timers, shutdown), the client
// registry and removal. Shared helpers for handlers live in helpers.go.

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"sync/atomic"
	"time"

	"github.com/thenets/mumble-neo/server/internal/acl"
	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/store"
	"github.com/thenets/mumble-neo/server/internal/voice"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// ErrStopped is returned by Submit after Run has returned.
var ErrStopped = errors.New("state: actor stopped")

// DefaultInboxSize is the inbox bound when Options.InboxSize is 0.
const DefaultInboxSize = 4096

// IdleTimeout removes a session (REMOVE_REASON_TIMEOUT) that sent no control
// message for this long. Clients ping every few seconds.
var IdleTimeout = 60 * time.Second

// tickInterval is how often Run checks idle sessions.
const tickInterval = 5 * time.Second

// banPruneInterval is how often expired bans are dropped.
const banPruneInterval = time.Hour

// storeTimeout bounds every synchronous store call made on the actor.
const storeTimeout = 10 * time.Second

// Actor owns all server state. Create with New, start with Run.
type Actor struct {
	opts Options
	// cfg is the configuration in effect: the flags (base) with the
	// runtime settings an admin stored laid over them. ServerConfigSet
	// replaces it (it is never modified in place) and publishes it in live
	// for the other goroutines (Config).
	cfg     *config.Config
	base    *config.Config
	live    atomic.Pointer[config.Config]
	log     *slog.Logger
	inbox   chan Command
	stopped chan struct{}

	// Everything below is touched only by the Run goroutine (and by New).
	clients     map[model.SessionID]*client
	nextSession model.SessionID
	version     uint64
	dirty       bool // state_version advanced during this drain
	voiceDirty  bool // the voice snapshot must be rebuilt after this drain
	perms       *acl.Cache
	// permEpoch advances on every aclChanged / sessionPermsChanged: the
	// voice builder re-resolves cached voice targets when it moves.
	permEpoch uint64
	// slow are clients whose queue overflowed during this drain; they are
	// removed in afterDrain so a broadcast never recurses into another.
	slow []*client

	chans       channels
	nextChannel model.ChannelID
	// enterRestricted caches ChannelState.enter_restricted per channel.
	enterRestricted map[model.ChannelID]bool
	bans            []model.Ban
	builder         *voice.Builder
	seen            *store.SeenWriter
	superFPs        map[model.Fingerprint]bool
	nameRe          *regexp.Regexp
	channelRe       *regexp.Regexp
	welcome         string
	// shares maps live screen share ids to their sharer; nextShare is the
	// next id to try; videoDirty means the relay must get a new Input after
	// this drain; kfWake is armed while a KeyframeRequest waits.
	shares     map[uint32]*client
	cameras    map[uint32]*client // live cameras (the same id space)
	nextShare  uint32
	videoDirty bool
	kfWake     *time.Timer
	// bootstrapToken is the admin bootstrap token armed at this start
	// ("" when none is pending or it was armed on an earlier start). The
	// actor sets it; BootstrapToken reads it from other goroutines, so it
	// is atomic rather than actor-owned like the fields around it.
	bootstrapToken atomic.Pointer[string]
	// shareStats are what the status window shows per live share (when
	// it started, keyframes the relay asked for); handle_status.go.
	shareStats map[uint32]*shareStat
}

// New validates opts, loads the persisted state (channels, links, ACLs,
// bans) from the store, arms the admin bootstrap token on a fresh database
// and builds an actor. It does not start it.
func New(opts Options) (*Actor, error) {
	if opts.Config == nil || opts.Store == nil || opts.Router == nil {
		return nil, errors.New("state: Config, Store and Router are required")
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.InboxSize <= 0 {
		opts.InboxSize = DefaultInboxSize
	}
	a := &Actor{
		opts:            opts,
		cfg:             opts.Config,
		base:            opts.Config,
		log:             opts.Logger,
		inbox:           make(chan Command, opts.InboxSize),
		stopped:         make(chan struct{}),
		clients:         map[model.SessionID]*client{},
		nextSession:     1,
		perms:           acl.NewCache(),
		chans:           channels{},
		enterRestricted: map[model.ChannelID]bool{},
		builder:         voice.NewBuilder(),
		superFPs:        map[model.Fingerprint]bool{},
		shares:          map[uint32]*client{},
		cameras:         map[uint32]*client{},
		nextShare:       1,
		shareStats:      map[uint32]*shareStat{},
	}
	for _, fp := range opts.Config.AdminFingerprints {
		a.superFPs[store.NormFingerprint(model.Fingerprint(fp))] = true
	}
	var err error
	if a.nameRe, err = config.CompileFull(opts.Config.UsernameRegex); err != nil {
		return nil, fmt.Errorf("state: username regex: %w", err)
	}
	if a.channelRe, err = config.CompileFull(opts.Config.ChannelNameRegex); err != nil {
		return nil, fmt.Errorf("state: channel name regex: %w", err)
	}
	if err := a.loadSettings(); err != nil {
		return nil, err
	}
	a.live.Store(a.cfg)
	// A stored welcome text replaces -welcome-text-file, which is then
	// not read.
	if a.welcome, err = a.cfg.Welcome(); err != nil {
		return nil, err
	}
	if err := a.load(); err != nil {
		return nil, err
	}
	a.seen = store.NewSeenWriter(opts.Store, 0, func(err error) {
		a.log.Warn("state: last-seen batch write failed", "err", err)
	})
	return a, nil
}

// loadSettings lays the runtime settings an admin stored (ServerConfigSet)
// over the flag configuration. A stored value that no longer fits (the
// flags changed since) is skipped with a warning and stays stored.
func (a *Actor) loadSettings() error {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	stored, err := a.opts.Store.ConfigValues(ctx)
	if err != nil {
		return fmt.Errorf("state: load settings: %w", err)
	}
	if len(stored) == 0 {
		return nil
	}
	cfg, skipped := a.base.WithStored(stored)
	for _, err := range skipped {
		a.log.Warn("state: stored setting ignored", "err", err)
	}
	a.cfg = cfg
	a.log.Info("runtime settings from the database win over their flags", "stored", len(stored), "ignored", len(skipped))
	return nil
}

// Config is the configuration in effect (flags plus stored runtime
// settings). Safe from any goroutine. The value must not be modified:
// ServerConfigSet replaces it rather than changing it.
func (a *Actor) Config() *config.Config { return a.live.Load() }

// load reads channels, links, ACLs and bans and arms the bootstrap token.
func (a *Actor) load() error {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	st := a.opts.Store
	chs, err := st.Channels(ctx)
	if err != nil {
		return fmt.Errorf("state: load channels: %w", err)
	}
	for _, ch := range chs {
		a.chans[ch.ID] = &channel{Channel: ch, links: map[model.ChannelID]struct{}{}}
		if ch.ID >= a.nextChannel {
			a.nextChannel = ch.ID + 1
		}
	}
	if _, ok := a.chans[model.RootChannel]; !ok {
		root := store.DefaultRoot()
		a.chans[root.ID] = &channel{Channel: root, links: map[model.ChannelID]struct{}{}}
	}
	if a.nextChannel == 0 {
		a.nextChannel = 1
	}
	// Re-parent orphans (a corrupt database must not hang the tree walks).
	for id, ch := range a.chans {
		if id == model.RootChannel {
			continue
		}
		if _, ok := a.chans[ch.Parent]; !ok || ch.Parent == id {
			a.log.Warn("state: channel with missing parent moved to root", "channel", id, "parent", ch.Parent)
			ch.Parent = model.RootChannel
		}
	}
	for id, ch := range a.chans {
		if id != model.RootChannel {
			a.chans[ch.Parent].children = append(a.chans[ch.Parent].children, id)
		}
	}
	for _, ch := range a.chans {
		a.sortChildren(ch)
	}
	links, err := st.Links(ctx)
	if err != nil {
		return fmt.Errorf("state: load links: %w", err)
	}
	for _, l := range links {
		ca, cb := a.chans[l.A], a.chans[l.B]
		if ca == nil || cb == nil || l.A == l.B {
			continue
		}
		ca.links[l.B] = struct{}{}
		cb.links[l.A] = struct{}{}
	}
	acls, err := st.ACLs(ctx)
	if err != nil {
		return fmt.Errorf("state: load acls: %w", err)
	}
	for id, ch := range a.chans {
		cacl := acls[id]
		cacl.InheritACL = ch.InheritACL
		ch.acl = cacl
	}
	if a.bans, err = st.Bans(ctx); err != nil {
		return fmt.Errorf("state: load bans: %w", err)
	}
	for id := range a.chans {
		a.enterRestricted[id] = a.computeEnterRestricted(id)
	}
	return a.armBootstrapToken(ctx)
}

// armBootstrapToken implements the one-time admin bootstrap: with no
// registered user yet (or a token still pending), -admin-token (or a fresh
// random token when that is unset and none is pending) is stored as a
// SHA-256 and logged once.
func (a *Actor) armBootstrapToken(ctx context.Context) error {
	st := a.opts.Store
	_, err := st.GetMeta(ctx, store.MetaAdminTokenHash)
	pending := err == nil
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return fmt.Errorf("state: read bootstrap token: %w", err)
	}
	users, err := st.Users(ctx)
	if err != nil {
		return fmt.Errorf("state: load users: %w", err)
	}
	if len(users) > 0 && !pending {
		return nil // already bootstrapped
	}
	tok := a.cfg.AdminToken
	if tok == "" {
		if pending {
			a.log.Info("admin bootstrap token pending (it was logged on the first start; pass -admin-token to set a new one)")
			return nil
		}
		var b [18]byte
		_, _ = rand.Read(b[:])
		tok = hex.EncodeToString(b[:])
	}
	if err := st.SetMeta(ctx, store.MetaAdminTokenHash, tokenHash(tok)); err != nil {
		return fmt.Errorf("state: store bootstrap token: %w", err)
	}
	a.bootstrapToken.Store(&tok)
	if a.cfg.AdminToken == "" {
		a.log.Warn("admin bootstrap token generated: present it once from the web client to become admin",
			"admin_bootstrap_token", tok)
	} else {
		a.log.Info("admin bootstrap token armed from -admin-token")
	}
	return nil
}

// tokenHash is the stored form of a bootstrap token.
func tokenHash(tok string) string {
	sum := sha256.Sum256([]byte(tok))
	return hex.EncodeToString(sum[:])
}

// BootstrapToken returns the admin bootstrap token armed when this actor was
// created ("" if none was armed at this start). For tests and neotest.
// Safe from any goroutine.
func (a *Actor) BootstrapToken() string {
	if p := a.bootstrapToken.Load(); p != nil {
		return *p
	}
	return ""
}

// Submit enqueues cmd, blocking while the inbox is full.
func (a *Actor) Submit(ctx context.Context, cmd Command) error {
	select {
	case <-a.stopped:
		return ErrStopped
	default:
	}
	select {
	case a.inbox <- cmd:
		return nil
	case <-a.stopped:
		return ErrStopped
	case <-ctx.Done():
		return ctx.Err()
	}
}

// TrySubmit enqueues cmd without blocking; false if the inbox is full or the
// actor stopped.
func (a *Actor) TrySubmit(cmd Command) bool {
	select {
	case <-a.stopped:
		return false
	default:
	}
	select {
	case a.inbox <- cmd:
		return true
	default:
		return false
	}
}

// Done is closed when Run has returned.
func (a *Actor) Done() <-chan struct{} { return a.stopped }

// Run processes commands until ctx is cancelled, then removes every session
// with REMOVE_REASON_SHUTDOWN and flushes the last-seen writer. It does not
// close the store.
func (a *Actor) Run(ctx context.Context) error {
	defer close(a.stopped)
	defer func() {
		if a.kfWake != nil {
			a.kfWake.Stop()
		}
	}()
	a.voiceDirty = true
	a.afterDrain()
	tick := time.NewTicker(tickInterval)
	defer tick.Stop()
	prune := time.NewTicker(banPruneInterval)
	defer prune.Stop()
	for {
		select {
		case <-ctx.Done():
			a.shutdown()
			return nil
		case <-tick.C:
			a.tick(a.opts.Now())
			a.afterDrain()
		case <-prune.C:
			a.pruneBans(a.opts.Now())
		case cmd := <-a.inbox:
			a.handle(cmd)
			// Drain whatever else is queued before publishing once.
			for n := len(a.inbox); n > 0; n-- {
				a.handle(<-a.inbox)
			}
			a.afterDrain()
		}
	}
}

// shutdown removes every client (SHUTDOWN) and flushes last-seen data.
func (a *Actor) shutdown() {
	for _, c := range a.clientList() {
		a.remove(c, pb.RemoveReason_REMOVE_REASON_SHUTDOWN, "server shutting down", 0)
	}
	a.publishVideo() // no shares left: the relay stops its forwarders
	// Answer whatever is still queued so no session waits forever.
	for {
		select {
		case cmd := <-a.inbox:
			switch c := cmd.(type) {
			case *Join:
				c.Done <- JoinResult{Err: ErrStopped}
			case *BlobUploaded:
				c.Done <- &pb.Result{Code: pb.Code_CODE_INTERNAL, Message: "server shutting down"}
			case *BlobCheck:
				c.Done <- &pb.Result{Code: pb.Code_CODE_INTERNAL, Message: "server shutting down"}
			case *Inspect:
				c.Done <- a.summary()
			}
			continue
		default:
		}
		break
	}
	if err := a.seen.Close(); err != nil {
		a.log.Warn("state: flush last-seen", "err", err)
	}
}

func (a *Actor) handle(cmd Command) {
	switch c := cmd.(type) {
	case *Join:
		a.handleJoin(c)
	case *Request:
		if cl, ok := a.clients[c.Session]; ok {
			cl.lastActive = a.opts.Now()
			a.dispatch(cl, c.Msg)
		}
	case *Leave:
		if cl, ok := a.clients[c.Session]; ok {
			a.remove(cl, c.Reason, c.Message, 0)
		}
	case *BlobUploaded:
		c.Done <- a.handleBlobUploaded(c)
	case *BlobCheck:
		c.Done <- a.handleBlobCheck(c)
	case *Inspect:
		c.Done <- a.summary()
	case *Func:
		c.Fn(a)
	case *ShareKeyframe:
		a.countKeyframe(c.Share)
		a.handleShareKeyframe(c)
	case *ShareStruckOut:
		a.handleShareStruckOut(c)
	default:
		a.log.Error("state: unknown command", "type", fmt.Sprintf("%T", cmd))
	}
}

func (a *Actor) summary() Summary {
	return Summary{Sessions: len(a.clients), Channels: len(a.chans), StateVersion: a.version}
}

// tick removes idle sessions.
func (a *Actor) tick(now time.Time) {
	for _, c := range a.clientList() {
		if now.Sub(c.lastActive) > IdleTimeout {
			a.remove(c, pb.RemoveReason_REMOVE_REASON_TIMEOUT, "no control traffic", 0)
		}
	}
}

// pruneBans drops expired bans from memory and the store.
func (a *Actor) pruneBans(now time.Time) {
	kept := a.bans[:0]
	for _, b := range a.bans {
		if !b.Expired(now) {
			kept = append(kept, b)
		}
	}
	a.bans = kept
	if p, ok := a.opts.Store.(store.BanPruner); ok {
		ctx, cancel := a.storeCtx()
		defer cancel()
		if n, err := p.PruneExpiredBans(ctx, now); err != nil {
			a.log.Warn("state: prune bans", "err", err)
		} else if n > 0 {
			a.log.Info("expired bans pruned", "count", n)
		}
	}
}

// afterDrain removes slow consumers and publishes the voice snapshot and
// observer events once per drain.
func (a *Actor) afterDrain() {
	for len(a.slow) > 0 {
		c := a.slow[0]
		a.slow = a.slow[1:]
		a.remove(c, pb.RemoveReason_REMOVE_REASON_SLOW_CONSUMER, "outbound queue full", 0)
	}
	if a.voiceDirty || a.dirty {
		a.voiceDirty = false
		a.publishVoice()
	}
	if a.videoDirty {
		a.videoDirty = false
		a.trackShares()
		a.publishVideo()
	}
	a.flushKeyframes()
	if a.dirty {
		a.dirty = false
		a.emit(StateChanged{Version: a.version})
	}
}

func (a *Actor) emit(e Event) {
	if a.opts.Observer != nil {
		a.opts.Observer(e)
	}
}

// storeCtx is the context for one synchronous store call.
func (a *Actor) storeCtx() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), storeTimeout)
}

// remove drops a client: it tells everyone (the client included, so a
// kicked user sees why) with UserRemoved, closes the connection with
// 200+reason (or code when non-zero), records last-seen data for registered
// users and cleans up the temporary channel it left. actor is the session
// responsible (0 = server); use removeBy to set it.
func (a *Actor) remove(c *client, reason pb.RemoveReason, msg string, code wire.CloseCode) {
	a.removeBy(c, reason, msg, 0, code)
}

// removeBy is remove with an acting session (kick / ban).
func (a *Actor) removeBy(c *client, reason pb.RemoveReason, msg string, actor model.SessionID, code wire.CloseCode) {
	if _, ok := a.clients[c.session]; !ok {
		return
	}
	if code == 0 {
		code = wire.RemoveCode(reason)
	}
	delete(a.clients, c.session)
	a.perms.Forget(c.session)
	if c.share != nil {
		delete(a.shares, c.share.id) // UserRemoved says it ended
		c.share = nil
		a.videoDirty = true
	}
	if c.camera != nil {
		delete(a.cameras, c.camera.id) // likewise
		c.camera = nil
		a.videoDirty = true
	}
	a.unwatchAll(c)
	frame := a.encodeDelta(&pb.ServerMessage{Msg: &pb.ServerMessage_UserRemoved{UserRemoved: &pb.UserRemoved{
		Session: uint32(c.session), Reason: reason, Actor: uint32(actor), Message: msg,
	}}})
	if frame != nil {
		for _, o := range a.clients {
			a.sendFrame(o, frame)
		}
		if !c.slow {
			c.conn.Send(frame)
		}
	}
	c.conn.Close(code, msg)
	if c.userID != model.NoUser {
		a.seen.Record(model.UserSeen{UserID: c.userID, LastSeen: a.opts.Now(), LastChannel: c.channel})
	}
	a.touchGuestAvatar(c)
	a.voiceDirty = true
	a.cleanupTemp(c.channel)
	a.emit(SessionLeft{Session: c.session, Reason: reason})
}
