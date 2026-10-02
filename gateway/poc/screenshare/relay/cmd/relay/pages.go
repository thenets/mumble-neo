package main

import "embed"

// The harness pages are embedded so the relay is a single self-contained binary,
// which matters for a proof of concept that has to be started the same way every
// time a test runs.
//
//go:embed pages/*.html
var pageFS embed.FS

func loadPages() map[string][]byte {
	out := map[string][]byte{}
	entries, err := pageFS.ReadDir("pages")
	if err != nil {
		return out
	}
	for _, e := range entries {
		b, err := pageFS.ReadFile("pages/" + e.Name())
		if err != nil {
			continue
		}
		out[e.Name()] = b
	}
	return out
}
