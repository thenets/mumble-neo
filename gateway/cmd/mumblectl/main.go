// Command mumblectl is the verification CLI: a plain-text Mumble client used to
// prove the protocol implementation against a real server without involving a
// browser.
//
// It is a development aid, not part of the shipped product. The gateway has its
// own entry point.
//
// With -voice it exercises the voice path by sending synthetic "Opus" frames.
// That is legitimate because Mumble's server never decodes audio -- it relays
// the payload and rewrites only the envelope -- so a byte pattern sent by one
// client arrives intact at another. Proving that the encrypt/relay/decrypt round
// trip preserves bytes is a stronger check than merely proving audio is audible,
// and it needs no codec.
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
		quiet    = flag.Bool("quiet", false, "suppress roster events")
		voice    = flag.Bool("voice", false, "exercise the voice channel")
	)
	flag.Parse()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Buffered so a burst of audio never blocks the UDP read loop.
	audioCh := make(chan mumble.AudioFrame, 512)

	client, err := mumble.Dial(ctx, mumble.Config{
		Address:            *addr,
		Username:           *user,
		Password:           *pass,
		InsecureSkipVerify: true,
		OnAudio: func(f mumble.AudioFrame) {
			select {
			case audioCh <- f:
			default:
			}
		},
		Log: slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelDebug})),
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "connect failed: %v\n", err)
		os.Exit(1)
	}
	defer client.Close()

	fmt.Printf("connected as %q, session %d\n", *user, client.Self().Session)

	depths := newDepthMap()
	go printEvents(ctx, client, depths, *quiet)
	go reportAudio(ctx, client, audioCh)

	if *voice {
		go sendSyntheticVoice(ctx, client)
	}

	// Let the channel tree arrive before channel ids are used.
	time.Sleep(500 * time.Millisecond)

	if *join >= 0 {
		if err := client.JoinChannel(ctx, uint32(*join)); err != nil {
			fmt.Fprintf(os.Stderr, "join channel %d: %v\n", *join, err)
		} else {
			fmt.Printf("joined channel %d\n", *join)
		}
	}

	fmt.Println("\ncommands: /join <id>  /leave  /mute <on|off>  /deaf <on|off>  /say <text>  /quit")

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
		// until it expires, so -for governs the lifetime even when the commands
		// came from a pipe that already closed.
		if *duration > 0 {
			<-timeout
			fmt.Println("\ntime is up")
		}
	}
}

// depthMap tracks channel nesting for readable output. Mumble channels form a
// forest rooted at channel 0.
type depthMap struct {
	mu   sync.Mutex
	seen map[uint32]int
}

func newDepthMap() *depthMap { return &depthMap{seen: map[uint32]int{0: 0}} }

// observe records a channel and returns its indentation depth.
func (d *depthMap) observe(id, parent uint32) int {
	d.mu.Lock()
	defer d.mu.Unlock()
	depth, ok := d.seen[parent]
	if !ok {
		depth = 0
	}
	depth++
	if cur, seen := d.seen[id]; !seen || cur != depth {
		d.seen[id] = depth
	}
	return depth
}

func printEvents(ctx context.Context, client *mumble.Client, depths *depthMap, quiet bool) {
	for ev := range client.Events() {
		switch e := ev.(type) {
		case mumble.Connected:
			fmt.Printf("welcome: %s\n", strings.TrimSpace(collapseTags(e.WelcomeText)))
			fmt.Printf("max bandwidth: %d bit/s\n", e.MaxBandwidth)

		case mumble.ChannelUpsert:
			depth := depths.observe(e.Channel.ID, e.Channel.Parent)
			if !quiet {
				fmt.Printf("channel #%d %s%s\n", e.Channel.ID, strings.Repeat("  ", depth-1), e.Channel.Name)
			}

		case mumble.UserUpsert:
			if !quiet {
				fmt.Printf("user %s (session %d) in channel %d selfMute=%v selfDeaf=%v\n",
					e.User.Name, e.User.Session, e.User.ChannelID, e.User.SelfMute, e.User.SelfDeaf)
			}

		case mumble.UserRemoved:
			if !quiet {
				fmt.Printf("user session %d left\n", e.Session)
			}

		case mumble.TextMessage:
			from := "server"
			if u, ok := client.UserBySession(e.Actor); ok {
				from = u.Name
			}
			target := "server"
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
}

// reportAudio summarises inbound audio once a second, and reports voice readiness
// as soon as the UDP path is up.
func reportAudio(ctx context.Context, client *mumble.Client, audioCh <-chan mumble.AudioFrame) {
	var (
		frames   int
		bytes    int
		corrupt  int
		bySender = map[uint32]int{}
		ready    bool
	)

	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-client.Done():
			return

		case f := <-audioCh:
			frames++
			bytes += len(f.Opus)
			bySender[f.Sender]++
			if !verifySynthetic(f.Opus) {
				corrupt++
			}
			// Report the first frame from each speaker immediately, so a
			// one-way failure is obvious rather than showing up as silence.
			if bySender[f.Sender] == 1 {
				name := fmt.Sprintf("session %d", f.Sender)
				if u, ok := client.UserBySession(f.Sender); ok {
					name = u.Name
				}
				fmt.Printf("audio: hearing %s (%d byte opus, context %d)\n",
					name, len(f.Opus), f.Context)
			}

		case <-ticker.C:
			if !ready {
				if _, _, _, ok := client.VoiceStats(); ok {
					ready = true
					// An empty address means voice is riding the control channel
					// because UDP never came up, which is worth saying outright:
					// this tool exists to tell you why a session is quiet.
					if addr := client.VoiceAddr(); addr != "" {
						fmt.Printf("voice: udp channel up at %s\n", addr)
					} else {
						fmt.Println("voice: udp unavailable, carrying voice over the control channel")
					}
				}
			}
			if frames > 0 {
				note := ""
				if corrupt > 0 {
					note = fmt.Sprintf("  *** %d CORRUPT ***", corrupt)
				}
				fmt.Printf("audio: +%d frames / %d bytes from %d speaker(s)%s\n",
					frames, bytes, len(bySender), note)
				frames, bytes, corrupt = 0, 0, 0
			}
		}
	}
}

// verifySynthetic checks that a relayed payload survived the encrypt/relay/decrypt
// round trip byte for byte. This is the real proof that the voice path is
// correct: a decoder would happily hide corruption, whereas these bytes cannot.
func verifySynthetic(payload []byte) bool {
	const size = 48
	if len(payload) != size || payload[0] != 0xF0 {
		return false
	}
	// Bytes 1..4 carry the sender's sequence counter, so they are free to vary;
	// the filler that follows must be exactly what we sent.
	for i := 5; i < size; i++ {
		if payload[i] != 0x5A {
			return false
		}
	}
	return true
}

// syntheticFrame builds a recognisable payload standing in for one Opus frame.
func syntheticFrame(seq uint32) []byte {
	const size = 48
	payload := make([]byte, size)
	payload[0] = 0xF0 // magic: not a real Opus TOC byte, so easy to spot
	for i := 0; i < 4; i++ {
		payload[1+i] = byte(seq >> (8 * i))
	}
	for i := 5; i < size; i++ {
		payload[i] = 0x5A
	}
	return payload
}

// sendSyntheticVoice transmits one frame every 20 ms, the frame size both WebRTC
// and WebCodecs produce, once the UDP channel is ready.
func sendSyntheticVoice(ctx context.Context, client *mumble.Client) {
	// Wait for voice rather than assuming it: setup includes a round trip.
	for {
		select {
		case <-ctx.Done():
			return
		case <-client.Done():
			return
		default:
		}
		if _, _, _, ok := client.VoiceStats(); ok {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}

	fmt.Println("voice: sending synthetic frames every 20ms")

	const interval = 20 * time.Millisecond
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	var seq uint32
	for {
		select {
		case <-ctx.Done():
			return
		case <-client.Done():
			return
		case <-ticker.C:
			seq++
			if err := client.SendAudio(syntheticFrame(seq), false); err != nil {
				fmt.Printf("voice: send failed: %v\n", err)
				return
			}
			if seq == 100 {
				if recv, sent, rtt, _ := client.VoiceStats(); recv > 0 || sent > 0 {
					fmt.Printf("voice: sent %d frames, received %d, udp rtt %s\n", sent, recv, rtt.Round(time.Microsecond))
				}
			}
		}
	}
}

// handleCommand executes one REPL line, returning false when the REPL should stop.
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
		if err := client.SendChannelMessage(ctx, client.Self().ChannelID, msg); err != nil {
			fmt.Printf("say: %v\n", err)
		}
	default:
		fmt.Println("unknown command")
	}
	return true
}

// collapseTags makes Mumble's HTML-ish welcome text readable in a terminal.
func collapseTags(s string) string {
	return strings.NewReplacer("<br />", "\n", "<br/>", "\n", "<b>", "", "</b>", "").Replace(s)
}
