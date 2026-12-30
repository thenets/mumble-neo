package state

// Parity fixtures for another implementation of the server (the Rust port):
// what the Go state package does with names and link codes, written down as
// data under testdata/names so the other side can check itself against it.
// All text is hex of its UTF-8 bytes, one row per line, tab separated.
//
//   - sanitise.tsv: "<input>\t<SanitiseName(input)>".
//   - username_regex.tsv: per pattern, "P\t<pattern>\tok|err" (whether
//     config.CompileFull accepts it) and, when ok, one "M\t<pattern>\t<name>\t0|1"
//     per corpus name (whether the username regex matches the whole name).
//   - same_name.tsv: "<a>\t<b>\t0|1" for every pair of the corpus (sameName).
//   - simple_fold.tsv: "<hex code point>\t<hex code points of its unicode.SimpleFold
//     orbit>", for every code point in an orbit of more than one (what EqualFold folds).
//   - link_code.tsv: "<input>\t<normLinkCode(input)>".
//
// Regenerate (only when one must change; the diff is then reviewed):
//
//	NEO_UPDATE_FIXTURES=1 go test ./internal/state -run TestRegenerateNameFixtures

import (
	"bytes"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode"
	"unicode/utf8"

	"github.com/thenets/mumble-neo/server/internal/config"
)

// nameCorpus: names and display names that stress trimming, control and
// separator characters, normalisation, case folding and length.
var nameCorpus = []string{
	"", " ", "alice", "Alice", " alice ", "ALICE", "a b", "a\tb", "a\nb", "a\x00b", "a\x7fb", "a\u0080b", "a\u009fb",
	"a\u00a0b", "\u00a0alice\u00a0", "a\u0085b", "\u0085alice", "a\u2028b", "a\u2029b", "\u2028", "a\u200bb", "a\u200eb",
	"a\ufeffb", "a\u3000b", "\u3000alice\u3000", "\u1680x", "x\u2003y", "\u2009x\u2009",
	"café", "cafe\u0301", "Café", "CAFÉ", "naïve", "日本語", "山田 太郎", "한국어", "Привет", "ПРИВЕТ", "привет",
	"مرحبا", "שלום", "🙂", "a🙂b", "👨‍👩‍👧", "ÀÉÎÕÜ", "àéîõü", "Ǆ", "ǅ", "ǆ", "ß", "SS", "ss", "ẞ", "İ", "i̇", "I", "ı", "i",
	"K", "\u212a", "k", "ſ", "s", "S", "Σ", "σ", "ς", "ΣΑΣ", "σας", "ǰ", "Ω", "\u2126", "ω", "Å", "\u212b", "å",
	"ａｌｉｃｅ", "Ａ", "ａ", "ⅷ", "Ⅷ", "ⓐ", "Ⓐ", "Ꭰ", "ꭰ", "ა", "Ა", "Ꙁ", "ꙁ",
	"semi;colon", "a/b", "a-b", "a=b", "a_b", "a.b", "a@b", "a|b", "a[b]", "a{b}", "a(b)", "a#b", "a<b>", "a'b", "a\"b", "a\\b",
	"_", "-", "...", "123", "0", "a1", "名前_1",
	strings.Repeat("n", 63), strings.Repeat("n", 64), strings.Repeat("n", 65), strings.Repeat("n", 80),
	strings.Repeat("é", 63), strings.Repeat("é", 64), strings.Repeat("é", 65), strings.Repeat("é", 100),
	strings.Repeat("日", 64), strings.Repeat("日", 65), strings.Repeat("🙂", 64), strings.Repeat("🙂", 70),
	strings.Repeat("a", 63) + " b", strings.Repeat("a", 62) + "  b", strings.Repeat("a", 64) + " ",
	strings.Repeat("a", 63) + "\u00a0b", "  " + strings.Repeat("é", 64) + "  ",
	"a\u0300\u0301\u0302", "\u0301", "\u200d", "\u202eabc", "abc\u202e", "\ufdd0", "\U0010ffff", "\ue000",
}

// usernamePatterns: the default pattern, and the shapes an operator may give
// -username-regex, including the ones that depend on RE2's rune semantics.
var usernamePatterns = []string{
	`[ \-=\w\[\]\{\}\(\)\@\|\.]+`,
	`.+`, `.{1,3}`, `.*`, `...`, `.`, `[^;]+`, `[^a-z]+`, `[^\s]+`, `[^\w]+`, `[^\W]+`, `[^\W\d]+`,
	`\w+`, `\W+`, `\d+`, `\D+`, `\s+`, `\S+`, `[\w ]+`, `[\W]+`, `[\w\W]+`, `[\s\S]+`, `[\d\w]+`, `[a-zA-Z0-9_ ]+`,
	`\pL+`, `\p{L}+`, `[\pL ]+`, `\PL+`, `\p{Lu}\p{Ll}*`, `[\p{L}\p{N} _.\-]+`, `\pN+`, `\p{Han}+`, `\p{Greek}+`, `\p{Cyrillic}+`,
	`[\p{Latin}\p{Common}]+`, `\p{Zs}+`, `[^\p{Cc}\p{Cf}]+`, `\p{^L}+`, `\P{^L}+`,
	`[[:alpha:]]+`, `[[:^alpha:]]+`, `[[:alnum:] ]+`, `[[:word:]]+`, `[[:upper:]][[:lower:]]*`, `[[:space:]]+`, `[[:punct:]]+`,
	`(?i)alice`, `(?i)[a-z]+`, `(?i)caf\x{e9}`, `(?i)k`, `(?i)s+`, `(?i)ß`, `(?i)σ+`, `(?i)ǆ`, `(?i)i+`, `(?s).+`, `(?m)a.b`, `(?U)a+`,
	`(?i:A)lice`, `(?-i)alice`, `a|b`, `a|`, `|a`, `(a|b)+`, `(?:ab)+`, `(?P<n>a)+`, `a*`, `a+?`, `a??`, `a{2}`, `a{2,}`, `a{0,3}`, `a{1000}`, `a{1001}`,
	`\x{e9}+`, `\x{1F642}`, `\x41lice`, `[\x{4e00}-\x{9fff}]+`, `[\x{1F300}-\x{1FAFF}]+`, `\u00e9`, `\é`, `é+`, `[é]+`, `[à-ü]+`, `[^é]+`,
	`\Qa.b\E`, `\Qalice`, `\Q\E`, `\Q.\E+`, `a\Q|\Eb`, `\.`, `\-`, `\_`, `\ `, `\#`, `\@`, `\/`, `\"`, `\'`,
	`\bAlice\b`, `\Balice`, `\Aalice\z`, `alice\z`, `\A.+`, `^alice$`, `^`, `$`, `\b`, `\B`, `\b\w+\b`, `\C`, `\C+`,
	`alice\n`, `a\tb`, `a\fb`, `a\vb`, `a\x00b`, `a\cb`, `\a`, `\e`, `\0`, `\1`, `(a)\1`, `[\b]`, `[\d-z]`, `[a-\d]`, `[z-a]`, `[a-a]`, `[]a]`, `[^]a]`, `[a-]`, `[-a]`,
	`(`, `)`, `(?`, `(?P<n>`, `(?P<n>a)(?P<n>b)`, `[`, `]`, `*`, `+`, `?`, `a**`, `a++`, `{`, `a{`, `a{,3}`, `a{3,2}`, `\`, `\p`, `\pZ`, `\p{Foo}`, `\8`, `(?z)`, `(?i`, `(?<n>a)`, `(?=a)`, `(?!a)`, `(?<=a)`, `(?>a)`,
	`)(`, `a)|(b`, `a)|(?:b`,
}

func hx(s string) string { return hex.EncodeToString([]byte(s)) }

var nameFixtureDir = filepath.Join("testdata", "names")

func TestRegenerateNameFixtures(t *testing.T) {
	if os.Getenv("NEO_UPDATE_FIXTURES") == "" {
		t.Skip("set NEO_UPDATE_FIXTURES=1 to regenerate testdata/names")
	}
	if err := os.MkdirAll(nameFixtureDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, b := range nameFixtures() {
		if err := os.WriteFile(filepath.Join(nameFixtureDir, name), b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// The committed fixtures are what this Go reference produces now: a Go
// upgrade that changes unicode.SimpleFold, or a change to SanitiseName,
// sameName, the username regex or normLinkCode, fails here until the
// fixtures (and with them the Rust tests that read them) follow.
func TestNameFixturesAreCurrent(t *testing.T) {
	for name, want := range nameFixtures() {
		got, err := os.ReadFile(filepath.Join(nameFixtureDir, name))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, want) {
			t.Errorf("testdata/names/%s is stale: regenerate it (see the top of parity_fixtures_test.go)", name)
		}
	}
}

// nameFixtures: every file of testdata/names, by name.
func nameFixtures() map[string][]byte {
	out := map[string][]byte{}
	write := func(name string, b *bytes.Buffer) { out[name] = b.Bytes() }

	var san bytes.Buffer
	for _, n := range nameCorpus {
		fmt.Fprintf(&san, "%s\t%s\n", hx(n), hx(SanitiseName(n)))
	}
	write("sanitise.tsv", &san)

	var re bytes.Buffer
	for _, p := range usernamePatterns {
		r, err := config.CompileFull(p)
		if err != nil {
			fmt.Fprintf(&re, "P\t%s\terr\n", hx(p))
			continue
		}
		fmt.Fprintf(&re, "P\t%s\tok\n", hx(p))
		for _, n := range nameCorpus {
			v := 0
			if r.MatchString(n) {
				v = 1
			}
			fmt.Fprintf(&re, "M\t%s\t%s\t%d\n", hx(p), hx(n), v)
		}
	}
	write("username_regex.tsv", &re)

	var same bytes.Buffer
	for _, a := range nameCorpus {
		for _, b := range nameCorpus {
			v := 0
			if sameName(a, b) {
				v = 1
			}
			fmt.Fprintf(&same, "%s\t%s\t%d\n", hx(a), hx(b), v)
		}
	}
	write("same_name.tsv", &same)

	// The orbit of every code point strings.EqualFold folds with others.
	var fold bytes.Buffer
	for r := rune(0); r <= unicode.MaxRune; r++ {
		if !utf8.ValidRune(r) || unicode.SimpleFold(r) == r {
			continue
		}
		var parts []string
		for f := unicode.SimpleFold(r); ; f = unicode.SimpleFold(f) {
			parts = append(parts, fmt.Sprintf("%X", f))
			if f == r {
				break
			}
		}
		fmt.Fprintf(&fold, "%X\t%s\n", r, strings.Join(parts, ","))
	}
	write("simple_fold.tsv", &fold)

	var lc bytes.Buffer
	for _, c := range []string{
		"", "ABCDE-FGHJK", "abcde-fghjk", "abcdefghjk", " abcde fghjk ", "a-b-c d\te", "ABCDE\u00a0FGHJK", "ａｂｃ", "éÉ", "ǆ", "ſ", "K", "\u212a",
		"ABC\nDE", "AB--CD", "-", "  ", "\tx\t", "ß", "ÿ", "z-Z",
	} {
		fmt.Fprintf(&lc, "%s\t%s\n", hx(c), hx(normLinkCode(c)))
	}
	write("link_code.tsv", &lc)
	return out
}
