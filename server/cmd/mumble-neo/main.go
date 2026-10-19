// Command mumble-neo is the QUIC-native voice server: one binary serving the
// web client over HTTPS (TCP) and the WebTransport session (HTTP/3, UDP) on
// the same port.
//
//	mumble-neo [flags]                 run the server
//	mumble-neo -version                print the version
//	mumble-neo -healthcheck            probe /healthz (container health checks)
//	mumble-neo admin grant <fp>        give an identity superuser rights offline
//
// Every flag can also be set as MUMBLE_NEO_<NAME> (see env.go).
//
// Wave 1 (agent 3: transport/ certs/ web/ cmd/) owns this file: flags/env ->
// config -> app.Run (internal/app: certificates, HTTPS + HTTP/3 listeners, graceful
// shutdown) with the session layer plugged in through newBackend
// (internal/app/backend.go).
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/mumble-neo/server/internal/app"
	"github.com/mumble-neo/server/internal/config"
)

// cfg is bound to the command-line flags in init so meta.go (healthcheck)
// and env.go see every flag on flag.CommandLine.
var cfg = config.Default()

// acmeHTTPListen is not part of config.Config (Wave 0 contract); it only
// matters to Run.
var acmeHTTPListen = flag.String("acme-http-listen", "", "with -acme-domains, also answer ACME HTTP-01 challenges on this address (e.g. :80)")

func init() { cfg.RegisterFlags(flag.CommandLine) }

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "mumble-neo:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) > 0 && args[0] == "admin" {
		return runAdmin(args[1:])
	}
	if err := parseCommandLine(); err != nil {
		return err
	}
	if done, err := runMeta(); done {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return app.Run(ctx, cfg, newBackend, app.RunOptions{
		Version:        version,
		Commit:         commit,
		ACMEHTTPListen: *acmeHTTPListen,
	})
}

// runAdmin implements offline admin subcommands against -data-dir.
func runAdmin(args []string) error {
	// TODO(Wave 3, registration agent): `admin grant <fingerprint>`.
	return errors.New("admin subcommands are not implemented yet")
}
