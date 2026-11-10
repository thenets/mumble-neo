package libneo

import (
	"math"
	"time"

	"github.com/mumble-neo/server/internal/libneo/lnpb"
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
	return st
}

func (s *session) hasRTT() bool {
	s.rttMu.Lock()
	defer s.rttMu.Unlock()
	return s.haveRTT
}
