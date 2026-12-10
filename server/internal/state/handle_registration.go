package state

import (
	"errors"
	"fmt"
	"slices"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/store"
)

func init() { CredentialHook = registrationCredentials }

// handleRegisterUser handles RegisterUser: SelfRegister (self) or Register
// (others); refuses with REGISTRATION_LIMIT once -max-registered-users
// accounts exist; creates the account with the session's name and key;
// broadcasts UserState{user_id}; Result carries session.
func (a *Actor) handleRegisterUser(k *call, m *pb.RegisterUser) *Status {
	t, st := a.target(k, m.Session)
	if st != nil {
		return st
	}
	perm := model.PermRegister
	if t == k.c {
		perm = model.PermSelfRegister
	}
	if st := a.need(k.c, model.RootChannel, perm); st != nil {
		return st
	}
	if t.userID != model.NoUser {
		return &Status{Code: pb.Code_CODE_CONFLICT, Session: t.session, Message: "already registered"}
	}
	if t.fingerprint == "" {
		return &Status{Code: pb.Code_CODE_INVALID_ARGUMENT, Session: t.session, Message: "the session has no identity key"}
	}
	now := a.opts.Now()
	ctx, cancel := a.storeCtx()
	defer cancel()
	if limit := a.cfg.MaxRegisteredUsers; limit > 0 {
		n, err := a.store().UserCount(ctx)
		if err != nil {
			return storeStatus("count users", err)
		}
		if n >= int(limit) {
			return &Status{Code: pb.Code_CODE_REGISTRATION_LIMIT, Session: t.session,
				Message: fmt.Sprintf("the server already has its limit of %d registered users", limit)}
		}
	}
	uid, err := a.store().CreateUser(ctx,
		model.RegisteredUser{Name: t.name, Comment: t.comment, CommentHash: t.commentHash, AvatarHash: t.avatarHash,
			Created: now, LastChannel: t.channel},
		model.UserKey{Fingerprint: t.fingerprint, SPKI: t.publicKey, Added: now, LastUsed: now})
	if err != nil {
		if errors.Is(err, store.ErrConflict) {
			return &Status{Code: pb.Code_CODE_CONFLICT, Session: t.session, Message: "that name or key is already registered"}
		}
		a.log.Error("state: register user", "session", t.session, "err", err)
		return statusf(pb.Code_CODE_INTERNAL, "registration failed")
	}
	t.userID = uid
	id := uint32(uid)
	a.broadcast(userMsg(&pb.UserState{Session: uint32(t.session), UserId: &id, Actor: uint32(k.c.session)}))
	a.sessionPermsChanged(t)
	a.log.Info("user registered", "session", t.session, "name", t.name, "user_id", uid, "by", k.c.session)
	k.result = &pb.Result{Code: pb.Code_CODE_OK, Session: uint32(t.session)}
	return nil
}

// handleUserListGet handles UserListGet: Register in root; replies UserList.
func (a *Actor) handleUserListGet(k *call, m *pb.UserListGet) *Status {
	if st := a.need(k.c, model.RootChannel, model.PermRegister); st != nil {
		return st
	}
	ctx, cancel := a.storeCtx()
	defer cancel()
	users, err := a.store().Users(ctx)
	if err != nil {
		return storeStatus("list users", err)
	}
	slices.SortFunc(users, func(x, y model.RegisteredUser) int { return int(x.ID) - int(y.ID) })
	counts, err := a.store().KeyCounts(ctx)
	if err != nil {
		return storeStatus("count keys", err)
	}
	out := &pb.UserList{Users: make([]*pb.UserList_Entry, 0, len(users))}
	for _, u := range users {
		e := &pb.UserList_Entry{UserId: uint32(u.ID), Name: u.Name, LastChannel: uint32(u.LastChannel), KeyCount: uint32(counts[u.ID])}
		if online := a.clientsOfUser(u.ID); len(online) > 0 {
			e.LastChannel = uint32(online[0].channel)
		} else if !u.LastSeen.IsZero() {
			e.LastSeenUnix = u.LastSeen.Unix()
		}
		out.Users = append(out.Users, e)
	}
	k.reply(a, &pb.ServerMessage{Msg: &pb.ServerMessage_UserList{UserList: out}})
	return nil
}

// handleUserListUpdate handles UserListUpdate: Register in root; rename (name
// rules, uniqueness) or delete a registration.
func (a *Actor) handleUserListUpdate(k *call, m *pb.UserListUpdate) *Status {
	if st := a.need(k.c, model.RootChannel, model.PermRegister); st != nil {
		return st
	}
	uid := model.UserID(m.UserId)
	if uid == model.NoUser {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "user_id is required")
	}
	if !m.Remove && m.Name == nil {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "nothing to change")
	}
	ctx, cancel := a.storeCtx()
	defer cancel()
	u, err := a.store().User(ctx, uid)
	if err != nil {
		return storeStatus("user", err)
	}
	online := a.clientsOfUser(uid)
	for _, c := range online {
		if st := protected(k.c, c); st != nil {
			return st
		}
	}
	if st := a.protectedAccount(k.c, uid); st != nil {
		return st
	}

	if m.Remove {
		if err := a.deleteAccount(uid, k.c.session); err != nil {
			return storeStatus("delete user", err)
		}
		a.aclChanged()
		a.log.Info("registration removed", "user_id", uid, "name", u.Name, "by", k.c.session)
		return nil
	}

	name := SanitiseName(*m.Name)
	if name == "" || !a.nameRe.MatchString(name) {
		return statusf(pb.Code_CODE_INVALID_USERNAME, "invalid username")
	}
	if name == u.Name {
		return nil
	}
	if other, err := a.store().UserByName(ctx, name); err == nil && other.ID != uid {
		return statusf(pb.Code_CODE_CONFLICT, "that name belongs to another registered user")
	} else if err != nil && !errors.Is(err, store.ErrNotFound) {
		return storeStatus("name lookup", err)
	}
	for _, c := range a.clients {
		if c.userID != uid && sameName(c.name, name) {
			return &Status{Code: pb.Code_CODE_CONFLICT, Session: c.session, Message: "that name is in use by an online user"}
		}
	}
	u.Name = name
	if err := a.store().UpdateUser(ctx, u); err != nil {
		return storeStatus("rename user", err)
	}
	for _, c := range online {
		c.name = name
		a.broadcast(userMsg(&pb.UserState{Session: uint32(c.session), Name: &name, Actor: uint32(k.c.session)}))
	}
	return nil
}

// protectedAccount is ADMIN_PROTECTED when account uid holds an
// -admin-fingerprints key and actor is not a superuser: such an account
// cannot be renamed, deleted or have keys removed, online or not.
func (a *Actor) protectedAccount(actor *client, uid model.UserID) *Status {
	if actor.superUser || len(a.superFPs) == 0 {
		return nil
	}
	ctx, cancel := a.storeCtx()
	defer cancel()
	keys, err := a.store().UserKeys(ctx, uid)
	if err != nil {
		return storeStatus("list keys", err)
	}
	for _, key := range keys {
		if a.superFPs[store.NormFingerprint(key.Fingerprint)] {
			return statusf(pb.Code_CODE_ADMIN_PROTECTED, "the account belongs to a protected administrator")
		}
	}
	return nil
}

// handleKeyLinkCreate handles KeyLinkCreate: registered users only; replies
// KeyLinkCode (one-time, short-lived).
func (a *Actor) handleKeyLinkCreate(k *call, m *pb.KeyLinkCreate) *Status {
	if k.c.userID == model.NoUser {
		return statusf(pb.Code_CODE_NOT_REGISTERED, "only registered users can link another key")
	}
	code, exp := a.newLinkCode(k.c.userID)
	k.reply(a, &pb.ServerMessage{Msg: &pb.ServerMessage_KeyLinkCode{KeyLinkCode: &pb.KeyLinkCode{
		Code: code, ExpiresUnix: exp.Unix(),
	}}})
	return nil
}

// handleKeyList handles KeyList: own account, or any with Register; replies
// KeyListResult.
func (a *Actor) handleKeyList(k *call, m *pb.KeyList) *Status {
	uid := k.c.userID
	if m.UserId != nil && model.UserID(*m.UserId) != k.c.userID {
		if st := a.need(k.c, model.RootChannel, model.PermRegister); st != nil {
			return st
		}
		uid = model.UserID(*m.UserId)
	}
	if uid == model.NoUser {
		return statusf(pb.Code_CODE_NOT_REGISTERED, "not registered")
	}
	ctx, cancel := a.storeCtx()
	defer cancel()
	if _, err := a.store().User(ctx, uid); err != nil {
		return storeStatus("user", err)
	}
	keys, err := a.store().UserKeys(ctx, uid)
	if err != nil {
		return storeStatus("list keys", err)
	}
	out := &pb.KeyListResult{Fingerprints: make([]string, 0, len(keys))}
	for _, key := range keys {
		out.Fingerprints = append(out.Fingerprints, string(store.NormFingerprint(key.Fingerprint)))
	}
	slices.Sort(out.Fingerprints)
	k.reply(a, &pb.ServerMessage{Msg: &pb.ServerMessage_Keys{Keys: out}})
	return nil
}

// handleKeyRemove handles KeyRemove: own key or any with Register; never the
// last key of an account, nor the key the caller is connected with.
func (a *Actor) handleKeyRemove(k *call, m *pb.KeyRemove) *Status {
	fp := store.NormFingerprint(model.Fingerprint(m.Fingerprint))
	if fp == "" {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "fingerprint is required")
	}
	ctx, cancel := a.storeCtx()
	defer cancel()
	key, err := a.store().KeyByFingerprint(ctx, fp)
	if err != nil {
		return storeStatus("key", err)
	}
	if key.UserID != k.c.userID || k.c.userID == model.NoUser {
		if st := a.need(k.c, model.RootChannel, model.PermRegister); st != nil {
			return st
		}
	}
	if fp == k.c.fingerprint {
		return statusf(pb.Code_CODE_CONFLICT, "you cannot remove the key you are connected with")
	}
	users := a.clientsOfUser(key.UserID)
	for _, c := range users {
		if c.fingerprint == fp {
			if st := protected(k.c, c); st != nil {
				return st
			}
		}
	}
	if st := a.protectedAccount(k.c, key.UserID); st != nil {
		return st
	}
	if err := a.store().RemoveKey(ctx, fp); err != nil {
		if errors.Is(err, store.ErrConflict) {
			return statusf(pb.Code_CODE_CONFLICT, "the last key of an account cannot be removed")
		}
		return storeStatus("remove key", err)
	}
	// A session connected with that key is no longer the account.
	for _, c := range users {
		if c.fingerprint == fp {
			a.unregister(c, k.c.session)
			a.sessionPermsChanged(c)
		}
	}
	return nil
}

// registrationCredentials is the admission CredentialHook: it redeems
// Authenticate.key_link_code (adds the key to the code's account) and
// Authenticate.admin_bootstrap_token (registers the key if needed and makes
// the account a member of root's admin group).
func registrationCredentials(a *Actor, adm *Admission) *pb.Reject {
	auth := adm.Join.Auth
	invalid := func(msg string) *pb.Reject {
		return &pb.Reject{Reason: pb.RejectReason_REJECT_REASON_INVALID_LINK_CODE, Message: msg}
	}
	now := a.opts.Now()
	ctx, cancel := a.storeCtx()
	defer cancel()

	if auth.KeyLinkCode != "" {
		uid, ok := a.peekLinkCode(auth.KeyLinkCode)
		if !ok {
			return invalid("the link code is invalid or expired")
		}
		switch {
		case adm.User != nil && adm.User.ID != uid:
			return invalid("this key already belongs to another account")
		case adm.User == nil:
			err := a.store().AddKey(ctx, model.UserKey{Fingerprint: adm.Fingerprint, UserID: uid,
				SPKI: adm.Join.PublicKey, Added: now, LastUsed: now})
			if err != nil {
				a.log.Warn("state: link key", "user", uid, "err", err)
				return invalid("the key could not be linked")
			}
			u, err := a.store().User(ctx, uid)
			if err != nil {
				return invalid("the account no longer exists")
			}
			adm.User = &u
			a.log.Info("key linked", "user_id", uid, "fingerprint", string(adm.Fingerprint))
		}
		a.spendLinkCode(auth.KeyLinkCode)
	}

	if tok := auth.AdminBootstrapToken; tok != "" {
		if !a.bootstrapTokenOK(tok) {
			return invalid("the admin bootstrap token is invalid or already used")
		}
		if adm.User == nil {
			name := SanitiseName(auth.Username)
			if name == "" || !a.nameRe.MatchString(name) {
				return &pb.Reject{Reason: pb.RejectReason_REJECT_REASON_INVALID_USERNAME, Message: "invalid username"}
			}
			for _, c := range a.clients {
				if sameName(c.name, name) && c.fingerprint != adm.Fingerprint {
					return &pb.Reject{Reason: pb.RejectReason_REJECT_REASON_USERNAME_IN_USE, Message: "that name is in use"}
				}
			}
			uid, err := a.store().CreateUser(ctx, model.RegisteredUser{Name: name, Created: now},
				model.UserKey{Fingerprint: adm.Fingerprint, SPKI: adm.Join.PublicKey, Added: now, LastUsed: now})
			if errors.Is(err, store.ErrConflict) {
				return &pb.Reject{Reason: pb.RejectReason_REJECT_REASON_USERNAME_IN_USE, Message: "that name belongs to a registered user"}
			}
			if err != nil {
				a.log.Error("state: bootstrap register", "err", err)
				return invalid("registration failed")
			}
			u, err := a.store().User(ctx, uid)
			if err != nil {
				return invalid("registration failed")
			}
			adm.User = &u
		}
		// Spent first: a token that cannot be spent grants nothing.
		if err := a.spendBootstrapToken(); err != nil {
			a.log.Error("state: spend bootstrap token", "err", err)
			return invalid("could not redeem the admin bootstrap token")
		}
		if err := a.grantAdmin(adm.User.ID); err != nil {
			a.log.Error("state: bootstrap admin group", "user", adm.User.ID, "err", err)
			a.rearmBootstrapToken(tok)
			return invalid("could not grant admin")
		}
		a.aclChanged()
		a.log.Warn("admin bootstrap token redeemed", "user_id", adm.User.ID, "name", adm.User.Name,
			"fingerprint", string(adm.Fingerprint))
	}
	return nil
}
