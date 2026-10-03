// Command murmuradmin is a test tool: murmur's SuperUser, held connected, answering
// questions and arranging the server for a browser test written in another
// language (web/integration/sso-e2e.mjs).
//
// It speaks one line of text in and one line of JSON out, so a caller can ask
// "what does murmur think of alice" without reimplementing the Mumble protocol.
// It is what the Go suite does with identityClient, for a test that drives real
// browsers instead of websockets.
//
// Commands:
//
//	mods-room NAME   create channel NAME under root that only "#mods" may enter
//	user NAME        what murmur reports for the connected user NAME
//	register NAME    register the connected user NAME against their certificate
//	                 and wait until murmur says they are registered
//	quit
//
// Every answer is {"ok":true,...} or {"ok":false,"error":"..."}.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"strings"
	"time"

	"github.com/mumble-neo/gateway/internal/mumble"
)

func main() {
	addr := flag.String("addr", "127.0.0.1:64738", "murmur host:port")
	user := flag.String("user", "SuperUser", "admin username")
	flag.Parse()
	// The password is read from the environment so it stays off the command line.
	pass := os.Getenv("MURMUR_SUPW")

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	client, err := mumble.Dial(ctx, mumble.Config{
		Address:            *addr,
		Username:           *user,
		Password:           pass,
		InsecureSkipVerify: true,
		DisableUDP:         true,
		Log:                slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	cancel()
	if err != nil {
		reply(map[string]any{"ok": false, "error": "connect: " + err.Error()})
		os.Exit(1)
	}
	defer client.Close()

	// The client blocks until its events are consumed. The roster is read from
	// its own state, so the events themselves are not needed -- except denials,
	// which are kept so a failed admin action says why.
	denials := make(chan string, 16)
	go func() {
		for ev := range client.Events() {
			if d, ok := ev.(mumble.PermissionDenied); ok {
				select {
				case denials <- d.Reason:
				default:
				}
			}
		}
	}()

	reply(map[string]any{"ok": true, "session": client.Self().Session})

	in := bufio.NewScanner(os.Stdin)
	for in.Scan() {
		cmd, arg, _ := strings.Cut(strings.TrimSpace(in.Text()), " ")
		switch cmd {
		case "":
			continue
		case "quit":
			return
		case "mods-room":
			reply(modsRoom(client, arg))
		case "user":
			reply(userInfo(client, arg))
		case "register":
			reply(register(client, arg, denials))
		default:
			reply(map[string]any{"ok": false, "error": "unknown command " + cmd})
		}
	}
}

func reply(v map[string]any) {
	b, _ := json.Marshal(v)
	fmt.Println(string(b))
}

func fail(err error) map[string]any { return map[string]any{"ok": false, "error": err.Error()} }

// modsRoom is the README's "#mods" channel: everyone denied Enter, the mods
// token granted it.
func modsRoom(c *mumble.Client, name string) map[string]any {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	id, err := c.CreateChannel(ctx, name, 0)
	if err != nil {
		return fail(err)
	}
	if err := c.SetACL(ctx, id, true, []mumble.ACLEntry{
		{Group: "all", ApplyHere: true, ApplySubs: true, Deny: mumble.PermEnter},
		{Group: "#mods", ApplyHere: true, ApplySubs: true, Grant: mumble.PermEnter},
	}); err != nil {
		return fail(err)
	}
	return map[string]any{"ok": true, "id": id}
}

func describe(u mumble.User) map[string]any {
	return map[string]any{
		"ok": true, "found": true, "name": u.Name, "session": u.Session,
		"registered": u.Registered, "userId": u.UserID, "certHash": u.CertHash, "channel": u.ChannelID,
	}
}

func userInfo(c *mumble.Client, name string) map[string]any {
	u, ok := c.UserByName(name)
	if !ok {
		return map[string]any{"ok": true, "found": false}
	}
	return describe(u)
}

func register(c *mumble.Client, name string, denials <-chan string) map[string]any {
	u, ok := c.UserByName(name)
	if !ok {
		return map[string]any{"ok": false, "error": name + " is not connected"}
	}
	if u.Registered {
		return describe(u)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := c.RegisterUser(ctx, u.Session); err != nil {
		return fail(err)
	}
	for {
		if u, ok := c.UserByName(name); ok && u.Registered {
			return describe(u)
		}
		select {
		case reason := <-denials:
			return map[string]any{"ok": false, "error": "murmur refused: " + reason}
		case <-ctx.Done():
			return map[string]any{"ok": false, "error": "murmur did not report " + name + " registered"}
		case <-time.After(50 * time.Millisecond):
		}
	}
}
