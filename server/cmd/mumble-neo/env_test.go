package main

import (
	"bytes"
	"flag"
	"io"
	"reflect"
	"strings"
	"testing"
)

func newTestFlags() (*flag.FlagSet, *string, *bool, *uint) {
	fs := flag.NewFlagSet("test", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	listen := fs.String("listen", "127.0.0.1:8080", "")
	anyOrigin := fs.Bool("allow-any-origin", false, "")
	maxUsers := fs.Uint("max-users", 0, "")
	fs.Bool("healthcheck", false, "")
	return fs, listen, anyOrigin, maxUsers
}

func lookupFrom(env map[string]string) func(string) (string, bool) {
	return func(k string) (string, bool) { v, ok := env[k]; return v, ok }
}

func environFrom(env map[string]string) []string {
	var out []string
	for k, v := range env {
		out = append(out, k+"="+v)
	}
	return out
}

func TestEnvName(t *testing.T) {
	for in, want := range map[string]string{
		"allow-any-origin":   "MUMBLE_NEO_ALLOW_ANY_ORIGIN",
		"listen":             "MUMBLE_NEO_LISTEN",
		"admin-fingerprints": "MUMBLE_NEO_ADMIN_FINGERPRINTS",
	} {
		if got := envName(in); got != want {
			t.Errorf("envName(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestEnvFillsUnsetFlags(t *testing.T) {
	fs, listen, anyOrigin, maxUsers := newTestFlags()
	env := map[string]string{
		"MUMBLE_NEO_LISTEN":           "0.0.0.0:9000",
		"MUMBLE_NEO_ALLOW_ANY_ORIGIN": "true",
		"MUMBLE_NEO_MAX_USERS":        "20000",
	}
	unknown, err := parseFlags(fs, nil, lookupFrom(env), environFrom(env))
	if err != nil {
		t.Fatal(err)
	}
	if *listen != "0.0.0.0:9000" || !*anyOrigin || *maxUsers != 20000 {
		t.Fatalf("got listen=%q anyOrigin=%v maxUsers=%d", *listen, *anyOrigin, *maxUsers)
	}
	if len(unknown) != 0 {
		t.Fatalf("unexpected unknown vars %v", unknown)
	}
}

func TestCommandLineBeatsEnv(t *testing.T) {
	fs, listen, anyOrigin, _ := newTestFlags()
	env := map[string]string{
		"MUMBLE_NEO_LISTEN":           "0.0.0.0:9000",
		"MUMBLE_NEO_ALLOW_ANY_ORIGIN": "true",
	}
	// An explicit false must win too, not just an explicit non-default.
	args := []string{"-listen", "127.0.0.1:7000", "-allow-any-origin=false"}
	if _, err := parseFlags(fs, args, lookupFrom(env), environFrom(env)); err != nil {
		t.Fatal(err)
	}
	if *listen != "127.0.0.1:7000" || *anyOrigin {
		t.Fatalf("got listen=%q anyOrigin=%v; the command line should win", *listen, *anyOrigin)
	}
}

func TestEmptyEnvKeepsDefault(t *testing.T) {
	fs, listen, _, _ := newTestFlags()
	env := map[string]string{"MUMBLE_NEO_LISTEN": ""}
	if _, err := parseFlags(fs, nil, lookupFrom(env), environFrom(env)); err != nil {
		t.Fatal(err)
	}
	if *listen != "127.0.0.1:8080" {
		t.Fatalf("listen = %q, want the default", *listen)
	}
}

func TestInvalidEnvNamesTheVariable(t *testing.T) {
	fs, _, _, _ := newTestFlags()
	env := map[string]string{"MUMBLE_NEO_MAX_USERS": "lots"}
	_, err := parseFlags(fs, nil, lookupFrom(env), environFrom(env))
	if err == nil || !strings.Contains(err.Error(), "MUMBLE_NEO_MAX_USERS") {
		t.Fatalf("err = %v, want one naming the variable", err)
	}
}

func TestActionFlagsIgnoreEnv(t *testing.T) {
	fs, _, _, _ := newTestFlags()
	env := map[string]string{"MUMBLE_NEO_HEALTHCHECK": "true"}
	unknown, err := parseFlags(fs, nil, lookupFrom(env), environFrom(env))
	if err != nil {
		t.Fatal(err)
	}
	if fs.Lookup("healthcheck").Value.String() != "false" {
		t.Fatal("MUMBLE_NEO_HEALTHCHECK must not turn the server into a probe")
	}
	if !reflect.DeepEqual(unknown, []string{"MUMBLE_NEO_HEALTHCHECK"}) {
		t.Fatalf("unknown = %v", unknown)
	}
}

func TestUnknownEnvIsReported(t *testing.T) {
	fs, _, _, _ := newTestFlags()
	env := map[string]string{"MUMBLE_NEO_LISTN": "x", "OTHER": "y"}
	unknown, err := parseFlags(fs, nil, lookupFrom(env), environFrom(env))
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(unknown, []string{"MUMBLE_NEO_LISTN"}) {
		t.Fatalf("unknown = %v", unknown)
	}
}

// A flag defined after the env code was written must be picked up with no
// change to env.go; that is the point of doing it generically.
func TestLaterFlagsGetEnvForFree(t *testing.T) {
	fs, _, _, _ := newTestFlags()
	dataDir := fs.String("data-dir", "", "")
	env := map[string]string{"MUMBLE_NEO_DATA_DIR": "/data"}
	if _, err := parseFlags(fs, nil, lookupFrom(env), environFrom(env)); err != nil {
		t.Fatal(err)
	}
	if *dataDir != "/data" {
		t.Fatalf("data-dir = %q", *dataDir)
	}
}

func TestUsageMentionsEnv(t *testing.T) {
	fs, _, _, _ := newTestFlags()
	var buf bytes.Buffer
	fs.SetOutput(&buf)
	_, err := parseFlags(fs, []string{"-h"}, lookupFrom(nil), nil)
	if err != flag.ErrHelp {
		t.Fatalf("err = %v, want ErrHelp", err)
	}
	if !strings.Contains(buf.String(), "MUMBLE_NEO_ALLOW_ANY_ORIGIN") {
		t.Fatalf("usage does not mention the environment:\n%s", buf.String())
	}
}

func TestHealthURL(t *testing.T) {
	cases := []struct {
		listen, want string
	}{
		{"0.0.0.0:8443", "https://127.0.0.1:8443/healthz"},
		{":9000", "https://127.0.0.1:9000/healthz"},
		{"[::]:8443", "https://127.0.0.1:8443/healthz"},
		{"10.0.0.5:8443", "https://10.0.0.5:8443/healthz"},
		{"garbage", "https://127.0.0.1:8443/healthz"},
	}
	for _, c := range cases {
		saved := flag.CommandLine
		flag.CommandLine = flag.NewFlagSet("t", flag.ContinueOnError)
		flag.String("listen", c.listen, "")
		got := healthURL()
		flag.CommandLine = saved
		if got != c.want {
			t.Errorf("healthURL(%q) = %q, want %q", c.listen, got, c.want)
		}
	}
}

// TestEveryConfigFlagHasEnv checks the real flag set: every config flag maps
// to a MUMBLE_NEO_* variable, and the action flags do not.
func TestEveryConfigFlagHasEnv(t *testing.T) {
	n := 0
	flag.CommandLine.VisitAll(func(f *flag.Flag) {
		n++
		if envExempt[f.Name] {
			return
		}
		if !strings.HasPrefix(envName(f.Name), "MUMBLE_NEO_") {
			t.Errorf("flag -%s has no env name", f.Name)
		}
	})
	if n < 30 {
		t.Fatalf("only %d flags registered; config.RegisterFlags not wired?", n)
	}
	if flag.Lookup("version") == nil || flag.Lookup("healthcheck") == nil {
		t.Fatal("-version / -healthcheck missing")
	}
}
