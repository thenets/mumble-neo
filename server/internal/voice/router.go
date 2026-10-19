package voice

import (
	"errors"
	"sync"
	"time"

	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/opus"
	"github.com/mumble-neo/server/internal/wire"
)

// Wave 1 (agent 5: voice) owns this file.

// numVariants: five contexts (normal, shout, whisper, listen, loopback) times
// with / without position.
const numVariants = 10

// slotSize fits any relay of a body up to wire.MaxVoiceBody: the target byte
// becomes the context byte and the sender varint adds at most 5 bytes.
const slotSize = wire.MaxVoiceBody + 8

// scratch holds the outbound buffers of one Route call: one per (context,
// keep-position) variant, built at most once and shared by every recipient
// of that variant.
type scratch struct {
	built uint16
	out   [numVariants][]byte
	mem   [numVariants * slotSize]byte
}

var scratchPool = sync.Pool{New: func() any {
	s := new(scratch)
	for i := range s.out {
		s.out[i] = s.mem[i*slotSize : i*slotSize : (i+1)*slotSize]
	}
	return s
}}

func variant(ctx uint8, keep bool) int {
	var v int
	switch ctx {
	case wire.ContextNormal:
		v = 0
	case wire.ContextShout:
		v = 1
	case wire.ContextWhisper:
		v = 2
	case wire.ContextListen:
		v = 3
	default:
		v = 4
	}
	if keep {
		v += 5
	}
	return v
}

func (s *scratch) get(v *wire.ClientVoice, ctx uint8, sender model.SessionID, keep bool) []byte {
	keep = keep && v.HasPos
	i := variant(ctx, keep)
	if s.built&(1<<i) == 0 {
		s.out[i] = wire.AppendRelay(s.out[i][:0], v, ctx, uint32(sender), keep)
		s.built |= 1 << i
	}
	return s.out[i]
}

// Route parses one c->s voice body from session from (a datagram, or a body
// read off the 0x03 fallback stream), checks it, charges the sender's
// bandwidth bucket, rewrites it into an s->c body for each recipient and
// hands it to the recipient's Sink: as a datagram when it fits the sink's
// limit (and wire.MaxVoiceDatagram), otherwise on the fallback stream, and
// also on the fallback stream when the datagram is refused as too large.
//
// Checks, in order: wire format (wire errors), sender known
// (ErrUnknownSender), sender not muted / self-muted / deafened / self-deafened /
// suppressed (ErrCannotTransmit), payload a 10 or 20 ms Opus packet, or
// empty with the terminator flag (ErrBadOpus), target defined
// (ErrNoSuchTarget), bandwidth (ErrBandwidth). Target 0 reaches the sender's
// channel, linked channels where the sender has Speak and their listeners;
// 1..30 the prebuilt voice target; 31 the sender only (ContextLoopback, with
// its position). The sender and deafened sessions never receive; positions
// survive only between equal non-empty plugin contexts.
//
// Sink errors are counted (Stats.SendErrors) and not returned. Route does not
// allocate.
func (r *Router) Route(from model.SessionID, body []byte) error {
	r.received.Add(1)
	v, err := wire.ParseClientVoice(body)
	if err != nil {
		r.malformed.Add(1)
		return err
	}
	snap := r.snap.Load()
	si, ok := snap.lookup(from)
	if !ok {
		r.unknown.Add(1)
		return ErrUnknownSender
	}
	e := &snap.entries[si]
	if !e.canTransmit {
		r.muted.Add(1)
		return ErrCannotTransmit
	}
	if len(v.Opus) > 0 || !v.Terminator {
		d, err := opus.Duration(v.Opus)
		if err != nil || (d != 10*time.Millisecond && d != 20*time.Millisecond) {
			r.badOpus.Add(1)
			return ErrBadOpus
		}
	}
	var list []recipient
	if v.Target != wire.TargetLoopback {
		if list, err = e.list(v.Target); err != nil {
			r.noTarget.Add(1)
			return err
		}
	}
	if e.bucket != nil && !e.bucket.allow(len(body)+PacketOverhead, r.clock()) {
		r.bwDrop.Add(1)
		return ErrBandwidth
	}

	s := scratchPool.Get().(*scratch)
	s.built = 0
	var sent, fell, failed uint64
	if v.Target == wire.TargetLoopback {
		if e.sink != nil {
			fb, err := deliver(e.sink, s.get(&v, wire.ContextLoopback, from, true))
			sent, fell, failed = tally(fb, err)
		}
	} else {
		for _, rc := range list {
			if int(rc.idx) == si {
				continue
			}
			d := &snap.entries[rc.idx]
			if d.sink == nil {
				continue
			}
			fb, err := deliver(d.sink, s.get(&v, rc.ctx, from, e.pctx != 0 && d.pctx == e.pctx))
			a, b, c := tally(fb, err)
			sent, fell, failed = sent+a, fell+b, failed+c
		}
	}
	scratchPool.Put(s)
	if sent != 0 {
		r.forwarded.Add(sent)
	}
	if fell != 0 {
		r.fallback.Add(fell)
	}
	if failed != 0 {
		r.sendErrors.Add(failed)
	}
	return nil
}

func (r *Router) clock() int64 {
	if r.now != nil {
		return r.now()
	}
	return monoNow()
}

func tally(fallback bool, err error) (sent, fell, failed uint64) {
	if err != nil {
		return 0, 0, 1
	}
	if fallback {
		return 1, 1, 0
	}
	return 1, 0, 0
}

// deliver sends b to one sink, choosing datagram or fallback stream.
func deliver(k Sink, b []byte) (fallback bool, err error) {
	limit := k.MaxDatagramSize()
	if limit > wire.MaxVoiceDatagram {
		limit = wire.MaxVoiceDatagram
	}
	if len(b) <= limit {
		err := k.SendDatagram(b)
		if err == nil || !errors.Is(err, ErrDatagramTooLarge) {
			return false, err
		}
	}
	return true, k.SendFallback(b)
}
