package sqlite

// Parity fixtures for another store implementation (the Rust port): what the
// Go store does with Unicode names and with ban addresses, written down as
// data under testdata/storage so the other side can check itself against it.
//
//   - fold.tsv: every code point whose store.FoldName differs from itself,
//     as "<hex code point>\t<hex code points of the fold>". FoldName works per
//     rune, so this table is FoldName for any string.
//   - ban_addresses.tsv: inputs given to netip.ParsePrefix, and what the Go
//     store stores and returns for them: "<input>\t<canonical text>", or
//     "<input>\t!" when it is not a prefix (Bans() then fails on that row).
//   - unicode/neo.db: a schema 7 database made by this package, holding
//     registered users with names that fold in non-ASCII ways and bans with
//     addresses, as the Go store wrote them.
//
// Regenerate (only when one must change; the diff is then reviewed):
//
//	NEO_UPDATE_FIXTURES=1 go test ./internal/store/sqlite -run TestRegenerateParityFixtures

import (
	"bytes"
	"context"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/store"
)

// parityAddresses are the inputs of ban_addresses.tsv. No input has a tab or newline.
var parityAddresses = []string{
	"203.0.113.0/24", "10.0.0.1/8", "0.0.0.0/0", "255.255.255.255/32", "127.0.0.1/0",
	"1.2.3.4/33", "1.2.3.4/", "1.2.3.4", "/24", "1.2.3.4/024", "1.2.3.4/+8", "1.2.3.4/-1", "1.2.3.4/8 ",
	" 1.2.3.4/8", "01.2.3.4/8", "1.2.3/8", "1.2.3.4.5/8", "256.1.1.1/8", "1.2.3.4/8/8", "1.2.3.4/0x8",
	"２.2.3.4/8", "1.2.3.4/８",
	"2001:DB8::1/64", "2001:db8:0:0:0:0:0:1/128", "::/0", "::1/128", "::/129", "::ffff:1.2.3.4/128",
	"::ffff:102:304/104", "::FFFF:1.2.3.4/96", "::1.2.3.4/96", "1:0:0:2:0:0:0:3/64", "1:0:0:0:2:0:0:3/64",
	"1:0:2:0:3:0:4:5/16", "0:0:0:0:0:0:0:0/0", "1::/16", "fe80::1%eth0/64", "fe80::1%/64", "2001:db8::/129",
	"2001:db8::1/064", "12345::/16", "g::/8", "1:2:3:4:5:6:7:8:9/8", "1::2::3/8", "::ffff:1.2.3.4%z/8",
	"[::1]/128", "2001:0DB8:0000:0000:0000:0000:0000:0001/32",
}

func foldTable() []byte {
	var b bytes.Buffer
	for r := rune(0); r <= utf8.MaxRune; r++ {
		if !utf8.ValidRune(r) {
			continue
		}
		s := string(r)
		if f := store.FoldName(s); f != s {
			var parts []string
			for _, fr := range f {
				parts = append(parts, fmt.Sprintf("%X", fr))
			}
			fmt.Fprintf(&b, "%X\t%s\n", r, strings.Join(parts, " "))
		}
	}
	return b.Bytes()
}

func addressTable() []byte {
	var b bytes.Buffer
	for _, in := range parityAddresses {
		out := "!"
		if p, err := netip.ParsePrefix(in); err == nil {
			out = p.String()
		}
		fmt.Fprintf(&b, "%s\t%s\n", in, out)
	}
	return b.Bytes()
}

// parityUsers are registered, in this order, with ids 1, 2, ...
var parityUsers = []string{
	"Straße",      // ß has no simple upper case: stays
	"ΟΔΥΣΣΕΥΣ",    // final sigma folds to the plain one
	"İstanbul",    // dotted capital I folds to i
	"ǅemal",       // titlecase digraph
	"\u212Aelvin", // Kelvin sign
	"ᾈδης",        // Greek titlecase with ypogegrammeni
	"日本語",         // no case
	"Ünïcode",     // Latin-1 accents
	"ﬁsh",         // ligature: no simple upper case
	"ǰ",           // no simple upper case
	"ᲀ",           // Cyrillic small rounded ve
	"გამარჯობა",   // Georgian Mkhedruli: upper case is Mtavruli
	"Ꭰ",           // Cherokee
	"😀",           // outside the BMP
}

func parityBans() []model.Ban {
	t := time.Unix(0, fixtureT0)
	var bans []model.Ban
	for _, a := range []string{"2001:DB8::1/64", "::ffff:1.2.3.4/128", "10.0.0.1/8", "1:0:0:0:2:0:0:3/64"} {
		bans = append(bans, model.Ban{Address: netip.MustParsePrefix(a), Name: "Ünï", Reason: "ß", Start: t, BannedBy: "Ålice"})
	}
	return append(bans, model.Ban{Fingerprint: model.Fingerprint(fixtureFPBan), Start: t, Duration: time.Hour})
}

func buildParityDB(ctx context.Context, t *testing.T, path string) {
	t.Helper()
	s, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	for i, name := range parityUsers {
		fp := fmt.Sprintf("%064x", i+1)
		if _, err := s.CreateUser(ctx, model.RegisteredUser{Name: name, Created: time.Unix(0, fixtureT0)},
			model.UserKey{Fingerprint: model.Fingerprint(fp), Added: time.Unix(0, fixtureT0)}); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.SetBans(ctx, parityBans()); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	// One self-contained file, as the other fixtures.
	st, err := OpenStore(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	st.r.Close()
	if _, err := st.w.ExecContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`); err != nil {
		t.Fatal(err)
	}
	if _, err := st.w.ExecContext(ctx, `PRAGMA journal_mode=DELETE`); err != nil {
		t.Fatal(err)
	}
	st.w.Close()
}

func TestRegenerateParityFixtures(t *testing.T) {
	if os.Getenv("NEO_UPDATE_FIXTURES") != "1" {
		t.Skip("set NEO_UPDATE_FIXTURES=1 to rewrite testdata/storage")
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.WriteFile(filepath.Join(fixtureDir, "fold.tsv"), foldTable(), 0o644))
	must(os.WriteFile(filepath.Join(fixtureDir, "ban_addresses.tsv"), addressTable(), 0o644))
	dir := filepath.Join(fixtureDir, "unicode")
	must(os.MkdirAll(dir, 0o755))
	for _, f := range []string{FileName, FileName + "-wal", FileName + "-shm"} {
		if err := os.Remove(filepath.Join(dir, f)); err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
	}
	buildParityDB(context.Background(), t, filepath.Join(dir, FileName))
}

// The committed tables are still what this Go build computes (a Go release
// with newer Unicode tables changes fold.tsv: regenerate and review).
func TestParityTablesAreCurrent(t *testing.T) {
	for name, want := range map[string][]byte{"fold.tsv": foldTable(), "ban_addresses.tsv": addressTable()} {
		got, err := os.ReadFile(filepath.Join(fixtureDir, name))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, want) {
			t.Errorf("%s is stale: regenerate it (see parity_fixtures_test.go)", name)
		}
	}
}

// The committed unicode database reads back through the Go store as written.
func TestParityUnicodeFixture(t *testing.T) {
	ctx := context.Background()
	b, err := os.ReadFile(filepath.Join(fixtureDir, "unicode", FileName))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), FileName)
	if err := os.WriteFile(path, b, 0o644); err != nil {
		t.Fatal(err)
	}
	s, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	users, err := s.Users(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(users) != len(parityUsers) {
		t.Fatalf("%d users, want %d", len(users), len(parityUsers))
	}
	for i, u := range users {
		if u.Name != parityUsers[i] {
			t.Errorf("user %d = %q, want %q", u.ID, u.Name, parityUsers[i])
		}
		got, err := s.UserByName(ctx, strings.ToUpper(parityUsers[i]))
		if err != nil || got.ID != u.ID {
			t.Errorf("UserByName(upper %q) = %v, %v", parityUsers[i], got.ID, err)
		}
	}
	bans, err := s.Bans(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var addrs []string
	for _, bn := range bans {
		addrs = append(addrs, bn.Address.String())
	}
	want := "2001:db8::1/64 ::ffff:1.2.3.4/128 10.0.0.1/8 1:0:0:0:2:0:0:3/64 invalid Prefix"
	want = strings.Replace(want, "1:0:0:0:2:0:0:3/64", "1::2:0:0:3/64", 1)
	if got := strings.Join(addrs, " "); got != want {
		t.Errorf("ban addresses %q, want %q", got, want)
	}
}
