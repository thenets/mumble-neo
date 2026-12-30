// Command voicebench is the voice scenario of docs/rust-port/baseline.md: it
// joins a running server with -talkers clients that each send real Opus (a
// 20 ms frame every 20 ms, an A-major-ish tone per talker) to the root channel
// and -listeners that only receive, for -duration, and prints one JSON line
// with what was sent and received. It measures nothing about the server
// itself; scripts/rust-port/baseline.sh samples the server's CPU and memory
// from outside. Plain (not end-to-end encrypted) voice, so it works against
// any server that speaks the neo protocol.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"math"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/opusnorm"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

func main() {
	url := flag.String("url", "https://127.0.0.1:8443", "the server's base URL")
	talkers := flag.Int("talkers", 4, "clients sending voice")
	listeners := flag.Int("listeners", 4, "clients only receiving")
	duration := flag.Duration("duration", 30*time.Second, "how long the talkers send")
	flag.Parse()
	base := strings.TrimSuffix(*url, "/") + "/neo/v1"

	dial := func(name string) *neoclient.Client {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		c, err := neoclient.Dial(ctx, base, neoclient.Options{Name: name, InsecureSkipVerify: true, RequestTimeout: 10 * time.Second})
		if err != nil {
			fmt.Fprintf(os.Stderr, "voicebench: %s: %v\n", name, err)
			os.Exit(1)
		}
		return c
	}
	var all []*neoclient.Client
	var talk []*neoclient.Client
	for i := 0; i < *listeners; i++ {
		all = append(all, dial(fmt.Sprintf("listener-%d", i)))
	}
	for i := 0; i < *talkers; i++ {
		c := dial(fmt.Sprintf("talker-%d", i))
		talk = append(talk, c)
		all = append(all, c)
	}
	fmt.Fprintln(os.Stderr, "voicebench: ready")

	var sent atomic.Int64
	var wg sync.WaitGroup
	deadline := time.Now().Add(*duration)
	for i, c := range talk {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codec, err := opusnorm.NewCodec(24000)
			if err != nil {
				fmt.Fprintf(os.Stderr, "voicebench: opus: %v\n", err)
				return
			}
			defer codec.Close()
			freq := 220.0 * math.Pow(2, float64(i)/12)
			var seq uint16
			var n int
			tick := time.NewTicker(20 * time.Millisecond)
			defer tick.Stop()
			pcm := make([]int16, 960)
			for time.Now().Before(deadline) {
				<-tick.C
				for k := range pcm {
					pcm[k] = int16(3000 * math.Sin(2*math.Pi*freq*float64(n*960+k)/48000))
				}
				n++
				pkt, err := codec.Encode(pcm)
				if err != nil {
					fmt.Fprintf(os.Stderr, "voicebench: encode: %v\n", err)
					return
				}
				if err := c.SendVoice(wire.TargetNormal, seq, pkt, neoclient.VoiceFlags{}); err != nil {
					fmt.Fprintf(os.Stderr, "voicebench: send: %v\n", err)
					return
				}
				sent.Add(1)
				seq += 2 // 10 ms units
			}
		}()
	}
	wg.Wait()
	time.Sleep(500 * time.Millisecond)
	var recv int
	for _, c := range all {
		for _, s := range c.AudioSenders() {
			recv += c.AudioCount(s)
		}
	}
	for _, c := range all {
		c.Close()
	}
	b, _ := json.Marshal(map[string]any{"talkers": *talkers, "listeners": *listeners, "frames_sent": sent.Load(), "frames_received": recv})
	fmt.Println(string(b))
}
