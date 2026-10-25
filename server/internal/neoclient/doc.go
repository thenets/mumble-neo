// Package neoclient is a Go WebTransport client that behaves like the web
// client, for integration tests and tooling. It dials the session URL
// pinning the QUIC certificate hashes from /api/v1/info (with the browser's
// serverCertificateHashes rules: ECDSA, at most 14 days), opens the control
// stream, signs the handshake transcript exactly like WebCrypto (ECDSA
// P-256, P1363 r||s via identity.SignP1363), mirrors the snapshot and every
// delta, logs every ServerMessage, and sends/receives voice datagrams
// carrying voiceprobe frames so audio paths can be asserted byte for byte.
//
// Several helpers carry comments explaining the real bugs they exist to
// catch; keep them.
//
// Connecting
//
//	Dial(ctx, url, Options) (*Client, error)  *RejectError / *HTTPError / *CloseError on failure
//	Join(t, url, Options) *Client             handshake must succeed; closes at cleanup and
//	                                          fails the test on protocol contract violations
//	JoinRejected(t, url, Options) *RejectError
//	Options{Name, Password, Key (nil = fresh), CertHashes | RootCAs | InsecureSkipVerify,
//	        Origin, Tokens, AdminToken, LinkCode, NoDatagrams, Authority, ProtoMajor,
//	        IdleTimeout, KeepAlive, ProbeID, AllowViolations, Logf, …}
//	Close(), Closed(), CloseErr() *CloseError{Code, Remote, IdleTimeout()}, AwaitClose(within)
//
// A rejection is recognised from the Reject frame or, if the session close
// overtook it, from the close code 100+reason alone.
//
// Requests
//
//	Send(body) (req, error)                    any ClientMessage member, fresh req, no wait
//	Request(ctx, body) (*pb.ServerMessage, error)  waits for the typed reply or Result;
//	                                           a non-OK Result is also a *ResultError
//	Call[T](ctx, c, body) (T, error)           typed reply, e.g. Call[*pb.Pong]
//	CodeOf(err) pb.Code
//	SendNoReply, SendRaw (bytes on the control stream), Ping, DatagramPing
//	JoinChannel, SetSelf, Chat, AwaitChat
//
// Messages (all buffered from connect on: a test may await something that
// arrived during setup -- the alternative is every test re-implementing its
// own buffer and getting the race wrong)
//
//	Wait[T](c, within, pred) / Await[T](t, c, within, pred)    newest match, waiting if needed;
//	                                           on close, checks once more (the awaited
//	                                           message may be why it closed)
//	WaitSince / AwaitSince(…, mark, …)         oldest match at or after c.Mark(): a session
//	                                           that already reported one problem must not
//	                                           satisfy a wait for the next one
//	ExpectNone[T](t, c, within, pred)          fails if one is already buffered or arrives in
//	                                           the window (a test cannot pass by simply not
//	                                           having looked yet); ExpectNoneSince
//	Latest[T], All[T], Count[T], Messages(since), Seen()
//	T may be *pb.ServerMessage to match envelopes.
//
// State (the mirror the web client's reducer would hold)
//
//	State() *State (deep copy), Self, Session, User, UserNamed, Channel, ChannelNamed
//	WaitState(within, pred) / AwaitState(t, …), WaitUser(name), WaitGone(name)
//	Violations(): state_version not increasing, deltas without one, unknown
//	ids, children removed after parents, …
//
// Voice
//
//	SendVoice(target, seq, payload, VoiceFlags{Terminator, Pos, Stream})
//	    datagram, or the 0x03 fallback stream when NoDatagrams, oversize or forced
//	SendProbe(target), StartAudio(target) (every 20 ms), StopAudio() (two terminators), Sent()
//	Frames(from), AudioCount(from), AudioSenders(), VoiceStats()
//	WaitAudio / AwaitAudio(t, from, within)    *that speaker's* frame arriving -- the
//	                                           assertion the suite is built around; the frame
//	                                           carries Context (normal/shout/whisper/listen/
//	                                           loopback), Seq, Pos and whether it came on 0x13
//	AwaitProbe(t, from, probeID, within)       an intact voiceprobe frame: byte-exact delivery
//	WaitNewAudio(from, baseline, within)
//	ExpectNoNewAudioFrom(t, from, baseline, within)
//	    the baseline is the whole point: audio is continuous, so a cumulative
//	    count includes what was legitimately heard before isolation began, and
//	    a snapshot alone passes on the first poll before anything could arrive
//	SettledFrom(from, within)                  count once it stopped changing for 500 ms:
//	    routing changes are not instantaneous; waiting for quiescence separates
//	    "still arriving" (a leak) from "draining" (a short tail)
//	IsTalking(from)
//
// End-to-end encrypted voice (Options.E2ee: the internal/e2ee/client state
// machine runs on the session, keys and rekeys like the web client)
//
//	SendEncrypted(target, seq, opus, terminator, pos)  sealed under target's stream key;
//	                                           e2eeclient.ErrWait right after a removal
//	Decrypted(from), WaitDecrypted(from, baseline, within)   frames that opened, held ones
//	                                           included once their key arrived
//	E2ee() *e2eeclient.Client                  SetVoiceTarget, Stats, Seal/Open by hand
//
// Blobs
//
//	BlobGet(ctx, hash) (*pb.BlobHeader, []byte, error)   stream 0x01, hash-checked
//	BlobPut(ctx, purpose, targetID, mime, data) (*pb.Result, error)   stream 0x02
//	BlobPutRaw(ctx, *pb.BlobPut, data)                   lie about size/hash
//
// internal/fakeserver is a minimal server on webtransport-go used to test this
// package; it is not the reference server.
package neoclient
