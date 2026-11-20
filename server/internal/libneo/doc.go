// Package libneo is the pure-Go half of the native macOS client's protocol
// core. server/cmd/libneo wraps it as a C library (a c-archive the Swift app
// links through LibNeo.xcframework); everything that can be tested without
// cgo lives here, behind the Sink interface the cgo layer implements.
// docs/libneo.md is the contract for the app: every export, event and
// payload.
//
// The C ABI's rules, which this package enforces:
//
//   - Every input buffer is copied before the call returns; buffers handed to
//     the Sink are valid only for the duration of the call.
//   - Events (Sink.Event) come from one dispatcher goroutine per client, in
//     order, through a bounded queue of EventQueueSize (events.go). STATUS,
//     SERVER_MESSAGE and the last BLOB event of a transfer are never
//     dropped (their producers wait for room); STATS, LOG and BLOB progress
//     are dropped and counted when the queue is full.
//   - Voice (Sink.Voice) may come from several goroutines at once; camera
//     frames (CameraSink) from one goroutine per watched sender.
//   - No lock is held while the Sink is called.
//   - Close waits until no Sink call is in flight; after it returns the Sink
//     is never called again, so the C side may free its context.
//   - A panic behind an exported function is recovered by Guard: the call
//     returns ErrPanic and the client gets a Log event with the stack.
//
// The pieces, one file each:
//
//	info.go       GET /api/v1/info (HTTPS, system trust or the TOFU pin)
//	trust.go      certificate checks: HTTPS (pins), QUIC (certHashes)
//	conn.go       WebTransport and relay sessions behind one interface
//	dial.go       the QUIC / relay race (web/src/net/dial.ts)
//	handshake.go  Hello, the signed transcript, Authenticate, the snapshot
//	session.go    readers, writers, forwarding, pings
//	reconnect.go  the connection loop, backoff, fatal codes, Connect & co.
//	failure.go    errors → Status (web/src/contracts/errors.ts)
//	voice.go      E2EE voice out and in
//	blob.go       blob get / put / cancel
//	camera.go     camera video: the API, the send side's life, the roster hook
//	camsend.go    the camera's 0x05 uplink streams
//	camview.go    watching cameras: the planner, viewers, 0x15 streams
//	camera/       the camera policy, ported from the web client (pure)
//	stats.go      the Stats event
//	events.go     the dispatcher
package libneo
