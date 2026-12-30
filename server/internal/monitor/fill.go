package monitor

import (
	"log/slog"
	"runtime"
	"time"

	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/video"
)

// Fill writes what the monitor knows into st: everything except the
// overview's users, channels and shares, the shares themselves and the
// sessions' names and channels (the state actor adds those). Before the
// first sample the numbers are zero.
func (m *Monitor) Fill(st *pb.ServerStatus) {
	b, _ := m.hooks()
	m.mu.Lock()
	defer m.mu.Unlock()
	s := &m.cur
	now := m.now()
	st.NowMs = now.UnixMilli()
	st.SampleIntervalMs = uint32(Interval / time.Millisecond)
	st.UptimeSecs = uint64(now.Sub(m.start) / time.Second)
	st.Version, st.Commit = m.opts.Version, m.opts.Commit

	if st.Overview == nil {
		st.Overview = &pb.ServerStatusOverview{}
	}
	ov := st.Overview
	ov.Transcoders = uint32(max(s.video.Transcoders, 0)) //nolint:gosec
	if b.Transcoding {
		ov.MaxTranscoders = uint32(max(b.MaxTranscoders, 0)) //nolint:gosec
	}
	ov.CameraTranscoders = uint32(max(s.camera.Transcoders, 0)) //nolint:gosec
	if b.Transcoding && b.Config != nil {
		if c := b.Config(); c != nil && c.Camera && c.CameraTranscode {
			ov.MaxCameraTranscoders = uint32(max(b.MaxCameraTranscoders, 0)) //nolint:gosec
		}
	}
	ov.SessionsQuic = uint32(s.byTransport[pb.SessionTransport_SESSION_TRANSPORT_QUIC])       //nolint:gosec
	ov.SessionsRelay = uint32(s.byTransport[pb.SessionTransport_SESSION_TRANSPORT_RELAY])     //nolint:gosec
	ov.SessionsClassic = uint32(s.byTransport[pb.SessionTransport_SESSION_TRANSPORT_CLASSIC]) //nolint:gosec

	sys := s.sys
	ld := &pb.ServerStatusLoad{
		CpuPercent:        s.cpuPercent,
		Cores:             uint32(runtime.NumCPU()), //nolint:gosec
		Load1:             -1,
		Load5:             -1,
		Load15:            -1,
		HeapBytes:         sys.heap,
		RuntimeBytes:      sys.runtimeBytes,
		RssBytes:          sys.rss,
		SystemMemoryBytes: sys.memTotal,
		Goroutines:        sys.goroutines,
		GcCycles:          sys.gcCycles,
		GcPauseMaxUs:      uint64(sys.gcPauseMax / time.Microsecond),
		GcPauseP99Us:      uint64(sys.gcPauseP99 / time.Microsecond),
		ActorQueue:        uint32(s.queue), //nolint:gosec // validated when sampled
		ActorQueueCap:     uint32(s.qcap),  //nolint:gosec // validated when sampled
		CpuHistory:        m.hist.cpu.all(),
		HeapHistory:       m.hist.heap.all(),
		GoroutineHistory:  m.hist.goroutines.all(),
	}
	if sys.loadOK {
		ld.Load1, ld.Load5, ld.Load15 = sys.load[0], sys.load[1], sys.load[2]
	}
	if sys.diskOK {
		ld.DiskFreeBytes, ld.DiskTotalBytes = sys.diskFree, sys.diskTotal
	}
	st.Load = ld

	net := &pb.ServerStatusNetwork{
		Total: &pb.ServerTraffic{
			Name: "total", InRate: s.rate.sumIn(), OutRate: s.rate.sumOut(),
			InTotal: s.total.sumIn(), OutTotal: s.total.sumOut(),
			InHistory: m.hist.totIn.all(), OutHistory: m.hist.totOut.all(),
		},
	}
	for k := range NumKinds {
		net.Kinds = append(net.Kinds, &pb.ServerTraffic{
			Name: k.String(), InRate: s.rate.in[k], OutRate: s.rate.out[k],
			InTotal: s.total.in[k], OutTotal: s.total.out[k],
			InHistory: m.hist.in[k].all(), OutHistory: m.hist.out[k].all(),
		})
	}
	sub := func(a, b uint64) uint64 {
		if a < b {
			return 0
		}
		return a - b
	}
	inH, outH, dgInH, dgOutH := m.hist.totIn.all(), m.hist.totOut.all(), m.hist.dgIn.all(), m.hist.dgOut.all()
	stIn, stOut := make([]uint64, len(inH)), make([]uint64, len(outH))
	for i := range inH {
		stIn[i] = sub(inH[i], dgInH[i])
		stOut[i] = sub(outH[i], dgOutH[i])
	}
	net.Carriers = []*pb.ServerTraffic{
		{Name: "datagrams", InRate: s.rate.dgIn, OutRate: s.rate.dgOut, InTotal: s.total.dgIn, OutTotal: s.total.dgOut, InHistory: dgInH, OutHistory: dgOutH},
		{Name: "streams", InRate: sub(s.rate.sumIn(), s.rate.dgIn), OutRate: sub(s.rate.sumOut(), s.rate.dgOut),
			InTotal: sub(s.total.sumIn(), s.total.dgIn), OutTotal: sub(s.total.sumOut(), s.total.dgOut), InHistory: stIn, OutHistory: stOut},
	}
	if b.Config != nil {
		if c := b.Config(); c != nil {
			net.UplinkBits = uint64(c.UplinkBandwidth)
		}
	}
	for i, r := range s.sessions {
		if i == maxSessions {
			break
		}
		net.Sessions = append(net.Sessions, &pb.ServerStatusSession{
			Session:       r.session,
			Transport:     r.transport,
			InRate:        r.rate.sumIn(),
			OutRate:       r.rate.sumOut(),
			VoiceInRate:   r.rate.in[KindVoice],
			VoiceOutRate:  r.rate.out[KindVoice],
			ShareInRate:   r.rate.in[KindShareVideo] + r.rate.in[KindShareAudio],
			ShareOutRate:  r.rate.out[KindShareVideo] + r.rate.out[KindShareAudio],
			CameraInRate:  r.rate.in[KindCameraVideo],
			CameraOutRate: r.rate.out[KindCameraVideo],
			InTotal:       r.total.sumIn(),
			OutTotal:      r.total.sumOut(),
			Dropped:       uint32(min(r.rate.dropped, 1<<32-1)), //nolint:gosec
			OnlineSecs:    uint32(max(now.Sub(r.joined), 0) / time.Second),
		})
	}
	st.Network = net

	st.Relay = relayStatus(s.video)
	st.CameraRelay = relayStatus(s.camera)

	for _, pr := range m.problemList() {
		st.Problems = append(st.Problems, &pb.ServerProblem{
			Id: pr.id, Severity: pr.sev, Title: pr.title, Detail: pr.detail, Advice: pr.advice,
			FirstSeenMs: pr.first.UnixMilli(), LastSeenMs: pr.last.UnixMilli(), Count: pr.count, Active: pr.active,
		})
	}

	lines, warns, errs, _, _ := m.book.snapshot()
	for _, l := range lines {
		lvl := "WARN"
		if l.Level >= slog.LevelError {
			lvl = "ERROR"
		}
		st.Log = append(st.Log, &pb.ServerLogLine{TimeMs: l.Time.UnixMilli(), Level: lvl, Message: l.Message, Attrs: l.Attrs})
	}
	st.LogWarnings, st.LogErrors = warns, errs
}

// relayStatus is the relay's counters of one kind of share.
func relayStatus(v video.Stats) *pb.ServerStatusRelay {
	return &pb.ServerStatusRelay{
		Frames: v.Frames, Forwarded: v.Forwarded, Invalid: v.Invalid, OverBandwidth: v.OverBandwidth,
		WrongShare: v.WrongShare, Superseded: v.Superseded, Congested: v.Congested,
		StepsDown: v.StepsDown, StepsUp: v.StepsUp, Switches: v.Switches,
		TranscodeStarts: v.TranscodeStarts, TranscodeFrames: v.TranscodeFrames, TranscodeInvalid: v.TranscodeInvalid,
		Audio: v.Audio, AudioForwarded: v.AudioForwarded, AudioDropped: v.AudioDropped, AudioSendErrors: v.AudioSendErrors,
	}
}
