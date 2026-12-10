package bridge

import (
	"bufio"
	"slices"
	"time"

	e2eeclient "github.com/thenets/mumble-neo/server/internal/e2ee/client"
	"github.com/thenets/mumble-neo/server/internal/mumble/mumblewire"
	"github.com/thenets/mumble-neo/server/internal/opus"
	"github.com/thenets/mumble-neo/server/internal/opusnorm"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Voice crosses the bridge as follows.
//
// Classic → neo: a voice packet arrives on UDP (decrypted with the
// connection's OCB2 key) or in a UDPTunnel frame, in the client's packet
// format. Its Opus goes through an opusnorm.Normaliser, which turns any
// packet size the client uses into the 20 ms packets neo receivers take
// (passing 20 ms packets through untouched); each 20 ms packet is sealed
// by the e2ee client on the stream of the packet's target (0, a voice
// target 1-30, or 31 for loopback) and sent as a neo voice datagram,
// numbered in 10 ms units (+2 per frame, docs/protocol.md section 5). The
// end of a talk spurt (the terminator flag, or silence for spurtTimeout)
// flushes the normaliser and sends neo's terminator twice, 20 ms apart.
//
// Neo → classic: a voice datagram (or a frame on the voice fallback
// stream) is opened by the e2ee client, and its Opus goes to the classic
// client unchanged (Mumble plays 20 ms packets), with the context mapped
// to Mumble's and a frame number kept increasing per sender, over UDP when
// the client's UDP works or through the tunnel otherwise.

// spurtTimeout ends a classic talk spurt whose terminator was lost.
const spurtTimeout = 300 * time.Millisecond

// voiceIn is one classic voice packet for the voice goroutine.
type voiceIn struct{ a mumblewire.Audio }

// queueVoice hands a classic voice packet to the voice goroutine; under
// overload it is dropped, as a network would.
func (c *conn) queueVoice(a mumblewire.Audio) {
	a.Opus = slices.Clone(a.Opus)
	a.Positions = slices.Clone(a.Positions)
	select {
	case c.voiceIn <- voiceIn{a}:
	default:
	}
}

// tunnelPacket handles a UDPTunnel payload: voice, in the clear. Pings
// through the tunnel are not answered (murmur does not either).
func (c *conn) tunnelPacket(raw []byte) {
	p, err := mumblewire.DecodePacket(raw, c.format, mumblewire.ToServer)
	if err != nil || p.Kind != mumblewire.KindAudio {
		return
	}
	c.queueVoice(p.Audio)
}

// talker is the classic user's outgoing speech, owned by voiceLoop.
type talker struct {
	norm    *opusnorm.Normaliser
	bitrate int
	talking bool
	target  uint8
	seq     uint16
}

// voiceLoop normalises and sends the classic user's speech, one packet at
// a time in arrival order (a Normaliser is single-threaded).
func (c *conn) voiceLoop() {
	var t talker
	idle := time.NewTimer(time.Hour)
	idle.Stop()
	defer func() {
		idle.Stop()
		if t.norm != nil {
			t.norm.Close()
		}
	}()
	for {
		select {
		case <-c.ctx.Done():
			return
		case v := <-c.voiceIn:
			c.talk(&t, v.a)
			if t.talking {
				idle.Reset(spurtTimeout)
			}
		case <-idle.C:
			if t.talking {
				c.endSpurt(&t)
			}
		}
	}
}

func (c *conn) talk(t *talker, a mumblewire.Audio) {
	if a.TargetOrContext > uint32(wire.TargetLoopback) {
		return
	}
	target := uint8(a.TargetOrContext)
	if t.talking && target != t.target {
		c.endSpurt(t)
	}
	if len(a.Opus) == 0 {
		// A legacy terminator without audio.
		if a.Terminator && t.talking {
			c.endSpurt(t)
		}
		return
	}
	if !t.talking {
		// A new spurt: re-encode (if this client's packets need it) at
		// the bitrate it sends, within what the router lets through.
		if bps := c.bitrateOf(a.Opus); t.norm == nil || bps > t.bitrate*5/4 || bps < t.bitrate*4/5 {
			if t.norm != nil {
				t.norm.Close()
				t.norm = nil
			}
			n, err := opusnorm.New(bps)
			if err != nil {
				c.log.Warn("classic voice: no Opus normaliser", "err", err)
				return
			}
			t.norm, t.bitrate = n, bps
		}
		t.talking = true
	}
	t.target = target
	var pos *[3]float32
	if len(a.Positions) == 3 {
		pos = &[3]float32{a.Positions[0], a.Positions[1], a.Positions[2]}
	}
	frames, _ := t.norm.Push(a.Opus, a.FrameNumber) // a malformed packet is dropped; a libopus failure resets the stream
	for _, f := range frames {
		c.sendNeo(t.target, t.seq, f, false, pos)
		t.seq += 2
	}
	if a.Terminator {
		c.endSpurt(t)
	}
}

// bitrateOf estimates a classic packet's bitrate (Mumble encodes at a
// constant bitrate), capped at what fits the server's bandwidth limit.
func (c *conn) bitrateOf(pkt []byte) int {
	d, err := opus.Duration(pkt)
	if err != nil || d <= 0 {
		return int(c.reencBps.Load())
	}
	bps := int(float64(len(pkt)*8) / d.Seconds())
	return min(max(bps, 8000), int(c.reencBps.Load()))
}

// endSpurt flushes the normaliser and sends neo's terminator, twice (the
// second copy 20 ms later, against loss), with the next sequence number.
func (c *conn) endSpurt(t *talker) {
	for _, f := range t.norm.End() {
		c.sendNeo(t.target, t.seq, f, false, nil)
		t.seq += 2
	}
	target, seq := t.target, t.seq
	c.sendNeo(target, seq, nil, true, nil)
	time.AfterFunc(20*time.Millisecond, func() {
		if c.ctx.Err() == nil {
			c.sendNeo(target, seq, nil, true, nil)
		}
	})
	t.seq += 2
	t.talking = false
}

// sendNeo seals one frame and sends it as a neo voice datagram. A frame
// the e2ee client may not seal yet (ErrWait, just after someone left) is
// dropped, as an encoder's frame would be.
func (c *conn) sendNeo(target uint8, seq uint16, opusPkt []byte, terminator bool, pos *[3]float32) {
	sl, err := c.e2.Seal(target, e2eeclient.Outgoing{Type: wire.TypeVoice, Seq: seq, Terminator: terminator, Opus: opusPkt, Pos: pos})
	if err != nil {
		return
	}
	v := wire.ClientVoice{Target: target, Seq: seq, Terminator: terminator, Body: sl.Body}
	if sl.Pos != nil {
		v.HasPos = true
		copy(v.Pos[:], sl.Pos)
	}
	_ = c.neo.SendDatagram(v.AppendTo(make([]byte, 0, 4+wire.PositionSize+len(sl.Body))))
}

// ─── neo → classic ──────────────────────────────────────────────────────

func (c *conn) datagramLoop() {
	for {
		b, err := c.neo.ReceiveDatagram(c.ctx)
		if err != nil {
			return
		}
		c.neoVoice(b)
	}
}

// uniLoop serves the server's voice fallback streams (frames too large
// for a datagram).
func (c *conn) uniLoop() {
	for {
		s, err := c.neo.AcceptUniStream(c.ctx)
		if err != nil {
			return
		}
		c.wg.Go(func() {
			r := bufio.NewReader(s)
			if kind, err := wire.ReadStreamKind(r); err != nil || kind != wire.StreamVoiceDown {
				s.CancelRead(0)
				return
			}
			var buf []byte
			for {
				body, err := wire.ReadVoiceStreamBody(r, buf)
				if err != nil {
					return
				}
				buf = body
				c.neoVoice(slices.Clone(body))
			}
		})
	}
}

// neoVoice opens one s->c voice datagram (b is not used after: a held
// frame keeps it).
func (c *conn) neoVoice(b []byte) {
	if t, err := wire.DatagramType(b); err != nil || t != wire.TypeVoice {
		return // pings are not sent; screen share audio is not bridged
	}
	v, err := wire.ParseServerVoice(b)
	if err != nil {
		return
	}
	r := e2eeclient.Received{Type: wire.TypeVoice, Context: v.Context, Sender: v.Sender, Seq: v.Seq, Terminator: v.Terminator, Body: v.Body}
	if v.HasPos {
		r.Pos = v.Pos[:]
	}
	if o, st := c.e2.Open(r); st == e2eeclient.StatusOpened {
		c.deliver(o)
	}
}

// rxSender numbers one neo sender's frames for the classic client.
type rxSender struct {
	init    bool
	lastSeq uint16
	frame   uint64
	ended   bool
}

// advance maps a neo seq (10 ms units, 16 bits, restarting anywhere at a
// new spurt) to a Mumble frame number (10 ms units too, but never going
// backwards for a speaker: Mumble's jitter buffer orders by it).
func (s *rxSender) advance(seq uint16) uint64 {
	if s.init {
		if d := int16(seq - s.lastSeq); d > 0 && d <= 1000 {
			s.frame += uint64(d)
		} else if d != 0 {
			s.frame += 2
		}
	}
	s.init = true
	s.lastSeq = seq
	return s.frame
}

// terminatorOpus is the Opus sent in Mumble's terminator packet: a 20 ms
// mono frame of zero length, which a decoder conceals (a fade to silence).
// Neo's terminator carries no audio, but Mumble's protobuf format needs
// some.
var terminatorOpus = []byte{0xf8}

// deliver sends one opened neo frame to the classic client.
func (c *conn) deliver(o e2eeclient.Opened) {
	if o.Type != wire.TypeVoice {
		return
	}
	c.rxMu.Lock()
	s := c.rx[o.Sender]
	if s == nil {
		s = &rxSender{}
		c.rx[o.Sender] = s
	}
	if o.Terminator && s.ended && s.lastSeq == o.Seq {
		c.rxMu.Unlock()
		return // the terminator's second copy
	}
	frame := s.advance(o.Seq)
	s.ended = o.Terminator
	c.rxMu.Unlock()

	a := mumblewire.Audio{
		TargetOrContext: contextToMumble(o.Context),
		Sender:          o.Sender,
		FrameNumber:     frame,
		Opus:            o.Opus,
		Terminator:      o.Terminator,
	}
	if len(a.Opus) == 0 {
		a.Opus = terminatorOpus
	}
	if o.Pos != nil {
		a.Positions = o.Pos[:]
	}
	pkt, err := mumblewire.AppendAudio(nil, c.format, mumblewire.ToClient, &a)
	if err != nil {
		return
	}
	c.sendVoice(pkt)
}

// sendVoice sends a voice packet over UDP when the client's UDP works,
// else through the TCP tunnel.
func (c *conn) sendVoice(pkt []byte) {
	c.udpMu.Lock()
	addr, tunnel := c.udpAddr, c.tunnel
	c.udpMu.Unlock()
	if addr.IsValid() && !tunnel {
		c.cryptMu.Lock()
		out := c.crypt.Encrypt(nil, pkt)
		c.cryptMu.Unlock()
		c.g.udp.send(out, addr)
		return
	}
	if err := c.w.WriteFrame(mumblewire.TypeUDPTunnel, pkt); err != nil {
		c.close("write: " + err.Error())
	}
}
