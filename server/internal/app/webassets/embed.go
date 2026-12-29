// Package webassets embeds the web client in the Go reference server.
package webassets

import (
	"embed"
	"io/fs"
)

//go:embed all:dist
var files embed.FS

// Dist returns nil when the reference server was built without the frontend.
func Dist() fs.FS {
	if _, err := fs.Stat(files, "dist/index.html"); err != nil {
		return nil
	}
	dist, err := fs.Sub(files, "dist")
	if err != nil {
		panic(err)
	}
	return dist
}
