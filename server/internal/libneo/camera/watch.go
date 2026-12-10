package camera

import (
	"github.com/thenets/mumble-neo/server/internal/pb"
)

// WatchPlanner is web/src/video/cameraWatch.ts's CameraWatchPlanner: the
// host hands over the whole wanted set (camera user -> cap) whenever it
// changes; the planner knows what the server has applied and works out the
// CameraWatch batches that take it there, one request at a time.
//
//   - A camera is subscribed only while it is wanted and live; an applied
//     one that is no longer both is unsubscribed (unsubscribes first).
//   - A wanted camera whose cap changed gets a watch entry with the new cap.
//   - At most MaxBatch entries per CameraWatch.
//   - A failure applies nothing and names the first failing entry's
//     session: that camera is set aside (refused) and the batch goes again
//     without it; it is tried again when its camera changes (a new share
//     id), when it stops being wanted, or after a channel change. Rate
//     limits retry the same batch later; nothing is applied until the
//     server says OK.
type WatchPlanner struct {
	wanted  map[uint32]ViewCap
	order   []uint32 // wanted, in the host's order
	applied map[uint32]ViewCap
	live    map[uint32]uint32
	refused map[uint32]uint32
	self    uint32
}

// MaxBatch is the most entries one CameraWatch takes.
const MaxBatch = 64

// WatchOutcome is what to do after a CameraWatch reply.
type WatchOutcome int

const (
	// WatchOK: applied; send the next batch, if any.
	WatchOK WatchOutcome = iota
	// WatchRefused: one camera was set aside; send the next batch at once.
	WatchRefused
	// WatchLater: try the same again later (rate limited, transient).
	WatchLater
	// WatchLost: the session is gone.
	WatchLost
)

// Entry is one CameraSubscription of a batch.
type Entry struct {
	Session uint32
	Watch   bool
	Cap     ViewCap
}

// NewWatchPlanner is an empty planner.
func NewWatchPlanner() *WatchPlanner {
	return &WatchPlanner{wanted: map[uint32]ViewCap{}, applied: map[uint32]ViewCap{}, live: map[uint32]uint32{}, refused: map[uint32]uint32{}}
}

// Wanted is one camera the host wants, with its cap.
type Wanted struct {
	Session uint32
	Cap     ViewCap
}

// SetWanted replaces the wanted set.
func (p *WatchPlanner) SetWanted(ws []Wanted) {
	clear(p.wanted)
	p.order = p.order[:0]
	for _, w := range ws {
		if _, dup := p.wanted[w.Session]; !dup {
			p.order = append(p.order, w.Session)
		}
		p.wanted[w.Session] = w.Cap
	}
	for s := range p.refused {
		if _, ok := p.wanted[s]; !ok {
			delete(p.refused, s)
		}
	}
}

// SetSelf: our own session (never subscribed).
func (p *WatchPlanner) SetSelf(s uint32) { p.self = s }

// SetLive: a user's camera started or changed (shareID), or ended (0). An
// ended one is unsubscribed by the server itself.
func (p *WatchPlanner) SetLive(session, shareID uint32) {
	if shareID == 0 {
		delete(p.live, session)
		delete(p.applied, session)
		delete(p.refused, session)
		return
	}
	p.live[session] = shareID
	if r, ok := p.refused[session]; ok && r != shareID {
		delete(p.refused, session)
	}
}

// ChannelChanged: the server ended every subscription.
func (p *WatchPlanner) ChannelChanged() {
	clear(p.applied)
	clear(p.refused)
}

// Reset: a new session (or none).
func (p *WatchPlanner) Reset() {
	clear(p.applied)
	clear(p.live)
	clear(p.refused)
}

// Target is the cameras that should be subscribed now, in the host's order.
func (p *WatchPlanner) Target() []Wanted {
	var out []Wanted
	for _, s := range p.order {
		if s == p.self {
			continue
		}
		if _, ok := p.live[s]; !ok {
			continue
		}
		if _, ok := p.refused[s]; ok {
			continue
		}
		out = append(out, Wanted{s, p.wanted[s]})
	}
	return out
}

// Applied reports whether session is subscribed as far as the server said,
// and with which cap.
func (p *WatchPlanner) Applied(session uint32) (ViewCap, bool) {
	c, ok := p.applied[session]
	return c, ok
}

// Next is the next CameraWatch to send, nil when the server has what is
// wanted. Unsubscribes come first.
func (p *WatchPlanner) Next() []Entry {
	target := p.Target()
	in := make(map[uint32]bool, len(target))
	for _, t := range target {
		in[t.Session] = true
	}
	var out []Entry
	for _, s := range sortedKeys(p.applied) {
		if len(out) >= MaxBatch {
			break
		}
		if !in[s] {
			out = append(out, Entry{Session: s})
		}
	}
	for _, t := range target {
		if len(out) >= MaxBatch {
			break
		}
		if cur, ok := p.applied[t.Session]; ok && cur == t.Cap {
			continue
		}
		out = append(out, Entry{Session: t.Session, Watch: true, Cap: t.Cap})
	}
	return out
}

// OnResult takes the reply to a batch from Next: nil for OK, else the
// Result (nil result: the session was lost).
func (p *WatchPlanner) OnResult(batch []Entry, ok bool, r *pb.Result) WatchOutcome {
	if ok {
		for _, e := range batch {
			if e.Watch {
				p.applied[e.Session] = e.Cap
			} else {
				delete(p.applied, e.Session)
			}
		}
		return WatchOK
	}
	if r == nil {
		return WatchLost
	}
	who := r.GetSession()
	if (r.GetCode() == pb.Code_CODE_NOT_FOUND || r.GetCode() == pb.Code_CODE_INVALID_ARGUMENT) && who != 0 {
		for _, e := range batch {
			if e.Session == who && e.Watch {
				p.refused[who] = p.live[who]
				return WatchRefused
			}
		}
	}
	return WatchLater
}

// Message is the CameraWatch for a batch.
func Message(batch []Entry) *pb.CameraWatch {
	m := &pb.CameraWatch{}
	for _, e := range batch {
		sub := &pb.CameraSubscription{Session: e.Session, Watch: e.Watch}
		if e.Watch {
			sub.Cap = &pb.CameraViewCap{MaxShortSide: e.Cap.MaxShortSide, MaxFps: e.Cap.MaxFps, MaxBitrate: e.Cap.MaxBitrate}
		}
		m.Subscriptions = append(m.Subscriptions, sub)
	}
	return m
}

func sortedKeys(m map[uint32]ViewCap) []uint32 {
	out := make([]uint32, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	for i := 1; i < len(out); i++ {
		for j := i; j > 0 && out[j] < out[j-1]; j-- {
			out[j], out[j-1] = out[j-1], out[j]
		}
	}
	return out
}
