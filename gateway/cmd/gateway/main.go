// Command mumble-neo-gateway is the bridge between browsers and a Mumble server.
//
// It serves the web client, terminates the browser's control websocket, runs a
// WebRTC peer connection for audio, and owns one Mumble client per browser. The
// result is a single binary with no external services: point a browser at it and
// it is in the channel.
//
// This file is flags and process lifetime only. The route table and the hub
// wiring live in internal/gateway so that the integration tests exercise exactly
// what this binary runs, rather than a hand-built approximation of it.
package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/mumble-neo/gateway/internal/gateway"
	"github.com/mumble-neo/gateway/internal/hub"
	webrtctransport "github.com/mumble-neo/gateway/internal/transport/webrtc"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintf(os.Stderr, "gateway: %v\n", err)
		os.Exit(1)
	}
}

func run() error {
	var (
		listen         = flag.String("listen", "127.0.0.1:8080", "address to serve the web client on")
		mumbleAddr     = flag.String("mumble", "127.0.0.1:64738", "Mumble server host:port")
		password       = flag.String("password", "", "password for the default Mumble server")
		servers        = flag.String("servers", "", "comma separated name=host:port list offered to browsers")
		allowAnyServer = flag.Bool("allow-any-server", true, "let browsers connect to any Mumble address (an SSRF primitive; see README)")
		defaultName    = flag.String("name", "guest", "display name used when the browser supplies none")
		transport      = flag.String("transport", "webrtc", "browser transport: webrtc or webtransport")
		slots          = flag.Int("slots", 4, "simultaneous speakers to render (one audio stream each)")
		iceServers     = flag.String("ice", "", "comma separated STUN/TURN URLs")
		icePortMin     = flag.Uint("ice-port-min", 0, "first UDP port for ICE (one or more per browser)")
		icePortMax     = flag.Uint("ice-port-max", 0, "last UDP port for ICE")
		iceUDPPort     = flag.Uint("ice-udp-port", 0, "carry every browser's media on this one UDP port (overrides the range for host candidates)")
		icePublicIP    = flag.String("ice-public-ip", "", "comma separated IPs to advertise instead of local addresses (container/1:1 NAT: the host's address)")
		turnURLs       = flag.String("turn-url", "", "comma separated TURN URLs handed to browsers with a per-session credential minted from -turn-secret")
		turnSecret     = flag.String("turn-secret", "", "coturn static-auth-secret for -turn-url (prefer MUMBLE_NEO_TURN_SECRET)")
		turnTTL        = flag.Duration("turn-ttl", 24*time.Hour, "lifetime of each browser's TURN credential")
		logLevel       = flag.String("log-level", "info", "debug, info, warn or error")
		devMode        = flag.Bool("dev", false, "serve the frontend from disk instead of the embedded build")
		tlsCert        = flag.String("tls-cert", "", "TLS certificate; enables HTTPS")
		tlsKey         = flag.String("tls-key", "", "TLS private key")
		tlsDir         = flag.String("tls-dir", "", "generate a self-signed certificate here for LAN testing")
		allowAnyOrigin = flag.Bool("allow-any-origin", false, "accept websockets from any origin: only for a dev server on another origin; refused with SSO (see docs/deployment.md)")
		webDir         = flag.String("web", "", "directory to serve the frontend from (implies -dev)")
	)
	sso := ssoFlags(flag.CommandLine)
	// Flags, then MUMBLE_NEO_* environment for any flag not given (env.go).
	if err := parseCommandLine(); err != nil {
		return err
	}
	if done, err := runMeta(); done {
		return err
	}

	level, err := parseLevel(*logLevel)
	if err != nil {
		return err
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: level}))
	slog.SetDefault(log)

	if *webDir != "" {
		*devMode = true
	}

	// Decide on TLS before the gateway is built: a secure origin changes what
	// the browser will let the client do.
	tlsConf, scheme, err := gateway.TLSConfig(*tlsCert, *tlsKey, *tlsDir)
	if err != nil {
		return err
	}

	// The hub's websocket check is permissive because Mumble's own trust model
	// is "anyone who can reach the port may join", but a browser enforces its own
	// origin rules. Serving on a LAN address means the origin is no longer
	// localhost, so the check has to be opted into explicitly rather than
	// happening by accident.
	if *allowAnyOrigin {
		log.Warn("accepting websocket connections from any origin")
	}

	if *icePortMin > 65535 || *icePortMax > 65535 {
		return fmt.Errorf("-ice-port-min/-ice-port-max must be at most 65535 (got %d-%d)", *icePortMin, *icePortMax)
	}
	if *iceUDPPort > 65535 {
		return fmt.Errorf("-ice-udp-port must be at most 65535 (got %d)", *iceUDPPort)
	}
	publicIPs, err := webrtctransport.ParsePublicIPs(*icePublicIP)
	if err != nil {
		return fmt.Errorf("-ice-public-ip: %w", err)
	}

	preset, err := parseServers(*servers)
	if err != nil {
		return err
	}

	authCfg, dataDir, err := sso.config(tlsConf != nil)
	if err != nil {
		return err
	}
	if err := checkOriginPolicy(authCfg.Mode, *allowAnyOrigin); err != nil {
		return err
	}

	g, err := gateway.New(gateway.Config{
		Servers:        preset,
		AllowAnyServer: *allowAnyServer,
		MumbleAddr:     *mumbleAddr,
		ServerPassword: *password,
		DefaultName:    *defaultName,
		Transport:      *transport,
		Slots:          *slots,
		ICEServers:     splitAndTrim(*iceServers),
		UDPPortMin:     uint16(*icePortMin),
		UDPPortMax:     uint16(*icePortMax),
		ICEUDPPort:     int(*iceUDPPort),
		ICEPublicIPs:   publicIPs,
		TURNURLs:       splitAndTrim(*turnURLs),
		TURNSecret:     *turnSecret,
		TURNTTL:        *turnTTL,
		AllowAnyOrigin: *allowAnyOrigin,
		Dev:            *devMode,
		WebDir:         *webDir,
		Auth:           authCfg,
		DataDir:        dataDir,
		Log:            log,
	})
	if err != nil {
		return err
	}

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", *listen, err)
	}

	if *allowAnyServer {
		log.Warn("arbitrary Mumble servers are allowed: anyone who can reach this gateway can make it connect to any host it can see")
	}

	log.Info("gateway listening",
		"url", scheme+"://"+ln.Addr().String(),
		"lan_url", gateway.LANURL(scheme, ln.Addr().String()),
		"mumble", *mumbleAddr,
		"transport", *transport)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	errCh := make(chan error, 1)
	go func() {
		if tlsConf != nil {
			errCh <- g.ServeTLS(ctx, ln, tlsConf)
		} else {
			errCh <- g.Serve(ctx, ln)
		}
	}()

	select {
	case err := <-errCh:
		return err
	case <-ctx.Done():
		log.Info("shutting down")
		// Serve drains on its own after ctx is done and bounds itself at 5s.
		return nil
	}
}

func parseLevel(s string) (slog.Level, error) {
	var level slog.Level
	if err := level.UnmarshalText([]byte(strings.ToLower(s))); err != nil {
		return 0, fmt.Errorf("invalid log level %q", s)
	}
	return level, nil
}

func splitAndTrim(s string) []string {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	parts := strings.Split(s, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// parseServers reads the -servers flag, which is a comma separated list of
// name=host:port entries. A bare host:port is accepted and named after itself,
// because requiring a name for a single server is friction for no benefit.
func parseServers(spec string) ([]hub.Server, error) {
	spec = strings.TrimSpace(spec)
	if spec == "" {
		return nil, nil
	}

	var out []hub.Server
	for _, part := range strings.Split(spec, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		name, addr, ok := strings.Cut(part, "=")
		if !ok {
			name, addr = "", part
		}
		addr, err := hub.NormaliseAddress(addr)
		if err != nil {
			return nil, fmt.Errorf("bad -servers entry %q: %w", part, err)
		}
		id := strings.TrimSpace(name)
		if id == "" {
			id = addr
		}
		out = append(out, hub.Server{ID: id, Name: strings.TrimSpace(name), Address: addr})
	}
	return out, nil
}
