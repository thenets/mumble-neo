package mumble

import (
	"fmt"
	"log/slog"
	"sync/atomic"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/mumble-neo/gateway/internal/mumble/MumbleUDPProto"
)

// tunnelVoice carries voice inside the control channel, in the frame Mumble calls
// UDPTunnel.
//
// # Why this exists
//
// Every other test in this repository runs over loopback, where UDP works, so
// "voice implies UDP" looked free. In production it is not: a firewall that
// opened 64738/tcp and not 64738/udp, a container network with no route for it,
// or a VPN that only tunnels TCP all produce a gateway whose control channel is
// perfect -- roster, chat, mute state, all of it -- and whose voice is absent.
// Treating that as chat-only is how "nobody could hear me" happens: the session
// looks healthy to everyone except the person speaking.
//
// # What the server actually does
//
// Verified against mumble-voip/mumble v1.5.735 (the version this suite runs
// against), in src/murmur/Server.cpp:
//
//   - Server::message tests for TCPMessageType::UDPTunnel *before* the protobuf
//     message switch and returns, so the frame never reaches the generated
//     handler. The empty msgUDPTunnel in the client's Messages.cpp is the code
//     that would run if it were treated as a protobuf message; it never does.
//     The body is handed straight to the same Mumble::Protocol::UDPDecoder the
//     UDP path uses, sized against Protocol::MAX_UDP_PACKET_SIZE.
//   - Consequently the tunnelled body is byte-identical to a UDP datagram's
//     plaintext: a type byte followed by protobuf MumbleUDP.Audio. There is no
//     OCB2 layer and no four-byte sequence prefix, because the TCP stream
//     already provides ordering and integrity -- which is also why the tunnel
//     costs more bandwidth and adds the control channel's head-of-line delay to
//     audio, and why it is a fallback rather than the default.
//   - The server picks the transport per recipient, not per session:
//     ServerUser::aiUdpFlag is set only when a voice packet arrives over UDP and
//     is cleared when one arrives through the tunnel, and Server::sendMessage
//     uses UDP only while that flag is set and the socket is still valid. A
//     client that never speaks UDP therefore receives tunnelled audio without
//     having asked for it.
//
// The stock client agrees: ServerHandler::sendMessage takes the TCP branch when
// !bUdp, ServerHandler::message decodes an inbound tunnel frame with a second
// decoder instance, and bUdp is dropped after twenty seconds of unanswered UDP
// with the dialog "UDP packets cannot be sent to or received from the server.
// Switching to TCP mode."
type tunnelVoice struct {
	c   *Client
	log *slog.Logger

	// enabled gates transmission, matching the UDP half, so muting works the
	// same whichever transport is carrying voice.
	enabled atomic.Bool

	// frameCounter feeds Mumble's stream position counter, which counts 10 ms
	// units, so a 20 ms frame advances it by two. It is a separate counter from
	// the UDP half's on purpose: it counts what this transport has sent, and a
	// session that falls back mid-call should not jump its position.
	frameCounter atomic.Uint64

	pktsRecv atomic.Uint64
	pktsSent atomic.Uint64
}

// startTunnelVoice publishes the control-channel voice path.
//
// It is called instead of giving up when the UDP path cannot be established,
// because a session that can chat but not speak is indistinguishable, from the
// user's side, from a session where they are being ignored.
func (c *Client) startTunnelVoice() {
	tv := &tunnelVoice{c: c, log: c.cfg.Log.With("component", "tcp-voice")}
	tv.enabled.Store(true)

	c.stateMu.Lock()
	previous := c.voice
	c.voice = tv
	c.stateMu.Unlock()

	// Nothing to close on the tunnel itself, but a downgrade must not leave a
	// half-open socket behind still counted in the diagnostics.
	if previous != nil {
		_ = previous.Close()
	}

	c.cfg.Log.Info("voice will be carried over the control channel")
}

// SendAudio transmits one Opus frame inside a UDPTunnel control frame.
//
// The frame is the same plaintext a UDP datagram would have carried before
// encryption, and it goes out unencrypted: the control channel is TLS, so there
// is nothing left for OCB2 to protect, and applying it would only make the
// payload unreadable to the server.
func (tv *tunnelVoice) SendAudio(target uint32, frame []byte, terminator bool) error {
	if !tv.enabled.Load() {
		return nil
	}

	plain, err := marshalAudioFrame(target, tv.frameCounter.Add(opusFrameUnits(frame)), frame, terminator)
	if err != nil {
		return err
	}
	// The same ceiling the server applies, so a large frame fails here with a
	// useful message rather than being silently discarded over there.
	if len(plain) > maxUDPPacket {
		return fmt.Errorf("tcp voice: opus frame of %d bytes exceeds the packet limit", len(frame))
	}

	if err := tv.c.cc.sendRaw(TypeUDPTunnel, plain); err != nil {
		return fmt.Errorf("tcp voice: send audio: %w", err)
	}
	tv.pktsSent.Add(1)
	return nil
}

// SetEnabled gates transmission.
func (tv *tunnelVoice) SetEnabled(on bool) { tv.enabled.Store(on) }

// LocalAddr is empty: there is no socket. The control channel's address is
// already known to whoever cares, and reporting the UDP port here when nothing
// is listening on it would be worse than saying nothing.
func (tv *tunnelVoice) LocalAddr() string { return "" }

// Stats reports frame counters. The round trip is always zero because the server
// does not answer a client ping over the control channel; the tunnel's latency is
// the control channel's, which the browser's own stats already describe.
func (tv *tunnelVoice) Stats() (recv, sent uint64, rtt time.Duration) {
	return tv.pktsRecv.Load(), tv.pktsSent.Load(), 0
}

// Close is a no-op. The control channel belongs to the Client, which closes it
// itself; there is nothing per-voice to release.
func (tv *tunnelVoice) Close() error { return nil }

// handleUDPTunnel decodes one inbound voice frame that the server carried inside
// a UDPTunnel control frame.
//
// This is deliberately independent of which transport this session is sending
// on. The server switches a client between the two on its own, so a session whose
// UDP is up can still be handed tunnelled audio, and ignoring those frames would
// reproduce the very bug this path exists to fix.
func (c *Client) handleUDPTunnel(body []byte) error {
	// The same bounds Server::message applies: a frame shorter than a type byte
	// plus a payload, or larger than Protocol::MAX_UDP_PACKET_SIZE, is dropped.
	if len(body) < 2 || len(body) > maxUDPPacket {
		c.cfg.Log.Debug("dropping tunnelled voice frame of unusual size", "bytes", len(body))
		return nil
	}

	frame, ok := parsePlainAudio(body)
	if !ok {
		return nil
	}

	// Counted against the tunnel so the diagnostics agree with what was actually
	// used to carry the audio, even if this session is also sending over UDP.
	c.stateMu.RLock()
	vs := c.voice
	c.stateMu.RUnlock()
	if tv, ok := vs.(*tunnelVoice); ok {
		tv.pktsRecv.Add(1)
	}

	c.deliverAudio(frame)
	return nil
}

// parsePlainAudio decodes one plaintext voice packet: a type byte followed by
// protobuf MumbleUDP.Audio.
//
// "Plaintext" is the same two-byte-prefixed frame in both transports -- before
// OCB2 is applied on the way out over UDP, and always on the way through the
// control channel -- so there is one decoder rather than two that can drift, and
// a change to the audio message lands in both at once or in neither.
func parsePlainAudio(plain []byte) (AudioFrame, bool) {
	if len(plain) < 2 || plain[0] != byte(UDPTypeAudio) {
		return AudioFrame{}, false
	}
	var msg MumbleUDPProto.Audio
	if err := proto.Unmarshal(plain[1:], &msg); err != nil {
		return AudioFrame{}, false
	}
	return AudioFrame{
		Sender:           msg.GetSenderSession(),
		Context:          AudioContext(msg.GetContext()),
		FrameNumber:      msg.GetFrameNumber(),
		Opus:             msg.GetOpusData(),
		Terminator:       msg.GetIsTerminator(),
		VolumeAdjustment: msg.GetVolumeAdjustment(),
	}, true
}
