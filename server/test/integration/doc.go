// Package integration runs the real mumble-neo server in-process (neotest:
// the same app.Run the binary runs, real QUIC on loopback, sqlite in a temp
// dir) against neoclient peers. Feature-specific suites (ACL, bans,
// registration, blobs, stats) live with their handlers; this package covers
// the core: join and sync, channels, text, voice routing and the network.
//
// Wave 3 (integration agent) owns this package.
package integration
