// Wave 1 (agent 3: transport/ certs/ web/ cmd/) owns this file.

// Package web embeds the built web client. `make server` copies web/dist
// (the Vite build) into server/web/dist before compiling; a checkout that
// has not built the frontend embeds only .gitkeep and serves a "frontend not
// built" page.
package web

import (
	"embed"
	"io/fs"
)

//go:embed all:dist
var embedded embed.FS

// Dist returns the embedded build rooted at dist/.
func Dist() fs.FS {
	sub, err := fs.Sub(embedded, "dist")
	if err != nil {
		panic(err) // the embed directive and this path disagree: a build mistake
	}
	return sub
}

// Built reports whether the embedded build contains index.html.
func Built() bool {
	_, err := fs.Stat(Dist(), "index.html")
	return err == nil
}
