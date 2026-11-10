// Package libneo is the pure-Go half of the native macOS client's protocol
// core. server/cmd/libneo wraps it as a C library (a c-archive the Swift app
// links through LibNeo.xcframework); everything that can be tested without
// cgo lives here, behind the Sink interface the cgo layer implements.
//
// The C ABI's rules, which this package enforces:
//
//   - Every input buffer is copied before the call returns; buffers handed to
//     the Sink are valid only for the duration of the call.
//   - Events (Sink.Event) come from one dispatcher goroutine per client, in
//     order, through a bounded queue of EventQueueSize. When it is full the
//     event is dropped and counted, and a Log event reports the count once
//     the queue drains.
//   - Voice (Sink.Voice) may come from several goroutines at once.
//   - No lock is held while the Sink is called.
//   - Close waits until no Sink call is in flight; after it returns the Sink
//     is never called again, so the C side may free its context.
//   - A panic behind an exported function is recovered by Guard: the call
//     returns ErrPanic and the client gets a Log event with the stack.
//
// Phase 0 implements the client lifecycle, the dispatcher, logging and the
// echo the hello app shows; connecting, sending, voice and blobs return
// ErrNotImplemented until the facade lands (see the macOS client plan).
package libneo
