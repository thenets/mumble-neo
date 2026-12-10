// Offline admin subcommands that work straight on <data-dir>/neo.db.
//
//	mumble-neo admin grant <fingerprint> [-name NAME] [-data-dir DIR]
//	mumble-neo admin users [-data-dir DIR]
//	mumble-neo admin channel <name> [-parent ID] [-data-dir DIR]
//	mumble-neo admin settings [-reset NAME,...|all] [-data-dir DIR]
//
// They change the database only; a running server keeps its in-memory ACLs,
// so run them while it is stopped (or restart it afterwards).

package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/state"
	"github.com/thenets/mumble-neo/server/internal/store"
	"github.com/thenets/mumble-neo/server/internal/store/sqlite"
)

const adminUsage = `usage:
  mumble-neo admin grant <fingerprint> [-name NAME] [-data-dir DIR]
      register the identity (as NAME, when it is not registered yet) and add
      it to the root channel's admin group
  mumble-neo admin users [-data-dir DIR]
      list registered users
  mumble-neo admin channel <name> [-parent ID] [-data-dir DIR]
      create a permanent channel (under root unless -parent), e.g. to carry
      over a murmur's channels; prints its id. Stop the server first.
  mumble-neo admin settings [-reset NAME,...|all] [-data-dir DIR]
      list the server settings an admin changed at runtime (they win over
      the flags); -reset forgets the named ones (flag or field names, e.g.
      max-users or max_users), or all, so they follow their flags again.
      Restart a running server to apply a reset.`

// runAdmin implements offline admin subcommands against -data-dir.
func runAdmin(args []string) error { return adminMain(args, os.Stdout, os.LookupEnv) }

func adminMain(args []string, out io.Writer, lookup func(string) (string, bool)) error {
	if len(args) == 0 {
		return errors.New(adminUsage)
	}
	dataDir := config.Default().DataDir
	if v, ok := lookup(envName("data-dir")); ok && v != "" {
		dataDir = v
	}
	fs := flag.NewFlagSet("admin "+args[0], flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.StringVar(&dataDir, "data-dir", dataDir, "directory holding neo.db")
	name := fs.String("name", "", "name for a new account (grant)")
	parent := fs.Uint("parent", uint(model.RootChannel), "parent channel id (channel)")
	reset := fs.String("reset", "", "stored settings to forget, comma separated, or all (settings)")
	pos, err := parseInterspersed(fs, args[1:])
	if err != nil {
		return fmt.Errorf("%v\n%s", err, adminUsage)
	}

	switch args[0] {
	case "grant":
		if len(pos) != 1 {
			return errors.New(adminUsage)
		}
		fp := model.Fingerprint(strings.ToLower(strings.ReplaceAll(strings.TrimSpace(pos[0]), ":", "")))
		if err := os.MkdirAll(dataDir, 0o700); err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		st, err := sqlite.OpenDir(ctx, dataDir)
		if err != nil {
			return err
		}
		defer st.Close()
		uid, created, err := state.GrantAdmin(ctx, st, fp, *name, time.Now())
		if err != nil {
			return err
		}
		u, err := st.User(ctx, uid)
		if err != nil {
			return err
		}
		verb := "existing"
		if created {
			verb = "new"
		}
		fmt.Fprintf(out, "%s is now an admin (%s user %d %q); restart a running server to apply it\n", fp, verb, uid, u.Name)
		return nil

	case "channel":
		if len(pos) != 1 || strings.TrimSpace(pos[0]) == "" {
			return errors.New(adminUsage)
		}
		if _, err := os.Stat(filepath.Join(dataDir, sqlite.FileName)); err != nil {
			return fmt.Errorf("no database in %s (start the server once first): %w", dataDir, err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		st, err := sqlite.OpenDir(ctx, dataDir)
		if err != nil {
			return err
		}
		defer st.Close()
		id, err := addChannel(ctx, st, strings.TrimSpace(pos[0]), model.ChannelID(*parent))
		if err != nil {
			return err
		}
		fmt.Fprintf(out, "channel %d %q created\n", id, strings.TrimSpace(pos[0]))
		return nil

	case "users":
		if len(pos) != 0 {
			return errors.New(adminUsage)
		}
		if _, err := os.Stat(filepath.Join(dataDir, sqlite.FileName)); err != nil {
			return fmt.Errorf("no database in %s: %w", dataDir, err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		st, err := sqlite.OpenDir(ctx, dataDir)
		if err != nil {
			return err
		}
		defer st.Close()
		return listUsers(ctx, st, out)

	case "settings":
		if len(pos) != 0 {
			return errors.New(adminUsage)
		}
		if _, err := os.Stat(filepath.Join(dataDir, sqlite.FileName)); err != nil {
			return fmt.Errorf("no database in %s: %w", dataDir, err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		st, err := sqlite.OpenDir(ctx, dataDir)
		if err != nil {
			return err
		}
		defer st.Close()
		if *reset != "" {
			return resetSettings(ctx, st, *reset, out)
		}
		return listSettings(ctx, st, out)
	}
	return fmt.Errorf("unknown admin subcommand %q\n%s", args[0], adminUsage)
}

// addChannel stores a permanent channel under parent with the next free id.
// A sibling of the same name is refused, as the server would.
func addChannel(ctx context.Context, st store.Store, name string, parent model.ChannelID) (model.ChannelID, error) {
	chans, err := st.Channels(ctx)
	if err != nil {
		return 0, err
	}
	var next model.ChannelID
	found := false
	for _, c := range chans {
		next = max(next, c.ID+1)
		if c.ID == parent {
			found = true
		}
		if c.ID != model.RootChannel && c.Parent == parent && strings.EqualFold(c.Name, name) {
			return 0, fmt.Errorf("channel %d already has a channel named %q", parent, name)
		}
	}
	if !found {
		return 0, fmt.Errorf("no channel %d", parent)
	}
	return next, st.PutChannel(ctx, model.Channel{ID: next, Parent: parent, Name: name, InheritACL: true})
}

// listUsers prints every registered user with key count, last seen and
// whether they are in root's admin group.
func listUsers(ctx context.Context, st store.Store, out io.Writer) error {
	users, err := st.Users(ctx)
	if err != nil {
		return err
	}
	acls, err := st.ACLs(ctx)
	if err != nil {
		return err
	}
	var admins []model.UserID
	for _, g := range acls[model.RootChannel].Groups {
		if g.Name == store.AdminGroup {
			admins = g.Add
		}
	}
	slices.SortFunc(users, func(a, b model.RegisteredUser) int { return int(a.ID) - int(b.ID) })
	tw := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "ID\tNAME\tKEYS\tADMIN\tLAST SEEN")
	for _, u := range users {
		keys, err := st.UserKeys(ctx, u.ID)
		if err != nil {
			return err
		}
		seen := "never"
		if !u.LastSeen.IsZero() {
			seen = u.LastSeen.UTC().Format(time.RFC3339)
		}
		admin := ""
		if slices.Contains(admins, u.ID) {
			admin = "yes"
		}
		fmt.Fprintf(tw, "%d\t%s\t%d\t%s\t%s\n", u.ID, u.Name, len(keys), admin, seen)
	}
	return tw.Flush()
}

// listSettings prints the runtime settings stored by ServerConfigSet, in
// config.Settings order (anything else in the table last).
func listSettings(ctx context.Context, st store.Store, out io.Writer) error {
	stored, err := st.ConfigValues(ctx)
	if err != nil {
		return err
	}
	if len(stored) == 0 {
		fmt.Fprintln(out, "no stored settings: every setting follows its flag")
		return nil
	}
	tw := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "FLAG\tFIELD\tVALUE")
	for _, s := range config.Settings {
		if v, ok := stored[s.Flag]; ok {
			fmt.Fprintf(tw, "-%s\t%s\t%q\n", s.Flag, s.Field, v)
			delete(stored, s.Flag)
		}
	}
	for _, k := range slices.Sorted(maps.Keys(stored)) {
		fmt.Fprintf(tw, "-%s\t(not a runtime setting: ignored)\t%q\n", k, stored[k])
	}
	return tw.Flush()
}

// resetSettings forgets stored settings by flag or field name, or all.
func resetSettings(ctx context.Context, st store.Store, names string, out io.Writer) error {
	stored, err := st.ConfigValues(ctx)
	if err != nil {
		return err
	}
	var keys []string
	for _, n := range strings.Split(names, ",") {
		n = strings.TrimPrefix(strings.TrimSpace(n), "-")
		switch {
		case n == "":
		case n == "all":
			keys = append(keys, slices.Collect(maps.Keys(stored))...)
		default:
			s, ok := config.SettingByFlag(n)
			if !ok {
				if s, ok = config.SettingByField(n); !ok {
					return fmt.Errorf("-reset: %q is not a runtime setting", n)
				}
			}
			keys = append(keys, s.Flag)
		}
	}
	slices.Sort(keys)
	keys = slices.Compact(keys)
	if err := st.UpdateConfigValues(ctx, nil, keys); err != nil {
		return err
	}
	for _, k := range keys {
		if _, ok := stored[k]; ok {
			fmt.Fprintf(out, "-%s reset: it follows its flag again\n", k)
		}
	}
	fmt.Fprintln(out, "restart a running server to apply it")
	return nil
}

// parseInterspersed parses flags that may come before or after positional
// arguments ("grant <fp> -name x").
func parseInterspersed(fs *flag.FlagSet, args []string) ([]string, error) {
	var pos []string
	for {
		if err := fs.Parse(args); err != nil {
			return nil, err
		}
		args = fs.Args()
		if len(args) == 0 {
			return pos, nil
		}
		pos = append(pos, args[0])
		args = args[1:]
	}
}
