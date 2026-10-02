package relay

import (
	"errors"
	"fmt"
	"sync"

	"github.com/mumble-neo/gateway/poc/screenshare/payload"
)

// errIncomplete means the frame is still arriving.
var errIncomplete = errors.New("relay: frame is not complete yet")

// reassembler rebuilds frames from plugin message chunks.
//
// It is a separate type with no dependency on a Mumble server so that the
// partial-frame logic -- the fiddliest part of the receiver -- can be tested
// exhaustively without one.
//
// # Policy
//
// At most one frame is in flight. A chunk belonging to a different frame than
// the one being assembled discards the partial frame rather than queueing it.
//
// That is deliberate. Frames arrive over an ordered, reliable TCP control
// channel, so the only reason to abandon one is that its remaining chunks will
// never arrive, which happens when the sender's rate limit suppressed them.
// Queueing instead would convert the server's rate limit into growing latency,
// which for video is much worse than a missing frame.
type reassembler struct {
	mu sync.Mutex

	pendingSeq uint16
	pending    [][]byte
	pendingSet bool
	received   int
	expect     int

	// Counters, read by the relay for /stats.
	completed uint64
	abandoned uint64
}

// Add feeds one decoded chunk in.
//
// It returns a frame when the chunk completes one, and errIncomplete otherwise.
// A malformed chunk is an error the caller logs and drops.
func (a *reassembler) Add(c payload.Chunk) (payload.Frame, error) {
	a.mu.Lock()
	defer a.mu.Unlock()

	if a.pendingSet && c.Chunk.Sequence != a.pendingSeq {
		// A different frame is in progress, so the old one will never complete.
		a.abandoned++
		a.discardLocked()
	}

	if !a.pendingSet {
		a.pendingSeq = c.Chunk.Sequence
		a.expect = int(c.Chunk.Count)
		a.pending = make([][]byte, a.expect)
		a.received = 0
		a.pendingSet = true
	}

	// Position by index so a reordered or repeated chunk cannot corrupt the run.
	if int(c.Chunk.Index) >= len(a.pending) {
		return payload.Frame{}, fmt.Errorf("relay: chunk index %d is outside the declared count %d",
			c.Chunk.Index, a.expect)
	}
	if a.pending[c.Chunk.Index] != nil {
		// A duplicate is expected when the relay is fed the same chunk twice,
		// which can happen across a reconnect. Ignoring it is correct.
		return payload.Frame{}, errIncomplete
	}

	a.pending[c.Chunk.Index] = marshalChunk(c)
	a.received++

	// Count what has actually arrived, not the slice length. An earlier version
	// compared len(pending) against the chunk count, which is always equal after
	// the first chunk because the slice is pre-sized -- so every multi-chunk
	// frame was declared complete on its first chunk and then failed to join.
	if a.received < a.expect {
		return payload.Frame{}, errIncomplete
	}

	parts := a.pending
	a.discardLocked()
	a.completed++

	return payload.Join(parts)
}

func (a *reassembler) discardLocked() {
	a.pending = nil
	a.pendingSet = false
	a.received = 0
	a.expect = 0
}

// Counts reports completed and abandoned frames.
func (a *reassembler) Counts() (completed, abandoned uint64) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.completed, a.abandoned
}

// Reset clears the partial frame and the counters.
func (a *reassembler) Reset() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.discardLocked()
	a.completed = 0
	a.abandoned = 0
}

// marshalChunk re-encodes a decoded chunk so the raw bytes can be handed to
// payload.Join, which parses them again. Round-tripping through Marshal keeps
// Join honest: it only ever sees bytes of the same shape a real receiver would.
func marshalChunk(c payload.Chunk) []byte {
	b, err := payload.Marshal(c)
	if err != nil {
		// Cannot happen for a chunk that just decoded, but returning the zero
		// slice would surface as a confusing join failure rather than the real
		// reason, so encode a single byte to keep the shape valid.
		return []byte{0}
	}
	return b
}
