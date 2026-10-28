// Command netimpair runs the test proxy (internal/netimpair) in front of a
// mumble-neo server, so a browser suite or a person can reach the server over
// a constrained link: latency, jitter, random loss, and a real bottleneck per
// direction (a FIFO serialising packets at the rate, with a bounded queue and
// tail drop).
//
//	netimpair -target 127.0.0.1:8443 -listen 192.168.1.10:0 -latency 30ms -down 2M
//
// TCP and UDP share the listening port, as on the server: point a browser at
// https://<listen>/ and the page, /api/v1/info and the WebTransport session
// all go through the proxy (the server derives the session URL from the Host
// it was asked on). UDP is shaped and dropped; TCP gets the latency, and the
// bottleneck too with -shape-tcp.
//
// Once listening it prints one line, "listening <host:port>", on stdout.
// With -stats it then prints the counters as one JSON line per interval, and
// always once more on SIGINT or SIGTERM before exiting.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/mumble-neo/server/internal/netimpair"
)

type rateFlag int64

func (r *rateFlag) String() string { return netimpair.RateString(int64(*r)) }
func (r *rateFlag) Set(s string) error {
	v, err := netimpair.ParseRate(s)
	*r = rateFlag(v)
	return err
}

func main() {
	var (
		cfg      netimpair.Config
		down, up rateFlag
	)
	listen := flag.String("listen", "127.0.0.1:0", "host:port to listen on, TCP and UDP (port 0: any free port)")
	target := flag.String("target", "", "the server's host:port (required)")
	flag.DurationVar(&cfg.Latency, "latency", 0, "one-way delay, each direction")
	flag.DurationVar(&cfg.Jitter, "jitter", 0, "+/- variation of each packet's delay (reorders)")
	flag.Float64Var(&cfg.Loss, "loss", 0, "fraction of UDP packets dropped at random, each direction (0..1)")
	flag.Var(&down, "down", "server-to-client bottleneck in bit/s, k/M/G suffixes (0: unlimited)")
	flag.Var(&up, "up", "client-to-server bottleneck in bit/s, k/M/G suffixes (0: unlimited)")
	flag.DurationVar(&cfg.QueueDelay, "queue", netimpair.DefaultQueueDelay, "the bottleneck queue's bound, as the longest a packet may wait")
	flag.BoolVar(&cfg.ShapeTCP, "shape-tcp", false, "put TCP (the page, /api/v1/info, the WebSocket relay) through the bottleneck too")
	statsEvery := flag.Duration("stats", 0, "print the counters as JSON this often (0: only on exit)")
	flag.Parse()
	if *target == "" || flag.NArg() > 0 {
		flag.Usage()
		os.Exit(2)
	}
	cfg.DownRate, cfg.UpRate = int64(down), int64(up)

	p, err := netimpair.Listen(*listen, *target, cfg)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Fprintf(os.Stderr, "netimpair: %s -> %s: %s\n", p.Addr, *target, p.Describe())
	fmt.Printf("listening %s\n", p.Addr)

	enc := json.NewEncoder(os.Stdout)
	report := func() { _ = enc.Encode(p.Stats()) }

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	var tick <-chan time.Time
	if *statsEvery > 0 {
		t := time.NewTicker(*statsEvery)
		defer t.Stop()
		tick = t.C
	}
	for {
		select {
		case <-tick:
			report()
		case <-sig:
			report()
			p.Close()
			return
		}
	}
}
