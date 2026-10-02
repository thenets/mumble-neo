package mumble

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/mumble-neo/gateway/internal/mumble/MumbleUDPProto"
	"github.com/mumble-neo/gateway/internal/mumble/cryptstate"
)

const (
	// maxUDPPacket is Mumble's own ceiling (Protocol::MAX_UDP_PACKET_SIZE).
	maxUDPPacket = 1024

	// udpPingInterval matches the real Mumble client's keepalive cadence.
	udpPingInterval = 5 * time.Second

	// udpSetupTimeout bounds how long we wait for the server to answer an
	// unencrypted ping before declaring the voice path unusable.
	udpSetupTimeout = 5 * time.Second

	// udpReadIdle is how long the read loop tolerates silence before looping to
	// re-check the shutdown channel.
	udpReadIdle = time.Second
)

// AudioContext tells us how a speaker's audio was addressed.
type AudioContext uint32

const (
	// AudioNormal is the speaker's own channel: what you actually want to hear.
	AudioNormal AudioContext = 0
	// AudioShout reaches a channel regardless of membership.
	AudioShout AudioContext = 1
	// AudioWhisper is addressed to one user.
	AudioWhisper AudioContext = 2
	// AudioListener came from a channel the receiver subscribed to.
	AudioListener AudioContext = 3
)

// AudioFrame is one Opus packet to or from the server.
type AudioFrame struct {
	// Sender is the session id of the speaker. Always zero outbound.
	Sender uint32
	// Context is how the server addressed the audio.
	Context AudioContext
	// FrameNumber is Mumble's stream position counter, which receivers use to
	// detect gaps.
	FrameNumber uint64
	// Opus is the encoded audio, passed through byte for byte.
	Opus []byte
	// Terminator marks the last frame of a talk spurt.
	Terminator bool
	// VolumeAdjustment is the server's gain hint in dB, zero when unset.
	VolumeAdjustment float32
}

var errVoiceNotReady = errors.New("mumble: voice channel is not established yet")

// voiceState is the UDP half of a session: one socket, one crypto state, one
// reader goroutine.
type voiceState struct {
	conn *net.UDPConn
	log  *slog.Logger

	// crypt is nil until the server has handed us key material *and* we have
	// confirmed the path is reachable. Sends check it rather than carrying a
	// separate readiness flag, so there is a single source of truth.
	crypt atomic.Pointer[cryptstate.State]

	// enabled gates transmission without tearing down the socket, so unmuting
	// never costs a re-handshake.
	enabled atomic.Bool

	// frameCounter feeds Mumble's stream position counter, which counts 10 ms
	// units, so a 20 ms frame advances it by two.
	frameCounter atomic.Uint64

	rttMicros atomic.Int64
	pktsRecv  atomic.Uint64
	pktsSent  atomic.Uint64

	// onAudio receives decrypted frames. It runs on the read loop, so it must
	// not block.
	onAudio func(AudioFrame)

	// sendMu serialises writes so frames cannot interleave on the wire.
	sendMu sync.Mutex

	// cryptMu guards mutation of the crypto state, which a server-initiated
	// CryptSetup resync performs while the read loop may be decrypting.
	cryptMu sync.Mutex

	end       chan struct{}
	closeOnce sync.Once
}

// establishUDP dials the server's voice port, confirms the path is usable with
// an unencrypted ping, and builds the crypto state from the material the server
// already sent us during authentication.
//
// There is no client-initiated CryptSetup in Mumble 1.5. During
// Server::msgAuthenticate the server calls genKey() and immediately sends
// CryptSetup{key, server_nonce, client_nonce}, where server_nonce is the IV it
// encrypts with and client_nonce is the IV it decrypts with. So the client
// encrypts with the field called *client*_nonce and decrypts with
// *server*_nonce, which reads backwards and is worth stating explicitly.
func (c *Client) establishUDP(ctx context.Context) (*voiceState, error) {
	key, encryptNonce, decryptNonce, err := c.takeCryptMaterial()
	if err != nil {
		return nil, err
	}

	conn, err := dialUDP(ctx, c.cfg.Address)
	if err != nil {
		return nil, err
	}

	state, err := cryptstate.NewWithKey(key, encryptNonce, decryptNonce)
	if err != nil {
		_ = conn.Close()
		return nil, err
	}

	vs := &voiceState{
		conn: conn,
		log:  c.cfg.Log.With("component", "udp"),
		end:  make(chan struct{}),
	}
	vs.crypt.Store(state)
	vs.enabled.Store(true)

	// An unencrypted ping is the only thing that may precede encryption, and it
	// serves two purposes: it confirms the NAT mapping works, and it tells us
	// the server can see our source address.
	if err := vs.confirmPath(ctx); err != nil {
		_ = vs.Close()
		return nil, err
	}

	return vs, nil
}

// confirmPath pings in the clear until the server answers, proving the mapping
// is usable before we commit to sending encrypted audio into it.
func (vs *voiceState) confirmPath(ctx context.Context) error {
	deadline := time.Now().Add(udpSetupTimeout)
	buf := make([]byte, maxUDPPacket)

	for {
		if time.Now().After(deadline) {
			return fmt.Errorf("udp: server did not answer a cleartext ping within %s", udpSetupTimeout)
		}

		sentAt := time.Now()
		if err := vs.writePing(sentAt, false); err != nil {
			return err
		}

		wait := time.Until(deadline)
		if wait > time.Second {
			wait = time.Second
		}
		if err := vs.conn.SetReadDeadline(time.Now().Add(wait)); err != nil {
			return err
		}
		n, _, err := vs.conn.ReadFromUDP(buf)
		if err != nil {
			var nerr net.Error
			if errors.As(err, &nerr) && nerr.Timeout() {
				continue
			}
			return fmt.Errorf("udp: read ping reply: %w", err)
		}
		if n < 2 || buf[0] != byte(UDPTypePing) {
			continue
		}
		var msg MumbleUDPProto.Ping
		if err := proto.Unmarshal(buf[1:n], &msg); err != nil {
			continue
		}
		vs.rttMicros.Store(time.Since(sentAt).Microseconds())
		vs.log.Debug("udp path confirmed",
			"rtt", time.Since(sentAt).Round(time.Microsecond),
			"peer", vs.conn.RemoteAddr())
		return nil
	}
}

// writePing sends one Ping. Cleartext pings are only legal before the crypto
// state is installed; afterwards everything, including pings, is encrypted.
func (vs *voiceState) writePing(now time.Time, encrypted bool) error {
	body, err := marshalPing(uint64(now.UnixNano()))
	if err != nil {
		return err
	}

	plain := make([]byte, 0, 1+len(body))
	plain = append(plain, byte(UDPTypePing))
	plain = append(plain, body...)

	out := plain
	if encrypted {
		state := vs.crypt.Load()
		if state == nil {
			return errVoiceNotReady
		}
		out = make([]byte, len(plain)+cryptstate.Overhead)
		if err := state.Encrypt(out, plain); err != nil {
			return fmt.Errorf("udp: encrypt ping: %w", err)
		}
	}

	vs.sendMu.Lock()
	_, err = vs.conn.Write(out)
	vs.sendMu.Unlock()
	if err != nil {
		return fmt.Errorf("udp: send ping: %w", err)
	}
	return nil
}

// marshalPing builds the protobuf body of a UDP Ping.
func marshalPing(timestamp uint64) ([]byte, error) {
	body, err := proto.Marshal(&MumbleUDPProto.Ping{
		Timestamp:                  timestamp,
		RequestExtendedInformation: true,
	})
	if err != nil {
		return nil, fmt.Errorf("udp: marshal ping: %w", err)
	}
	return body, nil
}

// readLoop is the single reader for the voice socket.
func (vs *voiceState) readLoop() {
	buf := make([]byte, maxUDPPacket)
	plain := make([]byte, maxUDPPacket)

	for {
		select {
		case <-vs.end:
			return
		default:
		}

		if err := vs.conn.SetReadDeadline(time.Now().Add(udpReadIdle)); err != nil {
			return
		}
		n, _, err := vs.conn.ReadFromUDP(buf)
		if err != nil {
			var nerr net.Error
			if errors.As(err, &nerr) && nerr.Timeout() {
				continue
			}
			vs.log.Debug("udp read loop ended", "error", err)
			return
		}
		vs.pktsRecv.Add(1)
		vs.handleDatagram(buf[:n], plain)
	}
}

// handleDatagram authenticates and dispatches one inbound datagram.
func (vs *voiceState) handleDatagram(pkt, plain []byte) {
	state := vs.crypt.Load()
	if state == nil {
		return
	}

	n, err := state.Decrypt(plain, pkt)
	if err != nil {
		vs.log.Debug("dropping udp packet", "error", err)
		return
	}

	// A trace of what the server actually sends, because the alternative is
	// reasoning about Mumble's ping semantics from the protocol file. Answering
	// "does the server reply to an encrypted ping" by observation took one run;
	// arguing about it took several wrong turns.
	if vs.log.Enabled(context.Background(), slog.LevelDebug) && n > 0 && plain[0] != byte(UDPTypeAudio) {
		vs.log.Debug("udp inbound", "type", plain[0], "bytes", n)
	}

	body := plain[:n]
	if len(body) < 1 {
		return
	}
	switch body[0] {
	case byte(UDPTypeAudio):
		frame, ok := parsePlainAudio(body)
		if !ok {
			vs.log.Debug("bad audio message")
			return
		}
		if vs.onAudio == nil {
			return
		}
		vs.onAudio(frame)

	case byte(UDPTypePing):
		var msg MumbleUDPProto.Ping
		if err := proto.Unmarshal(body[1:], &msg); err != nil {
			return
		}
		// The cleartext ping used at setup is echoed, and that is the only
		// round trip this client can measure: the server never answers the
		// encrypted keepalive. So this timestamp is from establishUDP.
		if sent := int64(msg.GetTimestamp()); sent > 0 {
			if rtt := time.Now().UnixNano() - sent; rtt > 0 {
				vs.rttMicros.Store(rtt / 1000)
			}
		}
	}
}

// SendAudio transmits one Opus frame. target 0 is "normal talking", which is
// what an ordinary user session wants.
func (vs *voiceState) SendAudio(target uint32, frame []byte, terminator bool) error {
	if !vs.enabled.Load() {
		return nil
	}
	state := vs.crypt.Load()
	if state == nil {
		return errVoiceNotReady
	}

	// The counter counts 10 ms units, so it advances by the packet's own duration
	// (read from the Opus TOC) rather than a fixed 2. Every Mumble receiver places
	// packets by this counter; a 10 ms sender announced as 20 ms would leave native
	// jitter buffers running dry and the speaker chopped up. tunnel.go does the same.
	plain, err := marshalAudioFrame(target, vs.frameCounter.Add(opusFrameUnits(frame)), frame, terminator)
	if err != nil {
		return err
	}

	if len(plain)+cryptstate.Overhead > maxUDPPacket {
		return fmt.Errorf("udp: opus frame of %d bytes exceeds the packet limit", len(frame))
	}

	out := make([]byte, len(plain)+cryptstate.Overhead)
	if err := state.Encrypt(out, plain); err != nil {
		return fmt.Errorf("udp: encrypt audio: %w", err)
	}

	vs.sendMu.Lock()
	_, err = vs.conn.Write(out)
	vs.sendMu.Unlock()
	if err != nil {
		return fmt.Errorf("udp: send audio: %w", err)
	}
	vs.pktsSent.Add(1)
	return nil
}

// marshalAudioFrame builds the plaintext form of one voice packet: Mumble's type
// byte followed by the protobuf audio message.
//
// It is shared with the control-channel tunnel on purpose. The two differ only in
// what happens next -- encrypt and put it in a datagram, or hand it to the
// already-ordered TLS stream -- so encoding them in one place means a change to
// the audio message cannot be applied to one transport and forgotten on the
// other.
func marshalAudioFrame(target uint32, frameNumber uint64, frame []byte, terminator bool) ([]byte, error) {
	body, err := proto.Marshal(&MumbleUDPProto.Audio{
		Header:       &MumbleUDPProto.Audio_Target{Target: target},
		FrameNumber:  frameNumber,
		OpusData:     frame,
		IsTerminator: terminator,
	})
	if err != nil {
		return nil, fmt.Errorf("marshal audio: %w", err)
	}

	plain := make([]byte, 0, 1+len(body))
	plain = append(plain, byte(UDPTypeAudio))
	return append(plain, body...), nil
}

// SetEnabled gates transmission.
func (vs *voiceState) SetEnabled(on bool) { vs.enabled.Store(on) }

// LocalAddr is the socket's local address.
func (vs *voiceState) LocalAddr() string {
	if vs.conn == nil {
		return ""
	}
	return vs.conn.LocalAddr().String()
}

// Stats reports voice counters and the measured round trip.
func (vs *voiceState) Stats() (recv, sent uint64, rtt time.Duration) {
	return vs.pktsRecv.Load(), vs.pktsSent.Load(),
		time.Duration(vs.rttMicros.Load()) * time.Microsecond
}

func (vs *voiceState) Close() error {
	vs.closeOnce.Do(func() {
		close(vs.end)
	})
	return vs.conn.Close()
}

// dialUDP opens the voice socket. Mumble serves voice from the same port number
// as control, so the port is taken from the configured address and only the
// network changes between the two protocols.
func dialUDP(ctx context.Context, address string) (*net.UDPConn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, fmt.Errorf("udp: parse %q: %w", address, err)
	}
	if _, err := strconv.Atoi(port); err != nil {
		return nil, fmt.Errorf("udp: port %q: %w", port, err)
	}

	d := net.Dialer{}
	conn, err := d.DialContext(ctx, "udp", net.JoinHostPort(host, port))
	if err != nil {
		return nil, fmt.Errorf("udp: dial %s: %w", address, err)
	}
	udpConn, ok := conn.(*net.UDPConn)
	if !ok {
		_ = conn.Close()
		return nil, fmt.Errorf("udp: dial returned %T, want *net.UDPConn", conn)
	}
	return udpConn, nil
}
