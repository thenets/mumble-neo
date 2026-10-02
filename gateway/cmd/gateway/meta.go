package main

import (
	"crypto/tls"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"time"
)

// Set at build time with -ldflags "-X main.version=... -X main.commit=...".
var (
	version = "dev"
	commit  = "unknown"
)

var (
	showVersion = flag.Bool("version", false, "print the version and exit")
	healthcheck = flag.Bool("healthcheck", false, "probe /healthz on the -listen address and exit 0 if healthy (for container health checks)")
)

// runMeta handles the flags that do something other than serve. It reports
// whether one ran, so the caller can return its result instead of starting.
func runMeta() (bool, error) {
	switch {
	case *showVersion:
		fmt.Printf("mumble-neo-gateway %s (%s)\n", version, commit)
		return true, nil
	case *healthcheck:
		return true, probeHealth(healthURL())
	}
	return false, nil
}

// healthURL derives the /healthz URL from the flags the server itself would
// use, so a container health check needs no address of its own: it sees the
// same MUMBLE_NEO_* environment as the server.
func healthURL() string {
	listen := flagValue("listen")
	host, port, err := net.SplitHostPort(listen)
	if err != nil {
		host, port = "127.0.0.1", "8080"
	}
	if ip := net.ParseIP(host); host == "" || (ip != nil && ip.IsUnspecified()) {
		host = "127.0.0.1"
	}
	scheme := "http"
	if (flagValue("tls-cert") != "" && flagValue("tls-key") != "") || flagValue("tls-dir") != "" {
		scheme = "https"
	}
	return scheme + "://" + net.JoinHostPort(host, port) + "/healthz"
}

func probeHealth(url string) error {
	client := &http.Client{
		Timeout: 3 * time.Second,
		// The probe runs beside the server, so the certificate is whatever the
		// server was given; often self-signed, never worth rejecting here.
		Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}, //nolint:gosec
	}
	resp, err := client.Get(url)
	if err != nil {
		return fmt.Errorf("healthcheck: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("healthcheck: %s returned %s", url, resp.Status)
	}
	fmt.Fprintln(os.Stdout, "ok")
	return nil
}

func flagValue(name string) string {
	if f := flag.Lookup(name); f != nil {
		return f.Value.String()
	}
	return ""
}
