package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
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
