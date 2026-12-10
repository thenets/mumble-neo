package libneo

import (
	"bufio"
	"context"
	"errors"
	"sync/atomic"
	"time"

	"github.com/quic-go/quic-go"

	e2eeclient "github.com/thenets/mumble-neo/server/internal/e2ee/client"
	"github.com/thenets/mumble-neo/server/internal/transport/relaymux"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Voice, both ways (docs/protocol.md section 5, docs/e2ee.md):
//
//   - out: neo_send_voice seals the Opus frame under the target's stream key
//     (E2EE) on the caller's thread, so frames are sealed in the order they
//     are sent, and queues the datagram body for writeVoice; a full queue
//     drops it (NEO_EWAIT). writeVoice sends a datagram when it fits
//     (wire.MaxVoiceDatagram, or the server's smaller max_voice_datagram),
//     else the 0x03 fallback stream, opened on first use and replaced
//     after a failed write.
//   - a voice target (1-30) this session has not sent a VoiceTargetSet for
//     yet has no audience to seal for: its frames are refused with
//     NEO_EWAIT until the definition goes out (session.defined). Sealed for
//     an empty audience, they would go out under a key nobody holds, and
//     the rekey limit (MinRekey) could delay the real key further. The
//     server forgets targets with the session, so a new session starts with
//     none.
//   - in: datagrams and the server's 0x13 streams are parsed, opened by the
//     E2EE client and handed to on_voice from the reading goroutine (so
//     on_voice may run on several threads at once). Frames that overtook
//     their key are held by the E2EE client and delivered when the key
//     arrives (from the control reader). Ping datagrams feed the RTT.

// SendVoice seals and sends one Opus frame to target (0 your channel, 1-30
// a voice target, 31 loopback).
func (c *Client) SendVoice(target uint8, seq uint16, flags uint8, pos *[3]float32, opus []byte) int32 {
	if target > 31 || flags&^(VoiceTerminator|VoicePositional) != 0 || (flags&VoicePositional != 0) != (pos != nil) {
		return ErrInvalid
	}
	s := c.sess.Load()
	if s == nil || !s.synced.Load() {
		return ErrNotSynced
	}
	return s.sendVoice(target, seq, flags, pos, opus)
}

func (s *session) sendVoice(target uint8, seq uint16, flags uint8, pos *[3]float32, opus []byte) int32 {
	if !s.defined.has(target) {
		s.st.voiceDropped.Add(1)
		return ErrWait
	}
	term := flags&VoiceTerminator != 0
	v := wire.ClientVoice{Target: target, Seq: seq, Terminator: term}
	if s.e2ee != nil {
		sl, err := s.e2ee.Seal(target, e2eeclient.Outgoing{Type: wire.TypeVoice, Seq: seq, Terminator: term, Opus: opus, Pos: pos})
		switch {
		case errors.Is(err, e2eeclient.ErrNotSynced):
			return ErrNotSynced
		case errors.Is(err, e2eeclient.ErrWait):
			s.st.voiceDropped.Add(1)
			return ErrWait
		case err != nil:
			return ErrInvalid
		}
		v.Body = sl.Body
		if sl.Pos != nil {
			v.HasPos = true
			copy(v.Pos[:], sl.Pos)
		}
	} else {
		// Plain Opus (tests only): a position cannot be sent unsealed.
		v.Body = opus
	}
	b := v.AppendTo(make([]byte, 0, 4+wire.PositionSize+len(v.Body)))
	select {
	case s.voiceQ <- voiceItem{b: b}:
		s.st.voiceSent.Add(1)
		return OK
	default:
		s.st.voiceDropped.Add(1)
		return ErrWait
	}
}

// targetSet is the set of voice targets (1-30) a session has sent a
// VoiceTargetSet for: a bitmap, read on the TX thread without a lock.
// Targets 0 (your channel) and 31 (loopback) need no definition.
type targetSet struct{ bits atomic.Uint32 }

// define marks a target as defined (a VoiceTargetSet for it went out; an
// empty one too, which is an explicit "nobody").
func (t *targetSet) define(id uint32) {
	if id >= 1 && id <= 30 {
		t.bits.Or(1 << id)
	}
}

// has reports whether voice to target may be sealed.
func (t *targetSet) has(target uint8) bool {
	if target == 0 || target >= 31 {
		return true
	}
	return t.bits.Load()&(1<<target) != 0
}

func (s *session) maxDatagram() int {
	limit := wire.MaxVoiceDatagram
	if cfg := s.cfg.Load(); cfg != nil && cfg.MaxVoiceDatagram > 0 && int(cfg.MaxVoiceDatagram) < limit {
		limit = int(cfg.MaxVoiceDatagram)
	}
	return limit
}

func (s *session) writeVoice() {
	defer s.wg.Done()
	defer func() {
		if s.voiceUp != nil {
			s.voiceUp.CancelWrite(0)
		}
	}()
	for {
		var it voiceItem
		select {
		case <-s.ctx.Done():
			return
		case it = <-s.voiceQ:
		}
		if len(it.b) <= s.maxDatagram() {
			err := s.conn.SendDatagram(it.b)
			if err == nil {
				s.st.bytesSent.Add(uint64(len(it.b)))
				continue
			}
			var tooLarge *quic.DatagramTooLargeError
			if !errors.As(err, &tooLarge) && !errors.Is(err, relaymux.ErrDatagramTooLarge) {
				if s.ctx.Err() != nil {
					return
				}
				continue // dropped, as a lost datagram would be
			}
		}
		if it.ping {
			continue
		}
		s.writeVoiceStream(it.b)
	}
}

// writeVoiceStream sends one body on the 0x03 fallback stream.
func (s *session) writeVoiceStream(body []byte) {
	if s.voiceUp == nil {
		ctx, cancel := context.WithTimeout(s.ctx, 2*time.Second)
		str, err := s.conn.OpenUniStreamSync(ctx)
		cancel()
		if err != nil {
			return
		}
		_ = str.SetWriteDeadline(time.Now().Add(2 * time.Second))
		if err := wire.WriteStreamKind(str, wire.StreamVoiceUp); err != nil {
			str.CancelWrite(0)
			return
		}
		s.voiceUp = str
	}
	frame := wire.AppendVoiceStreamBody(nil, body)
	_ = s.voiceUp.SetWriteDeadline(time.Now().Add(2 * time.Second))
	if _, err := s.voiceUp.Write(frame); err != nil {
		// The stream is dead; the next frame opens a replacement
		// (docs/protocol.md section 5: either side may replace it).
		s.voiceUp.CancelWrite(0)
		s.voiceUp = nil
		return
	}
	s.st.bytesSent.Add(uint64(len(frame)))
	s.st.viaStream.Add(1)
}

func (s *session) readDatagrams() {
	defer s.wg.Done()
	for {
		b, err := s.conn.ReceiveDatagram(s.ctx)
		if err != nil {
			return
		}
		s.handleVoiceBody(b, false)
	}
}

// readUni serves a server-opened uni stream: 0x13 voice fallback, 0x15
// camera video when this session announced camera-v1 (camview.go); anything
// else (screen share video, which this client never asks for) is refused.
func (s *session) readUni(str recvStream) {
	defer s.wg.Done()
	stop := context.AfterFunc(s.ctx, func() { str.CancelRead(0) })
	defer stop()
	r := bufio.NewReaderSize(str, 4096)
	kind, err := wire.ReadStreamKind(r)
	if err != nil {
		return
	}
	if kind == wire.StreamCameraDown && s.view != nil {
		s.readCamera(str, r)
		return
	}
	if kind != wire.StreamVoiceDown {
		str.CancelRead(0)
		return
	}
	var buf []byte
	for {
		body, err := wire.ReadVoiceStreamBody(r, buf)
		if err != nil {
			return
		}
		buf = body
		s.handleVoiceBody(append([]byte(nil), body...), true)
	}
}

func (s *session) handleVoiceBody(b []byte, stream bool) {
	now := MonoNow()
	s.st.bytesRecv.Add(uint64(len(b)))
	typ, err := wire.DatagramType(b)
	if err != nil {
		return
	}
	switch typ {
	case wire.TypePing:
		if ts, err := wire.ParsePing(b); err == nil {
			s.onPingDatagram(ts)
		}
		return
	case wire.TypeVoice:
	default:
		return // share audio: not asked for
	}
	v, err := wire.ParseServerVoice(b)
	if err != nil {
		s.st.undecryptable.Add(1)
		return
	}
	if !stream {
		s.st.dgramRecv.Add(1)
	}
	s.st.voiceRecv.Add(1)
	if stream {
		s.st.viaStream.Add(1)
	}
	if s.e2ee == nil {
		f := &VoiceFrame{Sender: v.Sender, Context: v.Context, Seq: v.Seq, Opus: v.Body, RecvMonoNs: now, ViaStream: stream}
		if v.Terminator {
			f.Flags |= VoiceTerminator
		}
		s.c.CallVoice(f)
		return
	}
	r := e2eeclient.Received{Type: wire.TypeVoice, Context: v.Context, Sender: v.Sender, Seq: v.Seq, Terminator: v.Terminator, Body: v.Body}
	if v.HasPos {
		r.Pos = v.Pos[:]
	}
	o, st := s.e2ee.Open(r)
	switch st {
	case e2eeclient.StatusOpened:
		s.deliverOpened(o, now, stream)
	case e2eeclient.StatusDropped:
		s.st.undecryptable.Add(1)
	}
}

// deliverOpened hands one decrypted frame to on_voice.
func (s *session) deliverOpened(o e2eeclient.Opened, recv uint64, stream bool) {
	if o.Type != wire.TypeVoice {
		return
	}
	f := &VoiceFrame{
		Sender: o.Sender, Context: o.Context, Seq: o.Seq, Pos: o.Pos, Opus: o.Opus,
		RecvMonoNs: recv, ViaStream: stream,
	}
	if o.Terminator {
		f.Flags |= VoiceTerminator
	}
	if o.Pos != nil {
		f.Flags |= VoicePositional
	}
	s.c.CallVoice(f)
}
