package state

// The key-link / bootstrap-token branch is a hook (CredentialHook) that
// handle_registration.go fills in.

import (
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/store"
	"github.com/thenets/mumble-neo/server/internal/voice"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// MaxNameLength bounds display names (runes) after sanitising.
const MaxNameLength = 64

// Admission is the in-progress admission of a Join, handed to
// CredentialHook. The hook may set User (the account the key now belongs
// to, e.g. after redeeming a link code or the bootstrap token).
type Admission struct {
	Join        *Join
	Fingerprint model.Fingerprint
	// User is the registered account of this key (nil = unregistered).
	User *model.RegisteredUser
}

// CredentialHook handles Authenticate.key_link_code and
// Authenticate.admin_bootstrap_token (check 3 of the admission order). It
// runs on the actor goroutine only when one of them is non-empty, after the
// ban check and the registered-key lookup. Return a non-nil Reject (normally
// REJECT_REASON_INVALID_LINK_CODE) to refuse the session. It may register
// the key (store.CreateUser / AddKey, group membership via setChannelACL) and
// must then set adm.User so the rest of admission treats the session as
// registered. handle_registration.go assigns it in an init function; while
// it is nil, such a Join is refused with
// INVALID_LINK_CODE.
var CredentialHook func(a *Actor, adm *Admission) *pb.Reject

func reject(reason pb.RejectReason, format string, args ...any) JoinResult {
	return JoinResult{Reject: &pb.Reject{Reason: reason, Message: fmt.Sprintf(format, args...)}}
}

// handleJoin admits or rejects an authenticated connection. Checks, in order:
// bans -> link code / bootstrap token -> registered (skips the password) ->
// server password -> registered-only -> username -> max users. The same
// fingerprint (or registered account) already online is removed with
// REMOVE_REASON_REPLACED. On success it allocates a SessionID, broadcasts
// the new UserState to everyone else, sends the joiner the snapshot
// (ServerConfig, ChannelStates parents-first, UserStates, ServerSync with
// state_version) as one atomic Send and answers j.Done.
func (a *Actor) handleJoin(j *Join) {
	j.Done <- a.admit(j)
}

func (a *Actor) admit(j *Join) JoinResult {
	if j.Auth == nil || j.Conn == nil {
		return JoinResult{Err: errors.New("state: Join without Authenticate or Conn")}
	}
	fp := store.NormFingerprint(j.Fingerprint)
	adm := &Admission{Join: j, Fingerprint: fp}

	// 2. Bans (-admin-fingerprints superusers cannot be banned).
	if b, ok := a.banFor(fp, j.Addr); ok && !a.superFPs[fp] {
		r := reject(pb.RejectReason_REJECT_REASON_BANNED, "you are banned: %s", b.Reason)
		if b.Duration > 0 {
			r.Reject.BanExpiresUnix = b.Start.Add(b.Duration).Unix()
		}
		return r
	}

	// Registered key lookup.
	ctx, cancel := a.storeCtx()
	defer cancel()
	if key, err := a.opts.Store.KeyByFingerprint(ctx, fp); err == nil {
		u, err := a.opts.Store.User(ctx, key.UserID)
		if err != nil {
			return JoinResult{Err: fmt.Errorf("state: load user %d: %w", key.UserID, err)}
		}
		adm.User = &u
	} else if !errors.Is(err, store.ErrNotFound) {
		return JoinResult{Err: fmt.Errorf("state: key lookup: %w", err)}
	}

	// 3. Link code / bootstrap token.
	if j.Auth.KeyLinkCode != "" || j.Auth.AdminBootstrapToken != "" {
		if CredentialHook == nil {
			return reject(pb.RejectReason_REJECT_REASON_INVALID_LINK_CODE, "account linking is not available")
		}
		if rj := CredentialHook(a, adm); rj != nil {
			return JoinResult{Reject: rj}
		}
	}

	registered := adm.User != nil
	super := a.superFPs[fp]
	var name string
	if registered {
		// 4. Registered users skip the password and keep their name.
		name = adm.User.Name
	} else {
		// 5. Server password (superusers skip it, and 6).
		if !super && a.cfg.ServerPassword != "" && !constantTimeEqual(j.Auth.ServerPassword, a.cfg.ServerPassword) {
			return reject(pb.RejectReason_REJECT_REASON_WRONG_SERVER_PASSWORD, "wrong server password")
		}
		// 6. Registered only.
		if !super && a.cfg.RegisteredOnly {
			return reject(pb.RejectReason_REJECT_REASON_REGISTERED_ONLY, "this server only admits registered users")
		}
		// 7. Username.
		name = SanitiseName(j.Auth.Username)
		if name == "" || !a.nameRe.MatchString(name) {
			return reject(pb.RejectReason_REJECT_REASON_INVALID_USERNAME, "invalid username")
		}
		if u, err := a.opts.Store.UserByName(ctx, name); err == nil && u.ID != model.NoUser {
			return reject(pb.RejectReason_REJECT_REASON_USERNAME_IN_USE, "that name belongs to a registered user")
		} else if err != nil && !errors.Is(err, store.ErrNotFound) {
			return JoinResult{Err: fmt.Errorf("state: name lookup: %w", err)}
		}
	}

	// Sessions this one replaces: same key, or same registered account.
	var replaced []*client
	for _, c := range a.clientList() {
		if c.fingerprint == fp || (registered && c.userID == adm.User.ID) {
			replaced = append(replaced, c)
		}
	}
	isReplaced := func(c *client) bool {
		for _, r := range replaced {
			if r == c {
				return true
			}
		}
		return false
	}
	for _, c := range a.clients {
		if !isReplaced(c) && sameName(c.name, name) && (!registered || c.userID != adm.User.ID) {
			return reject(pb.RejectReason_REJECT_REASON_USERNAME_IN_USE, "that name is in use")
		}
	}

	// 8. Max users.
	if uint32(len(a.clients)-len(replaced)) >= a.cfg.MaxUsers {
		return reject(pb.RejectReason_REJECT_REASON_SERVER_FULL, "the server is full")
	}

	for _, c := range replaced {
		a.remove(c, pb.RemoveReason_REMOVE_REASON_REPLACED, "connected again from elsewhere", 0)
	}

	now := a.opts.Now()
	c := &client{
		session:       a.allocSession(),
		conn:          j.Conn,
		name:          name,
		fingerprint:   fp,
		publicKey:     j.PublicKey,
		e2eeKey:       j.E2eeKey,
		bridged:       j.Bridged,
		transport:     j.Transport,
		tokens:        append([]string(nil), j.Auth.Tokens...),
		superUser:     a.superFPs[fp],
		joined:        now,
		lastActive:    now,
		addr:          j.Addr,
		hello:         j.Hello,
		screenShareV2: slices.Contains(j.Hello.GetCapabilities(), wire.CapScreenShare),
		cameraV1:      slices.Contains(j.Hello.GetCapabilities(), wire.CapCamera),
		listening:     map[model.ChannelID]float32{},
		targets:       map[uint8]voice.VoiceTarget{},
		canEnter:      map[model.ChannelID]bool{},
		extra:         map[string]any{},
		channel:       a.defaultChannel(),
	}
	if !registered {
		ctx, cancel := a.storeCtx()
		if h, err := a.opts.Store.GuestAvatar(ctx, fp); err == nil {
			c.avatarHash = h
			a.touchGuestAvatar(c)
		} else {
			a.log.Warn("state: load guest avatar", "err", err)
		}
		cancel()
	}
	if registered {
		c.userID = adm.User.ID
		// Connecting is use (-account-retention), recorded now and not only
		// at the leave, which a crash would lose.
		a.seen.Record(model.UserSeen{UserID: c.userID, LastSeen: now, LastChannel: adm.User.LastChannel})
		c.comment, c.commentHash, c.avatarHash = adm.User.Comment, adm.User.CommentHash, adm.User.AvatarHash
		if c.comment != "" && c.commentHash.IsZero() && uint32(len(c.comment)) > a.cfg.InlineTextThreshold {
			c.commentHash, _ = a.textAsBlob(c.comment)
		}
		if a.cfg.RememberChannel {
			if _, ok := a.chans[adm.User.LastChannel]; ok && a.has(c, adm.User.LastChannel, model.PermEnter) {
				c.channel = adm.User.LastChannel
			}
		}
	}
	c.suppress = !a.has(c, c.channel, model.PermSpeak)
	a.clients[c.session] = c

	// Everyone else learns about the newcomer...
	a.broadcastExcept(c, userMsg(a.userStateFull(c, nil)))
	// ...and the newcomer gets the snapshot, ending at the same version.
	if !a.sendSnapshot(c) {
		delete(a.clients, c.session)
		a.perms.Forget(c.session)
		return JoinResult{Err: errors.New("state: snapshot did not fit the outbound queue")}
	}
	a.emit(SessionJoined{Session: c.session, Name: c.name})
	a.log.Info("user joined", "session", c.session, "name", c.name, "fingerprint", string(fp), "user_id", c.userID, "addr", j.Addr)
	return JoinResult{Session: c.session}
}

// allocSession returns an unused session id.
func (a *Actor) allocSession() model.SessionID {
	for {
		id := a.nextSession
		a.nextSession++
		if a.nextSession == 0 {
			a.nextSession = 1
		}
		if _, used := a.clients[id]; !used && id != 0 {
			return id
		}
	}
}

// defaultChannel is -default-channel when it exists, else the root.
func (a *Actor) defaultChannel() model.ChannelID {
	if _, ok := a.chans[model.ChannelID(a.cfg.DefaultChannel)]; ok {
		return model.ChannelID(a.cfg.DefaultChannel)
	}
	return model.RootChannel
}

// SanitiseName trims a display name, strips control characters and bounds
// it to MaxNameLength runes ("" when nothing is left).
func SanitiseName(raw string) string {
	name := strings.TrimSpace(raw)
	name = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r < 0xa0) || r == ' ' || r == ' ' {
			return -1
		}
		return r
	}, name)
	name = strings.TrimSpace(name)
	if runes := []rune(name); len(runes) > MaxNameLength {
		name = strings.TrimSpace(string(runes[:MaxNameLength]))
	}
	return name
}
