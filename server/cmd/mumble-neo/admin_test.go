package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"slices"
	"strings"
	"testing"

	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/store"
	"github.com/mumble-neo/server/internal/store/sqlite"
)

func noEnv(string) (string, bool) { return "", false }

func TestAdminGrantOnSQLiteDir(t *testing.T) {
	dir := t.TempDir()
	sum := sha256.Sum256([]byte("ops key"))
	fp := hex.EncodeToString(sum[:])

	var out bytes.Buffer
	// Flags after the positional argument, upper-case fingerprint.
	if err := adminMain([]string{"grant", strings.ToUpper(fp), "-name", "ops", "-data-dir", dir}, &out, noEnv); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "is now an admin") {
		t.Fatalf("output %q", out.String())
	}
	// Idempotent; the data dir may come from the environment.
	env := func(k string) (string, bool) { return dir, k == "MUMBLE_NEO_DATA_DIR" }
	out.Reset()
	if err := adminMain([]string{"grant", fp}, &out, env); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "existing user 1") {
		t.Fatalf("second grant output %q", out.String())
	}

	ctx := context.Background()
	st, err := sqlite.OpenDir(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	key, err := st.KeyByFingerprint(ctx, model.Fingerprint(fp))
	if err != nil {
		t.Fatal(err)
	}
	acls, err := st.ACLs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	ok := slices.ContainsFunc(acls[model.RootChannel].Groups, func(g model.Group) bool {
		return g.Name == store.AdminGroup && slices.Contains(g.Add, key.UserID)
	})
	if !ok || len(acls[model.RootChannel].Entries) != len(store.DefaultRootACL().Entries) {
		t.Fatalf("root ACL after grant: %+v", acls[model.RootChannel])
	}
	st.Close()

	out.Reset()
	if err := adminMain([]string{"users", "-data-dir", dir}, &out, noEnv); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "ops") || !strings.Contains(out.String(), "yes") {
		t.Fatalf("users output:\n%s", out.String())
	}
}

// admin channel creates permanent channels offline, under root or a parent,
// and refuses a duplicate sibling and an unknown parent.
func TestAdminChannel(t *testing.T) {
	dir := t.TempDir()
	if err := adminMain([]string{"channel", "Early", "-data-dir", dir}, io.Discard, noEnv); err == nil {
		t.Fatal("channel created with no database")
	}
	st, err := sqlite.OpenDir(context.Background(), dir) // as the server's first start does
	if err != nil {
		t.Fatal(err)
	}
	st.Close()
	var out bytes.Buffer
	if err := adminMain([]string{"channel", "Jogos #1", "-data-dir", dir}, &out, noEnv); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), `channel 1 "Jogos #1"`) {
		t.Fatalf("output %q", out.String())
	}
	if err := adminMain([]string{"channel", "Sub", "-parent", "1", "-data-dir", dir}, io.Discard, noEnv); err != nil {
		t.Fatal(err)
	}
	if err := adminMain([]string{"channel", "jogos #1", "-data-dir", dir}, io.Discard, noEnv); err == nil {
		t.Fatal("duplicate sibling accepted")
	}
	if err := adminMain([]string{"channel", "X", "-parent", "9", "-data-dir", dir}, io.Discard, noEnv); err == nil {
		t.Fatal("unknown parent accepted")
	}
	st, err = sqlite.OpenDir(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	chans, err := st.Channels(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(chans) != 3 || chans[2].Name != "Sub" || chans[2].Parent != 1 {
		t.Fatalf("channels %+v", chans)
	}
}

func TestAdminErrors(t *testing.T) {
	dir := t.TempDir()
	for _, args := range [][]string{
		nil,
		{"bogus"},
		{"grant"},
		{"grant", "nothex", "-name", "x", "-data-dir", dir},
		{"grant", strings.Repeat("a", 64), "-data-dir", dir}, // new key without -name
		{"users", "-data-dir", dir + "/missing"},
	} {
		if err := adminMain(args, &bytes.Buffer{}, noEnv); err == nil {
			t.Errorf("admin %q: no error", args)
		}
	}
}
