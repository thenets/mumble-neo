package acl

import "testing"

// Access tokens match a #group by Unicode simple folding (strings.EqualFold),
// character for character. The same table is in the Rust port
// (core/neo-server/src/acl.rs, unicode_tokens_fold_like_go): both must give
// a user the same effective permissions for an equivalent token.
//
// Equivalent: long s and s, final sigma and Σ and σ, the Kelvin sign and k,
// curly beta and Β, capital sharp s and ß, é and É. Not equivalent: the
// dotted capital I (folds with nothing), its decomposed form, ß and SS (no
// full case folding), e and é.
var unicodeTokenCases = []struct {
	token, group string
	want         bool
}{
	{"ſecret", "#SECRET", true},
	{"ΣΟΦΟΣ", "#σοφος", true},
	{"ΣΟΦΟΣ", "#σοφοσ", true},
	{"\u212Apass", "#kpass", true},
	{"ϐeta", "#Βeta", true},
	{"ẞ", "#ß", true},
	{"tokén", "#TOKÉN", true},
	{"İstanbul", "#istanbul", false},
	{"i\u0307stanbul", "#İstanbul", false},
	{"straße", "#STRASSE", false},
	{"token", "#tokén", false},
}

func TestIsMemberUnicodeTokens(t *testing.T) {
	tr := layout()
	for _, c := range unicodeTokenCases {
		s := subj{user: 2, channel: chA, tokens: []string{c.token}}
		if got := IsMember(tr, chA, chA, c.group, s); got != c.want {
			t.Errorf("token %q, group %q: %v, want %v", c.token, c.group, got, c.want)
		}
	}
}
