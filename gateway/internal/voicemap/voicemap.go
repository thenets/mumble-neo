// Package voicemap assigns simultaneous speakers to a fixed number of transport
// slots.
//
// A browser can only render one Opus stream per RTP stream, and Mumble produces
// one stream per talking user, so something has to map N speakers onto a fixed
// number of output streams. This package is that something, and it is
// deliberately just bookkeeping: no audio is decoded, mixed or re-encoded. Each
// slot carries exactly one speaker's untouched Opus frames.
//
// See transport.Transport for why bitstream multiplexing is not an option.
package voicemap

import (
	"sort"
	"sync"
	"time"
)

// DefaultSlots is how many simultaneous speakers we plan for. Four covers a busy
// conversation without leaving the browser decoding an unreasonable number of
// streams, and matches what a conference with a dozen participants tends to peak
// at in practice.
const DefaultSlots = 4

// hold is how long a speaker keeps their slot after going quiet.
//
// It must be long enough to cover a pause mid-sentence, and short enough that a
// slot frees up promptly when someone actually leaves. Two seconds is the usual
// compromise for a voice UI.
const hold = 2 * time.Second

// Assignment maps speaker sessions to slots.
//
// The zero value is not usable; call New.
type Assignment struct {
	slots int

	mu sync.Mutex
	// order preserves allocation order so the oldest claim is evicted first.
	order []uint32
	// slotOf is the inverse of order: speaker session to slot index.
	slotOf map[uint32]int
	// lastSeen is the last time each speaker produced a frame.
	lastSeen map[uint32]time.Time
	// now is injectable for tests.
	now func() time.Time
}

// New creates an assignment with the given number of slots.
func New(slots int) *Assignment {
	if slots <= 0 {
		slots = DefaultSlots
	}
	return &Assignment{
		slots:    slots,
		slotOf:   make(map[uint32]int, slots),
		lastSeen: make(map[uint32]time.Time, slots),
		now:      time.Now,
	}
}

// Slots reports the slot count.
func (a *Assignment) Slots() int { return a.slots }

// Claim returns the slot for a speaker, allocating or reclaiming one as needed.
//
// Call it for every frame received; calling it repeatedly for one speaker is
// cheap and is the intended usage, since it is also what refreshes the
// keep-alive.
func (a *Assignment) Claim(session uint32) int {
	a.mu.Lock()
	defer a.mu.Unlock()

	now := a.now()
	a.lastSeen[session] = now

	if slot, ok := a.slotOf[session]; ok {
		return slot
	}

	a.expireLocked(now)

	// Prefer a free slot before evicting an active speaker.
	used := make(map[int]struct{}, len(a.slotOf))
	for _, s := range a.slotOf {
		used[s] = struct{}{}
	}
	for i := 0; i < a.slots; i++ {
		if _, taken := used[i]; !taken {
			a.assignLocked(session, i)
			return i
		}
	}

	// Full: evict the speaker who spoke longest ago.
	victimSlot := -1
	var oldest time.Time
	for _, s := range a.order {
		if victimSlot == -1 || a.lastSeen[s].Before(oldest) {
			oldest = a.lastSeen[s]
			victimSlot = a.slotOf[s]
		}
	}
	if victimSlot < 0 {
		// Unreachable: every slot being used implies order is non-empty.
		return 0
	}
	a.assignLocked(session, victimSlot)
	return victimSlot
}

// assignLocked places a speaker in a slot, evicting whoever was there.
//
// Every index that mentions the previous holder has to be cleaned. Leaving the
// stale entry in slotOf is a slow leak: the map keeps growing past Slots() and
// eviction starts choosing victims that no longer hold anything.
func (a *Assignment) assignLocked(session uint32, slot int) {
	if old, ok := a.slotOf[session]; ok && old != slot {
		delete(a.slotOf, session)
		a.removeFromOrderLocked(session)
	}
	if previous, ok := a.slotForLocked(slot); ok && previous != session {
		delete(a.slotOf, previous)
		delete(a.lastSeen, previous)
		a.removeFromOrderLocked(previous)
	}
	a.slotOf[session] = slot
	a.order = append(a.order, session)
}

// slotForLocked finds which speaker currently holds a slot.
func (a *Assignment) slotForLocked(slot int) (uint32, bool) {
	for s, sl := range a.slotOf {
		if sl == slot {
			return s, true
		}
	}
	return 0, false
}

func (a *Assignment) removeFromOrderLocked(session uint32) {
	for i, s := range a.order {
		if s == session {
			a.order = append(a.order[:i], a.order[i+1:]...)
			return
		}
	}
}

// expireLocked releases slots whose speaker has been quiet for longer than hold.
func (a *Assignment) expireLocked(now time.Time) {
	cutoff := now.Add(-hold)
	for _, s := range append([]uint32(nil), a.order...) {
		if a.lastSeen[s].Before(cutoff) {
			delete(a.slotOf, s)
			delete(a.lastSeen, s)
			a.removeFromOrderLocked(s)
		}
	}
}

// Active returns the speakers currently holding a slot, sorted by session, for
// diagnostics.
func (a *Assignment) Active() []uint32 {
	a.mu.Lock()
	defer a.mu.Unlock()
	out := make([]uint32, 0, len(a.slotOf))
	for s := range a.slotOf {
		out = append(out, s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

// Release frees a speaker's slot, e.g. when they disconnect.
func (a *Assignment) Release(session uint32) {
	a.mu.Lock()
	defer a.mu.Unlock()
	delete(a.slotOf, session)
	delete(a.lastSeen, session)
	a.removeFromOrderLocked(session)
}
