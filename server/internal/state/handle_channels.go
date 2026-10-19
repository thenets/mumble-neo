package state

// Wave 2 (agent 8) owns this file.

import (
	"slices"
	"strings"

	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/pb"
	"github.com/mumble-neo/server/internal/store"
	"google.golang.org/protobuf/proto"
)

// maxChannelName bounds channel names (bytes).
const maxChannelName = 512

// validChannelName checks the name regex and sibling uniqueness under
// parent (case-insensitive), ignoring self.
func (a *Actor) validChannelName(name string, parent, self model.ChannelID) *Status {
	if name == "" || len(name) > maxChannelName || strings.TrimSpace(name) != name || !a.channelRe.MatchString(name) {
		return statusf(pb.Code_CODE_INVALID_CHANNEL_NAME, "invalid channel name")
	}
	if p := a.chans[parent]; p != nil {
		for _, sib := range p.children {
			if sib != self && strings.EqualFold(a.chans[sib].Name, name) {
				return statusf(pb.Code_CODE_INVALID_CHANNEL_NAME, "a sibling channel already has that name")
			}
		}
	}
	return nil
}

// persistChannel writes a permanent channel; temporary ones are skipped.
func (a *Actor) persistChannel(ch model.Channel) *Status {
	if ch.Temporary {
		return nil
	}
	ctx, cancel := a.storeCtx()
	defer cancel()
	if err := a.opts.Store.PutChannel(ctx, ch); err != nil {
		a.log.Error("state: put channel", "channel", ch.ID, "err", err)
		return statusf(pb.Code_CODE_INTERNAL, "could not save the channel")
	}
	return nil
}

// handleChannelCreate handles ChannelCreate: MakeChannel / MakeTempChannel on
// the parent, name regex + sibling uniqueness, nesting and count limits;
// persists non-temporary channels; the creator of a temporary channel is moved
// into it; Result carries channel_id.
func (a *Actor) handleChannelCreate(k *call, m *pb.ChannelCreate) *Status {
	parent, st := a.channel(m.Parent)
	if st != nil {
		return st
	}
	perm := model.PermMakeChannel
	if m.Temporary {
		perm = model.PermMakeTempChannel
	}
	if st := a.need(k.c, parent.ID, perm); st != nil {
		return st
	}
	if parent.Temporary && !m.Temporary {
		return &Status{Code: pb.Code_CODE_TEMPORARY_CHANNEL, Channel: parent.ID, Message: "a temporary channel cannot have permanent subchannels"}
	}
	if st := a.validChannelName(m.Name, parent.ID, model.ChannelID(1<<32-1)); st != nil {
		return st
	}
	if uint32(a.depth(parent.ID)+1) > a.cfg.ChannelNestingLimit {
		return &Status{Code: pb.Code_CODE_NESTING_LIMIT, Channel: parent.ID, Message: "channel nesting limit reached"}
	}
	if uint32(len(a.chans)) >= a.cfg.ChannelCountLimit {
		return statusf(pb.Code_CODE_CHANNEL_COUNT_LIMIT, "channel count limit reached")
	}
	if uint32(len(m.Description)) > a.cfg.MaxCommentLength {
		return statusf(pb.Code_CODE_TEXT_TOO_LONG, "description longer than %d bytes", a.cfg.MaxCommentLength)
	}
	descHash, err := a.textAsBlob(m.Description)
	if err != nil {
		return statusf(pb.Code_CODE_INTERNAL, "could not store the description")
	}
	id := a.nextChannel
	ch := &channel{
		Channel: model.Channel{
			ID: id, Parent: parent.ID, Name: m.Name, Description: m.Description,
			DescriptionHash: descHash, Position: m.Position, Temporary: m.Temporary,
			MaxUsers: m.MaxUsers, InheritACL: true,
		},
		acl:   model.ChannelACL{InheritACL: true},
		links: map[model.ChannelID]struct{}{},
	}
	if st := a.persistChannel(ch.Channel); st != nil {
		return st
	}
	a.nextChannel++
	a.chans[id] = ch
	parent.children = append(parent.children, id)
	a.sortChildren(parent)
	a.enterRestricted[id] = a.computeEnterRestricted(id)

	// A registered creator who cannot administer the new permanent channel
	// joins its admin group (murmur does the same).
	aclChanged := false
	if !m.Temporary && k.c.userID != model.NoUser && !a.has(k.c, id, model.PermWrite) {
		next := ch.acl
		next.Groups = []model.Group{{Name: store.AdminGroup, Inherit: true, Inheritable: true, Add: []model.UserID{k.c.userID}}}
		ctx, cancel := a.storeCtx()
		if err := a.opts.Store.SetACL(ctx, id, next); err != nil {
			a.log.Error("state: creator admin group", "channel", id, "err", err)
		} else {
			ch.acl = next
			aclChanged = true
		}
		cancel()
	}

	a.deltaEach(func(v *client) *pb.ServerMessage {
		cs := a.channelStateFull(ch, v)
		cs.Actor = uint32(k.c.session)
		return channelMsg(cs)
	})
	if aclChanged {
		a.aclChanged()
	}
	k.result = &pb.Result{Code: pb.Code_CODE_OK, ChannelId: uint32(id)}
	if m.Temporary {
		a.moveUser(k.c, id, k.c.session)
	}
	return nil
}

// handleChannelUpdate handles ChannelUpdate: Write on the channel (and the new
// parent for a move, no cycles), LinkChannel on both ends for links; persists
// and broadcasts ChannelState deltas.
func (a *Actor) handleChannelUpdate(k *call, m *pb.ChannelUpdate) *Status {
	ch, st := a.channel(m.ChannelId)
	if st != nil {
		return st
	}
	editsChannel := m.Parent != nil || m.Name != nil || m.Description != nil || m.Position != nil || m.MaxUsers != nil
	if editsChannel {
		if st := a.need(k.c, ch.ID, model.PermWrite); st != nil {
			return st
		}
	}
	upd := ch.Channel
	cs := &pb.ChannelState{ChannelId: uint32(ch.ID), Actor: uint32(k.c.session)}
	reparent := false
	if m.Parent != nil && model.ChannelID(*m.Parent) != ch.Parent {
		if ch.ID == model.RootChannel {
			return statusf(pb.Code_CODE_INVALID_ARGUMENT, "the root channel cannot be moved")
		}
		np, st := a.channel(*m.Parent)
		if st != nil {
			return st
		}
		if a.isDescendant(np.ID, ch.ID) {
			return statusf(pb.Code_CODE_INVALID_ARGUMENT, "a channel cannot move below itself")
		}
		if st := a.need(k.c, np.ID, model.PermWrite); st != nil {
			return st
		}
		if np.Temporary && !ch.Temporary {
			return &Status{Code: pb.Code_CODE_TEMPORARY_CHANNEL, Channel: np.ID, Message: "a temporary channel cannot have permanent subchannels"}
		}
		height := 0
		for _, d := range a.subtree(ch.ID) {
			height = max(height, a.depth(d)-a.depth(ch.ID))
		}
		if uint32(a.depth(np.ID)+1+height) > a.cfg.ChannelNestingLimit {
			return &Status{Code: pb.Code_CODE_NESTING_LIMIT, Channel: np.ID, Message: "channel nesting limit reached"}
		}
		upd.Parent = np.ID
		cs.Parent = proto.Uint32(uint32(np.ID))
		reparent = true
	}
	if m.Name != nil && *m.Name != ch.Name {
		if ch.ID == model.RootChannel && *m.Name == "" {
			return statusf(pb.Code_CODE_INVALID_CHANNEL_NAME, "invalid channel name")
		}
		if st := a.validChannelName(*m.Name, upd.Parent, ch.ID); st != nil {
			return st
		}
		upd.Name = *m.Name
		cs.Name = proto.String(upd.Name)
	} else if reparent {
		if st := a.validChannelName(ch.Name, upd.Parent, ch.ID); st != nil {
			return st
		}
	}
	if m.Description != nil && *m.Description != ch.Description {
		if uint32(len(*m.Description)) > a.cfg.MaxCommentLength {
			return statusf(pb.Code_CODE_TEXT_TOO_LONG, "description longer than %d bytes", a.cfg.MaxCommentLength)
		}
		h, err := a.textAsBlob(*m.Description)
		if err != nil {
			return statusf(pb.Code_CODE_INTERNAL, "could not store the description")
		}
		upd.Description, upd.DescriptionHash = *m.Description, h
		if h.IsZero() {
			cs.Description = proto.String(upd.Description)
			cs.DescriptionHash = []byte{}
		} else {
			cs.DescriptionHash = slices.Clone(h[:])
		}
	}
	if m.Position != nil && *m.Position != ch.Position {
		upd.Position = *m.Position
		cs.Position = proto.Int32(upd.Position)
	}
	if m.MaxUsers != nil && *m.MaxUsers != ch.MaxUsers {
		upd.MaxUsers = *m.MaxUsers
		cs.MaxUsers = proto.Uint32(upd.MaxUsers)
	}

	// Links.
	var addL, rmL []*channel
	for _, id := range m.LinksAdd {
		o, st := a.channel(id)
		if st != nil {
			return st
		}
		if o.ID == ch.ID {
			return statusf(pb.Code_CODE_INVALID_ARGUMENT, "a channel cannot link to itself")
		}
		if _, linked := ch.links[o.ID]; linked || slices.Contains(addL, o) {
			continue
		}
		addL = append(addL, o)
	}
	for _, id := range m.LinksRemove {
		o, ok := a.chans[model.ChannelID(id)]
		if !ok {
			continue
		}
		if _, linked := ch.links[o.ID]; linked && !slices.Contains(rmL, o) {
			rmL = append(rmL, o)
		}
	}
	if len(addL)+len(rmL) > 0 {
		if st := a.need(k.c, ch.ID, model.PermLinkChannel); st != nil {
			return st
		}
		for _, o := range append(slices.Clone(addL), rmL...) {
			if st := a.need(k.c, o.ID, model.PermLinkChannel); st != nil {
				return st
			}
		}
	}

	// Persist, then apply.
	if upd != ch.Channel {
		if st := a.persistChannel(upd); st != nil {
			return st
		}
	}
	ctx, cancel := a.storeCtx()
	defer cancel()
	for _, o := range addL {
		if !ch.Temporary && !o.Temporary {
			if err := a.opts.Store.AddLink(ctx, model.ChannelLink{A: ch.ID, B: o.ID}.Normalize()); err != nil {
				a.log.Error("state: add link", "err", err)
				return statusf(pb.Code_CODE_INTERNAL, "could not save the link")
			}
		}
	}
	for _, o := range rmL {
		if !ch.Temporary && !o.Temporary {
			if err := a.opts.Store.RemoveLink(ctx, model.ChannelLink{A: ch.ID, B: o.ID}.Normalize()); err != nil {
				a.log.Error("state: remove link", "err", err)
				return statusf(pb.Code_CODE_INTERNAL, "could not save the link")
			}
		}
	}

	oldParent := ch.Parent
	ch.Channel = upd
	if reparent {
		if p := a.chans[oldParent]; p != nil {
			p.children = slices.DeleteFunc(p.children, func(x model.ChannelID) bool { return x == ch.ID })
		}
		np := a.chans[upd.Parent]
		np.children = append(np.children, ch.ID)
	}
	if p := a.chans[ch.Parent]; p != nil {
		a.sortChildren(p)
	}
	for _, o := range addL {
		ch.links[o.ID] = struct{}{}
		o.links[ch.ID] = struct{}{}
		cs.LinksAdd = append(cs.LinksAdd, uint32(o.ID))
	}
	for _, o := range rmL {
		delete(ch.links, o.ID)
		delete(o.links, ch.ID)
		cs.LinksRemove = append(cs.LinksRemove, uint32(o.ID))
	}
	if proto.Size(&pb.ChannelState{
		Parent: cs.Parent, Name: cs.Name, Description: cs.Description, DescriptionHash: cs.DescriptionHash,
		Position: cs.Position, MaxUsers: cs.MaxUsers, LinksAdd: cs.LinksAdd, LinksRemove: cs.LinksRemove,
	}) > 0 {
		a.broadcast(channelMsg(cs))
	}
	// The other ends of the links see their own delta.
	for _, o := range addL {
		a.broadcast(channelMsg(&pb.ChannelState{ChannelId: uint32(o.ID), LinksAdd: []uint32{uint32(ch.ID)}, Actor: uint32(k.c.session)}))
	}
	for _, o := range rmL {
		a.broadcast(channelMsg(&pb.ChannelState{ChannelId: uint32(o.ID), LinksRemove: []uint32{uint32(ch.ID)}, Actor: uint32(k.c.session)}))
	}
	a.voiceDirty = true
	if reparent {
		a.aclChanged() // the ACL chain changed for the whole subtree
		a.cleanupTemp(oldParent)
	}
	return nil
}

// handleChannelRemove handles ChannelRemove: Write on the channel; removes the
// subtree children-first, moves users to the parent, broadcasts
// ChannelRemoved.
func (a *Actor) handleChannelRemove(k *call, m *pb.ChannelRemove) *Status {
	ch, st := a.channel(m.ChannelId)
	if st != nil {
		return st
	}
	if ch.ID == model.RootChannel {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "the root channel cannot be removed")
	}
	if st := a.need(k.c, ch.ID, model.PermWrite); st != nil {
		return st
	}
	a.removeChannel(ch.ID, k.c.session)
	return nil
}

// removeChannel deletes id and its subtree: users inside move to id's
// parent, listeners stop, links go, ChannelRemoved is broadcast children
// first. No permission checks (Wave 3 may reuse it).
func (a *Actor) removeChannel(id model.ChannelID, actor model.SessionID) {
	ch := a.chans[id]
	if ch == nil || id == model.RootChannel {
		return
	}
	parent := ch.Parent
	ids := a.subtree(id)
	gone := map[model.ChannelID]bool{}
	for _, x := range ids {
		gone[x] = true
	}
	var moved []*client
	for _, c := range a.clientList() {
		if gone[c.channel] {
			us := &pb.UserState{Session: uint32(c.session), Actor: uint32(actor)}
			a.setChannel(c, parent, us)
			a.broadcastUser(c, us)
			moved = append(moved, c)
		}
	}
	a.dropChannels(ids, actor)
	for _, c := range moved {
		a.refreshCanEnter(c)
	}
	a.cleanupTemp(parent)
}
