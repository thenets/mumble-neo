package video

import (
	"errors"
	"time"

	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/opus"
	"github.com/mumble-neo/server/internal/voice"
	"github.com/mumble-neo/server/internal/wire"
)

// maxShareAudioRelay is the largest s->c share audio body RouteShareAudio
// builds: header, a 5-byte sender varint, seq and opus.MaxPacketBytes.
const maxShareAudioRelay = 1 + 5 + 2 + opus.MaxPacketBytes

// RouteShareAudio relays one c->s share audio body (datagram type 2, or a
// type-2 body off the 0x03 fallback stream) from session from to its
// share's viewers: as a datagram when it fits the viewer's limit, otherwise
// on the viewer's fallback stream. It never touches the voice router.
//
// Checks, in order: wire format (wire errors), a live share (ErrNoShare),
// share audio on (ErrAudioOff), a 20 ms Opus packet of at most
// opus.MaxPacketBytes or an empty terminator (ErrBadOpus), and the share's
// -max-share-audio-bandwidth bucket (ErrBandwidth). Sinks drop under
// backpressure; their errors are counted, not returned.
func (r *Relay) RouteShareAudio(from model.SessionID, body []byte) error {
	r.stats.audio.Add(1)
	err := r.routeShareAudio(from, body)
	if err != nil {
		r.stats.audioDropped.Add(1)
	}
	return err
}

func (r *Relay) routeShareAudio(from model.SessionID, body []byte) error {
	a, err := wire.ParseClientShareAudio(body)
	if err != nil {
		return err
	}
	e := r.snap.Load().bySender[from]
	if e == nil {
		return ErrNoShare
	}
	if !e.HasAudio {
		return ErrAudioOff
	}
	if len(a.Opus) > 0 || !a.Terminator {
		d, err := opus.Duration(a.Opus)
		if err != nil || d != voice.FrameDuration || len(a.Opus) > opus.MaxPacketBytes {
			return ErrBadOpus
		}
	}
	if !e.live.audio.Allow(len(body)+voice.PacketOverhead, time.Now()) {
		return ErrBandwidth
	}
	a.Sender = uint32(from)
	var buf [maxShareAudioRelay]byte
	out := a.AppendServer(buf[:0])
	for _, v := range e.Viewers {
		if v.Sink == nil {
			continue
		}
		if err := deliver(v.Sink, out); err != nil {
			r.stats.audioSendErrors.Add(1)
		} else {
			r.stats.audioForwarded.Add(1)
		}
	}
	return nil
}

// deliver sends b to one sink as a datagram, or on the fallback stream when
// it does not fit (as the voice router does).
func deliver(k Sink, b []byte) error {
	limit := min(k.MaxDatagramSize(), wire.MaxVoiceDatagram)
	if len(b) <= limit {
		err := k.SendDatagram(b)
		if err == nil || !errors.Is(err, voice.ErrDatagramTooLarge) {
			return err
		}
	}
	return k.SendFallback(b)
}
