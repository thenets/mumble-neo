package libneo

import (
	"math"
	"time"

	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
)

// stats is the Stats event a connected session posts once a second
// (dropped, like LOG, when the event queue is full). Counters start at zero
// with every connection.
func (s *session) stats() *lnpb.Stats {
	s.rttMu.Lock()
	srtt, rttvar, ctrl, pong := s.srtt, s.rttvar, s.ctrlRTT, s.pong
	s.rttMu.Unlock()
	st := &lnpb.Stats{
		Transport:          s.conn.Transport(),
		RttMs:              uint32(math.Round(srtt)),
		RttVarMs:           uint32(math.Round(rttvar)),
		VoiceSent:          s.st.voiceSent.Load(),
		VoiceReceived:      s.st.voiceRecv.Load(),
		VoiceDroppedSend:   s.st.voiceDropped.Load(),
		VoiceUndecryptable: s.st.undecryptable.Load(),
		VoiceViaStream:     s.st.viaStream.Load(),
		BytesSent:          s.st.bytesSent.Load(),
		BytesReceived:      s.st.bytesRecv.Load(),
		EventsDropped:      s.c.EventsDropped(),
		ConnectedUs:        uint64(time.Since(s.connectedAt) / time.Microsecond),
		ControlRttMs:       uint32(math.Round(ctrl)),
	}
	if !s.hasRTT() && ctrl > 0 {
		// No datagram ping answered (yet): the control round trip stands in.
		st.RttMs = uint32(math.Round(ctrl))
	}
	if pong != nil {
		st.ServerDgramRecv, st.ServerDgramLost = pong.DgramRecv, pong.DgramLost
	}
	if s.camOn {
		st.CameraSend = s.c.camSendStats(s)
		st.CameraView = s.view.stats()
	}
	return st
}

// camLink hands the camera's Sender the link of the last second: the
// datagram RTT (the control round trip until a datagram ping answered) and
// the datagram loss from the server's Pong counters since the last call.
func (s *session) camLink() {
	if !s.camOn {
		return
	}
	s.rttMu.Lock()
	rtt := s.srtt
	if !s.haveRTT {
		rtt = s.ctrlRTT
	}
	pong := s.pong
	s.rttMu.Unlock()
	loss := -1.0
	if pong != nil {
		dr, dl := pong.DgramRecv-s.lossRecv, pong.DgramLost-s.lossLost
		if dr+dl > 0 && pong.DgramRecv >= s.lossRecv && pong.DgramLost >= s.lossLost {
			loss = float64(dl) / float64(dr+dl)
		}
		s.lossRecv, s.lossLost = pong.DgramRecv, pong.DgramLost
	}
	s.c.camLink(s, rtt, loss)
}

func (s *session) hasRTT() bool {
	s.rttMu.Lock()
	defer s.rttMu.Unlock()
	return s.haveRTT
}
