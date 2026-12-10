package session

import (
	"encoding/binary"
	"math"
	"sync"
	"time"

	"github.com/thenets/mumble-neo/server/internal/wire"
)

// seqPerFrame is how far seq advances per voice frame: every frame is 20 ms
// and seq counts 10 ms units (docs/protocol.md §5).
const seqPerFrame = 2

// maxSeqGap is the largest forward seq jump counted as loss (5 s of
// frames). A bigger jump is a new talk spurt whose terminator was lost, not
// 250 lost frames.
const maxSeqGap = 500

// rateTau is the time constant of the inbound byte-rate EWMA.
const rateTau = time.Second

// voiceStats keeps one sender's inbound voice counters: frames lost to
// sequence gaps in its datagrams and its byte rate. Safe for concurrent use
// (the datagram reader, the fallback stream reader and the actor's Stats).
type voiceStats struct {
	mu   sync.Mutex
	have bool // last is valid (inside a talk spurt)
	last uint16
	lost uint32

	rate float64 // bytes per second, EWMA with time constant rateTau
	at   time.Time
}

// datagram accounts one c->s voice datagram: its bytes, and any frames
// missing between it and the previous one of the same talk spurt (u16
// serial arithmetic, seqPerFrame per frame). Late or duplicate datagrams
// are not counted either way; a terminator ends the spurt, so the next one
// may start at any seq.
func (v *voiceStats) datagram(b []byte, now time.Time) {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.addLocked(len(b), now)
	if len(b) < 4 {
		return
	}
	seq := binary.BigEndian.Uint16(b[2:4])
	if v.have {
		switch d := int16(seq - v.last); {
		case d > seqPerFrame && d <= maxSeqGap:
			v.lost += uint32((d - 1) / seqPerFrame)
			v.last = seq
		case d > 0 || d < -maxSeqGap:
			v.last = seq
		}
	} else {
		v.last = seq
	}
	v.have = b[0]&wire.FlagTerminator == 0
}

// bytes accounts a voice body that did not come as a datagram (fallback
// stream): it counts toward the byte rate only, streams do not lose frames.
func (v *voiceStats) bytes(n int, now time.Time) {
	v.mu.Lock()
	v.addLocked(n, now)
	v.mu.Unlock()
}

func (v *voiceStats) decayLocked(now time.Time) {
	if !v.at.IsZero() {
		if dt := now.Sub(v.at); dt > 0 {
			v.rate *= math.Exp(-dt.Seconds() / rateTau.Seconds())
		} else {
			return // never move the clock back
		}
	}
	v.at = now
}

func (v *voiceStats) addLocked(n int, now time.Time) {
	v.decayLocked(now)
	v.rate += float64(n) / rateTau.Seconds()
}

// snapshot returns the frames lost so far and the current byte rate.
func (v *voiceStats) snapshot(now time.Time) (lost, bytesPerSec uint32) {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.decayLocked(now)
	return v.lost, uint32(min(math.Round(v.rate), math.MaxUint32))
}
