package monitor

import "sync/atomic"

// Kind is a kind of session traffic.
type Kind uint8

// The traffic kinds, as ServerStatusNetwork.kinds names them.
const (
	KindVoice Kind = iota
	KindShareVideo
	KindShareAudio
	KindControl
	KindBlob
	KindCameraVideo
	NumKinds
)

var kindNames = [NumKinds]string{"voice", "share-video", "share-audio", "control", "blobs", "camera-video"}

// String is the kind's name in ServerStatus.
func (k Kind) String() string {
	if k < NumKinds {
		return kindNames[k]
	}
	return "unknown"
}

// Counters are one session's traffic counters. The session layer updates
// them on its hot paths (one atomic add per frame, no lock); the sampler
// reads them once a second. A nil *Counters ignores every call.
type Counters struct {
	in, out     [NumKinds]atomic.Uint64
	dgIn, dgOut atomic.Uint64 // the datagram part of in / out
	// framesOut counts voice and share audio frames handed to the
	// session's transport; dropped those it refused (datagram error,
	// fallback queue full).
	framesOut, dropped atomic.Uint64
}

// In counts n bytes of kind k read from a stream.
func (c *Counters) In(k Kind, n int) {
	if c != nil && n > 0 {
		c.in[k].Add(uint64(n))
	}
}

// Out counts n bytes of kind k written to a stream.
func (c *Counters) Out(k Kind, n int) {
	if c != nil && n > 0 {
		c.out[k].Add(uint64(n))
	}
}

// DatagramIn counts one received datagram of n bytes.
func (c *Counters) DatagramIn(k Kind, n int) {
	if c != nil {
		c.in[k].Add(uint64(n))
		c.dgIn.Add(uint64(n))
	}
}

// DatagramOut counts one sent voice or share audio datagram of n bytes.
func (c *Counters) DatagramOut(k Kind, n int) {
	if c != nil {
		c.out[k].Add(uint64(n))
		c.dgOut.Add(uint64(n))
		c.framesOut.Add(1)
	}
}

// FrameOut counts one voice or share audio frame of n bytes queued on the
// fallback stream.
func (c *Counters) FrameOut(k Kind, n int) {
	if c != nil {
		c.out[k].Add(uint64(n))
		c.framesOut.Add(1)
	}
}

// Dropped counts one voice or share audio frame the transport refused.
func (c *Counters) Dropped() {
	if c != nil {
		c.dropped.Add(1)
	}
}

// totals is a plain copy of Counters.
type totals struct {
	in, out            [NumKinds]uint64
	dgIn, dgOut        uint64
	framesOut, dropped uint64
}

func (c *Counters) load() totals {
	var t totals
	for k := range NumKinds {
		t.in[k] = c.in[k].Load()
		t.out[k] = c.out[k].Load()
	}
	t.dgIn, t.dgOut = c.dgIn.Load(), c.dgOut.Load()
	t.framesOut, t.dropped = c.framesOut.Load(), c.dropped.Load()
	return t
}

func (t *totals) add(o totals) {
	for k := range NumKinds {
		t.in[k] += o.in[k]
		t.out[k] += o.out[k]
	}
	t.dgIn += o.dgIn
	t.dgOut += o.dgOut
	t.framesOut += o.framesOut
	t.dropped += o.dropped
}

// sub is t - prev, each counter clamped at 0.
func (t totals) sub(prev totals) totals {
	d := func(a, b uint64) uint64 {
		if a < b {
			return 0
		}
		return a - b
	}
	var o totals
	for k := range NumKinds {
		o.in[k] = d(t.in[k], prev.in[k])
		o.out[k] = d(t.out[k], prev.out[k])
	}
	o.dgIn, o.dgOut = d(t.dgIn, prev.dgIn), d(t.dgOut, prev.dgOut)
	o.framesOut, o.dropped = d(t.framesOut, prev.framesOut), d(t.dropped, prev.dropped)
	return o
}

func (t totals) sumIn() (n uint64) {
	for _, v := range t.in {
		n += v
	}
	return n
}

func (t totals) sumOut() (n uint64) {
	for _, v := range t.out {
		n += v
	}
	return n
}

// Events are server-wide event counters other packages bump.
type Events struct {
	// RateLimited: control requests answered RATE_LIMITED.
	RateLimited atomic.Uint64
	// VoiceOverBandwidth: voice frames the router refused for
	// -max-bandwidth.
	VoiceOverBandwidth atomic.Uint64
	// AuthFailed: joins refused for a bad signature, a wrong password, an
	// invalid link code or registered-only.
	AuthFailed atomic.Uint64
	// Banned: joins refused because of a ban.
	Banned atomic.Uint64
	// SlowConsumer: sessions whose control queue overflowed.
	SlowConsumer atomic.Uint64
}
