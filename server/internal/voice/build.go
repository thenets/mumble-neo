package voice

import (
	"slices"
	"strconv"
	"strings"

	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/wire"
)

// Wave 1 (agent 5: voice) owns this file.

// Input is the plain description of server state the actor hands to
// Builder.Build. Build only reads it and keeps nothing that aliases it except
// the Sinks; the callbacks are called synchronously during Build only.
type Input struct {
	// Version is the state_version this snapshot reflects.
	Version uint64
	// MaxBandwidth is max_bandwidth in bits per second (0 = unlimited).
	MaxBandwidth uint32
	// Channels lists every channel with its parent and its direct links (in
	// either direction is fine; links are undirected and followed
	// transitively, like murmur's Channel::allLinks).
	Channels []Channel
	// Users lists every session that may send or receive voice.
	Users []User

	// CanSpeak reports whether sender has Speak in ch. Only asked about
	// linked channels: speaking in one's own channel is governed by
	// Suppress, which the actor sets when the user lacks Speak there. nil
	// means always.
	CanSpeak func(sender model.SessionID, ch model.ChannelID) bool
	// CanWhisper reports whether sender has Whisper in ch (asked for each
	// shouted channel and for each whispered user's channel). nil means always.
	CanWhisper func(sender model.SessionID, ch model.ChannelID) bool
	// InGroup reports whether member belongs to group as evaluated in ch
	// (murmur's Group::isMember(ch, ch, group, member)); used for voice
	// target group filters. nil means a group filter matches nobody.
	InGroup func(member model.SessionID, ch model.ChannelID, group string) bool
}

// Channel is one channel as the router sees it.
type Channel struct {
	ID     model.ChannelID
	Parent model.ChannelID // ignored for model.RootChannel
	Links  []model.ChannelID
}

// User is one session as the router sees it.
type User struct {
	Session model.SessionID
	Channel model.ChannelID
	// Sink delivers to this session; nil sessions are never delivered to.
	Sink Sink

	Mute, Deaf, Suppress, SelfMute, SelfDeaf bool
	// PrioritySpeaker is carried for diagnostics only: priority reaches
	// clients through UserState, never through the datagram.
	PrioritySpeaker bool
	// PluginContext is the opaque plugin_context the client set (empty =
	// none). Positions are forwarded only between equal non-empty contexts.
	PluginContext string
	// Listening are the channels this session listens to (context LISTEN).
	Listening []model.ChannelID
	// Targets are the session's VoiceTargetSet definitions.
	Targets []VoiceTarget
}

// VoiceTarget is one VoiceTargetSet: an id 1..30 and its entries. A target
// with no entries is defined but reaches nobody; an id outside 1..30 is
// ignored.
type VoiceTarget struct {
	ID      uint8
	Entries []TargetEntry
}

// TargetEntry is one VoiceTargetSet.Target: either a list of sessions
// (whisper, context WHISPER, each needing Whisper in the recipient's channel)
// or a channel (shout, context SHOUT, needing Whisper in each channel), the
// latter optionally widened to its links and/or all its descendants and
// narrowed to members of Group. An entry may carry both.
type TargetEntry struct {
	Sessions   []model.SessionID
	HasChannel bool
	Channel    model.ChannelID
	Group      string
	Links      bool
	Children   bool
}

// Builder turns Inputs into Snapshots. It is owned by the state actor (not
// safe for concurrent use) and is long-lived: it keeps each session's
// bandwidth Bucket across builds so a snapshot swap never refills a sender.
type Builder struct {
	buckets map[model.SessionID]*Bucket
	rate    uint32

	// scratch reused across builds
	rank  []uint8 // entries index -> best context rank collected (0 = none)
	ctxOf []uint8
	order []uint32
}

// NewBuilder returns an empty Builder.
func NewBuilder() *Builder {
	return &Builder{buckets: map[model.SessionID]*Bucket{}}
}

// Bucket returns the live bandwidth bucket for a session (nil if unknown or
// unlimited); for stats.
func (b *Builder) Bucket(s model.SessionID) *Bucket { return b.buckets[s] }

type chanInfo struct {
	id        model.ChannelID
	members   []uint32 // hearing members (not deaf)
	listeners []uint32 // hearing listeners
	links     []model.ChannelID
	children  []model.ChannelID
	comp      []model.ChannelID // transitive link closure incl. self (lazy)
}

// Build resolves in into a new immutable Snapshot.
func (b *Builder) Build(in *Input) *Snapshot {
	snap := &Snapshot{Version: in.Version}
	canSpeak, canWhisper, inGroup := in.CanSpeak, in.CanWhisper, in.InGroup
	if canSpeak == nil {
		canSpeak = func(model.SessionID, model.ChannelID) bool { return true }
	}
	if canWhisper == nil {
		canWhisper = func(model.SessionID, model.ChannelID) bool { return true }
	}
	if inGroup == nil {
		inGroup = func(model.SessionID, model.ChannelID, string) bool { return false }
	}

	// Entries and the session index.
	users := make([]*User, 0, len(in.Users))
	index := make(map[model.SessionID]int32, len(in.Users))
	var maxID model.SessionID
	for i := range in.Users {
		u := &in.Users[i]
		if _, dup := index[u.Session]; dup {
			continue
		}
		index[u.Session] = int32(len(users))
		users = append(users, u)
		maxID = max(maxID, u.Session)
	}
	n := len(users)
	snap.entries = make([]entry, n)
	if int(maxID) <= 4*n+1024 {
		snap.dense = make([]int32, int(maxID)+1)
		for id, i := range index {
			snap.dense[id] = i + 1
		}
	} else {
		snap.sparse = index
	}

	// Buckets: keep the live ones, drop the departed.
	if in.MaxBandwidth != b.rate {
		b.rate = in.MaxBandwidth
		for _, bk := range b.buckets {
			bk.SetRate(b.rate)
		}
		if b.rate == 0 {
			clear(b.buckets) // unlimited: buckets come back full if re-enabled
		}
	}
	for id := range b.buckets {
		if _, ok := index[id]; !ok {
			delete(b.buckets, id)
		}
	}

	pctx := map[string]uint32{}
	for i, u := range users {
		e := &snap.entries[i]
		e.session = u.Session
		e.channel = u.Channel
		e.sink = u.Sink
		e.deaf = u.Deaf || u.SelfDeaf
		e.canTransmit = !(u.Mute || u.Deaf || u.Suppress || u.SelfMute || u.SelfDeaf)
		e.priority = u.PrioritySpeaker
		if u.PluginContext != "" {
			id, ok := pctx[u.PluginContext]
			if !ok {
				id = uint32(len(pctx) + 1)
				pctx[u.PluginContext] = id
			}
			e.pctx = id
		}
		if b.rate != 0 {
			bk := b.buckets[u.Session]
			if bk == nil {
				bk = NewBucket(b.rate)
				b.buckets[u.Session] = bk
			}
			e.bucket = bk
		}
	}

	// Channels: membership, listeners, links (made symmetric), children.
	chans := map[model.ChannelID]*chanInfo{}
	ch := func(id model.ChannelID) *chanInfo {
		c := chans[id]
		if c == nil {
			c = &chanInfo{id: id}
			chans[id] = c
		}
		return c
	}
	for i := range in.Channels {
		c := &in.Channels[i]
		ci := ch(c.ID)
		if c.ID != model.RootChannel && c.Parent != c.ID {
			p := ch(c.Parent)
			p.children = append(p.children, c.ID)
		}
		for _, l := range c.Links {
			if l == c.ID {
				continue
			}
			ci.links = append(ci.links, l)
			o := ch(l)
			o.links = append(o.links, c.ID)
		}
	}
	for _, c := range chans {
		slices.Sort(c.links)
		c.links = slices.Compact(c.links)
	}
	for i, u := range users {
		if snap.entries[i].deaf {
			ch(u.Channel) // still exists as a channel
			continue
		}
		c := ch(u.Channel)
		c.members = append(c.members, uint32(i))
	}
	for i, u := range users {
		if snap.entries[i].deaf {
			continue
		}
		seen := map[model.ChannelID]bool{}
		for _, l := range u.Listening {
			if seen[l] {
				continue
			}
			seen[l] = true
			c := ch(l)
			c.listeners = append(c.listeners, uint32(i))
		}
	}

	b.reset(n)

	// Target 0: one shared audience per distinct speak set.
	audiences := map[string][]recipient{}
	var key strings.Builder
	var speak []model.ChannelID
	for i := range snap.entries {
		e := &snap.entries[i]
		if !e.canTransmit {
			continue
		}
		own := ch(e.channel)
		speak = append(speak[:0], own.id)
		for _, l := range b.closure(chans, own) {
			if l != own.id && canSpeak(e.session, l) {
				speak = append(speak, l)
			}
		}
		slices.Sort(speak[1:])
		key.Reset()
		for _, c := range speak {
			key.WriteString(strconv.FormatUint(uint64(c), 36))
			key.WriteByte(',')
		}
		k := key.String()
		aud, ok := audiences[k]
		if !ok {
			for _, c := range speak {
				for _, m := range chans[c].members {
					b.add(m, wire.ContextNormal)
				}
			}
			for _, c := range speak {
				for _, m := range chans[c].listeners {
					b.add(m, wire.ContextListen)
				}
			}
			aud = b.collect()
			audiences[k] = aud
		}
		e.audience = aud
	}

	// Targets 1..30, resolved per sender.
	for i, u := range users {
		e := &snap.entries[i]
		if !e.canTransmit || len(u.Targets) == 0 {
			continue
		}
		for _, vt := range u.Targets {
			if vt.ID < wire.TargetFirstVoiceTarget || vt.ID > wire.TargetLastVoiceTarget {
				continue
			}
			if e.targets == nil {
				e.targets = new([wire.TargetLastVoiceTarget]target)
			}
			for _, te := range vt.Entries {
				for _, s := range te.Sessions {
					ri, ok := index[s]
					if !ok || int(ri) == i {
						continue
					}
					r := &snap.entries[ri]
					if r.deaf || !canWhisper(e.session, r.channel) {
						continue
					}
					b.add(uint32(ri), wire.ContextWhisper)
				}
				if !te.HasChannel {
					continue
				}
				root := chans[te.Channel]
				if root == nil {
					continue
				}
				set := []model.ChannelID{root.id}
				if te.Links {
					set = append(set[:0], b.closure(chans, root)...)
				}
				if te.Children {
					set = b.descendants(chans, root, set)
				}
				slices.Sort(set)
				set = slices.Compact(set)
				for _, c := range set {
					tc := chans[c]
					if !canWhisper(e.session, c) {
						continue
					}
					for _, m := range tc.members {
						if int(m) == i || (te.Group != "" && !inGroup(snap.entries[m].session, c, te.Group)) {
							continue
						}
						b.add(m, wire.ContextShout)
					}
					for _, m := range tc.listeners {
						if int(m) == i || (te.Group != "" && !inGroup(snap.entries[m].session, c, te.Group)) {
							continue
						}
						b.add(m, wire.ContextListen)
					}
				}
			}
			e.targets[vt.ID-1] = target{defined: true, rcpts: b.collect()}
		}
	}
	return snap
}

// closure is the transitive link set of c including c (murmur allLinks).
func (b *Builder) closure(chans map[model.ChannelID]*chanInfo, c *chanInfo) []model.ChannelID {
	if c.comp != nil {
		return c.comp
	}
	comp := []model.ChannelID{c.id}
	seen := map[model.ChannelID]bool{c.id: true}
	for q := 0; q < len(comp); q++ {
		for _, l := range chans[comp[q]].links {
			if !seen[l] {
				seen[l] = true
				comp = append(comp, l)
			}
		}
	}
	for _, id := range comp {
		chans[id].comp = comp // a component shares one closure
	}
	return comp
}

// descendants appends every channel below c (murmur allChildren).
func (b *Builder) descendants(chans map[model.ChannelID]*chanInfo, c *chanInfo, dst []model.ChannelID) []model.ChannelID {
	start := len(dst)
	dst = append(dst, c.children...)
	for q := start; q < len(dst); q++ {
		dst = append(dst, chans[dst[q]].children...)
	}
	return dst
}

// Recipient collection with per-index dedup. A recipient reachable several
// ways keeps the strongest context: being in the spoken-to channel (NORMAL
// or SHOUT) beats being whispered to, which beats listening.

func ctxRank(ctx uint8) uint8 {
	switch ctx {
	case wire.ContextNormal, wire.ContextShout:
		return 3
	case wire.ContextWhisper:
		return 2
	default: // listen
		return 1
	}
}

func (b *Builder) reset(n int) {
	if cap(b.rank) < n {
		b.rank = make([]uint8, n)
		b.ctxOf = make([]uint8, n)
	}
	b.rank = b.rank[:n]
	b.ctxOf = b.ctxOf[:n]
	clear(b.rank)
	b.order = b.order[:0]
}

func (b *Builder) add(idx uint32, ctx uint8) {
	r := ctxRank(ctx)
	switch cur := b.rank[idx]; {
	case cur == 0:
		b.order = append(b.order, idx)
	case cur >= r:
		return
	}
	b.rank[idx], b.ctxOf[idx] = r, ctx
}

// collect returns the collected recipients and resets the collector.
func (b *Builder) collect() []recipient {
	if len(b.order) == 0 {
		return nil
	}
	out := make([]recipient, len(b.order))
	for i, idx := range b.order {
		out[i] = recipient{idx: idx, ctx: b.ctxOf[idx]}
		b.rank[idx] = 0
	}
	b.order = b.order[:0]
	return out
}
