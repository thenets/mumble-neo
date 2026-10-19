// Package storetest is the behavioural contract suite every store.Store
// implementation must pass: call Run from each implementation's tests.
//
// Wave 1 (agent 2: store) owns this file and extends it to cover every
// method and rule in store.Store's documentation.
package storetest

import (
	"context"
	"errors"
	"testing"

	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/store"
)

// Run runs the suite. open must return a fresh, empty store each call.
func Run(t *testing.T, open func(t *testing.T) store.Store) {
	t.Run("RootExists", func(t *testing.T) {
		s := open(t)
		chs, err := s.Channels(context.Background())
		if err != nil || len(chs) != 1 || chs[0].ID != model.RootChannel {
			t.Fatalf("fresh store channels = %+v, %v; want only root", chs, err)
		}
		if err := s.DeleteChannels(context.Background(), []model.ChannelID{model.RootChannel}); !errors.Is(err, store.ErrConflict) {
			t.Fatalf("deleting root: %v, want ErrConflict", err)
		}
	})
	t.Run("Meta", func(t *testing.T) {
		s := open(t)
		ctx := context.Background()
		if _, err := s.GetMeta(ctx, "x"); !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("missing meta: %v", err)
		}
		if err := s.SetMeta(ctx, "x", "1"); err != nil {
			t.Fatal(err)
		}
		if v, err := s.GetMeta(ctx, "x"); err != nil || v != "1" {
			t.Fatalf("meta = %q, %v", v, err)
		}
	})
	t.Run("UsersAndKeys", func(t *testing.T) {
		s := open(t)
		ctx := context.Background()
		id, err := s.CreateUser(ctx, model.RegisteredUser{Name: "Alice"}, model.UserKey{Fingerprint: "fa"})
		if err != nil || id != 1 {
			t.Fatalf("CreateUser = %d, %v", id, err)
		}
		if _, err := s.CreateUser(ctx, model.RegisteredUser{Name: "alice"}, model.UserKey{Fingerprint: "fb"}); !errors.Is(err, store.ErrConflict) {
			t.Fatalf("duplicate name: %v", err)
		}
		if u, err := s.UserByName(ctx, "ALICE"); err != nil || u.ID != id {
			t.Fatalf("UserByName = %+v, %v", u, err)
		}
		if err := s.RemoveKey(ctx, "fa"); !errors.Is(err, store.ErrConflict) {
			t.Fatalf("removing last key: %v", err)
		}
		if err := s.AddKey(ctx, model.UserKey{Fingerprint: "fc", UserID: id}); err != nil {
			t.Fatal(err)
		}
		if k, err := s.KeyByFingerprint(ctx, "fc"); err != nil || k.UserID != id {
			t.Fatalf("KeyByFingerprint = %+v, %v", k, err)
		}
		if err := s.DeleteUser(ctx, id); err != nil {
			t.Fatal(err)
		}
		if _, err := s.KeyByFingerprint(ctx, "fa"); !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("key survived user deletion: %v", err)
		}
	})
	t.Run("ChannelsCascade", func(t *testing.T) {
		s := open(t)
		ctx := context.Background()
		for _, c := range []model.Channel{{ID: 1, Name: "a", InheritACL: true}, {ID: 2, Parent: 1, Name: "b", InheritACL: true}} {
			if err := s.PutChannel(ctx, c); err != nil {
				t.Fatal(err)
			}
		}
		if err := s.AddLink(ctx, model.ChannelLink{A: 2, B: 0}); err != nil {
			t.Fatal(err)
		}
		if err := s.SetACL(ctx, 2, model.ChannelACL{InheritACL: true, Entries: []model.ACLEntry{{ApplyHere: true, Group: "all", Deny: model.PermSpeak}}}); err != nil {
			t.Fatal(err)
		}
		if err := s.DeleteChannels(ctx, []model.ChannelID{1, 2}); err != nil {
			t.Fatal(err)
		}
		links, _ := s.Links(ctx)
		acls, _ := s.ACLs(ctx)
		if len(links) != 0 || len(acls[2].Entries) != 0 {
			t.Fatalf("cascade left links=%v acls=%v", links, acls)
		}
	})
	t.Run("Blobs", func(t *testing.T) {
		s := open(t)
		ctx := context.Background()
		h := model.Hash{1}
		if err := s.PutBlob(ctx, model.Blob{Hash: h, Mime: "text/plain", Data: []byte("hi")}); err != nil {
			t.Fatal(err)
		}
		if b, err := s.GetBlob(ctx, h); err != nil || string(b.Data) != "hi" {
			t.Fatalf("GetBlob = %+v, %v", b, err)
		}
		if _, err := s.GetBlob(ctx, model.Hash{2}); !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("missing blob: %v", err)
		}
	})
}
