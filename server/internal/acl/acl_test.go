package acl

import (
	"slices"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/model"
)

// Channel layout used by most tests:
//
//	Root(0)
//	├── A(1)
//	│   └── B(2)
//	│       └── C(3)
//	└── D(4)
const (
	root = model.RootChannel
	chA  = model.ChannelID(1)
	chB  = model.ChannelID(2)
	chC  = model.ChannelID(3)
	chD  = model.ChannelID(4)
)

func layout() *fakeTree {
	return newTree().add(chA, root).add(chB, chA).add(chC, chB).add(chD, root)
}

const (
	def      = model.PermDefault
	speak    = model.PermSpeak
	traverse = model.PermTraverse
	write    = model.PermWrite
)

var (
	anon  = subj{session: 1, channel: root}
	reg5  = subj{session: 2, user: 5, channel: root}
	reg7  = subj{session: 3, user: 7, channel: root}
	super = subj{session: 4, channel: root, super: true}
)

func TestEvaluate(t *testing.T) {
	writeAll := def | write | writeImplies

	type want map[model.ChannelID]model.Perm
	cases := []struct {
		name string
		tree *fakeTree
		who  subj
		want want
	}{
		{"defaults", layout(), anon, want{root: def, chA: def, chB: def, chC: def, chD: def}},
		{"deny here and subs", layout().entries(chA, both("all", 0, speak)), anon,
			want{root: def, chA: def &^ speak, chB: def &^ speak, chC: def &^ speak, chD: def}},
		{"deny here only", layout().entries(chA, here("all", 0, speak)), anon,
			want{chA: def &^ speak, chB: def, chC: def}},
		{"deny subs only", layout().entries(chA, subs("all", 0, speak)), anon,
			want{chA: def, chB: def &^ speak, chC: def &^ speak}},
		{"entry with neither here nor subs is inert", layout().entries(chA, model.ACLEntry{Group: "all", Deny: speak}), anon,
			want{chA: def, chB: def}},
		{"child grant overrides inherited deny", layout().entries(chA, subs("all", 0, speak)).entries(chB, here("all", speak, 0)), anon,
			want{chB: def, chC: def &^ speak}},
		{"inherit off resets granted", layout().entries(chA, both("all", 0, speak)).noInherit(chB), anon,
			want{chA: def &^ speak, chB: def, chC: def}},
		{"inherit off resets to default, dropping inherited grants", layout().entries(root, both("all", model.PermMove, 0)).noInherit(chA), anon,
			want{root: def | model.PermMove, chA: def, chB: def, chD: def | model.PermMove}},
		{"inherit off does not reset traverse", layout().entries(chA, here("all", 0, traverse)).noInherit(chB), anon,
			want{chA: model.PermNone, chB: model.PermNone, chC: model.PermNone, chD: def}},
		{"later entry wins: deny then grant", layout().entries(chA, here("all", 0, speak), here("auth", speak, 0)), reg5,
			want{chA: def}},
		{"later entry wins: deny then grant, not matching", layout().entries(chA, here("all", 0, speak), here("auth", speak, 0)), anon,
			want{chA: def &^ speak}},
		{"later entry wins: grant then deny", layout().entries(chA, here("auth", speak, 0), here("all", 0, speak)), reg5,
			want{chA: def &^ speak}},
		{"deny wins inside one entry", layout().entries(chA, here("all", model.PermMove|speak, speak)), anon,
			want{chA: def&^speak | model.PermMove}},
		{"parent order before child", layout().entries(chA, subs("all", model.PermMove, 0)).entries(chB, here("all", 0, model.PermMove)), anon,
			want{chB: def, chC: def | model.PermMove}},
		{"traverse denied here blocks the subtree", layout().entries(chA, here("all", 0, traverse)), anon,
			want{root: def, chA: model.PermNone, chB: model.PermNone, chC: model.PermNone, chD: def}},
		{"traverse denied subs only", layout().entries(chA, subs("all", 0, traverse)), anon,
			want{chA: def, chB: model.PermNone, chC: model.PermNone}},
		{"traverse regrant below a denial does not help", layout().entries(chA, here("all", 0, traverse)).entries(chB, here("all", traverse, 0)), anon,
			want{chB: model.PermNone}},
		{"traverse regrant in the same channel helps", layout().entries(chA, here("all", 0, traverse), here("all", traverse, 0)), anon,
			want{chA: def, chB: def}},
		{"traverse denied on target but Enter kept is still None", layout().entries(chB, here("all", 0, traverse)), anon,
			want{chA: def, chB: model.PermNone}},
		{"write survives traverse denial", layout().entries(chA, both("all", 0, traverse), forUser(5, write, 0)), reg5,
			want{chA: writeAll, chB: writeAll, chC: writeAll}},
		{"write survives traverse denial: others locked out", layout().entries(chA, both("all", 0, traverse), forUser(5, write, 0)), reg7,
			want{chA: model.PermNone, chB: model.PermNone}},
		{"write implies everything but speak/whisper", layout().entries(chA, both("all", write, speak|model.PermWhisper)), anon,
			want{chA: (def | write | writeImplies) &^ (speak | model.PermWhisper)}},
		{"write on root implies root-only bits there only", layout().entries(root, both("admin", write, 0)).groups(root, grp("admin", true, true, ids(5), nil)), reg5,
			want{root: writeAll | model.PermRootOnly, chA: writeAll, chD: writeAll}},
		{"write denied lower", layout().entries(root, both("all", write, 0)).entries(chA, subs("all", 0, write)), anon,
			want{chA: writeAll, chB: def}},
		{"root-only bits from root here", layout().entries(root, both("all", model.PermKick|model.PermBan|model.PermRegister, 0)), anon,
			want{root: def | model.PermKick | model.PermBan | model.PermRegister, chA: def, chD: def}},
		{"root-only bits from root subs only are ignored", layout().entries(root, subs("all", model.PermKick|model.PermSelfRegister|model.PermResetUserContent, 0)), anon,
			want{root: def, chA: def}},
		{"root-only bits from a sub channel are ignored", layout().entries(chA, both("all", model.PermKick|model.PermBan, 0)), anon,
			want{root: def, chA: def, chB: def}},
		{"root-only bit denied after grant", layout().entries(root, here("all", model.PermKick|model.PermBan, 0), here("all", 0, model.PermKick)), anon,
			want{root: def | model.PermBan}},
		{"cached bit never granted", layout().entries(chA, here("all", model.PermCached|model.PermMove, 0)), anon,
			want{chA: def | model.PermMove}},
		{"user entry matches", layout().entries(chA, forUser(7, model.PermMuteDeafen, 0)), reg7,
			want{chA: def | model.PermMuteDeafen, chB: def | model.PermMuteDeafen}},
		{"user entry other user", layout().entries(chA, forUser(7, model.PermMuteDeafen, 0)), reg5,
			want{chA: def}},
		{"user entry with id 0 never matches anonymous", layout().entries(chA, forUser(0, model.PermMuteDeafen, 0)), anon,
			want{chA: def}},
		{"user entry ignores its group field", layout().entries(chA, model.ACLEntry{ApplyHere: true, HasUser: true, UserID: 7, Group: "all", Grant: model.PermMove}), reg5,
			want{chA: def}},
		{"superuser has everything", layout().entries(chA, both("all", 0, model.PermAll)), super,
			want{root: model.PermAll, chA: model.PermAll, chB: model.PermAll}},
		{"unknown channel", layout(), anon, want{99: model.PermNone}},
		{"named group with inheritance chain",
			layout().groups(root, grp("mods", true, true, ids(5), nil)).
				groups(chA, grp("mods", true, true, ids(7), ids(5))).
				entries(root, both("mods", model.PermMove, 0)), reg7,
			want{root: def, chA: def | model.PermMove, chB: def | model.PermMove, chD: def}},
		{"named group: removed in a child",
			layout().groups(root, grp("mods", true, true, ids(5), nil)).
				groups(chA, grp("mods", true, true, ids(7), ids(5))).
				entries(root, both("mods", model.PermMove, 0)), reg5,
			want{root: def | model.PermMove, chA: def, chB: def, chD: def | model.PermMove}},
		{"~group evaluates in the ACL's channel",
			layout().groups(root, grp("mods", true, true, ids(5), nil)).
				groups(chA, grp("mods", true, true, nil, ids(5))).
				entries(root, both("~mods", model.PermMove, 0)), reg5,
			want{root: def | model.PermMove, chA: def | model.PermMove, chB: def | model.PermMove}},
		{"in: only users inside the target channel",
			layout().entries(root, both("in", model.PermMove, 0)), subj{session: 9, user: 5, channel: chA},
			want{root: def, chA: def | model.PermMove, chB: def}},
		{"~in: users inside the ACL's channel",
			layout().entries(chA, both("~in", model.PermMove, 0)), subj{session: 9, user: 5, channel: chA},
			want{chA: def | model.PermMove, chB: def | model.PermMove, chC: def | model.PermMove}},
		{"sub: users below the target",
			layout().entries(root, both("sub", model.PermMove, 0)), subj{session: 9, user: 5, channel: chB},
			want{root: def | model.PermMove, chA: def | model.PermMove, chB: def, chC: def, chD: def}},
		{"token password pattern",
			layout().entries(chA, here("all", 0, model.PermEnter|speak), here("#secret", model.PermEnter|speak, 0)),
			subj{session: 9, tokens: []string{"SeCrEt"}},
			want{chA: def, chB: def}},
		{"token password pattern without token",
			layout().entries(chA, here("all", 0, model.PermEnter|speak), here("#secret", model.PermEnter|speak, 0)),
			anon,
			want{chA: def &^ (model.PermEnter | speak)}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			for ch, w := range tc.want {
				if got := Evaluate(tc.tree, tc.who, ch); got != w {
					t.Errorf("channel %d: got %v, want %v", ch, got, w)
				}
			}
		})
	}
}

func TestHas(t *testing.T) {
	tr := layout().entries(root, here("all", model.PermKick, 0)).entries(chA, here("all", 0, speak))
	cases := []struct {
		ch   model.ChannelID
		perm model.Perm
		want bool
	}{
		{chA, model.PermKick, true}, // root-only: checked in root
		{chB, model.PermKick, true},
		{chA, model.PermBan, false},
		{chA, speak, false},
		{chB, speak, true},
		{chA, model.PermKick | model.PermEnter, true},
		{chA, model.PermKick | speak, false}, // every bit, not any bit
		{chA, model.PermNone, true},
		{chB, model.PermEnter | model.PermCached, true},
	}
	for _, tc := range cases {
		if got := Has(tr, anon, tc.ch, tc.perm); got != tc.want {
			t.Errorf("Has(%d, %v) = %v, want %v", tc.ch, tc.perm, got, tc.want)
		}
	}
	if !Has(tr, super, chA, model.PermAll) {
		t.Error("superuser lacks PermAll")
	}
}

func TestIsMember(t *testing.T) {
	tr := layout().
		groups(root, grp("admin", true, true, ids(1), nil), grp("rootonly", true, false, ids(1, 2), nil)).
		groups(chA, grp("admin", true, true, ids(2), nil), grp("solo", false, true, ids(3), nil), grp("hidden", true, false, ids(4), nil)).
		groups(chB, grp("solo", true, true, ids(4), ids(3)))

	inA := subj{user: 2, channel: chA, tokens: []string{"Alpha", "beta"}, fp: "abcdef0123"}
	inB := subj{user: 3, channel: chB}
	inC := subj{user: 4, channel: chC}
	inD := subj{user: 1, channel: chD}
	anonA := subj{channel: chA}
	atRoot := subj{user: 1, channel: root}

	cases := []struct {
		name          string
		current, aclC model.ChannelID
		group         string
		who           subj
		want          bool
	}{
		{"empty", chA, chA, "", inA, false},
		{"bare !", chA, chA, "!", inA, false},
		{"bare !~#$", chA, chA, "!~#$", inA, false},
		{"all", chA, chA, "all", anonA, true},
		{"!all", chA, chA, "!all", anonA, false},
		{"none", chA, chA, "none", inA, false},
		{"!none", chA, chA, "!none", inA, true},
		{"auth registered", chA, chA, "auth", inA, true},
		{"auth anonymous", chA, chA, "auth", anonA, false},
		{"!auth anonymous", chA, chA, "!auth", anonA, true},
		{"strong is everyone", chA, chA, "strong", anonA, true},
		{"in", chA, chA, "in", inA, true},
		{"in elsewhere", chB, chA, "in", inA, false},
		{"~in", chB, chA, "~in", inA, true},
		{"out", chB, chA, "out", inA, true},
		{"~out", chB, chA, "~out", inA, false},
		{"!in", chA, chA, "!in", inA, false},
		{"~!in prefixes in any order", chB, chA, "~!in", inA, false},
		{"token", chA, chA, "#alpha", inA, true},
		{"token case-insensitive", chA, chA, "#BETA", inA, true},
		{"token missing", chA, chA, "#gamma", inA, false},
		{"!token", chA, chA, "!#gamma", inA, true},
		{"token prefix after !", chA, chA, "#!alpha", inA, false},
		{"fingerprint", chA, chA, "$abcdef0123", inA, true},
		{"fingerprint uppercase", chA, chA, "$ABCDEF0123", inA, true},
		{"fingerprint other", chA, chA, "$abcdef0124", inA, false},
		{"!fingerprint", chA, chA, "!$abcdef0124", inA, true},
		{"token named like a special", chA, chA, "#all", inA, false},

		// sub,offset,mindesc,maxdesc
		{"sub below", chA, chA, "sub", inB, true},
		{"sub deeper", chA, chA, "sub", inC, true},
		{"sub self", chA, chA, "sub", inA, false},
		{"sub other branch", chA, chA, "sub", inD, false},
		{"sub,0,0 includes self", chA, chA, "sub,0,0", inA, true},
		{"sub,0,1,1 children only", chA, chA, "sub,0,1,1", inB, true},
		{"sub,0,1,1 not grandchildren", chA, chA, "sub,0,1,1", inC, false},
		{"sub,0,2 grandchildren", chA, chA, "sub,0,2", inC, true},
		{"sub,0,2 not children", chA, chA, "sub,0,2", inB, false},
		{"sub,-1 from parent", chB, chB, "sub,-1", inB, true},
		{"sub,-1 deeper below parent", chB, chB, "sub,-1", inC, true},
		{"sub,-1 parent itself excluded", chB, chB, "sub,-1", inA, false},
		{"sub,-1,0 parent itself", chB, chB, "sub,-1,0", inA, true},
		{"sub,-9 clamps to root", chB, chB, "sub,-9", inD, true},
		{"sub,-9 root itself", chB, chB, "sub,-9", atRoot, false},
		{"sub,1 past current", chA, chA, "sub,1", inB, false},
		{"!sub,1 past current is true", chA, chA, "!sub,1", inB, true},
		{"sub,1 toward current", chB, root, "~sub,1", inB, true},
		{"~sub ACL channel", chC, chA, "~sub", inB, true},
		{"~sub ACL channel self", chC, chA, "~sub", inA, false},
		{"!sub not in subtree is true", chA, chA, "!sub", inD, true},
		{"sub,x bad offset is 0", chA, chA, "sub,x", inB, true},
		{"sub,,2 empty arg default", chA, chA, "sub,,2", inC, true},
		{"sub, trailing comma", chA, chA, "sub,", inB, true},
		{"subx is a named group", chA, chA, "subx", inB, false},

		// named groups
		{"admin root member", root, root, "admin", atRoot, true},
		{"admin inherited into A", chA, chA, "admin", atRoot, true},
		{"admin added at A", chA, chA, "admin", inA, true},
		{"admin A member not at root", root, root, "admin", inA, false},
		{"admin inherited down to C", chC, chC, "admin", inA, true},
		{"~admin at root context", chC, root, "~admin", inA, false},
		{"!admin", chA, chA, "!admin", inB, true},
		{"anonymous never a group member", chA, chA, "admin", anonA, false},
		{"non-inheritable root group at root", root, root, "rootonly", subj{user: 2}, true},
		{"non-inheritable root group below", chA, chA, "rootonly", subj{user: 2}, false},
		{"inherit off stops chain", chA, chA, "solo", subj{user: 3}, true},
		{"inherit off then removed", chB, chB, "solo", subj{user: 3}, false},
		{"inherit off chain add", chB, chB, "solo", subj{user: 4}, true},
		{"non-inheritable at A blocks B", chB, chB, "hidden", subj{user: 4}, false},
		{"non-inheritable at A applies at A", chA, chA, "hidden", subj{user: 4}, true},
		{"unknown group", chA, chA, "nosuch", inA, false},
		{"group names are case-sensitive", chA, chA, "Admin", atRoot, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := IsMember(tr, tc.current, tc.aclC, tc.group, tc.who); got != tc.want {
				t.Errorf("IsMember(%d, %d, %q) = %v, want %v", tc.current, tc.aclC, tc.group, got, tc.want)
			}
		})
	}
}

func TestGroupMembers(t *testing.T) {
	tr := layout().
		groups(root, grp("g", true, true, ids(1, 2), nil), grp("n", true, false, ids(9), nil)).
		groups(chA, grp("g", true, true, ids(3), ids(1)), grp("n", true, true, ids(8), nil)).
		groups(chB, grp("g", true, true, ids(1), nil)).
		groups(chC, grp("g", false, true, ids(4), ids(4)))
	cases := []struct {
		ch   model.ChannelID
		name string
		want []model.UserID
	}{
		{root, "g", ids(1, 2)},
		{chA, "g", ids(2, 3)},
		{chB, "g", ids(1, 2, 3)},
		{chC, "g", ids()}, // inherit off, add then remove the same id
		{chD, "g", ids(1, 2)},
		{root, "n", ids(9)},
		{chA, "n", ids(8)}, // root's n is not inheritable
		{chB, "n", ids(8)},
		{chD, "n", ids()},
		{chA, "missing", ids()},
	}
	for _, tc := range cases {
		if got := GroupMembers(tr, tc.ch, tc.name); !slices.Equal(got, tc.want) {
			t.Errorf("GroupMembers(%d, %q) = %v, want %v", tc.ch, tc.name, got, tc.want)
		}
	}
}

func TestEffective(t *testing.T) {
	rootSubs := subs("all", model.PermMove, 0)
	rootHere := here("all", model.PermKick, 0)
	aSubs := both("auth", 0, speak)
	aHere := here("in", model.PermMuteDeafen, 0)
	bOwn := here("all", 0, model.PermEnter)
	tr := layout().
		entries(root, rootHere, rootSubs).entries(chA, aHere, aSubs).entries(chB, bOwn).
		groups(root, grp("admin", true, true, ids(1), nil), grp("private", true, false, ids(2), nil)).
		groups(chA, grp("admin", false, true, ids(3), nil)).
		groups(chB, grp("local", true, false, ids(4), ids(5)))

	t.Run("entries inherited", func(t *testing.T) {
		e := Effective(tr, chB)
		want := []EffectiveEntry{{rootSubs, true, root}, {aSubs, true, chA}, {bOwn, false, chB}}
		if !e.InheritACL || !slices.Equal(e.Entries, want) {
			t.Fatalf("got %+v", e)
		}
	})
	t.Run("own entries include here-only", func(t *testing.T) {
		e := Effective(tr, chA)
		want := []EffectiveEntry{{rootSubs, true, root}, {aHere, false, chA}, {aSubs, false, chA}}
		if !slices.Equal(e.Entries, want) {
			t.Fatalf("got %+v", e.Entries)
		}
	})
	t.Run("root", func(t *testing.T) {
		e := Effective(tr, root)
		want := []EffectiveEntry{{rootHere, false, root}, {rootSubs, false, root}}
		if !slices.Equal(e.Entries, want) {
			t.Fatalf("got %+v", e.Entries)
		}
	})
	t.Run("non-inheriting ancestor is the last one shown", func(t *testing.T) {
		tr2 := layout().entries(root, rootSubs).entries(chA, aSubs).entries(chB, bOwn).noInherit(chA)
		e := Effective(tr2, chB)
		want := []EffectiveEntry{{aSubs, true, chA}, {bOwn, false, chB}}
		if !slices.Equal(e.Entries, want) {
			t.Fatalf("got %+v", e.Entries)
		}
		// murmur lists the parent's entries even for a channel that does not
		// inherit (the client greys them out).
		e = Effective(tr2, chA)
		want = []EffectiveEntry{{rootSubs, true, root}, {aSubs, false, chA}}
		if e.InheritACL || !slices.Equal(e.Entries, want) {
			t.Fatalf("got %+v", e)
		}
	})
	t.Run("groups", func(t *testing.T) {
		e := Effective(tr, chB)
		var names []string
		for _, g := range e.Groups {
			names = append(names, g.Name)
		}
		if !slices.Equal(names, []string{"admin", "local"}) {
			t.Fatalf("names %v", names)
		}
		admin, local := e.Groups[0], e.Groups[1]
		if !admin.Inherited || !admin.Inherit || !admin.Inheritable || admin.Add != nil || !slices.Equal(admin.InheritedMembers, ids(3)) {
			t.Errorf("admin %+v", admin)
		}
		if local.Inherited || !local.Inherit || local.Inheritable || !slices.Equal(local.Add, ids(4)) || !slices.Equal(local.Remove, ids(5)) || len(local.InheritedMembers) != 0 {
			t.Errorf("local %+v", local)
		}

		e = Effective(tr, chA)
		if len(e.Groups) != 1 {
			t.Fatalf("A groups %+v", e.Groups)
		}
		if g := e.Groups[0]; g.Name != "admin" || !g.Inherited || g.Inherit || !slices.Equal(g.Add, ids(3)) || !slices.Equal(g.InheritedMembers, ids(1)) {
			t.Errorf("A admin %+v", g)
		}

		e = Effective(tr, root)
		if len(e.Groups) != 2 || e.Groups[0].Inherited || e.Groups[1].Name != "private" || !slices.Equal(e.Groups[1].Add, ids(2)) {
			t.Errorf("root groups %+v", e.Groups)
		}
	})
}

func TestMalformedTreeDoesNotHang(t *testing.T) {
	tr := layout()
	tr.channels[chA] = model.Channel{ID: chA, Parent: chB, InheritACL: true} // A <-> B cycle
	_ = Evaluate(tr, anon, chC)
	_ = IsMember(tr, chC, chC, "sub", subj{channel: chB})
	_ = GroupMembers(tr, chC, "x")
	_ = Effective(tr, chC)
}
