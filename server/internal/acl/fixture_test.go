package acl

import (
	"github.com/thenets/mumble-neo/server/internal/model"
)

// fakeTree is an in-memory Tree for tests.
type fakeTree struct {
	channels map[model.ChannelID]model.Channel
	acls     map[model.ChannelID]model.ChannelACL
}

func newTree() *fakeTree {
	t := &fakeTree{channels: map[model.ChannelID]model.Channel{}, acls: map[model.ChannelID]model.ChannelACL{}}
	t.add(model.RootChannel, 0)
	return t
}

func (t *fakeTree) add(id, parent model.ChannelID) *fakeTree {
	t.channels[id] = model.Channel{ID: id, Parent: parent, InheritACL: true}
	return t
}

func (t *fakeTree) noInherit(id model.ChannelID) *fakeTree {
	c := t.channels[id]
	c.InheritACL = false
	t.channels[id] = c
	return t
}

func (t *fakeTree) entries(id model.ChannelID, es ...model.ACLEntry) *fakeTree {
	a := t.acls[id]
	a.Entries = append(a.Entries, es...)
	t.acls[id] = a
	return t
}

func (t *fakeTree) groups(id model.ChannelID, gs ...model.Group) *fakeTree {
	a := t.acls[id]
	a.Groups = append(a.Groups, gs...)
	t.acls[id] = a
	return t
}

func (t *fakeTree) Channel(id model.ChannelID) (model.Channel, bool) {
	c, ok := t.channels[id]
	return c, ok
}

func (t *fakeTree) Parent(id model.ChannelID) (model.ChannelID, bool) {
	if id == model.RootChannel {
		return 0, false
	}
	c, ok := t.channels[id]
	if !ok {
		return 0, false
	}
	return c.Parent, true
}

func (t *fakeTree) ACL(id model.ChannelID) model.ChannelACL {
	a := t.acls[id]
	a.InheritACL = t.channels[id].InheritACL
	return a
}

// subj is a test Subject.
type subj struct {
	session model.SessionID
	user    model.UserID
	channel model.ChannelID
	tokens  []string
	fp      model.Fingerprint
	super   bool
}

func (s subj) Session() model.SessionID       { return s.session }
func (s subj) UserID() model.UserID           { return s.user }
func (s subj) Channel() model.ChannelID       { return s.channel }
func (s subj) Tokens() []string               { return s.tokens }
func (s subj) Fingerprint() model.Fingerprint { return s.fp }
func (s subj) SuperUser() bool                { return s.super }

// Entry helpers.
func here(group string, grant, deny model.Perm) model.ACLEntry {
	return model.ACLEntry{ApplyHere: true, Group: group, Grant: grant, Deny: deny}
}

func subs(group string, grant, deny model.Perm) model.ACLEntry {
	return model.ACLEntry{ApplySubs: true, Group: group, Grant: grant, Deny: deny}
}

func both(group string, grant, deny model.Perm) model.ACLEntry {
	return model.ACLEntry{ApplyHere: true, ApplySubs: true, Group: group, Grant: grant, Deny: deny}
}

func forUser(id model.UserID, grant, deny model.Perm) model.ACLEntry {
	return model.ACLEntry{ApplyHere: true, ApplySubs: true, HasUser: true, UserID: id, Grant: grant, Deny: deny}
}

func grp(name string, inherit, inheritable bool, add, remove []model.UserID) model.Group {
	return model.Group{Name: name, Inherit: inherit, Inheritable: inheritable, Add: add, Remove: remove}
}

func ids(v ...model.UserID) []model.UserID { return v }
