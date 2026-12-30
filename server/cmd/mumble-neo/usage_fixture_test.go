package main

import (
	"bytes"
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// usageFixture is Go's -h output (without its first line, which names the
// binary) as the Rust server (core/neo-server) is checked against: its
// tests/cli_usage.rs compares the Rust -h with the same file, so the two
// flag sets, their defaults and their environment note cannot drift apart.
var usageFixture = filepath.Join("..", "..", "..", "core", "neo-server", "tests", "fixtures", "go-usage.txt")

// TestUsageMatchesRustFixture fails when this binary's -h stops matching the
// fixture. After changing a flag, regenerate the file from a built binary
// (`mumble-neo -h 2>&1 | tail -n +2`) and port the change to the Rust
// server, whose test then passes again.
func TestUsageMatchesRustFixture(t *testing.T) {
	want, err := os.ReadFile(usageFixture)
	if err != nil {
		t.Fatalf("read the fixture: %v", err)
	}
	// The binary's flags without the test binary's own -test.* ones.
	fs := flag.NewFlagSet("mumble-neo", flag.ContinueOnError)
	flag.CommandLine.VisitAll(func(f *flag.Flag) {
		if strings.HasPrefix(f.Name, "test.") {
			return
		}
		fs.Var(f.Value, f.Name, f.Usage)
		fs.Lookup(f.Name).DefValue = f.DefValue
	})
	var buf bytes.Buffer
	fs.SetOutput(&buf)
	addEnvUsage(fs)
	fs.Usage()
	got := buf.String()
	first, rest, ok := strings.Cut(got, "\n")
	if !ok || !strings.HasPrefix(first, "Usage of ") {
		t.Fatalf("usage does not start with its header:\n%s", got)
	}
	if rest != string(want) {
		t.Fatalf("-h no longer matches %s; regenerate it and port the change to core/neo-server.\ngot:\n%s", usageFixture, rest)
	}
}
