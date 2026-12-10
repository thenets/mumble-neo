package acl

import (
	"math/rand/v2"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/model"
)

var groupVocab = []string{
	"all", "none", "auth", "strong", "in", "out", "~in", "~out", "!in", "!~out",
	"sub", "sub,0,0", "sub,1", "sub,-1", "sub,-1,0,1", "sub,0,2", "~sub", "~sub,1", "!sub", "!~sub,1,0",
	"sub,x", "sub,,2", "sub,-9", "sub,0,1,1",
	"#tok", "#TOK", "!#tok", "#other", "$fp1", "!$fp1", "$FP2",
	"admin", "~admin", "!admin", "mods", "~mods", "!~mods", "x", "", "!", "~", "#", "$",
}

var groupNamesVocab = []string{"admin", "mods", "x"}

var permBits = []model.Perm{
	model.PermWrite, model.PermTraverse, model.PermEnter, model.PermSpeak, model.PermMuteDeafen, model.PermMove,
	model.PermMakeChannel, model.PermLinkChannel, model.PermWhisper, model.PermTextMessage, model.PermMakeTempChannel,
	model.PermListen, model.PermKick, model.PermBan, model.PermRegister, model.PermSelfRegister,
	model.PermResetUserContent, model.PermCached,
}

func randPerm(r *rand.Rand) model.Perm {
	var p model.Perm
	for range r.IntN(3) {
		// Bias toward the bits whose handling is special.
		if r.IntN(3) == 0 {
			p |= []model.Perm{model.PermWrite, model.PermTraverse, model.PermKick}[r.IntN(3)]
		} else {
			p |= permBits[r.IntN(len(permBits))]
		}
	}
	return p
}

func randIDs(r *rand.Rand) []model.UserID {
	var out []model.UserID
	for range r.IntN(3) {
		out = append(out, model.UserID(1+r.IntN(4)))
	}
	return out
}

func randEntry(r *rand.Rand) model.ACLEntry {
	e := model.ACLEntry{ApplyHere: r.IntN(3) != 0, ApplySubs: r.IntN(3) != 0, Grant: randPerm(r), Deny: randPerm(r)}
	if r.IntN(5) == 0 {
		e.HasUser = true
		e.UserID = model.UserID(r.IntN(5))
	} else {
		e.Group = groupVocab[r.IntN(len(groupVocab))]
	}
	return e
}

func randGroup(r *rand.Rand) model.Group {
	return model.Group{
		Name:        groupNamesVocab[r.IntN(len(groupNamesVocab))],
		Inherit:     r.IntN(4) != 0,
		Inheritable: r.IntN(4) != 0,
		Add:         randIDs(r),
		Remove:      randIDs(r),
	}
}

// randTree builds a random tree of 1..9 channels with random ACLs.
func randTree(r *rand.Rand) *fakeTree {
	t := newTree()
	n := 1 + r.IntN(9)
	for i := 1; i < n; i++ {
		t.add(model.ChannelID(i), model.ChannelID(r.IntN(i)))
		if r.IntN(5) == 0 {
			t.noInherit(model.ChannelID(i))
		}
	}
	for id := range t.channels {
		for range r.IntN(4) {
			t.entries(id, randEntry(r))
		}
		for range r.IntN(3) {
			t.groups(id, randGroup(r))
		}
	}
	return t
}

func randSubject(r *rand.Rand, t *fakeTree, session model.SessionID) subj {
	s := subj{session: session, channel: model.ChannelID(r.IntN(len(t.channels)))}
	if r.IntN(4) != 0 {
		s.user = model.UserID(1 + r.IntN(4))
	}
	if r.IntN(2) == 0 {
		s.tokens = []string{[]string{"tok", "Tok", "other", "nope"}[r.IntN(4)]}
	}
	s.fp = model.Fingerprint([]string{"fp1", "fp2", "fp3"}[r.IntN(3)])
	s.super = r.IntN(25) == 0
	return s
}

// checkAgainstReference compares Evaluate and IsMember with the literal
// murmur transliteration for every channel and several subjects.
func checkAgainstReference(t *testing.T, seed uint64) {
	t.Helper()
	r := rand.New(rand.NewPCG(seed, seed^0x9e3779b97f4a7c15))
	tr := randTree(r)
	ref := refFromTree(tr)
	for i := range 4 {
		s := randSubject(r, tr, model.SessionID(i+1))
		ru := refUserFrom(s, ref)
		for ch := range tr.channels {
			got, want := Evaluate(tr, s, ch), refEffective(ru, ref[ch])
			if got != want {
				t.Fatalf("seed %d subject %+v channel %d: got %v, want %v\ntree %+v", seed, s, ch, got, want, tr.acls)
			}
			acl := model.ChannelID(r.IntN(len(tr.channels)))
			// aclChannel must be an ancestor (or self) of current, as in murmur.
			for c := ch; ; {
				if r.IntN(3) == 0 {
					acl = c
					break
				}
				p, ok := tr.Parent(c)
				if !ok {
					acl = c
					break
				}
				c = p
			}
			g := groupVocab[r.IntN(len(groupVocab))]
			if got, want := IsMember(tr, ch, acl, g, s), refAppliesToUser(ref[ch], ref[acl], g, ru); got != want {
				t.Fatalf("seed %d IsMember(%d, %d, %q, %+v) = %v, want %v", seed, ch, acl, g, s, got, want)
			}
		}
	}
}

func TestEngineMatchesReference(t *testing.T) {
	n := 5000
	if testing.Short() {
		n = 500
	}
	for seed := range uint64(n) {
		checkAgainstReference(t, seed)
	}
}

func FuzzEngineMatchesReference(f *testing.F) {
	for _, s := range []uint64{0, 1, 2, 42, 1 << 40} {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, seed uint64) { checkAgainstReference(t, seed) })
}

// TestCacheMatchesUncached drives a cache through random mutations (with the
// invalidations the actor is required to make) and checks every read against
// an uncached Evaluate.
func TestCacheMatchesUncached(t *testing.T) {
	for seed := range uint64(300) {
		r := rand.New(rand.NewPCG(seed, 7))
		tr := randTree(r)
		subjects := []subj{}
		for i := range 3 {
			subjects = append(subjects, randSubject(r, tr, model.SessionID(i+1)))
		}
		c := NewCache()
		for step := range 200 {
			switch op := r.IntN(10); {
			case op == 0: // ACL change
				id := model.ChannelID(r.IntN(len(tr.channels)))
				tr.entries(id, randEntry(r))
				c.Invalidate()
			case op == 1: // group change
				id := model.ChannelID(r.IntN(len(tr.channels)))
				tr.groups(id, randGroup(r))
				c.Invalidate()
			case op == 2: // inherit flag flip
				id := model.ChannelID(r.IntN(len(tr.channels)))
				ch := tr.channels[id]
				ch.InheritACL = !ch.InheritACL
				tr.channels[id] = ch
				c.Invalidate()
			case op == 3: // a user moves: only that session is invalidated
				i := r.IntN(len(subjects))
				subjects[i].channel = model.ChannelID(r.IntN(len(tr.channels)))
				c.InvalidateSession(subjects[i].session)
			case op == 4: // a user leaves and a new one takes the session id
				i := r.IntN(len(subjects))
				c.Forget(subjects[i].session)
				subjects[i] = randSubject(r, tr, subjects[i].session)
			default:
				s := subjects[r.IntN(len(subjects))]
				ch := model.ChannelID(r.IntN(len(tr.channels)))
				if got, want := c.Get(tr, s, ch), Evaluate(tr, s, ch); got != want {
					t.Fatalf("seed %d step %d: cached %v, uncached %v", seed, step, got, want)
				}
				perm := randPerm(r)
				if got, want := c.Has(tr, s, ch, perm), Has(tr, s, ch, perm); got != want {
					t.Fatalf("seed %d step %d: cached Has(%v) %v, uncached %v", seed, step, perm, got, want)
				}
			}
		}
	}
}
