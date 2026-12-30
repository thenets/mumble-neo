package state

import (
	"slices"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

// shareStat is what the status window shows about a live share beyond
// its ScreenShareInfo.
type shareStat struct {
	started   time.Time
	keyframes uint64 // ShareKeyframe asks from the relay
}

// trackShares notes when each live share was first published and forgets
// the ones that ended (afterDrain, before publishVideo).
func (a *Actor) trackShares() {
	for _, m := range []map[uint32]*client{a.shares, a.cameras} {
		for id := range m {
			if a.shareStats[id] == nil {
				a.shareStats[id] = &shareStat{started: a.opts.Now()}
			}
		}
	}
	for id := range a.shareStats {
		if c, _ := a.videoByID(id); c == nil {
			delete(a.shareStats, id)
		}
	}
}

// countKeyframe counts the relay's keyframe asks per share or camera
// (before the actor coalesces them).
func (a *Actor) countKeyframe(share uint32) {
	if c, _ := a.videoByID(share); c == nil {
		return
	}
	st := a.shareStats[share]
	if st == nil {
		st = &shareStat{started: a.opts.Now()}
		a.shareStats[share] = st
	}
	st.keyframes++
}

// InboxLen is the number of commands waiting in the inbox and its
// capacity (for the status window; safe from any goroutine).
func (a *Actor) InboxLen() (n, capacity int) { return len(a.inbox), cap(a.inbox) }

// handleServerStatusGet answers ServerStatusGet: admins only (Write in
// root, never a bridged session). The monitor fills load, traffic,
// problems and the log; the actor adds who and what is connected.
func (a *Actor) handleServerStatusGet(k *call, _ *pb.ServerStatusGet) *Status {
	if k.c.bridged {
		return denied(model.PermWrite, model.RootChannel)
	}
	if st := a.need(k.c, model.RootChannel, model.PermWrite); st != nil {
		return st
	}
	out := &pb.ServerStatus{Overview: &pb.ServerStatusOverview{}}
	if a.opts.Monitor != nil {
		a.opts.Monitor.Fill(out)
	} else {
		out.NowMs = a.opts.Now().UnixMilli()
	}
	now := a.opts.Now()
	ov := out.Overview
	ov.Users = uint32(len(a.clients)) //nolint:gosec
	ov.MaxUsers = a.cfg.MaxUsers
	ov.Channels = uint32(len(a.chans)) //nolint:gosec
	// Session counts and Users must describe the same live roster. Traffic
	// still uses the monitor's last interval.
	ov.SessionsQuic, ov.SessionsRelay, ov.SessionsClassic = 0, 0, 0
	for _, c := range a.clients {
		switch c.transport {
		case pb.SessionTransport_SESSION_TRANSPORT_QUIC:
			ov.SessionsQuic++
		case pb.SessionTransport_SESSION_TRANSPORT_RELAY:
			ov.SessionsRelay++
		case pb.SessionTransport_SESSION_TRANSPORT_CLASSIC:
			ov.SessionsClassic++
		}
	}

	// Sessions: names, channels and round trips from the actor; sessions
	// the actor no longer has (left since the sample) are dropped.
	if out.Network != nil {
		kept := out.Network.Sessions[:0]
		for _, s := range out.Network.Sessions {
			c := a.clients[model.SessionID(s.Session)]
			if c == nil {
				continue
			}
			s.Name = c.name
			s.ChannelId = uint32(c.channel)
			s.Transport = c.transport
			s.RttUs = uint32(min(c.conn.Stats().RTT/time.Microsecond, 1<<32-1)) //nolint:gosec
			kept = append(kept, s)
		}
		out.Network.Sessions = kept
	}

	// Shares and cameras.
	out.Shares = a.videoStatus(a.shares, now, &ov.Shares, &ov.ShareViewers)
	out.Cameras = a.videoStatus(a.cameras, now, &ov.Cameras, &ov.CameraViewers)
	k.reply(a, &pb.ServerMessage{Msg: &pb.ServerMessage_ServerStatus{ServerStatus: out}})
	return nil
}

// videoStatus describes the live shares (or cameras) in m for the status
// window, counting them and their viewers into count and viewerCount.
func (a *Actor) videoStatus(m map[uint32]*client, now time.Time, count, viewerCount *uint32) []*pb.ServerStatusShare {
	var list []*pb.ServerStatusShare
	ids := make([]uint32, 0, len(m))
	for id := range m {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	for _, id := range ids {
		c := m[id]
		s := c.share
		if s == nil || s.id != id {
			s = c.camera
		}
		ps := &pb.ServerStatusShare{
			ShareId: id, Sharer: uint32(c.session), SharerName: c.name, ChannelId: uint32(c.channel),
			Width: s.width, Height: s.height, Framerate: s.framerate, HasAudio: s.hasAudio, TemporalLayers: s.temporal,
		}
		if st := a.shareStats[id]; st != nil {
			ps.KeyframeRequests = st.keyframes
			ps.AgeSecs = uint32(max(now.Sub(st.started), 0) / time.Second)
		}
		for i, l := range s.layers {
			ps.Layers = append(ps.Layers, &pb.ServerStatusShareLayer{
				Index: uint32(i), Width: l.Width, Height: l.Height, Bitrate: l.Bitrate, Transcoded: l.Transcoded, //nolint:gosec
			})
		}
		viewers := make([]model.SessionID, 0, len(s.viewers))
		for v := range s.viewers {
			viewers = append(viewers, v)
		}
		slices.Sort(viewers)
		for _, v := range viewers {
			pv := &pb.ServerStatusViewer{Session: uint32(v), Layer: -1, Target: -1}
			if vc := a.clients[v]; vc != nil {
				pv.Name = vc.name
			}
			if a.opts.Video != nil {
				if vs, ok := a.opts.Video.ViewerState(id, v); ok {
					pv.Layer, pv.Target, pv.MaxTemporal = int32(vs.Layer), int32(vs.Target), int32(vs.MaxTemporal) //nolint:gosec
					pv.EstimateBits = uint64(max(vs.Estimate, 0))
					if vs.Layer >= 0 && vs.Layer < len(ps.Layers) {
						ps.Layers[vs.Layer].Viewers++
					}
				}
			}
			ps.Viewers = append(ps.Viewers, pv)
		}
		*count++
		*viewerCount += uint32(len(ps.Viewers)) //nolint:gosec
		list = append(list, ps)
	}
	return list
}
