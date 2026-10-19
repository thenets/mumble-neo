package state

// Wave 3 (registration agent) owns this file: helpers behind
// handle_registration.go (account link codes, root admin group membership,
// unregistering online sessions) plus GrantAdmin, which the offline
// `mumble-neo admin grant` subcommand shares.

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/pb"
	"github.com/mumble-neo/server/internal/store"
)

// LinkCodeTTL is how long a KeyLinkCode stays redeemable.
const LinkCodeTTL = 10 * time.Minute

// linkCodeAlphabet avoids look-alike characters (0/O, 1/I/L, U).
const linkCodeAlphabet = "ABCDEFGHJKMNPQRSTVWXYZ23456789"

// linkCodeLen is the number of code characters (~49 bits).
const linkCodeLen = 10

type linkCode struct {
	user    model.UserID
	expires time.Time
}

// linkCodes holds the pending account link codes of every actor. They live
// only in memory (a restart invalidates them, which is fine for a code that
// expires in minutes). The Actor struct is a shared contract, so the table
// is keyed by actor here instead of being a field; the mutex only matters
// for tests that run several actors at once.
var linkCodes = struct {
	sync.Mutex
	m map[*Actor]map[string]linkCode
}{m: map[*Actor]map[string]linkCode{}}

// newLinkCode issues a code for uid, replacing any code that user had
// pending, and drops expired codes.
func (a *Actor) newLinkCode(uid model.UserID) (string, time.Time) {
	now := a.opts.Now()
	var raw [linkCodeLen]byte
	_, _ = rand.Read(raw[:])
	var b strings.Builder
	for i, x := range raw {
		if i == linkCodeLen/2 {
			b.WriteByte('-')
		}
		b.WriteByte(linkCodeAlphabet[int(x)%len(linkCodeAlphabet)])
	}
	code := b.String()
	exp := now.Add(LinkCodeTTL)

	linkCodes.Lock()
	defer linkCodes.Unlock()
	m := linkCodes.m[a]
	if m == nil {
		m = map[string]linkCode{}
		linkCodes.m[a] = m
	}
	for k, v := range m {
		if v.user == uid || !now.Before(v.expires) {
			delete(m, k)
		}
	}
	m[normLinkCode(code)] = linkCode{user: uid, expires: exp}
	return code, exp
}

// peekLinkCode returns the account a pending, unexpired code belongs to.
func (a *Actor) peekLinkCode(code string) (model.UserID, bool) {
	linkCodes.Lock()
	defer linkCodes.Unlock()
	lc, ok := linkCodes.m[a][normLinkCode(code)]
	if !ok || !a.opts.Now().Before(lc.expires) {
		return model.NoUser, false
	}
	return lc.user, true
}

// spendLinkCode deletes a code (single use).
func (a *Actor) spendLinkCode(code string) {
	linkCodes.Lock()
	defer linkCodes.Unlock()
	delete(linkCodes.m[a], normLinkCode(code))
}

// dropLinkCodes deletes every code of a user (account deleted).
func (a *Actor) dropLinkCodes(uid model.UserID) {
	linkCodes.Lock()
	defer linkCodes.Unlock()
	for k, v := range linkCodes.m[a] {
		if v.user == uid {
			delete(linkCodes.m[a], k)
		}
	}
}

// normLinkCode makes codes forgiving to type: case, spaces and dashes do
// not matter.
func normLinkCode(code string) string {
	return strings.Map(func(r rune) rune {
		switch {
		case r == '-' || r == ' ' || r == '\t':
			return -1
		case r >= 'a' && r <= 'z':
			return r - 'a' + 'A'
		}
		return r
	}, code)
}

// AddAdminMember returns root's ACL with uid in the AdminGroup group (the
// group is created, inherited and inheritable, when missing; uid is taken
// out of its remove list). changed is false when uid was already a member.
// Entries and other groups are preserved.
func AddAdminMember(root model.ChannelACL, uid model.UserID) (out model.ChannelACL, changed bool) {
	out = model.ChannelACL{
		InheritACL: root.InheritACL,
		Entries:    slices.Clone(root.Entries),
		Groups:     make([]model.Group, 0, len(root.Groups)+1),
	}
	found := false
	for _, g := range root.Groups {
		g.Add, g.Remove = slices.Clone(g.Add), slices.Clone(g.Remove)
		if g.Name == store.AdminGroup {
			found = true
			if !slices.Contains(g.Add, uid) {
				g.Add = append(g.Add, uid)
				changed = true
			}
			if i := slices.Index(g.Remove, uid); i >= 0 {
				g.Remove = slices.Delete(g.Remove, i, i+1)
				changed = true
			}
		}
		out.Groups = append(out.Groups, g)
	}
	if !found {
		out.Groups = append(out.Groups, model.Group{Name: store.AdminGroup, Inherit: true, Inheritable: true, Add: []model.UserID{uid}})
		changed = true
	}
	return out, changed
}

// GrantAdmin registers the key fp (as name, when it is not registered yet)
// and adds its account to the root channel's admin group, directly in st.
// It is the offline `mumble-neo admin grant` and does not touch a running
// actor. created reports whether a new account was made.
func GrantAdmin(ctx context.Context, st store.Store, fp model.Fingerprint, name string, now time.Time) (uid model.UserID, created bool, err error) {
	fp = store.NormFingerprint(fp)
	if !validFingerprint(fp) {
		return 0, false, fmt.Errorf("%q is not a fingerprint (64 hex characters)", fp)
	}
	key, err := st.KeyByFingerprint(ctx, fp)
	switch {
	case err == nil:
		uid = key.UserID
	case errors.Is(err, store.ErrNotFound):
		name = SanitiseName(name)
		if name == "" {
			return 0, false, errors.New("the key is not registered: give a -name for the new account")
		}
		uid, err = st.CreateUser(ctx, model.RegisteredUser{Name: name, Created: now},
			model.UserKey{Fingerprint: fp, Added: now})
		if errors.Is(err, store.ErrConflict) {
			return 0, false, fmt.Errorf("the name %q is already registered", name)
		}
		if err != nil {
			return 0, false, err
		}
		created = true
	default:
		return 0, false, err
	}
	acls, err := st.ACLs(ctx)
	if err != nil {
		return 0, false, err
	}
	chs, err := st.Channels(ctx)
	if err != nil {
		return 0, false, err
	}
	root := acls[model.RootChannel]
	root.InheritACL = true
	for _, ch := range chs {
		if ch.ID == model.RootChannel {
			root.InheritACL = ch.InheritACL
		}
	}
	if next, changed := AddAdminMember(root, uid); changed {
		if err := st.SetACL(ctx, model.RootChannel, next); err != nil {
			return 0, false, err
		}
	}
	return uid, created, nil
}

func validFingerprint(fp model.Fingerprint) bool {
	if len(fp) != 64 {
		return false
	}
	for _, r := range fp {
		if !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f') {
			return false
		}
	}
	return true
}

// grantAdmin adds uid to root's admin group in the store and in memory.
// The caller runs aclChanged.
func (a *Actor) grantAdmin(uid model.UserID) error {
	root := a.chans[model.RootChannel]
	next, changed := AddAdminMember(root.acl, uid)
	if !changed {
		return nil
	}
	next.InheritACL = root.InheritACL
	ctx, cancel := a.storeCtx()
	defer cancel()
	if err := a.store().SetACL(ctx, model.RootChannel, next); err != nil {
		return err
	}
	root.acl = next
	return nil
}

// reloadACLs re-reads every channel's ACL from the store (after DeleteUser
// dropped uid's group memberships and user entries); temporary channels,
// which are never stored, have uid stripped in memory. The caller runs
// aclChanged.
func (a *Actor) reloadACLs(uid model.UserID) error {
	ctx, cancel := a.storeCtx()
	defer cancel()
	acls, err := a.store().ACLs(ctx)
	if err != nil {
		return err
	}
	for id, ch := range a.chans {
		if ch.Temporary {
			ch.acl = withoutUser(ch.acl, uid)
			continue
		}
		cacl := acls[id]
		cacl.InheritACL = ch.InheritACL
		ch.acl = cacl
	}
	return nil
}

// unregister turns an online session into an unregistered one and tells
// everyone (UserState user_id 0). The caller runs aclChanged (or
// sessionPermsChanged).
func (a *Actor) unregister(c *client, actor model.SessionID) {
	if c.userID == model.NoUser {
		return
	}
	c.userID = model.NoUser
	zero := uint32(0)
	a.broadcast(userMsg(&pb.UserState{Session: uint32(c.session), UserId: &zero, Actor: uint32(actor)}))
}

// storeStatus maps a store error to a request Status.
func storeStatus(what string, err error) *Status {
	switch {
	case errors.Is(err, store.ErrConflict):
		return statusf(pb.Code_CODE_CONFLICT, "%s: conflict", what)
	case errors.Is(err, store.ErrNotFound):
		return statusf(pb.Code_CODE_NOT_FOUND, "%s: not found", what)
	}
	return statusf(pb.Code_CODE_INTERNAL, "%s failed", what)
}

// withoutUser drops uid's user entries and group memberships from an ACL.
func withoutUser(in model.ChannelACL, uid model.UserID) model.ChannelACL {
	out := model.ChannelACL{InheritACL: in.InheritACL}
	for _, e := range in.Entries {
		if !(e.HasUser && e.UserID == uid) {
			out.Entries = append(out.Entries, e)
		}
	}
	for _, g := range in.Groups {
		g.Add = slices.DeleteFunc(slices.Clone(g.Add), func(x model.UserID) bool { return x == uid })
		g.Remove = slices.DeleteFunc(slices.Clone(g.Remove), func(x model.UserID) bool { return x == uid })
		out.Groups = append(out.Groups, g)
	}
	return out
}
