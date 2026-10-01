// Command mumblectl is the Phase 1/2 verification tool: a plain-text Mumble
// client used to prove the protocol implementation against a real server,
// without involving a browser.
//
// It is a development aid, not part of the shipped product. The gateway has its
// own entry point.
package main

import (
	"bufio"
	"context"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/mumble-neo/gateway/internal/mumble"
)

func main() {
	var (
		addr     = flag.String("addr", "127.0.0.1:64738", "mumble server host:port")
		user     = flag.String("user", "mumblectl", "username")
		pass     = flag.String("pass", "", "password")
		join     = flag.Int("join", -1, "channel id to join after connecting, -1 to stay at root")
		duration = flag.Duration("for", 0, "exit after this long, 0 to run until interrupted")
		quiet    = flag.Bool("quiet", false, "suppress the event stream")
	)
	flag.Parse()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	client, err := mumble.Dial(ctx, mumble.Config{
		Address:            *addr,
		Username:           *user,
		Password:           *pass,
		InsecureSkipVerify: true,
		Log:                slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelDebug})),
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "connect failed: %v\n", err)
		os.Exit(1)
	}
	defer client.Close()

	fmt.Printf("connected as %q, session %d\n", *user, client.Self().Session)

	// Nesting depth per channel, rebuilt from parent links as the tree arrives.
	// Mumble channels form a forest rooted at channel 0.
	var depthMu sync.Mutex
	depths := map[uint32]int{0: 0}
	depthOf := func(id uint32) int {
		depthMu.Lock()
		defer depthMu.Unlock()
		return depths[id]
	}

	// Print events as they arrive, and give the channel tree a moment to land
	// so the initial view is complete.
	go func() {
		for ev := range client.Events() {
			switch e := ev.(type) {
			case mumble.Connected:
				fmt.Printf("welcome: %.200s\n", strings.ReplaceAll(e.WelcomeText, "<br />", " "))
				fmt.Printf("max bandwidth: %d bit/s\n\n", e.MaxBandwidth)

			case mumble.ChannelUpsert:
				depthMu.Lock()
				depths[e.Channel.ID] = depths[e.Channel.Parent] + 1
				depthMu.Unlock()
				if !*quiet {
					indent := strings.Repeat("  ", depthOf(e.Channel.Parent))
					fmt.Printf("channel #%d %s%s\n", e.Channel.ID, indent, e.Channel.Name)
				}

			case mumble.UserUpsert:
				if !*quiet {
					fmt.Printf("user %s (session %d) in channel %d selfMute=%v selfDeaf=%v\n",
						e.User.Name, e.User.Session, e.User.ChannelID, e.User.SelfMute, e.User.SelfDeaf)
				}

			case mumble.UserRemoved:
				if !*quiet {
					fmt.Printf("user session %d left\n", e.Session)
				}

			case mumble.TextMessage:
				from := "server"
				if u, ok := client.UserBySession(e.Actor); ok {
					from = u.Name
				}
				target := "direct"
				switch {
				case len(e.Channels) > 0:
					target = "channel " + strconv.Itoa(int(e.Channels[0]))
				case len(e.Trees) > 0:
					target = "tree " + strconv.Itoa(int(e.Trees[0]))
				case len(e.Sessions) > 0:
					target = "whisper"
				}
				fmt.Printf("[%s -> %s] %s\n", from, target, e.Message)

			case mumble.PermissionDenied:
				fmt.Printf("permission denied (%s): %s\n", e.Kind, e.Reason)

			case mumble.Disconnected:
				if e.Err != nil {
					fmt.Printf("disconnected: %v\n", e.Err)
				} else {
					fmt.Println("disconnected")
				}
				return
			}
		}
	}()

	// Give the channel tree time to arrive before we act on channel ids, so
	// /join works against a freshly started server.
	time.Sleep(500 * time.Millisecond)

	if *join >= 0 {
		if err := client.JoinChannel(ctx, uint32(*join)); err != nil {
			fmt.Fprintf(os.Stderr, "join channel %d: %v\n", *join, err)
		} else {
			fmt.Printf("joined channel %d\n", *join)
		}
	}

	fmt.Println("\ncommands: /join <id>  /leave  /mute <on|off>  /deaf <on|off>  /say <text>  /quit")

	// Read commands concurrently so that -for still honours piped stdin. An
	// earlier version returned before touching stdin when -for was set, which
	// silently swallowed every scripted command.
	//
	// replQuit and stdinEOF are distinct on purpose: end-of-input means "no
	// more commands", not "disconnect". Conflating the two made a backgrounded
	// run with no stdin drop its connection the instant it started.
	replQuit := make(chan struct{})
	stdinEOF := make(chan struct{})
	go func() {
		scanner := bufio.NewScanner(os.Stdin)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" {
				continue
			}
			if !handleCommand(ctx, client, line) {
				close(replQuit)
				return
			}
		}
		close(stdinEOF)
	}()

	var timeout <-chan time.Time
	if *duration > 0 {
		timeout = time.After(*duration)
	}

	select {
	case <-client.Done():
	case <-replQuit:
	case <-timeout:
		fmt.Println("\ntime is up")
	case <-stdinEOF:
		// End of input. With a deadline still pending, hold the session open
		// until it expires so that -for governs the lifetime even when the
		// commands came from a pipe that has already closed.
		if *duration > 0 {
			<-timeout
			fmt.Println("\ntime is up")
		}
	}
}

// handleCommand executes one REPL line. It returns false when the REPL should
// stop, so the caller can exit on /quit or on end of input.
func handleCommand(ctx context.Context, client *mumble.Client, line string) bool {
	verb, arg, _ := strings.Cut(line, " ")
	switch verb {
	case "/quit", "/q":
		return false
	case "/join":
		id, err := strconv.ParseUint(strings.TrimSpace(arg), 10, 32)
		if err != nil {
			fmt.Println("usage: /join <channel-id>")
			return true
		}
		if err := client.JoinChannel(ctx, uint32(id)); err != nil {
			fmt.Printf("join: %v\n", err)
		}
	case "/leave":
		if err := client.LeaveChannel(ctx); err != nil {
			fmt.Printf("leave: %v\n", err)
		}
	case "/mute", "/deaf":
		on := strings.EqualFold(strings.TrimSpace(arg), "on")
		var err error
		if verb == "/mute" {
			err = client.SetSelfMute(ctx, on)
		} else {
			err = client.SetSelfDeaf(ctx, on)
		}
		if err != nil {
			fmt.Printf("%s: %v\n", verb, err)
		}
	case "/say":
		msg := strings.TrimSpace(arg)
		if msg == "" {
			return true
		}
		channel := client.Self().ChannelID
		if err := client.SendChannelMessage(ctx, channel, msg); err != nil {
			fmt.Printf("say: %v\n", err)
		}
	default:
		fmt.Println("unknown command")
	}
	return true
}
