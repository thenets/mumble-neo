package video

import (
	"sync"
	"sync/atomic"
	"time"
)

// link is what the forwarders of one viewer share: its connection. A
// viewer of a camera grid has one forwarder per camera (and maybe one more
// for a screen share), each adapting on its own; left alone, every one of
// them would probe upward after its own calm period as if it had the link
// to itself, and a link that can carry one more rung would get several at
// once. The link coordinates them cheaply (docs/protocol.md section 12,
// "Per-viewer adaptation"):
//
//   - A down step of any of them is congestion on the shared link: it
//     restarts the calm period of every forwarder of the viewer (up()
//     counts lastDown like its own).
//   - Up steps are serialised: at most one per Tuning.UpLinkGap for the
//     whole viewer, so one probe's effect is seen (a down step) before the
//     next.
//   - The bytes all of them hold queued are bounded by limit (twice the
//     largest single queue bound): a push that would take the viewer past
//     it overflows like a full queue of its own.
//
// With one forwarder (a viewer of one screen share) every rule is already
// implied by the forwarder's own: its behaviour does not change.
//
// The link's own fields are guarded by mu, taken inside a forwarder's mu
// (never the other way round); members and limit are replaced by Publish.
type link struct {
	mu       sync.Mutex
	lastDown time.Time
	lastUp   time.Time

	members atomic.Pointer[[]*forwarder]
	limit   atomic.Int64
}

// setMembers replaces the link's forwarders (Publish) and its queue bound.
func (l *link) setMembers(m []*forwarder) {
	lim := 0
	for _, f := range m {
		lim = max(lim, f.limit)
	}
	l.limit.Store(int64(2 * lim))
	l.members.Store(&m)
}

// queued is the bytes the link's forwarders hold queued (each one's last
// published count; see forwarder.unlock).
func (l *link) queued() int64 {
	var n int64
	if m := l.members.Load(); m != nil {
		for _, f := range *m {
			n += f.qbytes.Load()
		}
	}
	return n
}

// over reports whether n more bytes take the viewer past the link's bound.
// A nil link (a forwarder made outside Publish) has none.
func (l *link) over(n int) bool {
	if l == nil {
		return false
	}
	lim := l.limit.Load()
	return lim > 0 && l.queued()+int64(n) > lim
}

// down records a down step of one of the link's forwarders.
func (l *link) down(now time.Time) {
	if l == nil {
		return
	}
	l.mu.Lock()
	if now.After(l.lastDown) {
		l.lastDown = now
	}
	l.mu.Unlock()
}

// tryUp reports whether a forwarder calm since calm may step up now: no
// down step of another forwarder of the viewer since calm, and no up step
// of any within gap. When it may, the up step is recorded.
func (l *link) tryUp(now, calm time.Time, wait, gap time.Duration) bool {
	if l == nil {
		return true
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.lastDown.After(calm) && now.Sub(l.lastDown) < wait {
		return false
	}
	if !l.lastUp.IsZero() && now.Sub(l.lastUp) < gap {
		return false
	}
	l.lastUp = now
	return true
}
