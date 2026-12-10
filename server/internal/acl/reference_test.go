// Ported from Mumble's src/ACL.cpp and src/Group.cpp
// (https://github.com/mumble-voip/mumble):
// Copyright The Mumble Developers. All rights reserved.
// Used under the BSD 3-Clause licence, whose text is in proto/mumble/LICENSE.

package acl

// A deliberately literal transliteration of murmur's
// ChanACL::effectivePermissions (src/ACL.cpp) and Group::appliesToUser
// (src/Group.cpp), over pointer-linked structs the way murmur holds them. It
// shares no code with the engine and is used as the oracle for the property
// and fuzz tests. Two documented mumble-neo choices are mirrored on purpose:
// the default set is model.PermDefault and a superuser gets model.PermAll.

import (
	"strconv"
	"strings"

	"github.com/thenets/mumble-neo/server/internal/model"
)

type refChannel struct {
	iId         int
	cParent     *refChannel
	bInheritACL bool
	qlACL       []refACL
	qhGroups    map[string]*refGroup
}

type refACL struct {
	bApplyHere, bApplySubs bool
	iUserId                int // -1 = group entry
	qsGroup                string
	pAllow, pDeny          model.Perm
}

type refGroup struct {
	bInherit, bInheritable bool
	qsAdd, qsRemove        map[int]bool
}

type refUser struct {
	iId             int // -1 = unregistered
	cChannel        *refChannel
	qslAccessTokens []string
	qsHash          string
	super           bool
}

func refFromTree(t *fakeTree) map[model.ChannelID]*refChannel {
	m := map[model.ChannelID]*refChannel{}
	for id, c := range t.channels {
		m[id] = &refChannel{iId: int(id), bInheritACL: c.InheritACL, qhGroups: map[string]*refGroup{}}
	}
	for id, c := range t.channels {
		if id != model.RootChannel {
			m[id].cParent = m[c.Parent]
		}
		a := t.acls[id]
		for _, e := range a.Entries {
			r := refACL{bApplyHere: e.ApplyHere, bApplySubs: e.ApplySubs, iUserId: -1, pAllow: e.Grant, pDeny: e.Deny}
			if e.HasUser {
				r.iUserId = int(e.UserID)
			} else {
				r.qsGroup = e.Group
			}
			m[id].qlACL = append(m[id].qlACL, r)
		}
		for _, g := range a.Groups {
			rg := &refGroup{bInherit: g.Inherit, bInheritable: g.Inheritable, qsAdd: map[int]bool{}, qsRemove: map[int]bool{}}
			for _, u := range g.Add {
				rg.qsAdd[int(u)] = true
			}
			for _, u := range g.Remove {
				rg.qsRemove[int(u)] = true
			}
			m[id].qhGroups[g.Name] = rg
		}
	}
	return m
}

func refUserFrom(s subj, chans map[model.ChannelID]*refChannel) *refUser {
	u := &refUser{iId: -1, cChannel: chans[s.channel], qslAccessTokens: s.tokens, qsHash: strings.ToLower(string(s.fp)), super: s.super}
	if s.user != model.NoUser {
		u.iId = int(s.user)
	}
	return u
}

func refEffective(p *refUser, chanp *refChannel) model.Perm {
	if p.super {
		return model.PermAll
	}
	var chanstack []*refChannel
	for ch := chanp; ch != nil; ch = ch.cParent {
		chanstack = append(chanstack, ch)
	}
	def := model.PermDefault
	granted := def
	traverse, write := true, false
	const rootOnly = model.PermKick | model.PermBan | model.PermResetUserContent | model.PermRegister | model.PermSelfRegister
	for len(chanstack) > 0 {
		ch := chanstack[len(chanstack)-1]
		chanstack = chanstack[:len(chanstack)-1]
		if !ch.bInheritACL {
			granted = def
		}
		for _, acl := range ch.qlACL {
			matchUser := acl.iUserId != -1 && acl.iUserId == p.iId
			matchGroup := refAppliesToUser(chanp, ch, acl.qsGroup, p)
			applyFromSelf := ch == chanp && acl.bApplyHere
			applyInherited := ch != chanp && acl.bApplySubs
			apply := applyFromSelf || applyInherited
			applyTraverse := applyInherited || acl.bApplyHere
			if matchUser || matchGroup {
				if applyTraverse {
					if acl.pAllow&model.PermTraverse != 0 {
						traverse = true
					}
					if acl.pDeny&model.PermTraverse != 0 {
						traverse = false
					}
				}
				if apply {
					if acl.pAllow&model.PermWrite != 0 {
						write = true
					}
					if acl.pDeny&model.PermWrite != 0 {
						write = false
					}
				}
				if ch.iId == 0 && applyFromSelf {
					for _, b := range []model.Perm{model.PermKick, model.PermBan, model.PermResetUserContent, model.PermRegister, model.PermSelfRegister} {
						if acl.pAllow&b != 0 {
							granted |= b
						}
					}
				}
				if apply {
					granted |= acl.pAllow &^ (rootOnly | model.PermCached)
					granted &^= acl.pDeny
				}
			}
		}
		if !traverse && !write {
			granted = model.PermNone
			break
		}
	}
	if granted&model.PermWrite != 0 {
		granted |= model.PermTraverse | model.PermEnter | model.PermMuteDeafen | model.PermMove | model.PermMakeChannel |
			model.PermLinkChannel | model.PermTextMessage | model.PermMakeTempChannel | model.PermListen
		if chanp.iId == 0 {
			granted |= rootOnly
		}
	}
	return granted
}

func indexOf(l []*refChannel, c *refChannel) int {
	for i, x := range l {
		if x == c {
			return i
		}
	}
	return -1
}

func qToInt(s string) int {
	v, err := strconv.ParseInt(strings.TrimSpace(s), 10, 32)
	if err != nil {
		return 0
	}
	return int(v)
}

func refAppliesToUser(currentChannel, aclChannel *refChannel, spec string, user *refUser) bool {
	matches, invert, isAccessToken, isCertHash := false, false, false, false
	contextChannel := currentChannel
	for spec != "" {
		if strings.HasPrefix(spec, "!") {
			invert = true
			spec = spec[1:]
			continue
		}
		if strings.HasPrefix(spec, "~") {
			contextChannel = aclChannel
			spec = spec[1:]
			continue
		}
		if strings.HasPrefix(spec, "#") {
			isAccessToken = true
			spec = spec[1:]
			continue
		}
		if strings.HasPrefix(spec, "$") {
			isCertHash = true
			spec = spec[1:]
			continue
		}
		break
	}
	if spec == "" {
		return false
	}
	retFalse := invert
	switch {
	case isAccessToken:
		for _, t := range user.qslAccessTokens {
			if strings.EqualFold(t, spec) {
				matches = true
			}
		}
	case isCertHash:
		matches = user.qsHash == strings.ToLower(spec)
	case spec == "none":
		matches = false
	case spec == "all":
		matches = true
	case spec == "auth":
		matches = user.iId >= 0
	case spec == "strong":
		matches = true
	case spec == "in":
		matches = user.cChannel == contextChannel
	case spec == "out":
		matches = user.cChannel != contextChannel
	case spec == "sub" || strings.HasPrefix(spec, "sub,"):
		if len(spec) >= 4 {
			spec = spec[4:]
		} else {
			spec = ""
		}
		requiredChannelOffset, minDescendantLevel, maxDescendantLevel := 0, 1, 1000
		args := strings.Split(spec, ",")
		if len(args) >= 1 && args[0] != "" {
			requiredChannelOffset = qToInt(args[0])
		}
		if len(args) >= 2 && args[1] != "" {
			minDescendantLevel = qToInt(args[1])
		}
		if len(args) >= 3 && args[2] != "" {
			maxDescendantLevel = qToInt(args[2])
		}
		var home, current []*refChannel
		for c := user.cChannel; c != nil; c = c.cParent {
			home = append([]*refChannel{c}, home...)
		}
		for c := currentChannel; c != nil; c = c.cParent {
			current = append([]*refChannel{c}, current...)
		}
		idx := indexOf(current, contextChannel) + requiredChannelOffset
		if idx >= len(current) {
			return retFalse
		} else if idx < 0 {
			idx = 0
		}
		required := current[idx]
		if indexOf(home, required) == -1 {
			return retFalse
		}
		minDepth, maxDepth := idx+minDescendantLevel, idx+maxDescendantLevel
		totalDepth := len(home) - 1
		matches = totalDepth >= minDepth && totalDepth <= maxDepth
	default:
		var stack []*refGroup
		for c := contextChannel; c != nil; c = c.cParent {
			g := c.qhGroups[spec]
			if g != nil {
				if c != contextChannel && !g.bInheritable {
					break
				}
				stack = append(stack, g)
				if !g.bInherit {
					break
				}
			}
		}
		for len(stack) > 0 {
			g := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			if g.qsAdd[user.iId] {
				matches = true
			}
			if g.qsRemove[user.iId] {
				matches = false
			}
		}
	}
	if invert {
		return !matches
	}
	return matches
}
