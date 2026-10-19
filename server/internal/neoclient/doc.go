// Package neoclient is a Go WebTransport client that behaves like the web
// client, for integration tests and tooling: it dials the session URL
// pinning the QUIC certificate hashes from /api/v1/info, opens the control
// stream, signs the handshake transcript exactly like WebCrypto (ECDSA P-256,
// P1363 r||s via identity.SignP1363), keeps a log of every ServerMessage, and
// sends/receives voice datagrams carrying voiceprobe frames so audio paths
// can be asserted byte for byte.
//
// Wave 1 (agent 4: identity/ neoclient/ voiceprobe/ netimpair/) owns this
// package.
//
// TODO(Wave 1) reference: the assertion API of the deleted
// gateway/internal/browserpeer (a Pion WebRTC + websocket peer) that the old
// integration suite was built on. Rebuild the same ideas on the new wire;
// the reasoning comments are kept because they explain real bugs those
// helpers prevent.
//
//	Join(t, url, id byte, opts) *Peer        handshake must succeed (t.Fatal otherwise)
//	JoinRejected(t, url, id, opts) *Peer     handshake may fail; inspect with AwaitServerError
//	Options{Name, Password, Origin, Timeout (default 15s), KeepSendingAudio, Payload func(seq) []byte}
//	    Payload replaces the byte-pattern codec for interop tests that need
//	    real Opus: asserting a byte pattern survived proves the path moved
//	    bytes, not that anybody could play them.
//
//	Messages (all buffered from connect on; a test may await something that
//	arrived during setup -- the alternative is every test re-implementing its
//	own buffer and getting the race wrong):
//	Await(typ, within...) *msg     newest message of a type, waiting if needed; on close,
//	                               check once more (the awaited message may be why it closed)
//	ExpectNone(typ, within)        fail if one is already buffered or arrives in the window
//	                               (a test cannot pass by simply not having looked yet)
//	Latest(typ), Count(typ), Len(), Seen() (types in order, for failure messages)
//	Errors(), ErrorsSince(n), AwaitError(since, within), AwaitServerError(within)
//	    the index matters: a session that already reported one problem must
//	    not satisfy a wait for the next one
//	SendUnknown(...)               forward-compat: unknown messages must be tolerated
//	Closed(), Close()              Close tears down like a closing tab
//
//	Roster: Self(), Users() (excluding self), UserNamed(name), HasUser(name),
//	WaitUser(name, within), WaitGone(name, within), Sessions(), AllChannels(),
//	Talking(), IsTalking(name)
//	Chat: Chat(text, channel), Chats(), AwaitChatContaining(substr, within),
//	ChatContaining(substr), ExpectChatAbsent(substr, within)
//	Actions: JoinChannel(id), Mute(on), Deaf(on), Ping(), AwaitStats(within)
//
//	Audio (frames identified by voiceprobe: byte 1 = sender peer id):
//	StartAudio()                   one frame every 20 ms until Close
//	SendAudio()                    the next frame; Sent() counts them
//	SetFrameFunc / SetFrameIDFunc  codec injection, so neoclient need not import voiceprobe
//	AwaitAudio(from, within)       *that speaker's* bytes arriving -- the assertion
//	                               the suite is built around (newest-first)
//	AudioCount(from)               cumulative count from a speaker
//	ExpectNoNewAudioFrom(from, baseline, within)
//	    the baseline is the whole point: audio is continuous, so a cumulative
//	    count includes what was legitimately heard before isolation began, and
//	    a snapshot alone passes on the first poll before anything could arrive
//	SettledFrom(from, within)      count once it stopped changing for 500 ms:
//	    routing changes are not instantaneous; waiting for quiescence separates
//	    "still arriving" (a leak) from "draining" (a short tail)
//
// New on this wire (not in browserpeer): voice context and sender come from
// the s->c datagram header, so AwaitAudio should also report the context
// (normal/shout/whisper/listen/loopback); SendVoice(target, pos) selects the
// target byte; a fallback-stream mode (Options.NoDatagrams) exercises 0x03/0x13.
package neoclient
